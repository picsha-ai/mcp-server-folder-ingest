// The packaged server: the single-file build that the plugin and the .mcpb
// ship, started the way Claude Desktop starts the bundle (its own variable
// expansion over packaging/manifest.json) and the way the plugin starts it.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getMcpConfigForManifest } from '@anthropic-ai/mcpb';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs module with no type declarations
import { bundleOptions } from '../scripts/bundle-options.mjs';
import { TEST_CLIENT_ID, TEST_KEY } from './mock-api.js';
import { setupEnv, tempDir, removeTemp, writeTree, type TestEnv } from './helpers.js';

const repo = path.resolve(import.meta.dirname, '..');
let env: TestEnv;
let bundleDir: string;

beforeAll(async () => {
    env = await setupEnv('package');
    bundleDir = tempDir('bundle');
    await build({
        entryPoints: [path.join(repo, 'src/cli.ts')],
        outfile: path.join(bundleDir, 'server/picsha-folder-ingest.cjs'),
        bundle: true, platform: 'node', target: 'node20', format: 'cjs', logLevel: 'warning',
    });
}, 60_000);
afterAll(async () => {
    await env.cleanup();
    removeTemp(bundleDir);
});

async function run(command: string, args: string[], extraEnv: Record<string, string>) {
    const transport = new StdioClientTransport({
        command, args, stderr: 'pipe',
        // Only what the app passes: nothing from the test's own environment but PATH and the test plumbing.
        env: { PATH: process.env.PATH!, PICSHA_HOME: env.home, PICSHA_API_URL: env.api.apiUrl, PICSHA_RETRY_BASE_MS: '1', ...extraEnv },
    });
    const client = new Client({ name: 'package-test', version: '1' });
    await client.connect(transport);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
        const res = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
        expect(res.content[0].text).not.toContain(TEST_KEY);
        return { isError: !!res.isError, body: JSON.parse(res.content[0].text) };
    };
    return { client, call };
}

