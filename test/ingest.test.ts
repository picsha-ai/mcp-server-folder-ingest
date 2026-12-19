import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { abortAll, getStatus, scanFolder, settleActive, startIngest } from '../src/core/engine.js';
import { loadJob, readManifest, saveJob } from '../src/core/jobs.js';
import { TEST_KEY } from './mock-api.js';
import { setupEnv, snapshot, specFixture, writeTree, type TestEnv } from './helpers.js';

let env: TestEnv;
beforeEach(async () => { env = await setupEnv('ingest'); });
afterEach(async () => {
    abortAll();
    await settleActive();
    await env.cleanup();
});

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const puts = () => env.api.requests.filter(r => r.method === 'PUT').length;

function allFilesUnder(dir: string): string[] {
    return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => path.join(e.parentPath ?? (e as any).path, e.name));
}

describe('scan_folder', () => {
    it('returns the plan with counts, skips, duplicates and collections, and uploads nothing', async () => {
        specFixture(env.folder);
        env.api.groups.push({ id: 'g-existing', name: 'products', createdAt: 0 });
        const plan = await scanFolder(env.folder, {});

        expect(plan.library).toBe('Acme Photo');
        expect(plan.toUpload.files).toBe(52);
        expect(plan.skipped).toEqual({ junk: 3, hidden: 2, empty: 1, unsupported_type: 1, duplicate_in_folder: 5 });
        expect(plan.duplicates).toEqual({ inFolder: 5, inLibrary: 0, checked: true });
        expect(plan.toUpload.byKind.document).toEqual({ files: 1, bytes: 300 });
        expect(plan.collections!.reuse).toBe(1);
        expect(plan.collections!.names.reuse).toEqual(['products']);
        expect(plan.collections!.names.create).toEqual(expect.arrayContaining(['Products/Jackets/Rain', 'Lifestyle/2026 Spring', 'Brand', 'Trip', 'Café', path.basename(env.folder)]));
        expect(plan.collections!.create).toBe(7);
        expect(plan.samples.length).toBe(10);
        expect(plan.samples.find(s => s.file === 'Products/Jackets/Rain/teal.jpg')).toEqual({
            file: 'Products/Jackets/Rain/teal.jpg', collection: 'Products/Jackets/Rain', tags: ['Products', 'Jackets', 'Rain'], category_path: 'Products/Jackets/Rain',
        });

        expect(puts()).toBe(0);
        expect(env.api.requests.some(r => r.method === 'POST' && /\/assets$|ensure/.test(r.path))).toBe(false);
        expect(env.api.groups).toHaveLength(1);
    });
});

