// Signing in with OAuth instead of an API key, against the mock's OAuth server.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { beginSignIn, signedInLibraries, signOut, switchLibrary } from '../src/core/account.js';
import { loadSettings } from '../src/core/config.js';
import { abortAll, scanFolder, settleActive, startIngest, whoami } from '../src/core/engine.js';
import { OAuthClient, readSession, SessionCredential } from '../src/core/signin.js';
import { createServer } from '../src/mcp.js';
import { TEST_CLIENT_ID, TEST_KEY } from './mock-api.js';
import { setupEnv, writeTree, type TestEnv } from './helpers.js';

let env: TestEnv;

beforeEach(async () => {
    env = await setupEnv('signin');
    delete process.env.PICSHA_API_KEY;
    process.env.PICSHA_OAUTH_ISSUER = env.api.issuer;
    process.env.PICSHA_OAUTH_CLIENT_ID = TEST_CLIENT_ID;
    writeTree(env.folder, { 'animals/cat.jpg': crypto.randomBytes(500), 'dog.jpg': crypto.randomBytes(600) });
});
afterEach(async () => {
    abortAll();
    await settleActive();
    await env.cleanup();
});

/** Signs in as the user would: start, approve in the "browser", wait. */
async function signIn(library?: string) {
    const pending = await beginSignIn(library);
    env.api.approve(pending.device.userCode);
    return { pending, result: await pending.done };
}

const apiCalls = () => env.api.requests.filter(r => r.path.startsWith('/v1/'));

describe('signing in', () => {
    it('signs in with a device code and imports into the library the connector uses', async () => {
        const pending = await beginSignIn(undefined);
        expect(pending.device.userCode).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}$/);
        expect(pending.device.verificationUriComplete).toContain(pending.device.userCode);
        expect(readSession()).toBeNull(); // nothing saved until approved
        env.api.approve(pending.device.userCode);
        const { library, libraries } = await pending.done;

        expect(library).toMatchObject({ orgId: 'org_test', name: 'Acme Photo', connectorDefault: true });
        expect(libraries.map(l => l.name)).toEqual(['Sam Lee’s library', 'Acme Photo', 'Other Co']);
        const file = path.join(env.home, 'credentials.json');
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(readSession()!.library.orgId).toBe('org_test');

        const started = await startIngest(env.folder, { analysis: 'off' });
        expect(started.summary.library).toBe('Acme Photo');
        expect((await started.done).state).toBe('completed');
        expect(env.api.liveAssets().map(a => a.library)).toEqual(['org_test', 'org_test']);
        // Every call but the library list names the library.
        for (const r of apiCalls()) {
            expect(r.auth).toMatch(/^Bearer oat_/);
            expect(r.org).toBe(r.path.startsWith('/v1/me/libraries') ? undefined : 'org_test');
        }
    });

    it('imports into the personal library without x-org-id when the user chooses it', async () => {
        const { result } = await signIn('personal');
        expect(result.library).toMatchObject({ scope: 'personal', orgId: null });
        const plan = await scanFolder(env.folder, {});
        expect(plan.library).toBe('Sam Lee’s library');
        const started = await startIngest(env.folder, { analysis: 'off' });
        await started.done;
        expect(env.api.liveAssets().map(a => a.library)).toEqual(['personal:user_sam', 'personal:user_sam']);
        expect(apiCalls().every(r => r.org === undefined)).toBe(true);
        // History is kept per user for a signed-in personal library.
        expect(started.job.library.id).toBe('personal:user:user_sam');
    });

    it('switches the library for later imports, and refuses a name it does not know', async () => {
        await signIn();
        expect((await switchLibrary('other co')).library.orgId).toBe('org_other');
        await scanFolder(env.folder, {});
        expect(apiCalls().filter(r => r.path.startsWith('/v1/assets/hash-lookup')).every(r => r.org === 'org_other')).toBe(true);
        await expect(switchLibrary('Nope Inc')).rejects.toMatchObject({ code: 'INVALID_OPTIONS', message: expect.stringContaining('"Acme Photo"') });
        expect((await signedInLibraries()).library.orgId).toBe('org_other');
    });

    it('keeps a running import in its library when the saved choice changes', async () => {
        await signIn();
        const settings = loadSettings();
        const session = readSession()!;
        const credential = new SessionCredential(session, new OAuthClient(settings.oauthIssuer, settings.oauthClientId));
        await switchLibrary('Other Co');
        expect(credential.orgId).toBe('org_test');
    });

    it('refreshes an expired access token and carries on', async () => {
        await signIn();
        const before = readSession()!;
        env.api.expireAccessTokens();
        const plan = await scanFolder(env.folder, {});
        expect(plan.toUpload.files).toBe(2);
        const after = readSession()!;
        expect(after.accessToken).not.toBe(before.accessToken);
        expect(after.refreshToken).not.toBe(before.refreshToken); // rotated, and saved
        expect(after.library.orgId).toBe('org_test');
        expect(env.api.requests.filter(r => r.path === '/v1/me' && r.auth === `Bearer ${before.accessToken}`).length).toBe(1);
    });

    it('refreshes before the access token expires', async () => {
        env.api.accessTtl = 30; // inside the 60-second margin
        await signIn();
        const first = readSession()!.accessToken;
        await scanFolder(env.folder, {});
        expect(readSession()!.accessToken).not.toBe(first);
        expect(env.api.requests.some(r => r.auth === `Bearer ${first}` && r.path.startsWith('/v1/assets'))).toBe(false);
    });

    it('lets a second process use the tokens the first one refreshed', async () => {
        await signIn();
        const settings = loadSettings();
        const oauth = new OAuthClient(settings.oauthIssuer, settings.oauthClientId);
        const a = new SessionCredential(readSession()!, oauth);
        const b = new SessionCredential(readSession()!, oauth);
        env.api.expireAccessTokens();
        expect(await a.renew()).toBe(true);
        // b's refresh token was rotated away by a; it picks up a's tokens from disk instead.
        expect(await b.renew()).toBe(true);
        expect(await b.token()).toBe(await a.token());
    });

    it('asks to sign in again when the sign-in can no longer be refreshed', async () => {
        await signIn();
        for (const t of env.api.refreshTokens.values()) t.revoked = true;
        env.api.expireAccessTokens();
        await expect(scanFolder(env.folder, {})).rejects.toMatchObject({ code: 'AUTH_EXPIRED', hint: expect.stringContaining('sign_in') });
    });

    it('reports a declined sign-in and saves nothing', async () => {
        const pending = await beginSignIn(undefined);
        env.api.approve(pending.device.userCode, 'denied');
        await expect(pending.done).rejects.toMatchObject({ code: 'SIGN_IN_DENIED' });
        expect(readSession()).toBeNull();
    });

    it('signs out: revokes the refresh token and forgets the sign-in', async () => {
        await signIn();
        const rt = readSession()!.refreshToken!;
        expect(await signOut()).toEqual({ wasSignedIn: true, revoked: true });
        expect(env.api.refreshTokens.get(rt)!.revoked).toBe(true);
        expect(readSession()).toBeNull();
        await expect(scanFolder(env.folder, {})).rejects.toMatchObject({ code: 'AUTH_MISSING' });
    });

    it('lets an API key take priority over a sign-in', async () => {
        await signIn('Other Co');
        process.env.PICSHA_API_KEY = TEST_KEY;
        const me = await whoami();
        expect(me).toMatchObject({ library: 'Acme Photo', keyName: 'uploader' });
        const last = env.api.requests.at(-1)!;
        expect(last).toMatchObject({ auth: `Bearer ${TEST_KEY}`, org: undefined });
    });

    it('says so when this build has no OAuth client', async () => {
        process.env.PICSHA_OAUTH_CLIENT_ID = '';
        await expect(beginSignIn(undefined, { settings: { ...loadSettings(), oauthClientId: '' } })).rejects.toMatchObject({ code: 'SIGN_IN_UNAVAILABLE' });
    });
});

