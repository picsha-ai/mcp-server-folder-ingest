#!/usr/bin/env node
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { ApiClient } from './core/api.js';
import { authMethod, beginSignIn, signedInLibraries, signOut, switchLibrary } from './core/account.js';
import { loadSettings, readConfigFile, writeConfigFile } from './core/config.js';
import { cancelIngest, getStatus, listIngestJobs, scanFolder, startIngest, VERSION, whoami } from './core/engine.js';
import { isPicshaError } from './core/errors.js';
import type { IngestOptionsInput } from './core/options.js';
import { libraryLabel, libraryRef } from './core/plan.js';
import type { Library } from './core/signin.js';
import { bytes, formatPlan, formatStatus, progressLine } from './format.js';

const USAGE = `picsha ${VERSION}: upload folders from this computer into a Picsha library

  picsha login                 Sign in to Picsha in the browser and choose a library
    --library <name>           Choose the library without asking
    --no-browser               Print the sign-in link without opening it
    --key                      Store an API key instead (from a hidden prompt or stdin)
  picsha logout                Sign out, and forget a stored API key
  picsha library [name]        List your libraries, or switch the one imports go to
  picsha whoami                Show the library imports go to
  picsha scan <path>           Print the import plan; upload nothing
  picsha ingest <path>         Run the import in the foreground with a progress bar
  picsha status [jobId]        Show progress of a job (default: latest)
  picsha jobs                  List recent jobs
  picsha cancel <jobId>        Stop a running job
  picsha mcp [folder...]       Start the stdio MCP server (folders are allowed roots)

Options for scan and ingest:
  --mapping <mode>           collections-and-tags | top-level | tags-only | single-collection | none
  --collection <name>        Collection for root files and single-collection mode
  --include <glob>           Repeatable
  --exclude <glob>           Repeatable
  --duplicates <mode>        skip | upload
  --no-analysis              Turn off AI analysis for this import
  --concurrency <n>          1 to 16, default 4
  --include-cloud-only       Also upload online-only files (downloads them)
  --max-files <n>            Refuse folders with more files than this (default 50000)
  --yes                      Skip the confirmation prompt (ingest only)
  --json                     Machine-readable output
`;

class UsageError extends Error {}

const out = (s: string) => process.stdout.write(s + '\n');
const err = (s: string) => process.stderr.write(s + '\n');

function ingestOptions(values: Record<string, unknown>): IngestOptionsInput {
    const opts: IngestOptionsInput = {};
    if (values.mapping) opts.mapping = values.mapping as IngestOptionsInput['mapping'];
    if (values.collection) opts.collection = values.collection as string;
    if (values.include) opts.include = values.include as string[];
    if (values.exclude) opts.exclude = values.exclude as string[];
    if (values.duplicates) opts.duplicates = values.duplicates as IngestOptionsInput['duplicates'];
    if (values['no-analysis']) opts.analysis = 'off';
    if (values.concurrency) opts.concurrency = Number(values.concurrency);
    if (values['include-cloud-only']) opts.includeCloudOnly = true;
    if (values['max-files']) opts.maxFiles = Number(values['max-files']);
    return opts;
}

async function ask(question: string, hidden = false): Promise<string> {
    const muted = new Writable({ write(_c, _e, cb) { cb(); } });
    const rl = readline.createInterface({ input: process.stdin, output: hidden ? muted : process.stderr, terminal: true });
    if (hidden) process.stderr.write(question);
    const answer = await new Promise<string>(resolve => rl.question(hidden ? '' : question, resolve));
    rl.close();
    if (hidden) process.stderr.write('\n');
    return answer.trim();
}

async function readStdin(): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString('utf8').trim();
}

function openBrowser(url: string) {
    const [cmd, args] = process.platform === 'darwin' ? ['open', [url]]
        : process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]]
        : ['xdg-open', [url]];
    try {
        const child = spawn(cmd, args as string[], { stdio: 'ignore', detached: true });
        child.on('error', () => { /* the link is printed anyway */ });
        child.unref();
    } catch { /* the link is printed anyway */ }
}

const libraryName = (l: Library) => l.name ?? (l.orgId ? `organization ${l.orgId}` : 'Personal library');

async function pickLibrary(libraries: Library[], current: Library): Promise<Library> {
    err('\nWhich library should imports go to?');
    libraries.forEach((l, i) => err(`  ${i + 1}. ${libraryName(l)}${l.connectorDefault ? '  (the Picsha connector uses this one)' : ''}${l.orgId === current.orgId ? '  [default]' : ''}`));
    const answer = await ask(`Choose 1-${libraries.length}, or press Enter for the default: `);
    const n = Number(answer);
    if (!answer) return current;
    if (!Number.isInteger(n) || n < 1 || n > libraries.length) throw new UsageError(`Choose a number from 1 to ${libraries.length}.`);
    return libraries[n - 1];
}

