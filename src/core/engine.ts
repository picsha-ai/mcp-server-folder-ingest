import fs from 'node:fs';
import path from 'node:path';
import { ApiClient, ApiError } from './api.js';
import { loadSettings, type Settings } from './config.js';
import { resolveCredential } from './signin.js';
import { isPicshaError, PicshaError } from './errors.js';
import { mapPool, sha256File } from './hash.js';
import {
    appendEntries, cancelRequested, clearCancel, effectiveState, isLive, listJobs, loadJob, newJobId,
    readManifest, requestCancel, saveJob, UNFINISHED, type FileEntry, type JobRecord, type JobState,
} from './jobs.js';
import { collectionKey } from './mapping.js';
import { analysisConfig, multipartThreshold, resolveOptions, type IngestOptions, type IngestOptionsInput } from './options.js';
import { checkFolder } from './paths.js';
import {
    hashFiles, importHistory, libraryLabel, libraryRef, mapFiles, markDuplicates, previewCollections,
    sourceRootOf, summarizePlan, type PlanFile, type PlanSummary,
} from './plan.js';
import { walkFolder } from './walk.js';

export const VERSION = '0.1.2';

export interface EngineContext {
    settings?: Settings;
    /** MCP mode: only folders under these roots may be read. Undefined for the CLI. */
    allowedRoots?: string[];
    requireAbsolute?: boolean;
    userAgent?: string;
}

function apiFor(ctx: EngineContext): ApiClient {
    const settings = ctx.settings ?? loadSettings();
    return new ApiClient({ apiUrl: settings.apiUrl, credential: resolveCredential(settings), userAgent: ctx.userAgent ?? `picsha-ai-mcp-ingest-folder/${VERSION}` });
}

function checkPath(input: string, ctx: EngineContext): string {
    return checkFolder(input, { allowedRoots: ctx.allowedRoots, requireAbsolute: ctx.requireAbsolute });
}

export async function whoami(ctx: EngineContext = {}) {
    const me = await apiFor(ctx).me();
    return { ...me, library: libraryLabel(libraryRef(me)) };
}

// ---------------------------------------------------------------- scan

export async function scanFolder(input: string, optionsInput: IngestOptionsInput, ctx: EngineContext = {}, opts: {
    hashBudgetMs?: number;
    signal?: AbortSignal;
    onHashProgress?: (done: number, total: number) => void;
} = {}): Promise<PlanSummary> {
    const folder = checkPath(input, ctx);
    const settings = ctx.settings ?? loadSettings();
    const options = resolveOptions(folder, optionsInput, settings.ignoreFolders);
    const api = apiFor({ ...ctx, settings });
    const library = libraryRef(await api.me(opts.signal));

    const walk = await walkFolder(folder, { ...options, signal: opts.signal });
    const files = mapFiles(walk.files, options);
    const hashedAll = await hashFiles(files, { concurrency: options.concurrency, budgetMs: opts.hashBudgetMs, signal: opts.signal, onProgress: opts.onHashProgress });
    await markDuplicates(files, { api, duplicates: options.duplicates, history: importHistory(library.id), signal: opts.signal });
    const usesCollections = files.some(f => f.mapping.collection);
    const collections = usesCollections ? await previewCollections(api, files, opts.signal) : undefined;

    return summarizePlan({ library, folder, options, files, skips: walk.skips, cloudOnly: walk.cloudOnly, hashedAll, collections });
}

// ---------------------------------------------------------------- ingest

interface ActiveRun {
    controller: AbortController;
    done: Promise<JobRecord>;
}
const active = new Map<string, ActiveRun>();

export interface StartedIngest {
    job: JobRecord;
    resumed: boolean;
    summary: PlanSummary;
    /** Settles when the job stops: completed, completed with errors, cancelled or failed. */
    done: Promise<JobRecord>;
}

export interface IngestHooks {
    /** Called after each file finishes (any outcome) and on phase changes. */
    onProgress?: (job: JobRecord, event: { file?: FileEntry }) => void;
}

