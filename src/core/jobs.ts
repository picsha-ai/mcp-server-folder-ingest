import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { stateDir } from './config.js';
import { PicshaError } from './errors.js';
import type { SkipReason } from './walk.js';
import type { IngestOptions } from './options.js';

export type JobState = 'planning' | 'running' | 'completed' | 'completed_with_errors' | 'cancelled' | 'failed' | 'interrupted';
export type Phase = 'walking' | 'hashing' | 'checking_duplicates' | 'collections' | 'uploading' | 'finished';
export type FileState = 'planned' | 'uploading' | 'uploaded' | 'done' | 'skipped' | 'failed';

export interface LibraryRef {
    /** Identifies the library for resume: the org id, or the key for a personal library. */
    id: string;
    name: string | null;
    scope: 'org' | 'personal';
    orgId: string | null;
    keyName: string | null;
}

export interface JobRecord {
    jobId: string;
    folder: string;
    sourceRoot: string;
    library: LibraryRef;
    options: IngestOptions;
    state: JobState;
    phase: Phase;
    pid: number;
    createdAt: string;
    updatedAt: string;
    heartbeatAt: string;
    finishedAt?: string;
    /** Collection name key (lowercase) → id, from the ensure call. */
    collections?: Record<string, { id: string; name: string; created: boolean }>;
    /** Bytes uploaded when the current run started, and when, for the rate. */
    run?: { startedAt: string; bytesAtStart: number };
    /** Files to upload after the walk, their bytes, and files the walk skipped. */
    totals?: { files: number; bytes: number; walkSkipped: number };
    hashed?: { done: number; total: number };
    processed?: { completed: number; failed: number; checkedAt: string };
    error?: { code: string; message: string; hint: string };
}

export interface FileEntry {
    path: string;
    size: number;
    mtimeMs: number;
    kind: string;
    contentType: string;
    sha256?: string;
    state: FileState;
    collection?: string | null;
    tags?: string[];
    categoryPath?: string;
    s3Key?: string;
    multipart?: { key: string; uploadId: string };
    assetId?: string;
    reason?: SkipReason;
    duplicateOf?: string;
    attempts?: number;
    error?: string;
    at?: string;
}

export const UNFINISHED: JobState[] = ['planning', 'running', 'interrupted', 'cancelled', 'failed', 'completed_with_errors'];
const HEARTBEAT_STALE_MS = 30_000;

function jobsDir(): string {
    return path.join(stateDir(), 'jobs');
}

function jobDir(jobId: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(jobId)) throw new PicshaError('JOB_NOT_FOUND', `No job has the id ${jobId}.`);
    return path.join(jobsDir(), jobId);
}

export function newJobId(now = new Date()): string {
    const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
    return `job_${stamp}_${crypto.randomBytes(3).toString('hex')}`;
}

export function saveJob(job: JobRecord): void {
    const dir = jobDir(job.jobId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    job.updatedAt = new Date().toISOString();
    const file = path.join(dir, 'job.json');
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(job, null, 2));
    fs.renameSync(tmp, file);
}

export function loadJob(jobId: string): JobRecord {
    try {
        return JSON.parse(fs.readFileSync(path.join(jobDir(jobId), 'job.json'), 'utf8'));
    } catch (err) {
        if (err instanceof PicshaError) throw err;
        throw new PicshaError('JOB_NOT_FOUND', `No job has the id ${jobId}.`);
    }
}

/** All jobs on this machine, newest first. */
export function listJobs(): JobRecord[] {
    let names: string[];
    try {
        names = fs.readdirSync(jobsDir());
    } catch {
        return [];
    }
    const jobs: JobRecord[] = [];
    for (const name of names) {
        try { jobs.push(loadJob(name)); } catch { /* not a job folder */ }
    }
    return jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function pidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/** True when a process is still working on the job. */
export function isLive(job: JobRecord): boolean {
    if (job.state !== 'running' && job.state !== 'planning') return false;
    if (Date.now() - Date.parse(job.heartbeatAt) > HEARTBEAT_STALE_MS) return false;
    return pidAlive(job.pid);
}

/** The state to report: a running job whose process is gone is interrupted. */
export function effectiveState(job: JobRecord): JobState {
    return (job.state === 'running' || job.state === 'planning') && !isLive(job) ? 'interrupted' : job.state;
}

/** Appends state changes to the job's manifest. Each call resolves once the lines are written. */
export async function appendEntries(jobId: string, entries: FileEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const at = new Date().toISOString();
    const text = entries.map(e => JSON.stringify({ ...e, at })).join('\n') + '\n';
    await fs.promises.appendFile(path.join(jobDir(jobId), 'manifest.jsonl'), text, { mode: 0o600 });
}

/** The latest entry for each file. */
export function readManifest(jobId: string): Map<string, FileEntry> {
    const out = new Map<string, FileEntry>();
    let text: string;
    try {
        text = fs.readFileSync(path.join(jobDir(jobId), 'manifest.jsonl'), 'utf8');
    } catch {
        return out;
    }
    for (const line of text.split('\n')) {
        if (!line) continue;
        try {
            const entry = JSON.parse(line) as FileEntry;
            out.set(entry.path, entry);
        } catch { /* a torn last line from a crash */ }
    }
    return out;
}

export function requestCancel(jobId: string): void {
    fs.writeFileSync(path.join(jobDir(jobId), 'cancel'), new Date().toISOString());
}

export function cancelRequested(jobId: string): boolean {
    return fs.existsSync(path.join(jobDir(jobId), 'cancel'));
}

export function clearCancel(jobId: string): void {
    fs.rmSync(path.join(jobDir(jobId), 'cancel'), { force: true });
}