async function signIn(values: Record<string, unknown>, json: boolean): Promise<number> {
    const pending = await beginSignIn(values.library as string | undefined);
    const link = pending.device.verificationUriComplete ?? pending.device.verificationUri;
    err(`To sign in to Picsha, open:\n\n  ${link}\n\nand check that it shows the code ${pending.device.userCode}. Waiting for approval…`);
    if (!values['no-browser'] && process.stderr.isTTY) openBrowser(link);
    let { library, libraries } = await pending.done;

    if (!values.library && !json && process.stdin.isTTY && libraries.length > 1) {
        const picked = await pickLibrary(libraries, library);
        if (picked.orgId !== library.orgId) library = (await switchLibrary(picked.orgId ?? 'personal')).library;
    }

    // A stored key would take priority over the sign-in: remove it.
    const removedKey = !!readConfigFile().apiKey;
    if (removedKey) writeConfigFile({ apiKey: undefined });
    const envKey = !!process.env.PICSHA_API_KEY?.trim();

    if (json) out(JSON.stringify({ signedIn: true, library, libraries, removedStoredKey: removedKey, apiKeyInEnvironment: envKey }));
    else {
        out(`Signed in. Imports go to: ${libraryName(library)}`);
        if (removedKey) out('Removed the API key stored in ~/.picsha/config.json, which would have taken priority.');
        if (envKey) err('Note: PICSHA_API_KEY is set in this environment and takes priority over the sign-in while it is.');
        if (libraries.length > 1) out('Switch libraries later with `picsha library <name>`.');
    }
    return 0;
}

async function login(values: Record<string, unknown>, json: boolean): Promise<number> {
    if (!values.key) return signIn(values, json);
    // Never from an argument: it would land in the shell history.
    const key = process.stdin.isTTY ? await ask('Picsha API key (sk_...): ', true) : await readStdin();
    if (!key.startsWith('sk_')) throw new UsageError('That is not a Picsha API key: keys start with sk_.');
    const settings = loadSettings();
    const me = await new ApiClient({ apiUrl: settings.apiUrl, apiKey: key }).me();
    const file = writeConfigFile({ apiKey: key });
    const library = libraryLabel(libraryRef(me));
    if (json) out(JSON.stringify({ saved: file, library }));
    else out(`Saved to ${file}. This key writes to: ${library}`);
    return 0;
}

async function logout(json: boolean): Promise<number> {
    const { wasSignedIn, revoked } = await signOut();
    const removedKey = !!readConfigFile().apiKey;
    if (removedKey) writeConfigFile({ apiKey: undefined });
    if (json) out(JSON.stringify({ signedOut: wasSignedIn, revoked, removedStoredKey: removedKey }));
    else if (!wasSignedIn && !removedKey) out('Not signed in, and no API key was stored.');
    else {
        if (wasSignedIn) out(revoked ? 'Signed out.' : 'Signed out on this computer (Picsha could not be told; the sign-in expires on its own).');
        if (removedKey) out('Removed the API key stored in ~/.picsha/config.json.');
    }
    if (process.env.PICSHA_API_KEY?.trim()) err('Note: PICSHA_API_KEY is still set in this environment.');
    return 0;
}

async function library(name: string | undefined, json: boolean): Promise<number> {
    if (authMethod().method === 'api_key') throw new UsageError('An API key is in use, and a key belongs to one library. Run `picsha logout` and `picsha login` to sign in instead.');
    const result = name ? await switchLibrary(name) : await signedInLibraries();
    if (json) out(JSON.stringify(result, null, 2));
    else {
        if (name) out(`Imports now go to: ${libraryName(result.library)}\n`);
        for (const l of result.libraries) out(`${l.orgId === result.library.orgId ? '*' : ' '} ${libraryName(l)}${l.connectorDefault ? '  (the Picsha connector uses this one)' : ''}`);
    }
    return 0;
}

async function ingest(folder: string, values: Record<string, unknown>, json: boolean): Promise<number> {
    const options = ingestOptions(values);
    const tty = process.stderr.isTTY && !json;

    const plan = await scanFolder(folder, options, {}, {
        onHashProgress: tty ? (d, t) => process.stderr.write(`\rHashing ${d}/${t} files`) : undefined,
    });
    if (tty) process.stderr.write('\r\x1b[K');
    if (!json) out(formatPlan(plan) + '\n');
    if (plan.toUpload.files === 0) {
        if (json) out(JSON.stringify({ plan, uploaded: 0 }));
        else out('Nothing to upload.');
        return 0;
    }
    if (!values.yes) {
        if (!process.stdin.isTTY) throw new UsageError('Add --yes to import without a confirmation prompt.');
        const answer = await ask(`Upload ${plan.toUpload.files} files (${bytes(plan.toUpload.bytes)}) to ${plan.library}? [y/N] `);
        if (!/^y(es)?$/i.test(answer)) { err('Cancelled. Nothing was uploaded.'); return 1; }
    }

    const started = await startIngest(folder, options);
    if (!json) err(`${started.resumed ? 'Resuming' : 'Started'} job ${started.job.jobId}`);

    let interrupted = false;
    const onSigint = () => {
        if (interrupted) process.exit(130);
        interrupted = true;
        err('\nStopping after the files in flight… (Ctrl-C again to quit now). Run the same command to resume.');
        void cancelIngest(started.job.jobId);
    };
    process.on('SIGINT', onSigint);

    const timer = tty ? setInterval(async () => {
        try { process.stderr.write('\r\x1b[K' + progressLine(await getStatus(started.job.jobId, {}, { checkProcessed: false }))); } catch { /* next tick */ }
    }, 1000) : undefined;
    const job = await started.done;
    if (timer) clearInterval(timer);
    process.off('SIGINT', onSigint);
    if (tty) process.stderr.write('\r\x1b[K');

    const status = await getStatus(job.jobId, {}, { checkProcessed: false });
    if (json) out(JSON.stringify(status, null, 2));
    else out(formatStatus(status));
    if (job.state === 'failed' && job.error && ['AUTH_INVALID', 'AUTH_MISSING', 'AUTH_EXPIRED'].includes(job.error.code)) return 2;
    return job.state === 'completed' ? 0 : 1;
}