/**
 * Starts an import, or resumes the unfinished one for this folder and library,
 * and returns once the folder is walked. Hashing, duplicate checks, collections
 * and uploads run in the background; `done` settles when they stop.
 */
export async function startIngest(input: string, optionsInput: IngestOptionsInput, ctx: EngineContext = {}, hooks: IngestHooks = {}): Promise<StartedIngest> {
    const folder = checkPath(input, ctx);
    const settings = ctx.settings ?? loadSettings();
    const api = apiFor({ ...ctx, settings });
    const library = libraryRef(await api.me());

    const unfinished = listJobs().find(j => j.folder === folder && j.library.id === library.id && UNFINISHED.includes(effectiveState(j)));
    if (unfinished && (isLive(unfinished) || active.has(unfinished.jobId))) {
        throw new PicshaError('JOB_ALREADY_RUNNING', `Job ${unfinished.jobId} is already importing this folder.`);
    }

    let job: JobRecord;
    let options: IngestOptions;
    const resumed = !!unfinished;
    const now = new Date().toISOString();
    if (unfinished) {
        job = unfinished;
        options = { ...job.options, ...(optionsInput.concurrency ? { concurrency: resolveOptions(folder, { concurrency: optionsInput.concurrency }).concurrency } : {}) };
        job.options = options;
        job.library = library; // the name may have changed
        delete job.error;
        delete job.finishedAt;
        clearCancel(job.jobId);
    } else {
        options = resolveOptions(folder, optionsInput, settings.ignoreFolders);
        job = {
            jobId: newJobId(), folder, sourceRoot: sourceRootOf(folder), library, options,
            state: 'planning', phase: 'walking', pid: process.pid, createdAt: now, updatedAt: now, heartbeatAt: now,
        };
    }
    job.state = 'planning';
    job.phase = 'walking';
    job.pid = process.pid;
    job.heartbeatAt = now;
    saveJob(job);

    let walk;
    try {
        walk = await walkFolder(folder, options);
    } catch (err) {
        finishWithError(job, err);
        throw err;
    }
    const files = mapFiles(walk.files, options);
    job.totals = { files: files.length, bytes: files.reduce((n, f) => n + f.size, 0), walkSkipped: walk.skips.length };
    job.state = 'running';
    saveJob(job);

    const summary = summarizePlan({ library, folder, options, files, skips: walk.skips, cloudOnly: walk.cloudOnly, hashedAll: false });
    summary.notes.unshift('Duplicates and collections are checked as the import runs; get_ingest_status reports them.');

    const controller = new AbortController();
    const done = runJob(job, files, api, controller, hooks);
    active.set(job.jobId, { controller, done });
    done.finally(() => active.delete(job.jobId)).catch(() => {});
    return { job, resumed, summary, done };
}

function finishWithError(job: JobRecord, err: unknown) {
    const e = isPicshaError(err) ? err : new PicshaError('API_UNAVAILABLE', (err as Error)?.message ?? String(err));
    job.state = 'failed';
    job.phase = 'finished';
    job.error = e.toJSON();
    job.finishedAt = new Date().toISOString();
    saveJob(job);
}

/** Errors that stop the whole job rather than one file. */
function isFatal(err: unknown): err is PicshaError {
    return isPicshaError(err) && ['AUTH_INVALID', 'AUTH_MISSING', 'PAYMENT_REQUIRED', 'API_UNAVAILABLE'].includes(err.code);
}

