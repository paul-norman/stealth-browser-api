/**
 * Environment configuration, read once at startup, plus logging and credential redaction.
 */
import { format } from 'node:util';

/** One named set of HTTP (Basic / Digest) credentials, from CREDENTIALS. */
export interface Credentials {
    /** The one origin they are sent to, e.g. https://intranet.example. */
    origin:   string;
    username: string;
    password: string;
}

/**
 * Read an integer environment variable.
 *
 * @param {string} name     The environment variable name
 * @param {number} fallback The value to use if it is unset or not a number
 *
 * @return {number}
 */
const int = (name: string, fallback: number): number => {
    const value = parseInt(process.env[name] ?? '');

    return Number.isNaN(value) ? fallback : value;
};

/**
 * Read a JSON object from an environment variable, keyed by names that are safe to use in profile directory names
 * (letters, digits, `_` and `-`).
 *
 * @template T
 *
 * @param {string}   name                   The environment variable name
 * @param {string[]} [reserved=['default']] Names that may not be used, because their profile directory is taken
 *
 * @return {Record<string, T>}
 *
 * @throws {Error} If the value is not a JSON object, or a key is not a safe name
 */
function namedJson<T>(name: string, reserved: string[] = ['default']): Record<string, T> {
    const value = JSON.parse(process.env[name] || '{}') as Record<string, T>;

    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error(`${name} must be a JSON object`);
    }

    for (const key of Object.keys(value)) {
        if (!/^[\w-]+$/.test(key) || reserved.includes(key)) {
            const not = reserved.map((r) => `"${r}"`).join(' or ');

            throw new Error(`${name}: "${key}" is not a valid name (use letters, digits, _ and -; not ${not})`);
        }
    }

    return value;
}

/**
 * Read and validate CREDENTIALS. Each set must name the one origin its credentials are for, so they are never offered
 * to any other site that asks.
 *
 * @return {Record<string, Credentials>}
 *
 * @throws {Error} If a set is missing its origin, username or password
 */
function readCredentials(): Record<string, Credentials> {
    const sets                             = namedJson<Partial<Credentials>>('CREDENTIALS');
    const out: Record<string, Credentials> = {};

    for (const [name, set] of Object.entries(sets)) {
        let origin: string;

        try {
            origin = new URL(String(set.origin)).origin;
        } catch {
            throw new Error(`CREDENTIALS.${name}: "origin" must be a URL such as https://intranet.example`);
        }

        if (!set.username || set.password === undefined) {
            throw new Error(`CREDENTIALS.${name}: "username" and "password" are required`);
        }

        out[name] = { origin, username: String(set.username), password: String(set.password) };
    }

    return out;
}

/**
 * Read a yes / no environment variable: `1`, `true`, `yes` and `on` (any case) are yes.
 *
 * @param {string} name The environment variable name
 *
 * @return {boolean}
 */
const flag = (name: string): boolean => /^(1|true|yes|on)$/i.test(process.env[name] ?? '');

/**
 * Read a comma-separated list of whole numbers from an environment variable.
 *
 * @param {string}   name     The environment variable name
 * @param {number[]} fallback The list to use if it is unset
 *
 * @return {number[]}
 */
const ints = (name: string, fallback: number[]): number[] => {
    const value = process.env[name];

    return value === undefined
        ? fallback
        : value.split(',').map((n) => parseInt(n.trim())).filter((n) => !Number.isNaN(n));
};

const [screenWidth, screenHeight] = (process.env.SCREEN ?? '1920x1080x24').split('x').map(Number);