async function main(argv: string[]): Promise<number> {
    const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
            mapping: { type: 'string' },
            collection: { type: 'string' },
            include: { type: 'string', multiple: true },
            exclude: { type: 'string', multiple: true },
            duplicates: { type: 'string' },
            'no-analysis': { type: 'boolean' },
            concurrency: { type: 'string' },
            'include-cloud-only': { type: 'boolean' },
            'max-files': { type: 'string' },
            yes: { type: 'boolean', short: 'y' },
            key: { type: 'boolean' },
            library: { type: 'string' },
            'no-browser': { type: 'boolean' },
            json: { type: 'boolean' },
            help: { type: 'boolean', short: 'h' },
            version: { type: 'boolean', short: 'v' },
        },
    });
    const [command, ...args] = positionals;
    const json = !!values.json;

    if (values.version) { out(VERSION); return 0; }
    if (values.help || !command) { out(USAGE); return command ? 0 : 2; }

    switch (command) {
        case 'login':
            return login(values, json);
        case 'logout':
            return logout(json);
        case 'library':
            return library(args[0], json);
        case 'whoami': {
            const me = await whoami();
            const via = me.keyName ? `API key "${me.keyName}"` : authMethod().method === 'oauth' ? 'signed in' : 'API key';
            if (json) out(JSON.stringify({ ...me, auth: authMethod().method }, null, 2));
            else out(`${me.library}\n  scope: ${me.scope}${me.orgId ? ` (${me.orgId})` : ''}\n  auth:  ${via}\n  API:   ${loadSettings().apiUrl}`);
            return 0;
        }
        case 'scan': {
            if (!args[0]) throw new UsageError('Usage: picsha scan <path>');
            const tty = process.stderr.isTTY && !json;
            const plan = await scanFolder(args[0], ingestOptions(values), {}, {
                onHashProgress: tty ? (d, t) => process.stderr.write(`\rHashing ${d}/${t} files`) : undefined,
            });
            if (tty) process.stderr.write('\r\x1b[K');
            out(json ? JSON.stringify(plan, null, 2) : formatPlan(plan));
            return 0;
        }
        case 'ingest':
            if (!args[0]) throw new UsageError('Usage: picsha ingest <path>');
            return ingest(args[0], values, json);
        case 'status': {
            const status = await getStatus(args[0]);
            out(json ? JSON.stringify(status, null, 2) : formatStatus(status));
            return 0;
        }
        case 'jobs': {
            const jobs = listIngestJobs();
            if (json) out(JSON.stringify(jobs, null, 2));
            else if (!jobs.length) out('No imports yet.');
            else for (const j of jobs) out(`${j.jobId}  ${j.state.padEnd(21)} ${String(j.counts.uploaded).padStart(6)}/${j.counts.planned} uploaded  ${j.counts.failed} failed  ${j.folder}`);
            return 0;
        }
        case 'cancel': {
            if (!args[0]) throw new UsageError('Usage: picsha cancel <jobId>');
            const status = await cancelIngest(args[0]);
            out(json ? JSON.stringify(status, null, 2) : formatStatus(status));
            return 0;
        }
        case 'mcp': {
            const { startMcpServer } = await import('./mcp.js');
            await startMcpServer(args);
            return -1; // keeps running
        }
        default:
            throw new UsageError(`Unknown command "${command}".\n\n${USAGE}`);
    }
}

main(process.argv.slice(2)).then(
    (code) => { if (code >= 0) process.exitCode = code; },
    (e) => {
        if (e instanceof UsageError || (e as NodeJS.ErrnoException)?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
            err(e.message);
            process.exitCode = 2;
        } else if (isPicshaError(e)) {
            err(`${e.code}: ${e.message}\n${e.hint}`);
            process.exitCode = ['AUTH_MISSING', 'AUTH_INVALID', 'AUTH_EXPIRED', 'PATH_NOT_ALLOWED', 'PATH_NOT_FOUND', 'INVALID_OPTIONS', 'TOO_MANY_FILES'].includes(e.code) ? 2 : 1;
        } else {
            err(`Error: ${(e as Error)?.message ?? e}`);
            process.exitCode = 1;
        }
    },
);