async function runJob(job: JobRecord, files: PlanFile[], api: ApiClient, controller: AbortController, hooks: IngestHooks): Promise<JobRecord> {
    const { signal } = controller;
    const options = job.options;
    const manifest = readManifest(job.jobId);
    let fatal: PicshaError | undefined;

    const save = () => { job.heartbeatAt = new Date().toISOString(); saveJob(job); };
    const heartbeat = setInterval(() => {
        if (cancelRequested(job.jobId) && !signal.aborted) controller.abort(new Error('cancelled'));
        try { save(); } catch { /* the next beat retries */ }
    }, 2000);
    heartbeat.unref?.();

    // A manifest entry still describes a file when its path, size and modified time match.
    const fresh = (f: PlanFile): FileEntry | undefined => {
        const e = manifest.get(f.rel);
        return e && e.size === f.size && e.mtimeMs === f.mtimeMs ? e : undefined;
    };
    const isDone = (f: PlanFile) => fresh(f)?.state === 'done';

    const record = async (entries: FileEntry[]) => {
        await appendEntries(job.jobId, entries);
        for (const e of entries) manifest.set(e.path, e);
    };
    const entryFor = (f: PlanFile, patch: Partial<FileEntry>): FileEntry => ({
        ...(fresh(f) ?? {}),
        path: f.rel, size: f.size, mtimeMs: f.mtimeMs, kind: f.kind, contentType: f.contentType, sha256: f.sha256,
        collection: f.mapping.collection, tags: f.mapping.tags, categoryPath: f.mapping.categoryPath,
        state: 'planned',
        ...patch,
    });

    try {
        const bytesDone = [...manifest.values()].filter(e => e.state === 'done').reduce((n, e) => n + e.size, 0);
        job.run = { startedAt: new Date().toISOString(), bytesAtStart: bytesDone };

        // Hash
        job.phase = 'hashing';
        job.hashed = { done: 0, total: files.length };
        save();
        const seed = new Map<string, { size: number; mtimeMs: number; sha256?: string }>();
        for (const e of manifest.values()) seed.set(e.path, e);
        await hashFiles(files, {
            concurrency: options.concurrency, seed, signal,
            onProgress: (done) => { job.hashed = { done, total: files.length }; },
        });

        // Duplicates. A finished file of this job is never re-marked, nor is one
        // whose bytes are stored: its registration may have gone through before
        // the interruption, and the lookup would then find the file itself.
        // Registering the same key again is idempotent.
        job.phase = 'checking_duplicates';
        save();
        hooks.onProgress?.(job, {});
        const stored = (f: PlanFile) => { const e = fresh(f); return e?.state === 'uploaded' && e.sha256 === f.sha256; };
        await markDuplicates(files, {
            api, duplicates: options.duplicates, history: importHistory(job.library.id, job.jobId),
            candidates: f => !isDone(f) && !stored(f), signal,
        });

        const pending = files.filter(f => !isDone(f));
        const changes: FileEntry[] = [];
        for (const f of pending) {
            const prev = fresh(f);
            if (f.action === 'skip') {
                changes.push(entryFor(f, { state: 'skipped', reason: f.reason, duplicateOf: f.duplicateOf, s3Key: undefined, multipart: undefined }));
            } else if (!prev || prev.state === 'skipped' || prev.state === 'failed' || prev.sha256 !== f.sha256) {
                changes.push(entryFor(f, { state: 'planned', reason: undefined, error: undefined, attempts: 0, ...(prev?.sha256 !== f.sha256 ? { s3Key: undefined, multipart: undefined } : {}) }));
            }
        }
        await record(changes);

        // Collections
        const queue = pending.filter(f => f.action === 'upload');
        const names = [...new Map(queue.filter(f => f.mapping.collection).map(f => [collectionKey(f.mapping.collection!), f.mapping.collection!])).values()];
        if (names.length) {
            job.phase = 'collections';
            save();
            const ensured = await api.ensureCollections(names, signal);
            job.collections = { ...(job.collections ?? {}) };
            for (const c of ensured) job.collections[collectionKey(c.requested)] = { id: c.id, name: c.name, created: c.created };
        }

        // Upload
        job.phase = 'uploading';
        save();
        hooks.onProgress?.(job, {});
        const work = async (file: PlanFile, sidecarOf?: string) => {
            if (signal.aborted) return;
            try {
                const entry = await uploadOne(file, job, api, signal, record, entryFor, fresh, sidecarOf);
                hooks.onProgress?.(job, { file: entry });
            } catch (err) {
                if (signal.aborted) return; // cancelled or stopped by another file's fatal error: resumable
                if (isFatal(err)) {
                    fatal = err;
                    controller.abort(err);
                    return;
                }
                const entry = entryFor(file, { state: 'failed', error: (err as Error).message, attempts: (fresh(file)?.attempts ?? 0) + 1 });
                await record([entry]);
                hooks.onProgress?.(job, { file: entry });
            }
        };
        // Files first, then their XMP sidecars, which name the file's asset.
        await mapPool(queue.filter(f => f.kind !== 'sidecar'), options.concurrency, f => work(f), signal);
        const sidecars: Array<[PlanFile, string]> = [];
        for (const f of queue.filter(f => f.kind === 'sidecar')) {
            if (signal.aborted) break;
            const partner = f.sidecarOf ? manifest.get(f.sidecarOf) : undefined;
            if (partner?.state === 'done' && partner.assetId) sidecars.push([f, partner.assetId]);
            else await record([entryFor(f, { state: 'skipped', reason: 'sidecar_file_skipped' })]);
        }
        await mapPool(sidecars, options.concurrency, ([f, assetId]) => work(f, assetId), signal);
    } catch (err) {
        if (!signal.aborted || isFatal(err)) fatal = isFatal(err) ? err : new PicshaError('API_UNAVAILABLE', (err as Error)?.message ?? String(err));
    } finally {
        clearInterval(heartbeat);
    }

    const failed = [...manifest.values()].some(e => e.state === 'failed');
    job.phase = 'finished';
    job.finishedAt = new Date().toISOString();
    if (fatal) {
        job.state = 'failed';
        job.error = fatal.toJSON();
    } else if (signal.aborted) {
        job.state = 'cancelled';
    } else {
        job.state = failed ? 'completed_with_errors' : 'completed';
    }
    clearCancel(job.jobId);
    save();
    hooks.onProgress?.(job, {});
    return job;
}

