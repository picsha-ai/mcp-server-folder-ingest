import path from 'node:path';
import type { ApiClient, Me } from './api.js';
import { mapPool, sha256File } from './hash.js';
import { listJobs, readManifest, type LibraryRef } from './jobs.js';
import { collectionKey, ignoreMatcher, mapFile, type Mapping } from './mapping.js';
import type { IngestOptions } from './options.js';
import type { Kind } from './filetypes.js';
import { pairSidecars, settleSidecars } from './sidecars.js';
import type { Skip, SkipReason, WalkedFile } from './walk.js';

export interface PlanFile extends WalkedFile {
    sha256?: string;
    mapping: Mapping;
    action: 'upload' | 'skip';
    reason?: SkipReason;
    duplicateOf?: string;
    /** For an XMP sidecar: the relative path of the file it describes. */
    sidecarOf?: string;
}

export function libraryRef(me: Me): LibraryRef {
    return {
        // A personal library is told apart by its key, or for a signed-in session (no key) by its user.
        id: me.orgId ? `org:${me.orgId}` : me.keyId ? `personal:${me.keyId}` : `personal:user:${me.userId ?? 'unknown'}`,
        name: me.libraryName ?? null,
        scope: me.scope,
        orgId: me.orgId,
        keyName: me.keyName,
    };
}

export function libraryLabel(library: LibraryRef): string {
    if (library.name) return library.name;
    const via = library.keyName ? ` (key "${library.keyName}")` : '';
    return library.orgId ? `organization ${library.orgId}${via}` : `personal library${via}`;
}

/** Maps each walked file by the folder-to-category rules. */
export function mapFiles(files: WalkedFile[], options: IngestOptions): PlanFile[] {
    const isIgnored = ignoreMatcher(options.ignoreFolders);
    const out: PlanFile[] = files.map(f => ({ ...f, mapping: mapFile(f.rel, options.mapping, options.collection, isIgnored), action: 'upload' as const }));
    pairSidecars(out);
    return out;
}

// Hashes computed in this process, by absolute path, so a scan followed by an
// ingest in the MCP server hashes each file once.
const hashCache = new Map<string, { size: number; mtimeMs: number; sha256: string }>();

export interface HashOptions {
    concurrency: number;
    /** Stop starting new hashes after this long; the rest stay unhashed. */
    budgetMs?: number;
    /** Known hashes by relative path, e.g. from the manifest of a resumed job. */
    seed?: Map<string, { size: number; mtimeMs: number; sha256?: string }>;
    signal?: AbortSignal;
    onProgress?: (done: number, total: number) => void;
}

/** Sets sha256 on each file. Returns true when every file was hashed. */
export async function hashFiles(files: PlanFile[], opts: HashOptions): Promise<boolean> {
    const deadline = opts.budgetMs !== undefined ? Date.now() + opts.budgetMs : Infinity;
    let done = 0;
    let complete = true;
    await mapPool(files, opts.concurrency, async (file) => {
        const known = opts.seed?.get(file.rel) ?? hashCache.get(file.abs);
        if (known?.sha256 && known.size === file.size && known.mtimeMs === file.mtimeMs) {
            file.sha256 = known.sha256;
        } else if (Date.now() > deadline) {
            complete = false;
            return;
        } else {
            file.sha256 = await sha256File(file.abs);
            hashCache.set(file.abs, { size: file.size, mtimeMs: file.mtimeMs, sha256: file.sha256 });
        }
        opts.onProgress?.(++done, files.length);
    }, opts.signal);
    if (opts.signal?.aborted) throw opts.signal.reason;
    return complete && files.every(f => f.sha256);
}

/**
 * Assets earlier imports on this machine made in this library, by hash. The
 * hash lookup only finds an asset once Picsha has finished processing it, so
 * this keeps a second run straight after the first from uploading again.
 */
