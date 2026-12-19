/** Every error a tool or command reports carries a code, a one-line message and a hint. */
export type ErrorCode =
    | 'PATH_NOT_ALLOWED'
    | 'PATH_NOT_FOUND'
    | 'AUTH_MISSING'
    | 'AUTH_INVALID'
    | 'AUTH_EXPIRED'
    | 'SIGN_IN_UNAVAILABLE'
    | 'SIGN_IN_DENIED'
    | 'SIGN_IN_EXPIRED'
    | 'PAYMENT_REQUIRED'
    | 'JOB_NOT_FOUND'
    | 'JOB_ALREADY_RUNNING'
    | 'API_UNAVAILABLE'
    | 'TOO_MANY_FILES'
    | 'INVALID_OPTIONS';

const HINTS: Record<ErrorCode, string> = {
    PATH_NOT_ALLOWED: 'Add the folder (or one above it) to allowedRoots in ~/.picsha/config.json or PICSHA_ALLOWED_ROOTS. Home, system and dot-folders are always refused.',
    PATH_NOT_FOUND: 'Check the path: it must be an existing folder, given as an absolute path.',
    AUTH_MISSING: 'Sign in: in Claude, ask to sign in to Picsha (the sign_in tool); in a terminal, run `picsha login`. An API key (PICSHA_API_KEY, or `picsha login --key`) works too.',
    AUTH_INVALID: 'Picsha rejected the credentials. Sign in again (sign_in, or `picsha login`), or for an API key create a new one in the Picsha dashboard and run `picsha login --key`.',
    AUTH_EXPIRED: 'Sign in again (in Claude, the sign_in tool; in a terminal, `picsha login`). An interrupted import resumes where it stopped.',
    SIGN_IN_UNAVAILABLE: 'Use an API key instead: `picsha login --key`, or PICSHA_API_KEY.',
    SIGN_IN_DENIED: 'Start sign-in again and approve it in the browser.',
    SIGN_IN_EXPIRED: 'Start sign-in again; the code is valid for a few minutes.',
    PAYMENT_REQUIRED: 'Add a billing method in the Picsha dashboard, then run the import again: it resumes where it stopped.',
    JOB_NOT_FOUND: 'List jobs with list_ingest_jobs (or `picsha jobs`).',
    JOB_ALREADY_RUNNING: 'Wait for it with get_ingest_status, or stop it with cancel_ingest.',
    API_UNAVAILABLE: 'Picsha could not be reached. Check the connection and run the import again: it resumes where it stopped.',
    TOO_MANY_FILES: 'Import a smaller folder, narrow it with include/exclude, or raise maxFiles.',
    INVALID_OPTIONS: 'Check the option values against the tool description.',
};

export class PicshaError extends Error {
    readonly code: ErrorCode;
    readonly hint: string;

    constructor(code: ErrorCode, message: string, hint?: string) {
        super(message);
        this.name = 'PicshaError';
        this.code = code;
        this.hint = hint ?? HINTS[code];
    }

    toJSON() {
        return { code: this.code, message: this.message, hint: this.hint };
    }
}

export function isPicshaError(err: unknown): err is PicshaError {
    return err instanceof PicshaError;
}