describe('ingest_folder', () => {
    it('imports the fixture: collections by path, tags and the five metadata fields on every asset', async () => {
        specFixture(env.folder);
        env.api.groups.push({ id: 'g-existing', name: 'products', createdAt: 0 });
        const before = snapshot(env.folder);

        const started = await startIngest(env.folder, {});
        expect(started.resumed).toBe(false);
        expect(started.summary.toUpload.files).toBe(57); // before duplicates are checked
        const job = await started.done;

        expect(job.state).toBe('completed');
        const assets = env.api.liveAssets();
        expect(assets).toHaveLength(52);
        expect(new Set(assets.map(a => a.fileHash)).size).toBe(52);

        // One collection per folder path; "Products" reused the existing "products".
        expect(env.api.groups.map(g => g.name).sort()).toEqual(['Brand', 'Café', 'Lifestyle', 'Lifestyle/2026 Spring', 'Products/Jackets/Rain', 'Trip', path.basename(env.folder), 'products'].sort());

        const byPath = new Map(assets.map(a => [a.metadata.source_path, a]));
        const teal = byPath.get('Products/Jackets/Rain/teal.jpg')!;
        expect(teal.tags).toEqual(['Products', 'Jackets', 'Rain']);
        expect(teal.originalName).toBe('teal.jpg');
        expect(teal.metadata).toEqual({
            source_path: 'Products/Jackets/Rain/teal.jpg',
            source_root: path.basename(env.folder),
            category_path: 'Products/Jackets/Rain',
            content_sha256: sha(fs.readFileSync(path.join(env.folder, 'Products/Jackets/Rain/teal.jpg'))),
            ingest_job: job.jobId,
            albumId: env.api.groups.find(g => g.name === 'Products/Jackets/Rain')!.id,
        });
        expect(byPath.get('Products/boot.jpg')!.metadata.albumId).toBe('g-existing');
        expect(byPath.get('logo.png')!.metadata).toMatchObject({ category_path: '', albumId: env.api.groups.find(g => g.name === path.basename(env.folder))!.id });
        expect(byPath.get('logo.png')!.tags).toEqual([]);
        expect(byPath.get('Trip/DCIM/100CANON/IMG_0001.jpg')!.tags).toEqual(['Trip']);
        expect(byPath.get('Café/été.jpg')!.tags).toEqual(['Café']);
        for (const a of assets) {
            expect(Object.keys(a.metadata).sort()).toEqual(['albumId', 'category_path', 'content_sha256', 'ingest_job', 'source_path', 'source_root']);
            expect(a.config).toBeUndefined(); // Picsha's default analysis
        }

        // Storage got the bytes with the content type the API signed.
        const stored = env.api.objects.get(teal.s3Key)!;
        expect(stored.contentType).toBe('image/jpeg');
        expect(sha(stored.body)).toBe(teal.fileHash);

        // No per-file collection calls: one ensure call for the whole job.
        expect(env.api.requests.filter(r => r.path.includes('/dam/groups/ensure'))).toHaveLength(1);
        expect(env.api.requests.filter(r => r.path.includes('/dam/groups/') && !r.path.includes('ensure'))).toHaveLength(0);

        // The source is untouched, and the key is nowhere in the state folder.
        expect(snapshot(env.folder)).toBe(before);
        for (const f of allFilesUnder(env.home)) expect(fs.readFileSync(f, 'utf8')).not.toContain(TEST_KEY);

        const status = await getStatus(job.jobId);
        expect(status).toMatchObject({ state: 'completed', counts: { planned: 52, uploaded: 52, processed: 52, failed: 0, remaining: 0 } });
        expect(status.counts.skipped).toBe(5 + 7); // duplicates plus the walk's skips
        expect(status.collections).toEqual({ created: 7, reused: 1 });
    });

    it('uploads nothing on a second run of an unchanged folder', async () => {
        specFixture(env.folder);
        await (await startIngest(env.folder, {})).done;
        const putsAfterFirst = puts();

        const second = await startIngest(env.folder, {});
        expect(second.resumed).toBe(false);
        const job = await second.done;
        expect(job.state).toBe('completed');
        expect(puts()).toBe(putsAfterFirst);
        expect(env.api.liveAssets()).toHaveLength(52);
        const status = await getStatus(job.jobId, {}, { checkProcessed: false });
        expect(status.skippedByReason).toEqual({ duplicate_in_folder: 5, duplicate_in_library: 52 });
    });

    it('uploads again what was deleted in Picsha since the last import', async () => {
        specFixture(env.folder);
        await (await startIngest(env.folder, {})).done;
        for (const a of env.api.assets) a.status = 'trashed'; // deleted in the DAM
        const putsBefore = puts();

        const job = await (await startIngest(env.folder, {})).done;
        expect(job.state).toBe('completed');
        expect(puts() - putsBefore).toBe(52);
        expect(env.api.liveAssets()).toHaveLength(52);
    });

    it('trusts this machine\'s history while Picsha is still processing, after checking the assets exist', async () => {
        specFixture(env.folder);
        await (await startIngest(env.folder, {})).done;
        env.api.blindHashLookup = true; // file hashes not recorded yet
        // One asset was deleted meanwhile: only that file goes up again.
        const gone = env.api.assets.find(a => a.metadata.source_path === 'Products/boot.jpg')!;
        gone.status = 'trashed';
        const putsBefore = puts();

        const job = await (await startIngest(env.folder, {})).done;
        expect(job.state).toBe('completed');
        expect(puts() - putsBefore).toBe(1);
        expect(env.api.requests.some(r => r.method === 'GET' && r.path.startsWith('/v1/assets?') && r.path.includes('content_sha256'))).toBe(true);
        const status = await getStatus(job.jobId, {}, { checkProcessed: false });
        expect(status.skippedByReason).toEqual({ duplicate_in_folder: 5, duplicate_in_library: 51 });
    });

    it('resumes an interrupted job and ends with exactly one asset per unique file', async () => {
        specFixture(env.folder);
        let registered = 0;
        env.api.onRegister = () => { if (++registered === 12) abortAll(); };
        const first = await startIngest(env.folder, { concurrency: 3 });
        const stopped = await first.done;
        expect(stopped.state).toBe('cancelled');
        env.api.onRegister = undefined;

        // Make it look like the process was killed: still "running", by a process that is gone.
        const record = loadJob(stopped.jobId);
        record.state = 'running';
        record.pid = 2 ** 22 + 12345;
        record.heartbeatAt = new Date(Date.now() - 120_000).toISOString();
        saveJob(record);
        expect((await getStatus(stopped.jobId, {}, { checkProcessed: false })).state).toBe('interrupted');

        const second = await startIngest(env.folder, {});
        expect(second.resumed).toBe(true);
        expect(second.job.jobId).toBe(stopped.jobId);
        const job = await second.done;
        expect(job.state).toBe('completed');

        const assets = env.api.liveAssets();
        expect(assets).toHaveLength(52);
        expect(new Set(assets.map(a => a.metadata.source_path)).size).toBe(52);
        expect([...readManifest(job.jobId).values()].filter(e => e.state === 'done')).toHaveLength(52);
    });

    it('registers a file whose upload finished before the interruption without uploading it again', async () => {
        writeTree(env.folder, { 'a/one.jpg': crypto.randomBytes(500) });
        env.api.fail('POST', /^\/v1\/assets$/, 500, 100); // registration keeps failing…
        const first = await (await startIngest(env.folder, {})).done;
        expect(first.state).toBe('failed');
        expect(first.error?.code).toBe('API_UNAVAILABLE');
        expect([...readManifest(first.jobId).values()][0].state).toBe('uploaded');
        const putsBefore = puts();

        env.api.faults = [];
        const second = await startIngest(env.folder, {});
        expect(second.resumed).toBe(true);
        expect((await second.done).state).toBe('completed');
        expect(puts()).toBe(putsBefore);
        expect(env.api.liveAssets()).toHaveLength(1);
    });

    it('retries rate limits and server errors, then succeeds', async () => {
        writeTree(env.folder, { 'a/one.jpg': crypto.randomBytes(500), 'a/two.jpg': crypto.randomBytes(600) });
        env.api.fail('POST', /^\/v1\/assets$/, 503, 2);
        env.api.fail('GET', /presigned/, 429, 1, { 'retry-after': '0' });
        env.api.fail('PUT', /^\/org_test\//, 500, 1);
        const job = await (await startIngest(env.folder, {})).done;
        expect(job.state).toBe('completed');
        expect(env.api.liveAssets()).toHaveLength(2);
    });

    it('fails one file on a 4xx, finishes the rest, and retries it on the next run', async () => {
        writeTree(env.folder, { 'a/one.jpg': crypto.randomBytes(500), 'a/two.jpg': crypto.randomBytes(600), 'a/three.jpg': crypto.randomBytes(700) });
        env.api.fail('POST', /^\/v1\/assets$/, 400, 1);
        const first = await (await startIngest(env.folder, { concurrency: 1 })).done;
        expect(first.state).toBe('completed_with_errors');
        const status = await getStatus(first.jobId, {}, { checkProcessed: false });
        expect(status.counts).toMatchObject({ uploaded: 2, failed: 1 });
        expect(status.failures[0].error).toContain('400');

        const second = await startIngest(env.folder, {});
        expect(second.resumed).toBe(true);
        expect((await second.done).state).toBe('completed');
        expect(env.api.liveAssets()).toHaveLength(3);
    });

    it('stops the whole job when the key is rejected', async () => {
        writeTree(env.folder, { 'a/one.jpg': crypto.randomBytes(500), 'a/two.jpg': crypto.randomBytes(600) });
        env.api.fail('GET', /presigned/, 401, 100);
        const job = await (await startIngest(env.folder, {})).done;
        expect(job.state).toBe('failed');
        expect(job.error).toMatchObject({ code: 'AUTH_INVALID' });
        expect(env.api.liveAssets()).toHaveLength(0);
    });

    it('stops the whole job when Picsha asks for payment', async () => {
        writeTree(env.folder, { 'a/one.jpg': crypto.randomBytes(500), 'a/two.jpg': crypto.randomBytes(600) });
        env.api.fail('POST', /^\/v1\/assets$/, 402, 100);
        const job = await (await startIngest(env.folder, { concurrency: 1 })).done;
        expect(job.state).toBe('failed');
        expect(job.error).toMatchObject({ code: 'PAYMENT_REQUIRED' });
        expect(env.api.requests.filter(r => r.method === 'POST' && r.path === '/v1/assets')).toHaveLength(1);
    });

    it('removes the extra asset the server makes when a duplicate slips past the lookup', async () => {
        const content = crypto.randomBytes(800);
        writeTree(env.folder, { 'a/original.jpg': content });
        await (await startIngest(env.folder, {})).done;
        expect(env.api.liveAssets()).toHaveLength(1);

        // Another library id (so this machine's history does not apply) and a lookup that misses.
        env.api.me = { ...env.api.me, orgId: 'org_test_2' };
        env.api.blindHashLookup = true;
        writeTree(env.folder, { 'b/copy.jpg': content });
        const job = await (await startIngest(env.folder, { include: ['b/**'] })).done;

        expect(job.state).toBe('completed');
        expect(env.api.liveAssets()).toHaveLength(1);
        expect(env.api.requests.some(r => r.method === 'DELETE' && r.path.includes('force=true'))).toBe(true);
        const entry = [...readManifest(job.jobId).values()].find(e => e.path === 'b/copy.jpg')!;
        expect(entry).toMatchObject({ state: 'skipped', reason: 'duplicate_in_library' });
    });

    it('uploads duplicates when asked to', async () => {
        const content = crypto.randomBytes(800);
        writeTree(env.folder, { 'a/x.jpg': content, 'b/x.jpg': content });
        const job = await (await startIngest(env.folder, { duplicates: 'upload' })).done;
        expect(job.state).toBe('completed');
        expect(env.api.liveAssets()).toHaveLength(2); // the second as the server's shared-file copy
    });

    it('turns AI analysis off when asked', async () => {
        writeTree(env.folder, { 'a/one.jpg': crypto.randomBytes(500) });
        await (await startIngest(env.folder, { analysis: 'off' })).done;
        expect(env.api.liveAssets()[0].config).toEqual({ auto_tag: false, auto_summarize: false, vectorize: false, location_lookup: false });
    });

    it('uploads a large file in parts and resumes it mid-file', async () => {
        process.env.PICSHA_MULTIPART_THRESHOLD = '5000';
        process.env.PICSHA_PART_SIZE = '2048';
        const content = crypto.randomBytes(10_000);
        writeTree(env.folder, { 'video/big.mp4': content });

        // The third part fails for good on the first run.
        env.api.fail('PUT', /^\/s3part\/[^/]+\/3$/, 500, 100);
        const first = await (await startIngest(env.folder, {})).done;
        expect(first.state).toBe('failed');
        const partsBefore = env.api.requests.filter(r => r.method === 'PUT' && /\/s3part\/[^/]+\/[12]$/.test(r.path)).length;
        expect(partsBefore).toBe(2);

        env.api.faults = [];
        const job = await (await startIngest(env.folder, {})).done;
        expect(job.state).toBe('completed');
        // Parts 1 and 2 were kept, not sent again.
        expect(env.api.requests.filter(r => r.method === 'PUT' && /\/s3part\/[^/]+\/[12]$/.test(r.path))).toHaveLength(2);
        const [asset] = env.api.liveAssets();
        expect(asset.originalName).toBe('big.mp4');
        expect(asset.s3Key).toMatch(/^tus-uploads\//);
        expect(env.api.objects.get(asset.s3Key)!.body.equals(content)).toBe(true);
    });

    it('uploads XMP sidecars after their files, naming the file\'s asset', async () => {
        const xmp = (title: string) => `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${title}</dc:title></rdf:Description></rdf:RDF></x:xmpmeta>`;
        const photo = crypto.randomBytes(900);
        writeTree(env.folder, {
            'shoot/IMG_1.CR3': crypto.randomBytes(1000),
            'shoot/IMG_1.jpg': crypto.randomBytes(800),
            'shoot/IMG_1.xmp': xmp('Harbour'),
            'shoot/IMG_2.CR3': crypto.randomBytes(1100),
            'shoot/IMG_2.CR3.xmp': xmp('Second'),
            'shoot/IMG_3.CR3': crypto.randomBytes(1200),
            'shoot/IMG_3.xmp': xmp('same'), // Picsha already holds these bytes, so it deduplicates the sidecar
            'shoot/orphan.xmp': xmp('Nobody'),
            'z-dup/copy.jpg': photo,
            'z-dup/copy.xmp': xmp('Copy'),
            'keep/photo.jpg': photo,
        });
        // Already in the library, from an earlier upload, before this import starts.
        env.api.assets.push({
            id: crypto.randomUUID(), s3Key: 'org_test/user/earlier/other.xmp', originalName: 'other.xmp', tags: [], metadata: {},
            fileHash: crypto.createHash('sha256').update(xmp('same')).digest('hex'), status: 'completed', createdAt: 0, library: 'org_test',
        });
        const job = await (await startIngest(env.folder, {})).done;
        expect(job.state).toBe('completed');

        const assets = env.api.liveAssets().filter(a => a.metadata.source_path);
        const byPath = new Map(assets.map(a => [a.metadata.source_path, a]));
        const raw = byPath.get('shoot/IMG_1.CR3')!;
        const side = byPath.get('shoot/IMG_1.xmp')!;
        expect(side.metadata).toMatchObject({ sidecar_of: raw.id, ingest_job: job.jobId });
        expect(side.metadata.albumId).toBeUndefined();
        expect(side.tags).toEqual([]);
        expect(side.config).toEqual({ auto_tag: false, auto_summarize: false, vectorize: false, location_lookup: false });
        expect(env.api.objects.get(side.s3Key)!.contentType).toBe('application/rdf+xml');
        expect(byPath.get('shoot/IMG_2.CR3.xmp')!.metadata.sidecar_of).toBe(byPath.get('shoot/IMG_2.CR3')!.id);

        // Every sidecar was registered after every file.
        const order = assets.sort((a, b) => a.createdAt - b.createdAt).map(a => a.metadata.source_path as string);
        const firstSidecar = order.findIndex(p => p.endsWith('.xmp'));
        expect(order.slice(firstSidecar).every(p => p.endsWith('.xmp'))).toBe(true);

        const entries = new Map([...readManifest(job.jobId).values()].map(e => [e.path, e]));
        expect(entries.get('shoot/IMG_3.xmp')).toMatchObject({ state: 'skipped', reason: 'sidecar_not_applied' });
        expect(byPath.has('shoot/IMG_3.xmp')).toBe(false);
        expect(entries.get('shoot/orphan.xmp')).toMatchObject({ state: 'skipped', reason: 'sidecar_without_file' });
        expect(entries.get('z-dup/copy.jpg')).toMatchObject({ state: 'skipped', reason: 'duplicate_in_folder' });
        expect(entries.get('z-dup/copy.xmp')).toMatchObject({ state: 'skipped', reason: 'sidecar_file_skipped' });
        expect(assets.filter(a => a.metadata.source_path.endsWith('.xmp'))).toHaveLength(2);
    });

    it('refuses a second run while the first is still going', async () => {
        writeTree(env.folder, { 'a/one.jpg': crypto.randomBytes(500) });
        const first = await startIngest(env.folder, {});
        await expect(startIngest(env.folder, {})).rejects.toMatchObject({ code: 'JOB_ALREADY_RUNNING' });
        await first.done;
    });

    it('refuses a folder with more files than the cap', async () => {
        writeTree(env.folder, { 'a.jpg': 'a', 'b.jpg': 'b', 'c.jpg': 'c' });
        await expect(scanFolder(env.folder, { maxFiles: 2 })).rejects.toMatchObject({ code: 'TOO_MANY_FILES' });
    });
});