export function importHistory(libraryId: string, exceptJobId?: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const job of listJobs()) {
        if (job.library.id !== libraryId || job.jobId === exceptJobId) continue;
        for (const entry of readManifest(job.jobId).values()) {
            if (entry.state === 'done' && entry.sha256 && entry.assetId && !out.has(entry.sha256)) out.set(entry.sha256, entry.assetId);
        }
    }
    return out;
}

/**
 * Marks duplicates as skipped when `duplicates` is "skip": a second copy within
 * the folder (the first by path uploads), and files the library already holds.
 * Files without a hash are left alone. `candidates` limits which files may be
 * marked (a resumed job's finished files are not candidates). A sidecar is
 * skipped with its file.
 */
export async function markDuplicates(files: PlanFile[], opts: {
    api: ApiClient;
    duplicates: IngestOptions['duplicates'];
    history?: Map<string, string>;
    candidates?: (f: PlanFile) => boolean;
    signal?: AbortSignal;
}): Promise<void> {
    try {
        if (opts.duplicates !== 'upload') await markDuplicateFiles(files.filter(f => f.kind !== 'sidecar'), opts);
    } finally {
        settleSidecars(files);
    }
}

// Sidecars are never duplicates: two photos may well carry identical XMP.
async function markDuplicateFiles(files: PlanFile[], opts: Parameters<typeof markDuplicates>[1]): Promise<void> {
    const isCandidate = opts.candidates ?? (() => true);

    const firstByHash = new Map<string, PlanFile>();
    for (const file of files) {
        if (!file.sha256) continue;
        const first = firstByHash.get(file.sha256);
        if (!first) {
            firstByHash.set(file.sha256, file);
        } else if (isCandidate(file)) {
            file.action = 'skip';
            file.reason = 'duplicate_in_folder';
            file.duplicateOf = first.rel;
        }
    }

    const toCheck = [...firstByHash.entries()].filter(([, f]) => f.action === 'upload' && isCandidate(f)).map(([hash]) => hash);
    const inLibrary = new Map<string, string>();
    if (toCheck.length) {
        for (const match of await opts.api.hashLookup(toCheck, opts.signal)) inLibrary.set(match.hash, match.assetId);
    }
    // This machine's history covers what the lookup cannot see yet: an asset
    // Picsha has not finished processing. It counts only while Picsha still
    // has the asset; one deleted since is uploaded again.
    const remembered = toCheck.filter(h => !inLibrary.has(h) && opts.history?.has(h));
    if (remembered.length) {
        for (const [hash, assetId] of await opts.api.liveAssetsByContentHash(remembered, opts.signal)) inLibrary.set(hash, assetId);
    }
    for (const file of files) {
        if (file.action !== 'upload' || !file.sha256 || !isCandidate(file)) continue;
        const assetId = inLibrary.get(file.sha256);
        if (assetId) {
            file.action = 'skip';
            file.reason = 'duplicate_in_library';
            file.duplicateOf = assetId;
        }
    }
}

export interface CollectionPreview {
    create: string[];
    reuse: Array<{ name: string; existing: string }>;
}

/** Which of the plan's collections exist already. Reads only: nothing is created. */
export async function previewCollections(api: ApiClient, files: PlanFile[], signal?: AbortSignal): Promise<CollectionPreview> {
    const wanted = new Map<string, string>();
    for (const f of files) if (f.action === 'upload' && f.mapping.collection) wanted.set(collectionKey(f.mapping.collection), f.mapping.collection);
    if (wanted.size === 0) return { create: [], reuse: [] };
    const existing = new Map<string, string>();
    for (const c of await api.listCollections(signal)) {
        if (c.kind === 'unregistered') continue;
        const key = collectionKey(c.name);
        if (!existing.has(key)) existing.set(key, c.name);
    }
    const preview: CollectionPreview = { create: [], reuse: [] };
    for (const [key, name] of [...wanted.entries()].sort((a, b) => a[1].localeCompare(b[1]))) {
        const hit = existing.get(key);
        if (hit) preview.reuse.push({ name, existing: hit });
        else preview.create.push(name);
    }
    return preview;
}

