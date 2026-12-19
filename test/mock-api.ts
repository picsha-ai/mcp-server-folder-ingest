// A local stand-in for the Picsha API and its storage, holding state in memory.
// It implements what the uploader calls, with the real API's answers:
// /me, hash lookup, collections list and ensure, presigned PUT, registration
// (including the intake filter's "Deduplicated" answer), delete, counting by
// metadata, and REST multipart. It is also Picsha's OAuth server (device sign-in,
// refresh, revoke) under /oauth, and accepts the access tokens it issues, with
// x-org-id choosing among the signed-in user's libraries.
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockAsset {
    id: string;
    s3Key: string;
    originalName: string;
    tags: string[];
    metadata: Record<string, any>;
    config?: Record<string, any>;
    fileHash: string;
    status: string;
    createdAt: number;
    /** The library the registration was made in: an org id, or personal:<user>. */
    library: string;
}

export interface MockGroup { id: string; name: string; createdAt: number }

export interface Fault { method: string; path: RegExp; status: number; times: number; headers?: Record<string, string> }

export const TEST_KEY = 'sk_test_0123456789';
export const TEST_CLIENT_ID = 'client_folder_ingest_test';
export const TEST_USER = 'user_sam';

interface Device { deviceCode: string; userCode: string; state: 'pending' | 'approved' | 'denied'; polls: number; expiresAt: number }
interface Caller { kind: 'api_key' | 'oauth'; userId: string; orgId: string | null }

export class MockPicsha {
    server!: http.Server;
    base!: string;
    objects = new Map<string, { body: Buffer; contentType?: string }>();
    multiparts = new Map<string, { key: string; parts: Map<number, Buffer>; contentType: string }>();
    assets: MockAsset[] = [];
    groups: MockGroup[] = [];
    requests: Array<{ method: string; path: string; auth?: string; org?: string }> = [];
    faults: Fault[] = [];
    me = { scope: 'org', libraryName: 'Acme Photo', orgId: 'org_test', userId: 'user_key_owner', keyId: 'key_1', keyName: 'uploader' };
    // OAuth
    /** The signed-in user's organisations, in Clerk's order; the connector uses the first. */
    orgs = [{ id: 'org_test', name: 'Acme Photo' }, { id: 'org_other', name: 'Other Co' }];
    devices = new Map<string, Device>();
    accessTokens = new Map<string, { userId: string; expiresAt: number }>();
    refreshTokens = new Map<string, { userId: string; revoked: boolean }>();
    /** Seconds an access token lives. */
    accessTtl = 3600;
    /** Polls answered authorization_pending before an approved device gets its tokens. */
    pendingPolls = 1;
    get issuer() { return `${this.base}/oauth`; }
    /** When true, hash lookup finds nothing (to provoke the server-side "Deduplicated" answer). */
    blindHashLookup = false;
    /** Called after each successful registration. */
    onRegister?: (asset: MockAsset) => void;
    private clock = 1;

