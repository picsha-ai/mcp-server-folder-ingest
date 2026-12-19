// Signing in to Picsha with OAuth, as the hosted connectors do, instead of an
// API key. Picsha's authorisation server (Clerk) offers the device
// authorisation grant (RFC 8628): the tool shows a link and a short code, the
// user approves in a browser, and the tool polls for the tokens. No redirect
// comes back to this machine, so it works the same in a terminal and inside
// Claude Desktop, where the MCP server has no terminal.
//
// An OAuth token names only the user. The library is chosen once after
// sign-in (by default the one the hosted connector uses) and sent as x-org-id
// on every request; the personal library is the absence of the header.
import fs from 'node:fs';
import path from 'node:path';
import { stateDir, type Settings } from './config.js';
import { PicshaError } from './errors.js';

export const OAUTH_SCOPES = 'openid profile email offline_access';
/** Refresh this long before the access token expires. */
const REFRESH_EARLY_MS = 60_000;

export interface Library {
    scope: 'org' | 'personal';
    /** Sent as x-org-id; null for the personal library. */
    orgId: string | null;
    name: string | null;
    /** The library the hosted Picsha connector uses for this user. */
    connectorDefault?: boolean;
}

/** What `picsha login` (or the sign_in tool) stores in ~/.picsha/credentials.json, mode 0600. */
export interface StoredSession {
    issuer: string;
    clientId: string;
    accessToken: string;
    refreshToken?: string;
    /** Epoch ms; absent when the server gave no expiry. */
    expiresAt?: number;
    library: Library;
    signedInAt: string;
}

// ---------------------------------------------------------------- storage

function sessionPath(): string {
    return path.join(stateDir(), 'credentials.json');
}

export function readSession(): StoredSession | null {
    try {
        const s = JSON.parse(fs.readFileSync(sessionPath(), 'utf8'));
        return s && typeof s.accessToken === 'string' && s.library ? s : null;
    } catch {
        return null;
    }
}

export function writeSession(session: StoredSession): string {
    const file = sessionPath();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // Write then rename, so a process reading it never sees half a file.
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(session, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
    return file;
}

export function deleteSession(): boolean {
    try {
        fs.unlinkSync(sessionPath());
        return true;
    } catch {
        return false;
    }
}

// ---------------------------------------------------------------- OAuth

interface ServerMetadata {
    device_authorization_endpoint?: string;
    token_endpoint: string;
    revocation_endpoint?: string;
}

interface TokenResponse {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
    token_type?: string;
}

export interface DeviceAuthorization {
    deviceCode: string;
    userCode: string;
    verificationUri: string;
    /** The link with the code filled in, when the server offers one. */
    verificationUriComplete?: string;
    expiresAt: number;
    intervalMs: number;
}

const metadataCache = new Map<string, Promise<ServerMetadata>>();

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
        const onAbort = () => { clearTimeout(t); reject(signal!.reason); };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

async function postForm(url: string, form: Record<string, string>, signal?: AbortSignal): Promise<{ status: number; data: any }> {
    let res: Response;
    try {
        res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
            body: new URLSearchParams(form).toString(),
            signal,
        });
    } catch (err) {
        if (signal?.aborted) throw err;
        throw new PicshaError('API_UNAVAILABLE', `Picsha's sign-in service could not be reached: ${(err as Error).message}`);
    }
    const text = await res.text();
    let data: any = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text.slice(0, 200) }; }
    return { status: res.status, data };
}

export class OAuthClient {
    constructor(readonly issuer: string, readonly clientId: string) {}

    private metadata(signal?: AbortSignal): Promise<ServerMetadata> {
        let cached = metadataCache.get(this.issuer);
        if (!cached) {
            cached = (async () => {
                let res: Response;
                try {
                    res = await fetch(`${this.issuer}/.well-known/oauth-authorization-server`, { headers: { Accept: 'application/json' }, signal });
                } catch (err) {
                    throw new PicshaError('API_UNAVAILABLE', `Picsha's sign-in service could not be reached: ${(err as Error).message}`);
                }
                if (!res.ok) throw new PicshaError('API_UNAVAILABLE', `Picsha's sign-in service answered HTTP ${res.status}.`);
                return await res.json() as ServerMetadata;
            })();
            cached.catch(() => metadataCache.delete(this.issuer));
            metadataCache.set(this.issuer, cached);
        }
        return cached;
    }

