import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { authMethod, beginSignIn, signedInLibraries, switchLibrary, type PendingSignIn, type SignedIn } from './core/account.js';
import { loadSettings, stateDir } from './core/config.js';
import { abortAll, cancelIngest, getStatus, listIngestJobs, scanFolder, settleActive, startIngest, VERSION, whoami, type EngineContext } from './core/engine.js';
import { isPicshaError, PicshaError } from './core/errors.js';
import { MAPPING_MODES } from './core/mapping.js';
import type { IngestOptionsInput } from './core/options.js';

export const INSTRUCTIONS = `Picsha Folder Ingest uploads folders from this computer into the user's Picsha library.
- Call scan_folder first and tell the user the plan in one or two sentences:
  which library, how many files, and how folders map to collections and tags.
- Ask before calling ingest_folder when the scan shows more than 100 files,
  or when AI analysis is on and the user has not said to go ahead. Analysis is
  usage-priced.
- ingest_folder returns immediately. Call get_ingest_status at most once every
  30 seconds and report progress in one line.
- Do not upload files one at a time through another Picsha connector when this
  tool can reach the folder.
- To search or edit uploaded assets, use the hosted Picsha connector.
- When a tool answers AUTH_MISSING or AUTH_EXPIRED, call sign_in and show the
  user its link and code. Call sign_in again once they say they approved it.
  The library imports go to defaults to the one the hosted Picsha connector
  uses; sign_in with "library" switches it.`;

/** sign_in waits this long for a pending sign-in to finish before answering "still waiting". */
const SIGN_IN_WAIT_MS = 10_000;

/** Scans stop hashing after this long so the tool call returns; the import checks the rest. */
const SCAN_HASH_BUDGET_MS = 45_000;

const shared = {
    path: z.string().describe('Absolute path of the folder to import. It must be inside a folder the user allowed.'),
    mapping: z.enum(MAPPING_MODES as [string, ...string[]]).optional()
        .describe('How folders become categories. collections-and-tags (default): each file goes to the collection named by its folder path, e.g. "animals/cats", and gets a tag per folder name. top-level: the top-level folder is the collection. tags-only: tags, no collections. single-collection: one collection for everything. none: neither.'),
    collection: z.string().optional().describe('Collection for files directly in the folder, and for single-collection mode. Default: the folder\'s name.'),
    include: z.array(z.string()).optional().describe('Glob patterns of files to include, relative to the folder, e.g. "**/*.jpg"'),
    exclude: z.array(z.string()).optional().describe('Glob patterns of files to leave out, e.g. "Archive/**"'),
    duplicates: z.enum(['skip', 'upload']).optional().describe('skip (default): files the library already holds, and second copies within the folder, are not uploaded. upload: upload them anyway.'),
    includeCloudOnly: z.boolean().optional().describe('Also upload files kept online-only by iCloud, OneDrive or Dropbox. Reading them downloads them. Default false.'),
};

const ingestOnly = {
    analysis: z.enum(['default', 'off']).optional().describe('default: Picsha analyses each asset (AI tags, description, search vectors), which is usage-priced. off: no AI analysis; assets are not found by AI search.'),
    concurrency: z.number().int().min(1).max(16).optional().describe('Files uploaded at once, 1 to 16. Default 4.'),
};

type Args = Record<string, unknown>;

function optionsFrom(args: Args): IngestOptionsInput {
    const keys = ['mapping', 'collection', 'include', 'exclude', 'duplicates', 'includeCloudOnly', 'analysis', 'concurrency'] as const;
    const out: Record<string, unknown> = {};
    for (const k of keys) if (args[k] !== undefined) out[k] = args[k];
    return out as IngestOptionsInput;
}

function ok(value: unknown) {
    return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] };
}

function fail(err: unknown) {
    const e = isPicshaError(err) ? err : new PicshaError('API_UNAVAILABLE', (err as Error)?.message ?? String(err), 'Try again; if it keeps failing, check the connection to Picsha.');
    log(`tool error ${e.code}: ${e.message}`);
    return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ error: e.toJSON() }, null, 2) }] };
}