async function statUnchanged(file: PlanFile): Promise<boolean> {
    try {
        const st = await fs.promises.stat(file.abs);
        return st.size === file.size && Math.trunc(st.mtimeMs) === file.mtimeMs;
    } catch {
        return false;
    }
}

async function uploadOne(
    file: PlanFile,
    job: JobRecord,
    api: ApiClient,
    signal: AbortSignal,
    record: (entries: FileEntry[]) => Promise<void>,
    entryFor: (f: PlanFile, patch: Partial<FileEntry>) => FileEntry,
    fresh: (f: PlanFile) => FileEntry | undefined,
    /** For an XMP sidecar: the asset of the file it describes. */
    sidecarOf?: string,
): Promise<FileEntry> {
    const options = job.options;
    const filename = path.posix.basename(file.rel);
    let attempts = (fresh(file)?.attempts ?? 0);

    // A file that changed since it was hashed is hashed again; one that changes
    // while uploading is uploaded again, once.
    for (let pass = 0; pass < 2; pass++) {
        attempts++;
        if (!(await statUnchanged(file))) {
            let st: fs.Stats;
            try { st = await fs.promises.stat(file.abs); } catch { throw new Error('The file disappeared before it was uploaded.'); }
            file.size = st.size;
            file.mtimeMs = Math.trunc(st.mtimeMs);
            file.sha256 = await sha256File(file.abs);
            await record([entryFor(file, { state: 'planned', s3Key: undefined, multipart: undefined, attempts })]);
        }

        let prev = fresh(file);
        let s3Key = prev?.state === 'uploaded' ? prev.s3Key : undefined;
        if (!s3Key) {
            s3Key = file.size > multipartThreshold()
                ? await uploadMultipart(file, filename, api, signal, record, entryFor, fresh, attempts)
                : await uploadSingle(file, filename, api, signal, record, entryFor, attempts);
        }

        if (!(await statUnchanged(file))) {
            await record([entryFor(file, { state: 'planned', s3Key: undefined, multipart: undefined, attempts, error: 'changed during upload' })]);
            continue;
        }

        const collection = file.mapping.collection ? job.collections?.[collectionKey(file.mapping.collection)] : undefined;
        const result = await api.register({
            s3Key,
            originalName: filename,
            tags: file.mapping.tags,
            metadata: {
                source_path: file.mapping.sourcePath,
                source_root: job.sourceRoot,
                category_path: file.mapping.categoryPath,
                content_sha256: file.sha256,
                ingest_job: job.jobId,
                ...(collection ? { albumId: collection.id } : {}),
                ...(sidecarOf ? { sidecar_of: sidecarOf } : {}),
            },
            // A sidecar is read for its metadata; there is nothing to analyse.
            config: analysisConfig(sidecarOf ? 'off' : options.analysis),
        }, signal);

        if (sidecarOf && /deduplicated/i.test(result.message)) {
            // Identical XMP is in the library already. A deduplicated upload
            // skips ingest, so it would never be paired: remove it.
            await api.deleteAsset(result.id, true, signal);
            const entry = entryFor(file, { state: 'skipped', reason: 'sidecar_not_applied', s3Key: undefined, attempts });
            await record([entry]);
            return entry;
        }
        if (/deduplicated/i.test(result.message) && options.duplicates === 'skip') {
            // The library got these bytes after the duplicate check (another import
            // racing this one). The server made a second asset sharing the file:
            // remove it. Its shared file is kept while the original uses it.
            await api.deleteAsset(result.id, true, signal);
            const original = (await api.hashLookup([file.sha256!], signal).catch(() => []))[0]?.assetId;
            const entry = entryFor(file, { state: 'skipped', reason: 'duplicate_in_library', duplicateOf: original, s3Key: undefined, attempts });
            await record([entry]);
            return entry;
        }
        const entry = entryFor(file, { state: 'done', assetId: result.id, s3Key, multipart: undefined, attempts, error: undefined });
        await record([entry]);
        return entry;
    }
    throw new Error('The file kept changing while it was uploaded.');
}