describe('packaged server', () => {
    it('is the file the plugin ships (run `npm run package` after changing src/)', async () => {
        const committed = fs.readFileSync(path.join(repo, 'plugin/server/picsha-folder-ingest.cjs'), 'utf8');
        const version = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version;
        const fresh = await build({ ...bundleOptions(version), write: false });
        expect(committed === fresh.outputFiles?.[0]?.text, 'plugin/server is out of date: run `npm run package`').toBe(true);
    }, 60_000);

    it('runs from the .mcpb manifest as Claude Desktop expands it', async () => {
        const a = path.join(env.folder, 'a');
        const b = path.join(env.folder, 'b');
        writeTree(env.folder, { 'a/cats/tabby.jpg': crypto.randomBytes(700), 'b/dog.jpg': crypto.randomBytes(800), 'c/nope.jpg': crypto.randomBytes(900) });

        const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'packaging/manifest.json'), 'utf8'));
        manifest.server.mcp_config.args[0] = '${__dirname}/server/picsha-folder-ingest.cjs';
        const config = await getMcpConfigForManifest({
            manifest, extensionPath: bundleDir, systemDirs: {}, pathSeparator: path.sep,
            userConfig: { api_key: TEST_KEY, allowed_folders: [a, b] },
        });
        expect(config!.args).toEqual([path.join(bundleDir, 'server/picsha-folder-ingest.cjs'), 'mcp', a, b]);
        expect(config!.env).toEqual({ PICSHA_API_KEY: TEST_KEY });

        const { client, call } = await run(config!.command, config!.args!, config!.env!);
        try {
            const { tools } = await client.listTools();
            expect(tools.map(t => t.name).sort()).toEqual(manifest.tools.map((t: { name: string }) => t.name).sort());

            expect((await call('scan_folder', { path: path.join(env.folder, 'c') })).body.error.code).toBe('PATH_NOT_ALLOWED');
            const scan = await call('scan_folder', { path: a });
            expect(scan.body).toMatchObject({ library: 'Acme Photo', toUpload: { files: 1 } });

            const started = await call('ingest_folder', { path: a, analysis: 'off' });
            let status;
            for (let i = 0; i < 50; i++) {
                status = (await call('get_ingest_status', { jobId: started.body.jobId })).body;
                if (status.state !== 'running' && status.state !== 'planning') break;
                await new Promise(r => setTimeout(r, 100));
            }
            expect(status).toMatchObject({ state: 'completed', counts: { uploaded: 1, failed: 0 } });
            expect(env.api.liveAssets().map(x => x.metadata.source_path)).toEqual(['cats/tabby.jpg']);
        } finally {
            await client.close();
        }
    }, 60_000);

    it('starts signed out when the bundle\'s optional API key is left empty', async () => {
        const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'packaging/manifest.json'), 'utf8'));
        manifest.server.mcp_config.args[0] = '${__dirname}/server/picsha-folder-ingest.cjs';
        const a = path.join(env.folder, 'a');
        const config = await getMcpConfigForManifest({
            manifest, extensionPath: bundleDir, systemDirs: {}, pathSeparator: path.sep,
            userConfig: { allowed_folders: [a] },
        });
        expect(config!.env).toEqual({ PICSHA_API_KEY: '' });
        const { client, call } = await run(config!.command, config!.args!, config!.env!);
        try {
            expect((await call('scan_folder', { path: a })).body.error.code).toBe('AUTH_MISSING');
            // Even a placeholder that was never expanded is not taken for a key.
            const raw = await run(config!.command, config!.args!, { PICSHA_API_KEY: '${user_config.api_key}' });
            try {
                expect((await raw.call('scan_folder', { path: a })).body.error.code).toBe('AUTH_MISSING');
            } finally {
                await raw.client.close();
            }
        } finally {
            await client.close();
        }
    }, 60_000);

    it('runs as the plugin declares it, with extra folders from the optional setting', async () => {
        const plugin = JSON.parse(fs.readFileSync(path.join(repo, 'plugin/.claude-plugin/plugin.json'), 'utf8'));
        const server = plugin.mcpServers['picsha-folder-ingest'];
        const a = path.join(env.folder, 'a');
        const b = path.join(env.folder, 'b');
        const expand = (s: string) => s
            .replace('${CLAUDE_PLUGIN_ROOT}', bundleDir)
            .replace('${user_config.folder}', a)
            .replace('${user_config.api_key}', TEST_KEY)
            .replace('${user_config.more_folders}', b);
        const args = server.args.map(expand);
        const pluginEnv = Object.fromEntries(Object.entries(server.env as Record<string, string>).map(([k, v]) => [k, expand(v)]));

        const { call, client } = await run(server.command, args, pluginEnv);
        try {
            expect((await call('scan_folder', { path: b })).body.toUpload.files).toBe(1);
            expect((await call('scan_folder', { path: path.join(env.folder, 'c') })).body.error.code).toBe('PATH_NOT_ALLOWED');
        } finally {
            await client.close();
        }
        // With the optional setting left at its default the server still starts.
        const empty = await run(server.command, args, { ...pluginEnv, PICSHA_ALLOWED_ROOTS: '' });
        try {
            expect((await empty.call('scan_folder', { path: b })).body.error.code).toBe('PATH_NOT_ALLOWED');
        } finally {
            await empty.client.close();
        }
    }, 60_000);

    it('signs in from the command line, lists and switches libraries, and signs out', async () => {
        const cli = path.join(bundleDir, 'server/picsha-folder-ingest.cjs');
        const cliEnv = {
            PATH: process.env.PATH!, PICSHA_HOME: env.home, PICSHA_API_URL: env.api.apiUrl, PICSHA_RETRY_BASE_MS: '1',
            PICSHA_OAUTH_ISSUER: env.api.issuer, PICSHA_OAUTH_CLIENT_ID: TEST_CLIENT_ID,
        };
        const run = (args: string[], onStderr?: (text: string) => void) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
            const child = spawn(process.execPath, [cli, ...args], { env: cliEnv, stdio: ['ignore', 'pipe', 'pipe'] });
            let stdout = '', stderr = '';
            child.stdout.on('data', d => { stdout += d; });
            child.stderr.on('data', d => { stderr += d; onStderr?.(stderr); });
            child.on('close', code => resolve({ code: code ?? -1, stdout, stderr }));
        });

        let approved = false;
        const login = await run(['login', '--json', '--no-browser'], (text) => {
            const code = /the code ([0-9A-F]{4}-[0-9A-F]{4})/.exec(text)?.[1];
            if (code && !approved) { approved = true; env.api.approve(code); }
        });
        expect(login.stderr).toContain('/device?code=');
        expect(login.code).toBe(0);
        expect(JSON.parse(login.stdout)).toMatchObject({ signedIn: true, library: { name: 'Acme Photo', orgId: 'org_test' } });
        expect(login.stdout + login.stderr).not.toMatch(/oat_|rt_/);

        const who = await run(['whoami', '--json']);
        expect(JSON.parse(who.stdout)).toMatchObject({ library: 'Acme Photo', auth: 'oauth' });

        const lib = await run(['library', 'Other Co', '--json']);
        expect(JSON.parse(lib.stdout).library).toMatchObject({ orgId: 'org_other' });

        const out = await run(['logout', '--json']);
        expect(JSON.parse(out.stdout)).toEqual({ signedOut: true, revoked: true, removedStoredKey: false });
        const after = await run(['whoami']);
        expect(after.code).toBe(2);
        expect(after.stderr).toContain('AUTH_MISSING');
    }, 60_000);
});