describe('the sign_in tool', () => {
    let client: Client;
    afterEach(async () => { await client?.close(); });

    async function call(name: string, args: Record<string, unknown> = {}) {
        const res = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
        const text = res.content[0].text;
        expect(text).not.toMatch(/oat_|rt_|sk_test/); // no token or key in a tool result
        return { isError: !!res.isError, body: JSON.parse(text) };
    }

    it('walks Claude through signing in, then imports into the chosen library', async () => {
        const server = createServer([env.folder]);
        const [x, y] = InMemoryTransport.createLinkedPair();
        await server.connect(x);
        client = new Client({ name: 'test', version: '1' });
        await client.connect(y);

        const before = await call('scan_folder', { path: env.folder });
        expect(before).toMatchObject({ isError: true, body: { error: { code: 'AUTH_MISSING' } } });

        const start = await call('sign_in');
        expect(start.body).toMatchObject({ signedIn: false, status: 'waiting_for_approval', code: expect.any(String), signInUrl: expect.stringContaining('/device') });

        env.api.approve(start.body.code);
        const done = await call('sign_in', { library: 'Other Co' });
        expect(done.body).toMatchObject({ signedIn: true, library: 'Other Co' });
        expect(done.body.libraries).toContainEqual({ name: 'Acme Photo', scope: 'org', current: false, usedByPicshaConnector: true });

        const scan = await call('scan_folder', { path: env.folder });
        expect(scan.body.library).toBe('Other Co');

        const again = await call('sign_in');
        expect(again.body).toMatchObject({ signedIn: true, library: 'Other Co' });
        expect((await call('sign_in', { library: 'Acme Photo' })).body.library).toBe('Acme Photo');
    });

    it('reports the key\'s library when an API key is configured', async () => {
        process.env.PICSHA_API_KEY = TEST_KEY;
        const server = createServer([env.folder]);
        const [x, y] = InMemoryTransport.createLinkedPair();
        await server.connect(x);
        client = new Client({ name: 'test', version: '1' });
        await client.connect(y);
        const res = await call('sign_in');
        expect(res.body).toMatchObject({ signedIn: true, method: 'api_key', library: 'Acme Photo' });
        expect(env.api.devices.size).toBe(0);
    });
});
