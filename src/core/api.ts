import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { PicshaError } from './errors.js';
import { ApiKeyCredential, type Credential, type Library } from './signin.js';

export interface Me {
    scope: 'org' | 'personal';
    libraryName: string | null;
    orgId: string | null;
    /** The credential's user (API 1.0.178 and later). */
    userId?: string | null;
    keyId: string | null;
    keyName: string | null;
}

export interface HashMatch { hash: string; assetId: string; status: string }
export interface EnsuredCollection { requested: string; id: string; name: string; created: boolean }
export interface CollectionSummary { id: string; name: string; kind: string; assetCount: number }

export interface RegisterBody {
    s3Key: string;
    originalName: string;
    tags: string[];
    metadata: Record<string, unknown>;
    config?: Record<string, unknown>;
}
export interface RegisterResult { id: string; status: number; message: string }

/** A failed request that is about this one call (a 4xx other than auth or billing). */
export class ApiError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
        this.name = 'ApiError';
    }
}

/** Errors worth another try: the network, rate limiting, the server. */
class RetryableError extends Error {
    constructor(message: string, readonly retryAfterMs?: number) {
        super(message);
    }
}

export interface ApiClientOptions {
    apiUrl: string;
    /** An API key, or `credential` for a signed-in session. */
    apiKey?: string;
    credential?: Credential;
    /** Retries after the first attempt. Default 5. */
    retries?: number;
    /** First backoff delay; doubles each retry, capped at 60 s, with jitter. Default 1000 ms. */
    retryBaseMs?: number;
    userAgent?: string;
}

const MAX_BACKOFF_MS = 60_000;