async function uploadSingle(
    file: PlanFile, filename: string, api: ApiClient, signal: AbortSignal,
    record: (entries: FileEntry[]) => Promise<void>, entryFor: (f: PlanFile, patch: Partial<FileEntry>) => FileEntry, attempts: number,
): Promise<string> {
    // The URL lasts an hour, so it is asked for just before the PUT.
    const signed = await api.presign(filename, file.contentType, signal);
    await record([entryFor(file, { state: 'uploading', s3Key: signed.s3Key, attempts })]);
    try {
        await api.putFile(signed.url, file.abs, { contentType: signed.contentType, size: file.size, signal });
    } catch (err) {
        // An expired URL (403) gets one fresh one.
        if (!(err instanceof ApiError && err.status === 403)) throw err;
        const again = await api.presign(filename, file.contentType, signal);
        await record([entryFor(file, { state: 'uploading', s3Key: again.s3Key, attempts })]);
        await api.putFile(again.url, file.abs, { contentType: again.contentType, size: file.size, signal });
        await record([entryFor(file, { state: 'uploaded', s3Key: again.s3Key, attempts })]);
        return again.s3Key;
    }
    await record([entryFor(file, { state: 'uploaded', s3Key: signed.s3Key, attempts })]);
    return signed.s3Key;
}

const MIN_PART = 64 * 1024 ** 2;
const MAX_PARTS = 9_000;

export function partSize(size: number): number {
    return Math.max(MIN_PART, Math.ceil(size / MAX_PARTS));
}

