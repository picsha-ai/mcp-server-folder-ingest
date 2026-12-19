import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PicshaError } from './errors.js';

export const DEFAULT_API_URL = 'https://api.picsha.ai/v1';
/** Picsha's OAuth authorisation server (Clerk), as /.well-known/oauth-protected-resource names it. */
export const DEFAULT_OAUTH_ISSUER = 'https://clerk.picsha.ai';
/**
 * The public OAuth client "Picsha Folder Ingest" registered in Picsha's
 * production Clerk instance. Public clients have no secret, so the id ships
 * in the code.
 */
export const DEFAULT_OAUTH_CLIENT_ID = 'gYvxBJDXtRCSuAaf';

/** ~/.picsha, or PICSHA_HOME (used by tests and for a portable setup). */
export function stateDir(): string {
    return process.env.PICSHA_HOME || path.join(os.homedir(), '.picsha');
}

export interface ConfigFile {
    apiKey?: string;
    apiUrl?: string;
    oauthIssuer?: string;
    oauthClientId?: string;
    allowedRoots?: string[];
    ignoreFolders?: string[];
}

function configPath(): string {
    return path.join(stateDir(), 'config.json');
}

export function readConfigFile(): ConfigFile {
    try {
        const parsed = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

/** Writes the config file readable by its owner only (mode 0600). */
export function writeConfigFile(update: ConfigFile): string {
    const file = configPath();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const next = { ...readConfigFile(), ...update };
    fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    return file;
}

/** A setting's value, or undefined when empty or an install-time placeholder left unexpanded, like "${user_config.api_key}". */
function setting(value: string | undefined): string | undefined {
    const v = value?.trim();
    return v && !/^\$\{[^}]+\}$/.test(v) ? v : undefined;
}

export interface Settings {
    apiKey: string | null;
    apiUrl: string;
    oauthIssuer: string;
    oauthClientId: string;
    allowedRoots: string[];
    ignoreFolders?: string[];
}

function splitRoots(value: string | undefined): string[] {
    if (!value) return [];
    return value.split(path.delimiter).map(s => s.trim()).filter(Boolean);
}

/**
 * Settings from the environment, then the config file. `extraRoots` are
 * folders given on the command line, as the .mcpb folder picker passes them.
 */
export function loadSettings(extraRoots: string[] = []): Settings {
    const file = readConfigFile();
    const apiUrl = (process.env.PICSHA_API_URL || file.apiUrl || DEFAULT_API_URL).replace(/\/+$/, '');
    return {
        apiKey: setting(process.env.PICSHA_API_KEY) || setting(file.apiKey) || null,
        apiUrl,
        oauthIssuer: (process.env.PICSHA_OAUTH_ISSUER || file.oauthIssuer || DEFAULT_OAUTH_ISSUER).replace(/\/+$/, ''),
        oauthClientId: process.env.PICSHA_OAUTH_CLIENT_ID?.trim() || file.oauthClientId?.trim() || DEFAULT_OAUTH_CLIENT_ID,
        allowedRoots: [...splitRoots(setting(process.env.PICSHA_ALLOWED_ROOTS)), ...(file.allowedRoots ?? []), ...extraRoots],
        ignoreFolders: file.ignoreFolders,
    };
}