export interface PlanSummary {
    library: string;
    folder: string;
    mapping: IngestOptions['mapping'];
    analysis: IngestOptions['analysis'];
    toUpload: { files: number; bytes: number; byKind: Partial<Record<Kind, { files: number; bytes: number }>> };
    skipped: Partial<Record<SkipReason, number>>;
    duplicates: { inFolder: number; inLibrary: number; checked: boolean };
    cloudOnly: number;
    collections?: { create: number; reuse: number; names: { create: string[]; reuse: string[] } };
    tags: string[];
    samples: Array<{ file: string; collection: string | null; tags: string[]; category_path: string }>;
    notes: string[];
}

const LIST_LIMIT = 50;

export function summarizePlan(args: {
    library: LibraryRef;
    folder: string;
    options: IngestOptions;
    files: PlanFile[];
    skips: Skip[];
    cloudOnly: number;
    hashedAll: boolean;
    collections?: CollectionPreview;
}): PlanSummary {
    const { files, skips, options } = args;
    const upload = files.filter(f => f.action === 'upload');
    const byKind: PlanSummary['toUpload']['byKind'] = {};
    for (const f of upload) {
        const k = (byKind[f.kind] ??= { files: 0, bytes: 0 });
        k.files++;
        k.bytes += f.size;
    }
    const skipped: PlanSummary['skipped'] = {};
    for (const s of skips) skipped[s.reason] = (skipped[s.reason] ?? 0) + 1;
    for (const f of files) if (f.action === 'skip' && f.reason) skipped[f.reason] = (skipped[f.reason] ?? 0) + 1;

    const tagCounts = new Map<string, number>();
    for (const f of upload) for (const t of f.mapping.tags) tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);

    // Samples from different folders first, so they show the mapping rather than one folder's files.
    const seen = new Set<string>();
    const spread = [...upload.filter(f => !seen.has(f.mapping.categoryPath) && seen.add(f.mapping.categoryPath)), ...upload];
    const samples = [...new Set(spread)].slice(0, 10).map(f => ({
        file: f.rel, collection: f.mapping.collection, tags: f.mapping.tags, category_path: f.mapping.categoryPath,
    }));

    const notes: string[] = [];
    if (!args.hashedAll) notes.push('Not every file was hashed in the time allowed, so duplicates are counted only for the files that were. The import checks the rest.');
    const sidecars = upload.filter(f => f.kind === 'sidecar').length;
    if (sidecars) notes.push(`${sidecars} XMP sidecar${sidecars === 1 ? '' : 's'} will be uploaded after ${sidecars === 1 ? 'its file' : 'their files'}; Picsha applies their title, description and keywords to the file's asset.`);
    if (options.analysis === 'off') notes.push('AI analysis is off: these assets get no AI tags or descriptions and will not be found by AI search.');
    if (args.cloudOnly && !options.includeCloudOnly) notes.push(`${args.cloudOnly} files are online-only (iCloud, OneDrive or Dropbox) and are skipped; reading them would download them. Set includeCloudOnly to upload them.`);

    return {
        library: libraryLabel(args.library),
        folder: args.folder,
        mapping: options.mapping,
        analysis: options.analysis,
        toUpload: { files: upload.length, bytes: upload.reduce((n, f) => n + f.size, 0), byKind },
        skipped,
        duplicates: {
            inFolder: files.filter(f => f.reason === 'duplicate_in_folder').length,
            inLibrary: files.filter(f => f.reason === 'duplicate_in_library').length,
            checked: options.duplicates === 'skip',
        },
        cloudOnly: args.cloudOnly,
        collections: args.collections ? {
            create: args.collections.create.length,
            reuse: args.collections.reuse.length,
            names: {
                create: args.collections.create.slice(0, LIST_LIMIT),
                reuse: args.collections.reuse.slice(0, LIST_LIMIT).map(r => r.existing),
            },
        } : undefined,
        tags: [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([t]) => t),
        samples,
        notes,
    };
}

export function sourceRootOf(folder: string): string {
    return path.basename(folder).normalize('NFC');
}