async function uploadMultipart(
    file: PlanFile, filename: string, api: ApiClient, signal: AbortSignal,
    record: (entries: FileEntry[]) => Promise<void>, entryFor: (f: PlanFile, patch: Partial<FileEntry>) => FileEntry,
    fresh: (f: PlanFile) => FileEntry | undefined, attempts: number,
): Promise<string> {
    const chunk = Number(process.env.PICSHA_PART_SIZE) || partSize(file.size);
    let upload = fresh(file)?.multipart;
    const have = new Map<number, string>();
    if (upload) {
        // Resume mid-file: keep the parts already stored at their full size.
        const parts = await api.listParts(upload.key, upload.uploadId, signal);
        if (!parts) upload = undefined;
        else for (const p of parts) {
            const expected = Math.min(chunk, file.size - (p.PartNumber - 1) * chunk);
            if (p.Size === expected) have.set(p.PartNumber, p.ETag);
        }
    }
    if (!upload) {
        upload = await api.createMultipart(filename, file.contentType, file.size, signal);
        await record([entryFor(file, { state: 'uploading', multipart: upload, s3Key: upload.key, attempts })]);
    }

    const count = Math.ceil(file.size / chunk);
    for (let n = 1; n <= count; n++) {
        if (have.has(n)) continue;
        const start = (n - 1) * chunk;
        const end = Math.min(file.size, start + chunk) - 1;
        const { url } = await api.signPart(upload.key, upload.uploadId, n, signal);
        const etag = await api.putFile(url, file.abs, { start, end, size: file.size, signal });
        if (!etag) throw new Error(`Storage returned no ETag for part ${n}.`);
        have.set(n, etag);
    }
    const parts = [...have.entries()].sort((a, b) => a[0] - b[0]).map(([PartNumber, ETag]) => ({ PartNumber, ETag }));
    await api.completeMultipart(upload.key, upload.uploadId, parts, signal);
    await record([entryFor(file, { state: 'uploaded', s3Key: upload.key, multipart: undefined, attempts })]);
    return upload.key;
}

// ---------------------------------------------------------------- status, list, cancel

export interface JobStatus {
    jobId: string;
    folder: string;
    library: string;
    state: JobState;
    phase: JobRecord['phase'];
    startedAt: string;
    finishedAt?: string;
    counts: { planned: number; uploaded: number; processed: number | null; skipped: number; failed: number; remaining: number };
    skippedByReason: Record<string, number>;
    bytes: { total: number; uploaded: number };
    hashed?: { done: number; total: number };
    rateBytesPerSecond: number | null;
    etaSeconds: number | null;
    collections?: { created: number; reused: number };
    failures: Array<{ file: string; error: string }>;
    error?: JobRecord['error'];
}

function pickJob(jobId?: string): JobRecord {
    if (jobId) return loadJob(jobId);
    const latest = listJobs()[0];
    if (!latest) throw new PicshaError('JOB_NOT_FOUND', 'No imports have run on this computer yet.', 'Start one with ingest_folder (or `picsha ingest <path>`).');
    return latest;
}

const PROCESSED_POLL_MS = 15_000;
const processedCache = new Map<string, { completed: number; failed: number; at: number }>();