    async start(): Promise<this> {
        this.server = http.createServer((req, res) => {
            this.handle(req, res).catch((err) => {
                res.writeHead(500, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ message: String(err?.message ?? err) }));
            });
        });
        await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
        const port = (this.server.address() as AddressInfo).port;
        this.base = `http://127.0.0.1:${port}`;
        return this;
    }

    async stop() {
        this.server.closeAllConnections?.();
        await new Promise<void>(resolve => this.server.close(() => resolve()));
    }

    get apiUrl() { return `${this.base}/v1`; }

    fail(method: string, path: RegExp, status: number, times = 1, headers?: Record<string, string>) {
        this.faults.push({ method, path, status, times, headers });
    }

    liveAssets() { return this.assets.filter(a => a.status !== 'trashed'); }

    /** The user approves (or declines) a pending sign-in in the browser. */
    approve(userCode?: string, decision: 'approved' | 'denied' = 'approved') {
        const d = [...this.devices.values()].find(x => !userCode || x.userCode === userCode);
        if (!d) throw new Error('no pending sign-in');
        d.state = decision;
    }

    /** Ends every access token now, as if they expired. */
    expireAccessTokens() {
        for (const t of this.accessTokens.values()) t.expiresAt = 0;
    }

    private issueTokens(userId: string) {
        const access = `oat_${crypto.randomBytes(8).toString('hex')}`;
        const refresh = `rt_${crypto.randomBytes(8).toString('hex')}`;
        this.accessTokens.set(access, { userId, expiresAt: Date.now() + this.accessTtl * 1000 });
        this.refreshTokens.set(refresh, { userId, revoked: false });
        return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: this.accessTtl };
    }

    private async handleOAuth(req: http.IncomingMessage, res: http.ServerResponse, p: string) {
        if (req.method === 'GET' && p === '/.well-known/oauth-authorization-server') {
            return this.json(res, 200, {
                issuer: this.issuer,
                device_authorization_endpoint: `${this.issuer}/device_authorization`,
                token_endpoint: `${this.issuer}/token`,
                revocation_endpoint: `${this.issuer}/revoke`,
            });
        }
        if (req.headers['content-type'] !== 'application/x-www-form-urlencoded') return this.json(res, 400, { error: 'invalid_request' });
        const form = new URLSearchParams((await this.body(req)).toString('utf8'));
        if (form.get('client_id') !== TEST_CLIENT_ID) return this.json(res, 401, { error: 'invalid_client' });

        if (p === '/device_authorization') {
            if (!form.get('scope')?.split(' ').includes('offline_access')) return this.json(res, 400, { error: 'invalid_scope' });
            const deviceCode = crypto.randomBytes(8).toString('hex');
            const userCode = `${crypto.randomBytes(2).toString('hex')}-${crypto.randomBytes(2).toString('hex')}`.toUpperCase();
            this.devices.set(deviceCode, { deviceCode, userCode, state: 'pending', polls: 0, expiresAt: Date.now() + 600_000 });
            return this.json(res, 200, {
                device_code: deviceCode, user_code: userCode,
                verification_uri: `${this.base}/device`, verification_uri_complete: `${this.base}/device?code=${userCode}`,
                expires_in: 600, interval: 0,
            });
        }
        if (p === '/token') {
            const grant = form.get('grant_type');
            if (grant === 'urn:ietf:params:oauth:grant-type:device_code') {
                const d = this.devices.get(form.get('device_code') ?? '');
                if (!d) return this.json(res, 400, { error: 'invalid_grant' });
                if (d.expiresAt < Date.now()) return this.json(res, 400, { error: 'expired_token' });
                if (d.state === 'denied') return this.json(res, 400, { error: 'access_denied' });
                if (d.state === 'pending' || d.polls++ < this.pendingPolls) return this.json(res, 400, { error: 'authorization_pending' });
                this.devices.delete(d.deviceCode);
                return this.json(res, 200, this.issueTokens(TEST_USER));
            }
            if (grant === 'refresh_token') {
                const rt = this.refreshTokens.get(form.get('refresh_token') ?? '');
                if (!rt || rt.revoked) return this.json(res, 400, { error: 'invalid_grant' });
                rt.revoked = true; // rotated
                return this.json(res, 200, this.issueTokens(rt.userId));
            }
            return this.json(res, 400, { error: 'unsupported_grant_type' });
        }
        if (p === '/revoke') {
            const rt = this.refreshTokens.get(form.get('token') ?? '');
            if (rt) rt.revoked = true;
            return this.json(res, 200, {});
        }
        return this.json(res, 404, { error: 'not_found' });
    }

    /** Who a request is, by the API's rules: a key's own org, or a token's user with x-org-id checked against memberships. */
    private caller(req: http.IncomingMessage): Caller | { status: number; message: string } {
        const auth = req.headers.authorization ?? '';
        const headerOrg = req.headers['x-org-id'] as string | undefined;
        if (auth === `Bearer ${TEST_KEY}`) {
            if (headerOrg && headerOrg !== this.me.orgId) return { status: 403, message: 'Forbidden: x-org-id does not match the organization of this API key' };
            return { kind: 'api_key', userId: this.me.userId, orgId: this.me.orgId };
        }
        const token = this.accessTokens.get(auth.replace(/^Bearer /, ''));
        if (!token || token.expiresAt < Date.now()) return { status: 401, message: 'Unauthorized' };
        if (headerOrg && !this.orgs.some(o => o.id === headerOrg)) return { status: 403, message: 'Forbidden: you are not a member of the organization in x-org-id' };
        return { kind: 'oauth', userId: token.userId, orgId: headerOrg ?? null };
    }

    private async body(req: http.IncomingMessage): Promise<Buffer> {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        return Buffer.concat(chunks);
    }

    private json(res: http.ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}) {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        // The real API adds a cost field to every response.
        res.end(JSON.stringify(typeof value === 'object' && value && !Array.isArray(value) ? { ...value, cost: '$0.0000' } : value));
    }

    private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
        const url = new URL(req.url!, this.base);
        const method = req.method!;
        this.requests.push({ method, path: url.pathname + url.search, auth: req.headers.authorization, org: req.headers['x-org-id'] as string | undefined });

        const fault = this.faults.find(f => f.method === method && f.path.test(url.pathname) && f.times > 0);
        if (fault) {
            fault.times--;
            await this.body(req);
            return this.json(res, fault.status, { message: `injected ${fault.status}` }, fault.headers);
        }

        // Storage, virtual-hosted style: the path is the key. No API key.
        if (method === 'PUT' && !url.pathname.startsWith('/v1/') && !url.pathname.startsWith('/s3part/')) {
            if (req.headers.authorization) return this.json(res, 400, { message: 'storage must not receive the API key' });
            if (!req.headers['content-length'] || req.headers['transfer-encoding']) return this.json(res, 411, { message: 'Content-Length required' });
            const key = decodeURIComponent(url.pathname.slice(1));
            const body = await this.body(req);
            this.objects.set(key, { body, contentType: req.headers['content-type'] });
            res.writeHead(200, { etag: `"${crypto.createHash('md5').update(body).digest('hex')}"` });
            return res.end();
        }
        if (url.pathname.startsWith('/s3part/') && method === 'PUT') {
            const [, , uploadId, n] = url.pathname.split('/');
            const upload = this.multiparts.get(uploadId);
            if (!upload) return this.json(res, 404, { message: 'NoSuchUpload' });
            const body = await this.body(req);
            upload.parts.set(Number(n), body);
            res.writeHead(200, { etag: `"${crypto.createHash('md5').update(body).digest('hex')}"` });
            return res.end();
        }

        if (url.pathname.startsWith('/oauth/')) return this.handleOAuth(req, res, url.pathname.slice('/oauth'.length));

        const caller = this.caller(req);
        if ('status' in caller) return this.json(res, caller.status, { message: caller.message });
        const library = caller.orgId ?? `personal:${caller.userId}`;
        const p = url.pathname.replace(/^\/v1/, '');
        const raw = await this.body(req);
        if (raw.length && req.headers['content-type'] !== 'application/json') return this.json(res, 415, { message: 'json only' });
        if (!raw.length && req.headers['content-type'] === 'application/json') return this.json(res, 400, { message: 'FST_ERR_CTP_EMPTY_JSON_BODY' });
        const body = raw.length ? JSON.parse(raw.toString('utf8')) : undefined;

        if (method === 'GET' && p === '/me') {
            if (caller.kind === 'api_key') return this.json(res, 200, this.me);
            const org = this.orgs.find(o => o.id === caller.orgId);
            return this.json(res, 200, {
                scope: org ? 'org' : 'personal', libraryName: org ? org.name : 'Sam Lee’s library',
                orgId: org?.id ?? null, userId: caller.userId, keyId: null, keyName: null,
            });
        }
        if (method === 'GET' && p === '/me/libraries') {
            if (caller.kind === 'api_key') return this.json(res, 403, { error: 'An API key belongs to one library: use GET /v1/me' });
            if (req.headers['x-org-id']) return this.json(res, 400, { message: 'the uploader sends no x-org-id here' });
            const connector = this.orgs[0]?.id ?? null;
            return this.json(res, 200, {
                libraries: [
                    { scope: 'personal', orgId: null, name: 'Sam Lee’s library', connectorDefault: connector === null },
                    ...this.orgs.map(o => ({ scope: 'org', orgId: o.id, name: o.name, connectorDefault: o.id === connector })),
                ],
            });
        }

        if (method === 'POST' && p === '/assets/hash-lookup') {
            const hashes: string[] = body.hashes;
            if (hashes.length > 500) return this.json(res, 400, { message: 'too many' });
            const matches = this.blindHashLookup ? [] : hashes.flatMap(h => {
                const a = this.liveAssets().filter(x => x.fileHash === h.toLowerCase() && !['failed', 'rejected'].includes(x.status)).sort((x, y) => x.createdAt - y.createdAt)[0];
                return a ? [{ hash: h.toLowerCase(), assetId: a.id, status: a.status }] : [];
            });
            return this.json(res, 200, { matches });
        }

        if (method === 'GET' && p === '/dam/groups') {
            const limit = Number(url.searchParams.get('limit') ?? 50);
            const page = Number(url.searchParams.get('page') ?? 1);
            const all = this.groups.map(g => ({ id: g.id, name: g.name, kind: 'collection', assetCount: 0 }));
            return this.json(res, 200, { results: all.slice((page - 1) * limit, page * limit), pagination: { page, limit, total: all.length } });
        }

        if (method === 'POST' && p === '/dam/groups/ensure') {
            const norm = (n: string) => n.normalize('NFC').split('/').map(s => s.trim()).filter(Boolean).join('/');
            const collections = (body.names as string[]).map((requested) => {
                const name = norm(requested);
                const hit = [...this.groups].sort((a, b) => a.createdAt - b.createdAt).find(g => norm(g.name).toLowerCase() === name.toLowerCase());
                if (hit) return { requested, id: hit.id, name: hit.name, created: false };
                const g = { id: crypto.randomUUID(), name, createdAt: this.clock++ };
                this.groups.push(g);
                return { requested, id: g.id, name, created: true };
            });
            return this.json(res, 200, { collections });
        }

        if (method === 'GET' && p === '/assets/presigned') {
            const filename = url.searchParams.get('filename')!;
            const contentType = url.searchParams.get('contentType')!;
            const key = `org_test/user/${crypto.randomUUID()}/${filename}`;
            return this.json(res, 200, { method: 'PUT', url: `${this.base}/${encodeURIComponent(key).replace(/%2F/g, '/')}?X-Amz-Signature=x`, fields: {}, headers: { 'Content-Type': contentType } });
        }

        if (method === 'POST' && p === '/assets') {
            const object = this.objects.get(body.s3Key);
            if (!object) return this.json(res, 400, { message: 'Upload payload missing in storage.' });
            const existing = this.assets.find(a => a.s3Key === body.s3Key);
            if (existing) return this.json(res, 200, { id: existing.id, url: 'x', message: 'Asset already exists' });
            const fileHash = crypto.createHash('sha256').update(object.body).digest('hex');
            const original = this.liveAssets().find(a => a.fileHash === fileHash && a.status === 'completed');
            const asset: MockAsset = {
                id: crypto.randomUUID(), s3Key: original ? original.s3Key : body.s3Key, originalName: body.originalName,
                tags: body.tags ?? [], metadata: body.metadata ?? {}, config: body.config, fileHash, status: 'completed', createdAt: this.clock++, library,
            };
            if (original) this.objects.delete(body.s3Key);
            this.assets.push(asset);
            this.onRegister?.(asset);
            return original
                ? this.json(res, 200, { id: asset.id, url: 'x', message: 'Asset already exists (Deduplicated)' })
                : this.json(res, 201, { id: asset.id, url: 'x', message: 'Asset uploaded successfully' });
        }

        const del = /^\/assets\/([^/]+)$/.exec(p);
        if (method === 'DELETE' && del) {
            const i = this.assets.findIndex(a => a.id === del[1]);
            if (i < 0) return this.json(res, 404, { message: 'Asset not found' });
            if (url.searchParams.get('force') === 'true') this.assets.splice(i, 1);
            else this.assets[i].status = 'trashed';
            return this.json(res, 200, { id: del[1], message: 'deleted' });
        }

        if (method === 'GET' && p === '/assets') {
            // As the real list: trashed assets are hidden unless asked for, and a
            // list of values in the metadata filter matches any of them.
            const status = url.searchParams.get('status');
            const filter = JSON.parse(url.searchParams.get('metadata') ?? '{}') as Record<string, string | string[]>;
            const matching = this.assets.filter(a => (status ? a.status === status : a.status !== 'trashed')
                && Object.entries(filter).every(([k, v]) => Array.isArray(v) ? v.includes(a.metadata[k]) : a.metadata[k] === v));
            const limit = Math.min(100, Number(url.searchParams.get('limit') ?? 20));
            const page = Number(url.searchParams.get('page') ?? 1);
            return this.json(res, 200, { data: matching.slice((page - 1) * limit, page * limit), pagination: { page, limit, total: matching.length } });
        }

        if (method === 'POST' && p === '/upload/multipart') {
            const uploadId = crypto.randomUUID();
            const key = `tus-uploads/${crypto.randomUUID()}`;
            this.multiparts.set(uploadId, { key, parts: new Map(), contentType: body.contentType });
            return this.json(res, 200, { key, uploadId });
        }
        if (method === 'GET' && p === '/upload/multipart/sign') {
            const uploadId = url.searchParams.get('uploadId')!;
            if (!this.multiparts.has(uploadId)) return this.json(res, 404, { message: 'No such upload' });
            return this.json(res, 200, { url: `${this.base}/s3part/${uploadId}/${url.searchParams.get('partNumber')}`, expires: 3600 });
        }
        if (method === 'GET' && p === '/upload/multipart/parts') {
            const upload = this.multiparts.get(url.searchParams.get('uploadId')!);
            if (!upload) return this.json(res, 404, { message: 'No such upload' });
            const parts = [...upload.parts.entries()].map(([PartNumber, b]) => ({ PartNumber, Size: b.length, ETag: `"${crypto.createHash('md5').update(b).digest('hex')}"` }));
            return this.json(res, 200, { parts });
        }
        if (method === 'POST' && p === '/upload/multipart/complete') {
            const upload = this.multiparts.get(body.uploadId);
            if (!upload) return this.json(res, 404, { message: 'No such upload' });
            const parts = (body.parts as Array<{ PartNumber: number }>).map(x => upload.parts.get(x.PartNumber)!);
            this.objects.set(upload.key, { body: Buffer.concat(parts), contentType: upload.contentType });
            this.multiparts.delete(body.uploadId);
            return this.json(res, 200, { key: upload.key, location: upload.key });
        }

        return this.json(res, 404, { message: `no route ${method} ${p}` });
    }
}
