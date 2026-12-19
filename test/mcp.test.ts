import crypto from 'node:crypto';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { abortAll, settleActive } from '../src/core/engine.js';
import { createServer, INSTRUCTIONS } from '../src/mcp.js';
import { TEST_KEY } from './mock-api.js';
import { setupEnv, writeTree, type TestEnv } from './helpers.js';

let env: TestEnv;
let client: Client;

async function connect(roots: string[]) {
    const server = createServer(roots);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    client = new Client({ name: 'test', version: '1' });
    await client.connect(b);
}

async function call(name: string, args: Record<string, unknown> = {}) {
    const res = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
    const text = res.content[0].text;
    expect(text).not.toContain(TEST_KEY);
    return { isError: !!res.isError, body: JSON.parse(text) };
}

beforeEach(async () => { env = await setupEnv('mcp'); });
afterEach(async () => {
    abortAll();
    await settleActive();
    await client?.close();
    await env.cleanup();
});

describe('MCP server', () => {
    it('offers the six tools with the instructions', async () => {
        await connect([env.folder]);
        const { tools } = await client.listTools();
        expect(tools.map(t => t.name).sort()).toEqual(['cancel_ingest', 'get_ingest_status', 'ingest_folder', 'list_ingest_jobs', 'scan_folder', 'sign_in']);
        expect(tools.find(t => t.name === 'scan_folder')!.annotations?.readOnlyHint).toBe(true);
        expect(client.getInstructions()).toBe(INSTRUCTIONS);
    });

    it('scans, imports and reports status through the tools', async () => {
        writeTree(env.folder, { 'animals/cat.jpg': crypto.randomBytes(500), 'animals/cats/tabby.jpg': crypto.randomBytes(600) });
        await connect([env.folder]);

        const scan = await call('scan_folder', { path: env.folder });
        expect(scan.isError).toBe(false);
        expect(scan.body.toUpload.files).toBe(2);
        expect(scan.body.collections.names.create.sort()).toEqual(['animals', 'animals/cats']);

        const started = await call('ingest_folder', { path: env.folder, analysis: 'off' });
        expect(started.body).toMatchObject({ resumed: false, totals: { files: 2 } });
        await settleActive();

        const status = await call('get_ingest_status', { jobId: started.body.jobId });
        expect(status.body).toMatchObject({ state: 'completed', counts: { uploaded: 2, failed: 0 } });
        const jobs = await call('list_ingest_jobs');
        expect(jobs.body.jobs[0].jobId).toBe(started.body.jobId);
        expect(env.api.groups.map(g => g.name).sort()).toEqual(['animals', 'animals/cats']);
    });

    it('refuses a folder outside the allowed roots, and relative paths', async () => {
        writeTree(env.folder, { 'a/x.jpg': 'x' });
        await connect([path.join(env.folder, 'a')]);
        const outside = await call('scan_folder', { path: env.folder });
        expect(outside.isError).toBe(true);
        expect(outside.body.error.code).toBe('PATH_NOT_ALLOWED');
        const relative = await call('scan_folder', { path: 'a' });
        expect(relative.body.error.code).toBe('PATH_NOT_FOUND');
    });

    it('answers AUTH_MISSING without a key, and AUTH_INVALID with a bad one', async () => {
        await connect([env.folder]);
        delete process.env.PICSHA_API_KEY;
        expect((await call('scan_folder', { path: env.folder })).body.error.code).toBe('AUTH_MISSING');
        process.env.PICSHA_API_KEY = 'sk_wrong';
        expect((await call('scan_folder', { path: env.folder })).body.error.code).toBe('AUTH_INVALID');
    });

    it('cancels a running import', async () => {
        const files: Record<string, Buffer> = {};
        for (let i = 0; i < 30; i++) files[`f/${i}.jpg`] = crypto.randomBytes(2000);
        writeTree(env.folder, files);
        env.api.onRegister = () => new Promise(r => setTimeout(r, 0));
        await connect([env.folder]);
        const started = await call('ingest_folder', { path: env.folder, concurrency: 1 });
        const cancelled = await call('cancel_ingest', { jobId: started.body.jobId });
        expect(cancelled.body.state).toBe('cancelled');
        expect(cancelled.body.counts.uploaded).toBeLessThan(30);
    });
});