    /** Step 1: ask for a device code and the link the user opens. */
    async startDevice(signal?: AbortSignal): Promise<DeviceAuthorization> {
        const meta = await this.metadata(signal);
        if (!meta.device_authorization_endpoint) throw new PicshaError('SIGN_IN_UNAVAILABLE', 'Picsha\'s sign-in service does not offer device sign-in.');
        const { status, data } = await postForm(meta.device_authorization_endpoint, { client_id: this.clientId, scope: OAUTH_SCOPES }, signal);
        if (status !== 200 || !data.device_code) {
            throw new PicshaError('SIGN_IN_UNAVAILABLE', `Picsha refused to start sign-in: ${data.error_description || data.error || `HTTP ${status}`}.`);
        }
        return {
            deviceCode: data.device_code,
            userCode: data.user_code,
            verificationUri: data.verification_uri,
            verificationUriComplete: data.verification_uri_complete,
            expiresAt: Date.now() + (Number(data.expires_in) || 600) * 1000,
            intervalMs: Math.max(200, (data.interval != null && Number.isFinite(Number(data.interval)) ? Number(data.interval) : 5) * 1000),
        };
    }

    /** Step 2: poll until the user approves, denies, or the code expires. */
    async waitForDevice(device: DeviceAuthorization, signal?: AbortSignal): Promise<TokenResponse> {
        const meta = await this.metadata(signal);
        let interval = device.intervalMs;
        while (Date.now() < device.expiresAt) {
            await sleep(interval, signal);
            const { status, data } = await postForm(meta.token_endpoint, {
                grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
                device_code: device.deviceCode,
                client_id: this.clientId,
            }, signal);
            if (status === 200 && data.access_token) return data;
            switch (data.error) {
                case 'authorization_pending': continue;
                case 'slow_down': interval += 5000; continue;
                case 'access_denied': throw new PicshaError('SIGN_IN_DENIED', 'Sign-in was declined in the browser.');
                case 'expired_token': throw new PicshaError('SIGN_IN_EXPIRED', 'The sign-in code expired before it was approved.');
                default:
                    if (status >= 500) continue;
                    throw new PicshaError('SIGN_IN_UNAVAILABLE', `Sign-in failed: ${data.error_description || data.error || `HTTP ${status}`}.`);
            }
        }
        throw new PicshaError('SIGN_IN_EXPIRED', 'The sign-in code expired before it was approved.');
    }

    /** A new access token for a refresh token, or null when the refresh token is no longer valid. */
    async refresh(refreshToken: string, signal?: AbortSignal): Promise<TokenResponse | null> {
        const meta = await this.metadata(signal);
        const { status, data } = await postForm(meta.token_endpoint, { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: this.clientId }, signal);
        if (status === 200 && data.access_token) return data;
        if (status >= 500) throw new PicshaError('API_UNAVAILABLE', `Picsha's sign-in service answered HTTP ${status}.`);
        return null;
    }

    /** Best effort: tell the server to forget a refresh token. */
    async revoke(token: string): Promise<boolean> {
        try {
            const meta = await this.metadata();
            if (!meta.revocation_endpoint) return false;
            const { status } = await postForm(meta.revocation_endpoint, { token, token_type_hint: 'refresh_token', client_id: this.clientId });
            return status === 200;
        } catch {
            return false;
        }
    }
}

export function sessionFromTokens(tokens: TokenResponse, oauth: OAuthClient, library: Library, previous?: StoredSession): StoredSession {
    return {
        issuer: oauth.issuer,
        clientId: oauth.clientId,
        accessToken: tokens.access_token,
        // Keep the old refresh token when the server does not rotate it.
        refreshToken: tokens.refresh_token ?? previous?.refreshToken,
        expiresAt: tokens.expires_in ? Date.now() + Number(tokens.expires_in) * 1000 : undefined,
        library,
        signedInAt: previous?.signedInAt ?? new Date().toISOString(),
    };
}

export function oauthClientFor(settings: Settings): OAuthClient {
    if (!settings.oauthClientId) {
        throw new PicshaError('SIGN_IN_UNAVAILABLE', 'Signing in is not set up in this build of the tool (no OAuth client id).');
    }
    return new OAuthClient(settings.oauthIssuer, settings.oauthClientId);
}

// ---------------------------------------------------------------- credentials

