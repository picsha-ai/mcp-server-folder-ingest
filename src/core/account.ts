// Signing in, choosing a library and signing out: shared by `picsha login`
// and the MCP server's sign_in tool.
import { ApiClient } from './api.js';
import { loadSettings, type Settings } from './config.js';
import { PicshaError } from './errors.js';
import {
    chooseLibrary, deleteSession, oauthClientFor, readSession, SessionCredential, sessionFromTokens, writeSession,
    OAuthClient, type DeviceAuthorization, type Library, type StoredSession,
} from './signin.js';

export interface SignedIn {
    library: Library;
    libraries: Library[];
}

export interface PendingSignIn {
    /** Show the user `verificationUriComplete` (or `verificationUri` and `userCode`). */
    device: DeviceAuthorization;
    /** Settles when the user approves (signed in and saved), declines, or the code expires. */
    done: Promise<SignedIn>;
}

interface Ctx { settings?: Settings; userAgent?: string; signal?: AbortSignal }

function apiWith(credential: SessionCredential, ctx: Ctx) {
    const settings = ctx.settings ?? loadSettings();
    return new ApiClient({ apiUrl: settings.apiUrl, credential, userAgent: ctx.userAgent });
}

/**
 * Starts the device sign-in. The library is chosen when it completes: `library`
 * names one (a name or an org id), otherwise the one the hosted Picsha
 * connector uses for this user.
 */
export async function beginSignIn(library: string | undefined, ctx: Ctx = {}): Promise<PendingSignIn> {
    const settings = ctx.settings ?? loadSettings();
    const oauth = oauthClientFor(settings);
    const device = await oauth.startDevice(ctx.signal);
    const done = (async () => {
        const tokens = await oauth.waitForDevice(device, ctx.signal);
        // Ask which libraries the user has before saving anything.
        const credential = new SessionCredential(sessionFromTokens(tokens, oauth, { scope: 'personal', orgId: null, name: null }), oauth);
        const libraries = await apiWith(credential, { ...ctx, settings }).libraries(ctx.signal);
        const chosen = chooseLibrary(libraries, library);
        // The listing may have refreshed the tokens: save the newest.
        writeSession({ ...credential.current, library: chosen });
        return { library: chosen, libraries };
    })();
    done.catch(() => { /* reported to whoever awaits it */ });
    return { device, done };
}

function requireSession(): StoredSession {
    const session = readSession();
    if (!session) throw new PicshaError('AUTH_MISSING', 'Not signed in to Picsha.');
    return session;
}

/** The signed-in user's libraries, with the saved choice. */
export async function signedInLibraries(ctx: Ctx = {}): Promise<SignedIn> {
    const session = requireSession();
    const libraries = await apiWith(new SessionCredential(session, new OAuthClient(session.issuer, session.clientId)), ctx).libraries(ctx.signal);
    const library = libraries.find(l => l.orgId === session.library.orgId) ?? session.library;
    return { library, libraries };
}

/** Switches the saved library. Imports already running keep theirs. */
export async function switchLibrary(wanted: string, ctx: Ctx = {}): Promise<SignedIn> {
    const { libraries } = await signedInLibraries(ctx);
    const library = chooseLibrary(libraries, wanted);
    // Read again: a refresh while listing may have rotated the tokens.
    writeSession({ ...requireSession(), library });
    return { library, libraries };
}

/** Revokes the saved sign-in at Picsha (best effort) and deletes it. */
export async function signOut(): Promise<{ wasSignedIn: boolean; revoked: boolean }> {
    const session = readSession();
    if (!session) return { wasSignedIn: false, revoked: false };
    const revoked = session.refreshToken ? await new OAuthClient(session.issuer, session.clientId).revoke(session.refreshToken) : false;
    deleteSession();
    return { wasSignedIn: true, revoked };
}

/** How requests would authenticate now, without calling Picsha. */
export function authMethod(settings: Settings = loadSettings()): { method: 'api_key' | 'oauth' | 'none'; library?: Library; signedInAt?: string } {
    if (settings.apiKey) return { method: 'api_key' };
    const session = readSession();
    return session ? { method: 'oauth', library: session.library, signedInAt: session.signedInAt } : { method: 'none' };
}