export async function getStatus(jobId: string | undefined, ctx: EngineContext = {}, opts: { checkProcessed?: boolean } = {}): Promise<JobStatus> {
    const job = pickJob(jobId);
    const manifest = readManifest(job.jobId);
    const entries = [...manifest.values()];
    const count = (s: FileEntry['state']) => entries.filter(e => e.state === s).length;

    const totalFiles = job.totals?.files ?? entries.length;
    const uploaded = count('done');
    const skipped = count('skipped');
    const failed = count('failed');
    const bytesUploaded = entries.filter(e => e.state === 'done').reduce((n, e) => n + e.size, 0);
    const bytesTotal = (job.totals?.bytes ?? 0) - entries.filter(e => e.state === 'skipped').reduce((n, e) => n + e.size, 0);

    const skippedByReason: Record<string, number> = {};
    for (const e of entries) if (e.state === 'skipped' && e.reason) skippedByReason[e.reason] = (skippedByReason[e.reason] ?? 0) + 1;

    const state = effectiveState(job);
    let rate: number | null = null;
    let eta: number | null = null;
    if (job.run) {
        const end = job.finishedAt ? Date.parse(job.finishedAt) : Date.now();
        const seconds = (end - Date.parse(job.run.startedAt)) / 1000;
        const moved = bytesUploaded - job.run.bytesAtStart;
        if (seconds > 1 && moved > 0) {
            rate = Math.round(moved / seconds);
            if (state === 'running') eta = Math.round(Math.max(0, bytesTotal - bytesUploaded) / rate);
        }
    }

    // Processing happens on Picsha's side after upload; counted best effort.
    let processed: number | null = null;
    if (opts.checkProcessed !== false && uploaded > 0) {
        const cached = processedCache.get(job.jobId);
        if (cached && Date.now() - cached.at < PROCESSED_POLL_MS) {
            processed = cached.completed;
        } else {
            try {
                const api = apiFor(ctx);
                const completed = await api.countAssets('completed', { ingest_job: job.jobId });
                processedCache.set(job.jobId, { completed, failed: 0, at: Date.now() });
                processed = completed;
            } catch {
                processed = cached?.completed ?? null;
            }
        }
    }

    const collections = job.collections ? Object.values(job.collections) : undefined;
    return {
        jobId: job.jobId,
        folder: job.folder,
        library: libraryLabel(job.library),
        state,
        phase: job.phase,
        startedAt: job.createdAt,
        finishedAt: job.finishedAt,
        counts: {
            planned: totalFiles - skipped,
            uploaded,
            processed,
            skipped: skipped + (job.totals?.walkSkipped ?? 0),
            failed,
            remaining: Math.max(0, totalFiles - uploaded - skipped - failed),
        },
        skippedByReason,
        bytes: { total: Math.max(0, bytesTotal), uploaded: bytesUploaded },
        hashed: job.phase === 'hashing' ? job.hashed : undefined,
        rateBytesPerSecond: rate,
        etaSeconds: eta,
        collections: collections ? { created: collections.filter(c => c.created).length, reused: collections.filter(c => !c.created).length } : undefined,
        failures: entries.filter(e => e.state === 'failed').slice(0, 20).map(e => ({ file: e.path, error: e.error ?? 'unknown error' })),
        error: job.error,
    };
}

export function listIngestJobs(limit = 20) {
    return listJobs().slice(0, limit).map(job => {
        const entries = [...readManifest(job.jobId).values()];
        const skipped = entries.filter(e => e.state === 'skipped').length;
        return {
            jobId: job.jobId,
            folder: job.folder,
            library: libraryLabel(job.library),
            startedAt: job.createdAt,
            state: effectiveState(job),
            counts: {
                planned: (job.totals?.files ?? entries.length) - skipped,
                uploaded: entries.filter(e => e.state === 'done').length,
                skipped: skipped + (job.totals?.walkSkipped ?? 0),
                failed: entries.filter(e => e.state === 'failed').length,
            },
        };
    });
}

/** Stops a job. Finished uploads stay in the library; running it again resumes. */
export async function cancelIngest(jobId: string, ctx: EngineContext = {}): Promise<JobStatus> {
    const job = loadJob(jobId);
    const run = active.get(jobId);
    if (run) {
        run.controller.abort(new Error('cancelled'));
        await run.done.catch(() => {});
    } else if (isLive(job)) {
        requestCancel(jobId); // the process running it checks every 2 seconds
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline && isLive(loadJob(jobId))) await new Promise(r => setTimeout(r, 250));
    } else if (UNFINISHED.includes(effectiveState(job)) && effectiveState(job) !== 'cancelled') {
        job.state = 'cancelled';
        job.phase = 'finished';
        job.finishedAt = new Date().toISOString();
        saveJob(job);
    }
    return getStatus(jobId, ctx, { checkProcessed: false });
}

/** Waits for every import running in this process to stop (used on shutdown and in tests). */
export async function settleActive(): Promise<void> {
    await Promise.allSettled([...active.values()].map(r => r.done));
}

export function abortAll(): void {
    for (const run of active.values()) run.controller.abort(new Error('shutting down'));
}