function parseRetryAfter(value: string | null | undefined): number | undefined {
    if (!value) return undefined;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(value);
    return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
        const onAbort = () => { clearTimeout(t); reject(signal!.reason); };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/** The S3 key a presigned URL points at: its path, decoded. */
export function s3KeyFromPresignedUrl(url: string): string {
    const p = new URL(url).pathname.substring(1);
    try {
        return decodeURIComponent(p);
    } catch {
        return p;
    }
}

export class ApiClient {
    private readonly retries: number;
    private readonly retryBaseMs: number;
    readonly credential: Credential;

    constructor(private readonly opts: ApiClientOptions) {
        const credential = opts.credential ?? (opts.apiKey ? new ApiKeyCredential(opts.apiKey) : undefined);
        if (!credential) throw new PicshaError('AUTH_MISSING', 'Not signed in to Picsha.');
        this.credential = credential;
        this.retries = opts.retries ?? 5;
        this.retryBaseMs = opts.retryBaseMs ?? Number(process.env.PICSHA_RETRY_BASE_MS || 1000);
    }

    /** Runs `attempt` with retries on RetryableError; exhaustion becomes API_UNAVAILABLE. */
    private async withRetry<T>(what: string, attempt: () => Promise<T>, signal?: AbortSignal): Promise<T> {
        let last: RetryableError | undefined;
        for (let i = 0; i <= this.retries; i++) {
            if (i > 0) {
                const backoff = Math.min(MAX_BACKOFF_MS, this.retryBaseMs * 2 ** (i - 1));
                const jittered = backoff / 2 + Math.random() * backoff / 2;
                await sleep(Math.min(MAX_BACKOFF_MS, Math.max(jittered, last?.retryAfterMs ?? 0)), signal);
            }
            try {
                return await attempt();
            } catch (err) {
                if (!(err instanceof RetryableError)) throw err;
                last = err;
            }
        }
        throw new PicshaError('API_UNAVAILABLE', `${what} failed after ${this.retries + 1} attempts: ${last?.message ?? 'unknown error'}`);
    }

    private async request<T>(method: string, path: string, opts: { body?: unknown; query?: Record<string, string | number | undefined>; signal?: AbortSignal; noOrg?: boolean } = {}): Promise<T> {
        const url = new URL(this.opts.apiUrl + path);
        for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));

        let renewed = false;
        return this.withRetry(`${method} ${path}`, async () => {
            let res: Response;
            const token = await this.credential.token(opts.signal);
            try {
                res = await fetch(url, {
                    method,
                    headers: {
                        Authorization: `Bearer ${token}`,
                        ...(this.credential.orgId && !opts.noOrg ? { 'x-org-id': this.credential.orgId } : {}),
                        Accept: 'application/json',
                        // Fastify answers 400 to a JSON content type with no body.
                        ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
                        ...(this.opts.userAgent ? { 'User-Agent': this.opts.userAgent } : {}),
                    },
                    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
                    signal: opts.signal,
                });
            } catch (err) {
                if (opts.signal?.aborted) throw err;
                throw new RetryableError(`network error: ${(err as Error).message}`);
            }

            const text = await res.text();
            let data: any = undefined;
            try { data = text ? JSON.parse(text) : undefined; } catch { /* not JSON */ }
            const message = (data && (data.message || data.error)) || text.slice(0, 200) || res.statusText;

            if (res.ok) return data as T;
            if (res.status === 401) {
                if (this.credential.kind === 'api_key') throw new PicshaError('AUTH_INVALID', `Picsha rejected the API key (${message}).`);
                // A signed-in session: refresh once, then try again.
                if (!renewed) {
                    renewed = true;
                    if (await this.credential.renew(opts.signal)) throw new RetryableError('access token refreshed', 0);
                }
                throw new PicshaError('AUTH_EXPIRED', 'Your Picsha sign-in has expired.');
            }
            if (res.status === 403 && this.credential.orgId && /x-org-id/i.test(message)) {
                throw new PicshaError('AUTH_INVALID', `Picsha refused access to the library you chose (${message}). Choose another library or sign in again.`);
            }
            if (res.status === 402) throw new PicshaError('PAYMENT_REQUIRED', `Picsha requires payment: ${message}`);
            if (res.status === 429 || res.status >= 500) {
                throw new RetryableError(`HTTP ${res.status}: ${message}`, parseRetryAfter(res.headers.get('retry-after')));
            }
            throw new ApiError(res.status, `HTTP ${res.status}: ${message}`);
        }, opts.signal);
    }

    me(signal?: AbortSignal) {
        return this.request<Me>('GET', '/me', { signal });
    }

    /** The libraries a signed-in user can write to (not for API keys). */
    async libraries(signal?: AbortSignal): Promise<Library[]> {
        const res = await this.request<{ libraries: Library[] }>('GET', '/me/libraries', { signal, noOrg: true });
        return res.libraries;
    }

    async hashLookup(hashes: string[], signal?: AbortSignal): Promise<HashMatch[]> {
        const out: HashMatch[] = [];
        for (let i = 0; i < hashes.length; i += 500) {
            const res = await this.request<{ matches: HashMatch[] }>('POST', '/assets/hash-lookup', { body: { hashes: hashes.slice(i, i + 500) }, signal });
            out.push(...res.matches);
        }
        return out;
    }

    async listCollections(signal?: AbortSignal): Promise<CollectionSummary[]> {
        const out: CollectionSummary[] = [];
        for (let page = 1; ; page++) {
            const res = await this.request<{ results: CollectionSummary[]; pagination: { total: number } }>('GET', '/dam/groups', {
                query: { kind: 'all', limit: 200, page }, signal,
            });
            out.push(...res.results);
            if (res.results.length === 0 || out.length >= res.pagination.total) return out;
        }
    }

    async ensureCollections(names: string[], signal?: AbortSignal): Promise<EnsuredCollection[]> {
        const out: EnsuredCollection[] = [];
        for (let i = 0; i < names.length; i += 200) {
            const res = await this.request<{ collections: EnsuredCollection[] }>('POST', '/dam/groups/ensure', { body: { names: names.slice(i, i + 200) }, signal });
            out.push(...res.collections);
        }
        return out;
    }

    async presign(filename: string, contentType: string, signal?: AbortSignal): Promise<{ url: string; s3Key: string; contentType: string }> {
        const res = await this.request<{ url: string; headers?: Record<string, string> }>('GET', '/assets/presigned', { query: { filename, contentType }, signal });
        return { url: res.url, s3Key: s3KeyFromPresignedUrl(res.url), contentType: res.headers?.['Content-Type'] ?? contentType };
    }

    async register(body: RegisterBody, signal?: AbortSignal): Promise<RegisterResult> {
        // Registration is idempotent for one s3Key, so retrying it is safe.
        const res = await this.request<{ id: string; message?: string; status?: string }>('POST', '/assets', { body, signal });
        return { id: res.id, status: 0, message: res.message ?? '' };
    }

    deleteAsset(id: string, force: boolean, signal?: AbortSignal) {
        return this.request<unknown>('DELETE', `/assets/${encodeURIComponent(id)}`, { query: { force: force ? 'true' : undefined }, signal });
    }

    /** Assets carrying metadata[key] = value in one status; `pagination.total` of a one-row page. */
    /**
     * Assets this tool uploaded that still exist, by `metadata.content_sha256`:
     * not trashed, failed, rejected or infected. Unlike the hash lookup this
     * finds an asset Picsha is still processing (or scanning), whose file
     * hash is not recorded yet. Returns hash → asset id.
     */
    async liveAssetsByContentHash(hashes: string[], signal?: AbortSignal): Promise<Map<string, string>> {
        const out = new Map<string, string>();
        // 50 hashes keep the query string near 4 KB
        for (let i = 0; i < hashes.length; i += 50) {
            const batch = hashes.slice(i, i + 50);
            for (let page = 1; ; page++) {
                const res = await this.request<{ data: Array<{ id: string; status?: string; scanStatus?: string; metadata?: Record<string, unknown> }>; pagination?: { total: number } }>('GET', '/assets', {
                    query: { metadata: JSON.stringify({ content_sha256: batch }), includeUnavailable: 'true', limit: 100, page }, signal,
                });
                const rows = res.data ?? [];
                for (const row of rows) {
                    const hash = typeof row.metadata?.content_sha256 === 'string' ? row.metadata.content_sha256.toLowerCase() : '';
                    if (!hash || out.has(hash)) continue;
                    if (['trashed', 'failed', 'rejected'].includes(row.status ?? '') || row.scanStatus === 'infected') continue;
                    out.set(hash, row.id);
                }
                if (rows.length < 100 || page * 100 >= Number(res.pagination?.total ?? 0)) break;
            }
        }
        return out;
    }

    async countAssets(status: string, metadata: Record<string, string>, signal?: AbortSignal): Promise<number> {
        const res = await this.request<{ pagination: { total: number } }>('GET', '/assets', {
            query: { status, metadata: JSON.stringify(metadata), limit: 1 }, signal,
        });
        return Number(res.pagination?.total ?? 0);
    }

    createMultipart(filename: string, contentType: string, size: number, signal?: AbortSignal) {
        return this.request<{ key: string; uploadId: string }>('POST', '/upload/multipart', { body: { filename, contentType, size }, signal });
    }

    signPart(key: string, uploadId: string, partNumber: number, signal?: AbortSignal) {
        return this.request<{ url: string }>('GET', '/upload/multipart/sign', { query: { key, uploadId, partNumber }, signal });
    }

    async listParts(key: string, uploadId: string, signal?: AbortSignal): Promise<Array<{ PartNumber: number; Size: number; ETag: string }> | null> {
        try {
            return (await this.request<{ parts: Array<{ PartNumber: number; Size: number; ETag: string }> }>('GET', '/upload/multipart/parts', { query: { key, uploadId }, signal })).parts;
        } catch (err) {
            if (err instanceof ApiError && err.status === 404) return null; // the upload expired or was aborted
            throw err;
        }
    }

    completeMultipart(key: string, uploadId: string, parts: Array<{ PartNumber: number; ETag: string }>, signal?: AbortSignal) {
        return this.request<{ key: string }>('POST', '/upload/multipart/complete', { body: { key, uploadId, parts }, signal });
    }

    /**
     * PUTs bytes `start`..`end` (inclusive) of a file to a presigned URL as a
     * stream, with an exact Content-Length (S3 refuses chunked uploads).
     * Returns the response's ETag. Never sends the API key.
     */
    putFile(url: string, file: string, opts: { contentType?: string; start?: number; end?: number; size: number; signal?: AbortSignal; onBytes?: (n: number) => void }): Promise<string | null> {
        return this.withRetry('upload', () => new Promise<string | null>((resolve, reject) => {
            const target = new URL(url);
            const lib = target.protocol === 'http:' ? http : https;
            const length = opts.end !== undefined ? opts.end - (opts.start ?? 0) + 1 : opts.size;
            const req = lib.request(target, {
                method: 'PUT',
                headers: {
                    'Content-Length': String(length),
                    ...(opts.contentType ? { 'Content-Type': opts.contentType } : {}),
                },
                signal: opts.signal,
            }, (res) => {
                const chunks: Buffer[] = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => {
                    const status = res.statusCode ?? 0;
                    const body = Buffer.concat(chunks).toString('utf8').slice(0, 300);
                    if (status >= 200 && status < 300) return resolve((res.headers.etag as string | undefined) ?? null);
                    if (status === 429 || status >= 500) return reject(new RetryableError(`storage HTTP ${status}`, parseRetryAfter(res.headers['retry-after'] as string)));
                    reject(new ApiError(status, `storage HTTP ${status}: ${body}`));
                });
                res.on('error', e => reject(new RetryableError(`storage response: ${e.message}`)));
            });
            req.setTimeout(120_000, () => req.destroy(new Error('no progress for 120 s')));
            req.on('error', (e) => {
                if (opts.signal?.aborted) return reject(opts.signal.reason);
                reject(new RetryableError(`storage network error: ${e.message}`));
            });
            const stream = fs.createReadStream(file, { start: opts.start, end: opts.end });
            stream.on('data', (c) => opts.onBytes?.(c.length));
            stream.on('error', (e) => req.destroy(e));
            stream.pipe(req);
        }), opts.signal);
    }
}
