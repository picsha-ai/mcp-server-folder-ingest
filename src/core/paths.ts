import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PicshaError } from './errors.js';

/** Folders never read, whatever the allowed roots say. */
const SYSTEM_FOLDERS_POSIX = ['/System', '/Library', '/bin', '/sbin', '/usr', '/etc', '/var', '/private', '/dev', '/proc', '/sys', '/boot', '/opt', '/Applications'];
const SYSTEM_FOLDERS_WIN = ['Windows', 'Program Files', 'Program Files (x86)', 'ProgramData'];

const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';

function same(a: string, b: string): boolean {
    return caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** True when `child` is `parent` or inside it. */
export function isInside(parent: string, child: string): boolean {
    const rel = path.relative(caseInsensitive ? parent.toLowerCase() : parent, caseInsensitive ? child.toLowerCase() : child);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function realOrResolved(p: string): string {
    try {
        return fs.realpathSync.native(p);
    } catch {
        return path.resolve(p);
    }
}

/** Why a folder is refused whatever the allowed roots say, or null. */
export function refusedReason(folder: string): string | null {
    const resolved = path.resolve(folder);
    const { root } = path.parse(resolved);
    if (same(resolved, root)) return 'the filesystem root';
    if (same(resolved, path.resolve(os.homedir()))) return 'the home folder itself';

    const segments = path.relative(root, resolved).split(path.sep).filter(Boolean);
    if (segments.some(s => s.startsWith('.'))) return 'a dot-folder (such as .ssh or .aws)';

    if (process.platform === 'win32') {
        if (segments.length && SYSTEM_FOLDERS_WIN.some(f => same(segments[0], f))) return 'an operating-system folder';
    } else {
        // /Users and /home hold home folders, which are fine to read below the home itself.
        if (SYSTEM_FOLDERS_POSIX.some(f => isInside(f, resolved))) return 'an operating-system folder';
    }
    return null;
}

/**
 * The real, absolute folder to scan. Throws PATH_NOT_FOUND when it does not
 * exist or is not a folder, and PATH_NOT_ALLOWED when it is refused or, with
 * `allowedRoots` given (MCP mode), outside every root. Symlinks are resolved
 * before the check, so a link cannot lead outside a root.
 */
export function checkFolder(input: string, opts: { allowedRoots?: string[]; requireAbsolute?: boolean } = {}): string {
    if (!input || typeof input !== 'string') throw new PicshaError('PATH_NOT_FOUND', 'No folder path was given.');
    const normalized = input.replace(/[\\/]+/g, path.sep);
    if (opts.requireAbsolute && !path.isAbsolute(normalized)) {
        throw new PicshaError('PATH_NOT_FOUND', `The path must be absolute: ${input}`);
    }

    const resolved = path.resolve(normalized);
    let stat: fs.Stats;
    try {
        stat = fs.statSync(resolved);
    } catch {
        throw new PicshaError('PATH_NOT_FOUND', `No folder at ${resolved}`);
    }
    if (!stat.isDirectory()) throw new PicshaError('PATH_NOT_FOUND', `${resolved} is not a folder`);

    const real = realOrResolved(resolved);
    const refused = refusedReason(real) ?? refusedReason(resolved);
    if (refused) {
        throw new PicshaError('PATH_NOT_ALLOWED', `${resolved} is ${refused}, which is never imported.`,
            'Choose the folder of photos or documents to import itself, such as ~/Pictures/Brand.');
    }

    if (opts.allowedRoots) {
        const roots = opts.allowedRoots.map(r => realOrResolved(path.resolve(r)));
        if (roots.length === 0) {
            throw new PicshaError('PATH_NOT_ALLOWED', 'No folders are allowed yet, so every path is refused.',
                'Add a folder to allowedRoots in ~/.picsha/config.json, set PICSHA_ALLOWED_ROOTS, or pick folders in the extension settings.');
        }
        if (!roots.some(root => isInside(root, real))) {
            throw new PicshaError('PATH_NOT_ALLOWED', `${resolved} is outside the allowed folders.`);
        }
    }
    return real;
}
