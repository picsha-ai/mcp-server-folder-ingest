import fs from 'node:fs';
import path from 'node:path';
import picomatch from 'picomatch';
import { PicshaError } from './errors.js';
import { fileTypeOf, isJunk, type Kind } from './filetypes.js';
import { normalizeRelativePath } from './mapping.js';

export type SkipReason =
    | 'hidden' | 'symlink' | 'junk' | 'empty' | 'unsupported_type' | 'too_large'
    | 'excluded' | 'not_included' | 'cloud_only' | 'unreadable'
    | 'duplicate_in_folder' | 'duplicate_in_library' | 'changed'
    | 'sidecar_without_file' | 'sidecar_file_skipped' | 'sidecar_not_applied';

export interface WalkedFile {
    /** Path relative to the scanned folder: NFC, forward slashes. */
    rel: string;
    abs: string;
    size: number;
    mtimeMs: number;
    kind: Kind;
    contentType: string;
}

export interface Skip {
    rel: string;
    reason: SkipReason;
    size?: number;
    detail?: string;
}

export interface WalkOptions {
    include?: string[];
    exclude?: string[];
    maxFiles?: number;
    maxFileSize?: number;
    includeCloudOnly?: boolean;
    signal?: AbortSignal;
}

export interface WalkResult {
    files: WalkedFile[];
    skips: Skip[];
    cloudOnly: number;
}

export const DEFAULT_MAX_FILES = 50_000;
/** S3 multipart tops out near 5 TB; files this big are almost always a mistake. */
export const DEFAULT_MAX_FILE_SIZE = 100 * 1024 ** 3;

const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';

/**
 * A file the OS keeps online-only (iCloud, OneDrive, Dropbox): it reports a
 * size but has no blocks on disk, and reading it downloads it. Node exposes no
 * placeholder flag, so on Windows nothing is detected.
 */
function looksCloudOnly(stat: fs.Stats): boolean {
    return process.platform !== 'win32' && stat.size > 0 && stat.blocks === 0;
}

/**
 * Reads the tree under `root` without following symlinks, keeping files the
 * tool uploads and recording every skip with its reason. Sorted by path, so
 * plans and duplicate choices are stable between runs.
 */
export async function walkFolder(root: string, opts: WalkOptions = {}): Promise<WalkResult> {
    const include = opts.include?.length ? picomatch(opts.include, { dot: false, nocase: caseInsensitive }) : null;
    const exclude = opts.exclude?.length ? picomatch(opts.exclude, { dot: false, nocase: caseInsensitive }) : null;
    const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
    const maxFileSize = opts.maxFileSize ?? DEFAULT_MAX_FILE_SIZE;

    const files: WalkedFile[] = [];
    const skips: Skip[] = [];
    let cloudOnly = 0;

    const visit = async (dir: string): Promise<void> => {
        if (opts.signal?.aborted) throw opts.signal.reason;
        let entries: fs.Dirent[];
        try {
            entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch (err) {
            skips.push({ rel: normalizeRelativePath(path.relative(root, dir)), reason: 'unreadable', detail: (err as Error).message });
            return;
        }
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

        for (const entry of entries) {
            const abs = path.join(dir, entry.name);
            const rel = normalizeRelativePath(path.relative(root, abs));

            if (entry.isSymbolicLink()) { skips.push({ rel, reason: 'symlink' }); continue; }
            if (entry.name.startsWith('.') && !entry.name.startsWith('._')) { skips.push({ rel, reason: 'hidden' }); continue; }
            if (entry.isDirectory()) { await visit(abs); continue; }
            if (!entry.isFile()) continue;

            if (isJunk(entry.name)) { skips.push({ rel, reason: 'junk' }); continue; }
            if (exclude?.(rel)) { skips.push({ rel, reason: 'excluded' }); continue; }
            if (include && !include(rel)) { skips.push({ rel, reason: 'not_included' }); continue; }

            const type = fileTypeOf(entry.name);
            if (!type) { skips.push({ rel, reason: 'unsupported_type' }); continue; }

            let stat: fs.Stats;
            try {
                stat = await fs.promises.lstat(abs);
            } catch (err) {
                skips.push({ rel, reason: 'unreadable', detail: (err as Error).message });
                continue;
            }
            if (stat.size === 0) { skips.push({ rel, reason: 'empty', size: 0 }); continue; }
            if (stat.size > maxFileSize) { skips.push({ rel, reason: 'too_large', size: stat.size }); continue; }
            if (looksCloudOnly(stat)) {
                cloudOnly++;
                if (!opts.includeCloudOnly) { skips.push({ rel, reason: 'cloud_only', size: stat.size }); continue; }
            }

            files.push({ rel, abs, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs), kind: type.kind, contentType: type.contentType });
            if (files.length > maxFiles) {
                throw new PicshaError('TOO_MANY_FILES', `The folder holds more than ${maxFiles.toLocaleString('en-US')} files to upload.`);
            }
        }
    };

    await visit(root);
    return { files, skips, cloudOnly };
}