/** The configuration, from the environment. */
export const config = {
    host:              process.env.HOST ?? '0.0.0.0',
    port:              int('PORT', 3000),
    apiToken:          process.env.API_TOKEN ?? '',
    // The admin page (/admin): on when API_TOKEN is set (it signs in with the token), or with API_ADMIN=1 (without a
    // token, anyone who can reach the port can use it)
    adminEnabled:      Boolean(process.env.API_TOKEN) || flag('API_ADMIN'),
    profileDir:        process.env.PROFILE_DIR ?? '/data/profile',
    maxPages:          int('MAX_PAGES', 4),
    challengeWait:     int('CHALLENGE_WAIT', 20000),
    consentWait:       int('CONSENT_WAIT', 4000),
    defaultTimeout:    int('DEFAULT_TIMEOUT', 30000),
    cacheTtl:          int('CACHE_TTL', 600),            // Seconds; 0 disables
    cacheMaxMb:        int('CACHE_MAX_MB', 100),
    restartHours:      int('RESTART_HOURS', 24),         // 0 disables
    restartPages:      int('RESTART_PAGES', 1000),       // 0 disables
    maxPdfMb:          int('MAX_PDF_MB', 50),
    // Browser sessions (tabs held open across requests, see session.ts); each takes one of the MAX_PAGES slots
    maxSessions:       int('MAX_SESSIONS', 2),
    sessionIdle:       int('SESSION_IDLE', 300),         // Seconds without an action before a session is closed
    sessionMax:        int('SESSION_MAX', 1800),         // Seconds a session may stay open in all
    // YouTube PO token minters (tabs) open at once; see youtube.ts
    youtubeMaxMinters: Math.max(1, int('YOUTUBE_MAX_MINTERS', 2)),
    // Integrity token lengths YouTube rejects: a minter with one is replaced by one more attestation (see youtube.ts)
    youtubeBadIts:     ints('YOUTUBE_BAD_IT_LENGTHS', [92]),
    screenWidth:       screenWidth || 1920,
    screenHeight:      screenHeight || 1080,
    // Default proxy for every request, e.g. http://user:pass@host:8080 or socks5://host:1080
    proxy:             process.env.PROXY ?? '',
    // Named proxies selectable per request with ?proxy=<name>: {"resi":"http://user:pass@host:port"}
    // ("youtube" is reserved: <PROFILE_DIR>-youtube is the YouTube minters' profile, see youtube.ts)
    proxies:           namedJson<string>('PROXIES', ['default', 'youtube']),
    // Named HTTP auth (Basic / Digest) selectable per request with ?auth=<name>:
    // {"intranet":{"origin":"https://intranet.example","username":"me","password":"secret"}}
    credentials:       readCredentials(),
};

// ---------------------------------------------------------------------------------------------
// Redaction: passwords in URLs (https://user:pass@host/) never reach logs or responses
// ---------------------------------------------------------------------------------------------

/**
 * Replace the password in every URL in a piece of text with `***`, keeping the username.
 *
 * @param {string} text The text, e.g. a log line or an error message
 *
 * @return {string}
 */
export function redact(text: string): string {
    return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s/?#@:]*):[^\s/?#@]*@/gi, '$1:***@');
}

/**
 * Remove the username and password from a URL entirely (e.g. to resolve a page's links against it).
 *
 * @param {string} url The URL
 *
 * @return {string} The URL without credentials, or the input unchanged if it is not a URL
 */
export function stripCredentials(url: string): string {
    try {
        const parsed = new URL(url);

        parsed.username = '';
        parsed.password = '';

        return parsed.href;
    } catch {
        return url;
    }
}

/** How many log lines are kept in memory, for the admin page. */
const LOG_KEEP = 500;

const recent: string[] = [];

/**
 * Log a line to stdout, prefixed with an ISO timestamp, and keep it for the admin page. Passwords in URLs are redacted.
 *
 * @param {...unknown} args The values to log
 *
 * @return {void}
 */
export const log = (...args: unknown[]): void => {
    const clean = args.map((arg) => (
        typeof arg === 'string' ? redact(arg) : arg instanceof Error ? redact(arg.stack ?? arg.message) : arg
    ));
    const at    = new Date().toISOString();

    console.log(at, ...clean);
    recent.push(redact(`${at} ${format(...clean)}`));

    if (recent.length > LOG_KEEP) {
        recent.splice(0, recent.length - LOG_KEEP);
    }
};

/**
 * The last log lines (up to 500), oldest first.
 *
 * @return {string[]}
 */
export function recentLog(): string[] {
    return [...recent];
}