let logFile: string | undefined;
function log(message: string) {
    const line = `${new Date().toISOString()} ${message}\n`;
    process.stderr.write(line);
    try {
        if (!logFile) {
            const dir = path.join(stateDir(), 'logs');
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            logFile = path.join(dir, 'mcp.log');
        }
        fs.appendFileSync(logFile, line, { mode: 0o600 });
    } catch { /* logging must never break the server */ }
}

export function createServer(extraRoots: string[] = []): McpServer {
    const server = new McpServer({ name: 'picsha-ai-mcp-ingest-folder', title: 'Picsha Folder Ingest', version: VERSION }, { instructions: INSTRUCTIONS });
    // Settings are read per call, so a key saved with `picsha login` works without a restart.
    const ctx = (): EngineContext => {
        const settings = loadSettings(extraRoots);
        return { settings, allowedRoots: settings.allowedRoots, requireAbsolute: true, userAgent: `picsha-ai-mcp-ingest-folder/${VERSION} (mcp)` };
    };

    // One device sign-in at a time, kept between calls while the user approves it.
    type Pending = PendingSignIn & { settled?: { ok: SignedIn } | { error: unknown }; wanted?: string; abort: AbortController };
    let pending: Pending | null = null;

    const libraryView = (r: SignedIn) => ({
        signedIn: true,
        library: r.library.name ?? r.library.orgId ?? 'Personal library',
        libraries: r.libraries.map(l => ({
            name: l.name ?? l.orgId ?? 'Personal library',
            scope: l.scope,
            current: l.orgId === r.library.orgId,
            ...(l.connectorDefault ? { usedByPicshaConnector: true } : {}),
        })),
    });

    const waiting = (p: PendingSignIn) => ({
        signedIn: false,
        status: 'waiting_for_approval',
        signInUrl: p.device.verificationUriComplete ?? p.device.verificationUri,
        code: p.device.userCode,
        expiresInSeconds: Math.max(0, Math.round((p.device.expiresAt - Date.now()) / 1000)),
        instructions: 'Show the user the link and ask them to approve the sign-in in their browser, checking that it shows this code. Call sign_in again once they have.',
    });

    server.registerTool('sign_in', {
        title: 'Sign in to Picsha',
        description: 'Signs this tool in to the user\'s Picsha account, in place of an API key, and reports or switches the library imports go to. When not signed in it returns a link and a code for the user to approve in their browser; call it again after they approve. When signed in it lists the user\'s libraries and which one imports go to (by default the one the hosted Picsha connector uses); pass "library" to switch.',
        inputSchema: {
            library: z.string().optional().describe('Name (or org id) of the library to import into, or "personal". Default: the library the hosted Picsha connector uses.'),
            restart: z.boolean().optional().describe('Sign in again, for example as a different user. Default false.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    }, async (args) => {
        try {
            const c = ctx();
            if (authMethod(c.settings).method === 'api_key') {
                const me = await whoami(c);
                return ok({
                    signedIn: true, method: 'api_key', library: me.library,
                    note: 'An API key is configured, so imports go to the library it belongs to and signing in is not needed. To sign in instead, remove the key from this tool\'s settings.',
                });
            }

            const engine = { settings: c.settings, userAgent: c.userAgent };
            if (pending && !args.restart) {
                if (args.library) pending.wanted = args.library;
                if (!pending.settled) await Promise.race([pending.done.catch(() => undefined), new Promise(r => setTimeout(r, SIGN_IN_WAIT_MS))]);
                if (!pending.settled) return ok(waiting(pending));
                const settled = pending.settled;
                const wanted = pending.wanted;
                pending = null;
                if ('error' in settled) throw settled.error;
                log('signed in');
                return ok(libraryView(wanted ? await switchLibrary(wanted, engine) : settled.ok));
            }

            if (!args.restart && authMethod(c.settings).method === 'oauth') {
                try {
                    return ok(libraryView(args.library ? await switchLibrary(args.library, engine) : await signedInLibraries(engine)));
                } catch (err) {
                    // A sign-in that no longer works: start a new one below.
                    if (!(isPicshaError(err) && ['AUTH_EXPIRED', 'AUTH_INVALID'].includes(err.code))) throw err;
                }
            }

            pending?.abort.abort(new Error('replaced by a new sign-in'));
            pending = null;
            const abort = new AbortController();
            const started = await beginSignIn(args.library, { ...engine, signal: abort.signal });
            const entry: Pending = { ...started, abort };
            started.done.then(r => { entry.settled = { ok: r }; }, e => { entry.settled = { error: e }; });
            pending = entry;
            log('sign-in started');
            return ok(waiting(started));
        } catch (err) {
            return fail(err);
        }
    });

    server.registerTool('scan_folder', {
        title: 'Scan a folder (dry run)',
        description: 'Reads a folder tree and returns the import plan without uploading anything: the library it would write to, files and bytes by type, skipped files by reason, duplicates, collections to create or reuse, tags, and sample file mappings.',
        inputSchema: shared,
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async (args) => {
        try {
            return ok(await scanFolder(args.path, optionsFrom(args), ctx(), { hashBudgetMs: SCAN_HASH_BUDGET_MS }));
        } catch (err) {
            return fail(err);
        }
    });

    server.registerTool('ingest_folder', {
        title: 'Import a folder',
        description: 'Starts importing a folder into the Picsha library as a background job and returns at once with its jobId. Running it again on the same folder resumes the unfinished job without duplicating files. Only adds to the library: nothing is changed or deleted, and the folder is only read.',
        inputSchema: { ...shared, ...ingestOnly },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    }, async (args) => {
        try {
            const started = await startIngest(args.path, optionsFrom(args), ctx());
            log(`${started.resumed ? 'resumed' : 'started'} ${started.job.jobId} for ${started.job.folder}`);
            started.done.then(
                job => log(`${job.jobId} ${job.state}${job.error ? `: ${job.error.message}` : ''}`),
                e => log(`${started.job.jobId} stopped: ${(e as Error)?.message}`),
            );
            return ok({
                jobId: started.job.jobId,
                resumed: started.resumed,
                totals: { files: started.summary.toUpload.files, bytes: started.summary.toUpload.bytes },
                plan: started.summary,
            });
        } catch (err) {
            return fail(err);
        }
    });

    server.registerTool('get_ingest_status', {
        title: 'Import progress',
        description: 'Progress of one import job: state, counts (planned, uploaded, processed by Picsha, skipped, failed), bytes, rate, estimated time left and the first 20 failures. Call at most once every 30 seconds.',
        inputSchema: { jobId: z.string().optional().describe('Default: the latest job.') },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async (args) => {
        try {
            return ok(await getStatus(args.jobId, ctx()));
        } catch (err) {
            return fail(err);
        }
    });

    server.registerTool('list_ingest_jobs', {
        title: 'Recent imports',
        description: 'Lists recent imports on this computer: jobId, folder, start time, state and counts.',
        inputSchema: {},
        annotations: { readOnlyHint: true, openWorldHint: false },
    }, async () => {
        try {
            return ok({ jobs: listIngestJobs() });
        } catch (err) {
            return fail(err);
        }
    });

    server.registerTool('cancel_ingest', {
        title: 'Stop an import',
        description: 'Stops a running import. Files already uploaded stay in the library; calling ingest_folder on the same folder later resumes it.',
        inputSchema: { jobId: z.string().describe('The job to stop.') },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async (args) => {
        try {
            return ok(await cancelIngest(args.jobId, ctx()));
        } catch (err) {
            return fail(err);
        }
    });

    return server;
}

/** Runs the server on stdio. Stdout is the protocol: everything else goes to stderr and the log. */
export async function startMcpServer(extraRoots: string[] = []): Promise<void> {
    console.log = (...a: unknown[]) => process.stderr.write(a.map(String).join(' ') + '\n');
    const roots = extraRoots.filter(Boolean);
    const server = createServer(roots);
    await server.connect(new StdioServerTransport());
    log(`picsha-ai-mcp-ingest-folder ${VERSION} MCP server started; allowed roots: ${loadSettings(roots).allowedRoots.join(', ') || '(none)'}`);

    // When the client goes away the job stops here; ingest_folder resumes it next time.
    let closing = false;
    const shutdown = async () => {
        if (closing) return;
        closing = true;
        abortAll();
        await settleActive();
        process.exit(0);
    };
    process.stdin.on('close', shutdown);
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}