/** How a request authenticates: an API key, or a signed-in session. */
export interface Credential {
    readonly kind: 'api_key' | 'oauth';
    /** The bearer token for the next request. */
    token(signal?: AbortSignal): Promise<string>;
    /** After a 401: get a new token if possible. True when a retry may succeed. */
    renew(signal?: AbortSignal): Promise<boolean>;
    /** The x-org-id header to send, if any. */
    readonly orgId: string | null;
}

export class ApiKeyCredential implements Credential {
    readonly kind = 'api_key' as const;
    readonly orgId = null;
    constructor(private readonly key: string) {}
    async token() { return this.key; }
    async renew() { return false; }
}

/**
 * A signed-in session from credentials.json. Tokens are refreshed shortly
 * before they expire and once after a 401. The file is shared by every process
 * on this machine (the CLI and any MCP server), and a refresh can rotate the
 * refresh token, so the file is read again before refreshing: another process
 * may already have done it. The library is fixed when the credential is made,
 * so an import keeps writing to one library even if the user switches the
 * saved choice while it runs.
 */
export class SessionCredential implements Credential {
    readonly kind = 'oauth' as const;
    readonly library: Library;
    private refreshing: Promise<boolean> | null = null;

    constructor(private session: StoredSession, private readonly oauth: OAuthClient) {
        this.library = session.library;
    }

    get orgId() { return this.library.orgId; }

    /** The session as it stands, with any refreshed tokens. */
    get current(): StoredSession { return this.session; }

    async token(signal?: AbortSignal): Promise<string> {
        if (this.session.expiresAt && this.session.expiresAt - REFRESH_EARLY_MS < Date.now()) {
            if (!(await this.renew(signal))) throw expired();
        }
        return this.session.accessToken;
    }

    renew(signal?: AbortSignal): Promise<boolean> {
        this.refreshing ??= this.doRenew(signal).finally(() => { this.refreshing = null; });
        return this.refreshing;
    }

    private async doRenew(signal?: AbortSignal): Promise<boolean> {
        const onDisk = readSession();
        const sameAccount = onDisk && onDisk.issuer === this.session.issuer && onDisk.clientId === this.session.clientId;
        if (sameAccount && onDisk.accessToken !== this.session.accessToken
            && (!onDisk.expiresAt || onDisk.expiresAt - REFRESH_EARLY_MS > Date.now())) {
            this.session = onDisk; // another process refreshed, or the user signed in again
            return true;
        }
        const current = sameAccount ? onDisk : this.session;
        if (!current.refreshToken) return false;
        const tokens = await this.oauth.refresh(current.refreshToken, signal);
        if (!tokens) return false;
        this.session = sessionFromTokens(tokens, this.oauth, current.library, current);
        // Leave a signed-out machine signed out.
        if (onDisk) writeSession(this.session);
        return true;
    }
}

function expired() {
    return new PicshaError('AUTH_EXPIRED', 'Your Picsha sign-in has expired.');
}

/**
 * The credential to use: an API key wins (scripts, CI, the plugin's optional
 * key field), then a saved sign-in. Throws AUTH_MISSING with neither.
 */
export function resolveCredential(settings: Settings): Credential {
    if (settings.apiKey) return new ApiKeyCredential(settings.apiKey);
    const session = readSession();
    if (session) return new SessionCredential(session, new OAuthClient(session.issuer, session.clientId));
    throw new PicshaError('AUTH_MISSING', 'Not signed in to Picsha.');
}

/** Picks a library by name or org id (case-insensitive), else the connector's, else the first. */
export function chooseLibrary(libraries: Library[], wanted?: string | null): Library {
    if (wanted) {
        const w = wanted.trim().toLowerCase();
        const hit = libraries.find(l => l.orgId?.toLowerCase() === w)
            ?? libraries.find(l => (l.name ?? '').toLowerCase() === w)
            ?? (['personal', 'personal library', 'me', 'mine'].includes(w) ? libraries.find(l => l.scope === 'personal') : undefined);
        if (!hit) {
            const names = libraries.map(l => `"${l.name ?? l.orgId ?? 'personal'}"`).join(', ');
            throw new PicshaError('INVALID_OPTIONS', `No library called "${wanted}". You can import into: ${names}.`);
        }
        return hit;
    }
    return libraries.find(l => l.connectorDefault) ?? libraries[0];
}
