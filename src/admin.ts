/**
 * The admin page, /admin: what the service is doing (browsers, pages, sessions, cache, YouTube minters, the log) and a
 * few actions (restart a browser, close the sessions, clear the cache, test or reset YouTube's browser).
 *
 *   GET  /admin                The page (or its sign-in form)
 *   POST /admin/login          Sign in with the API token (a form); POST /admin/logout signs out
 *   GET  /admin/state          Everything the page shows, as JSON
 *   POST /admin/action         {"action": "restart-browser", "name": "default"}, "close-sessions", "clear-cache",
 *                              "test-attestation", "restart-youtube" or "reset-youtube"
 *   GET  /admin/youtube.png    What the newest YouTube minter's tab shows
 *
 * It is on when API_TOKEN is set, and then signs in with the token, kept as a cookie (a hash of it, never the token);
 * or with API_ADMIN=1, open to anyone who can reach the port when there is no token. Off otherwise (404). Actions need
 * an `X-Admin` header, which other sites' pages cannot send, so a page elsewhere can't use a signed-in browser's
 * cookie.
 */
import { execFile }                                 from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs                                           from 'node:fs';
import type { IncomingMessage, ServerResponse }     from 'node:http';
import os                                           from 'node:os';
import { restartBrowser, stats }                    from './browser.ts';
import { cacheClear, cacheStats }                   from './cache.ts';
import { config, log, recentLog }                   from './config.ts';
import { HttpError }                                from './render.ts';
import { closeSession, listSessions }               from './session.ts';
import {
    restartYouTube,
    testAttestation,
    youtubeAdmin,
    youtubeScreenshot,
} from './youtube.ts';

const COOKIE         = 'sba_admin';
const MAX_BODY_BYTES = 4096;
const LOG_LINES      = 300;
const STARTED        = Date.now();

/** The service's version, from package.json. */
const VERSION = (() => {
    try {
        return String(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    } catch {
        return '?';
    }
})();

/** The versions of the software the service runs, as the page shows them. */
interface Versions {
    chrome:      string;
    patchright:  string;
    autoconsent: string;
}

let versions: Promise<Versions> | null = null;

/**
 * The versions of Chrome, Patchright and autoconsent (as update.sh reports them), found once: they only change with a
 * new image. `?` where one can't be read.
 *
 * @return {Promise<Versions>}
 */
function softwareVersions(): Promise<Versions> {
    const pkg = (name: string): string => {
        try {
            const file = new URL(`../node_modules/${name}/package.json`, import.meta.url);

            return String(JSON.parse(fs.readFileSync(file, 'utf8')).version);
        } catch {
            return '?';
        }
    };

    versions ??= new Promise<string>((resolve) => {
        execFile('google-chrome', ['--version'], { timeout: 10_000 }, (error, stdout) => {
            resolve(error ? '?' : stdout.trim().split(/\s+/).pop() ?? '?');
        });
    }).then((chrome) => ({ chrome, patchright: pkg('patchright'), autoconsent: pkg('@duckduckgo/autoconsent') }));

    return versions;
}

/** The cookie that marks a signed-in browser: a hash of the token, so the token itself is never stored there. */
const SIGNED_IN = config.apiToken
    ? createHash('sha256').update(`stealth-browser-admin:${config.apiToken}`).digest('base64url')
    : '';

/**
 * Compare two strings in constant time.
 *
 * @param {string} a One
 * @param {string} b The other
 *
 * @return {boolean}
 */
function same(a: string, b: string): boolean {
    const ha = createHash('sha256').update(a).digest();
    const hb = createHash('sha256').update(b).digest();

    return timingSafeEqual(ha, hb) && a.length === b.length;
}

/**
 * A request's cookies.
 *
 * @param {IncomingMessage} request The HTTP request
 *
 * @return {Record<string, string>}
 */
function cookies(request: IncomingMessage): Record<string, string> {
    const out: Record<string, string> = {};

    for (const part of (request.headers.cookie ?? '').split(';')) {
        const at = part.indexOf('=');

        if (at > 0) {
            out[part.slice(0, at).trim()] = decodeURIComponent(part.slice(at + 1).trim());
        }
    }

    return out;
}

/**
 * Whether the request may use the admin page: always without a token (API_ADMIN=1), otherwise with the sign-in cookie
 * or the token as a Bearer header.
 *
 * @param {IncomingMessage} request The HTTP request
 *
 * @return {boolean}
 */
function signedIn(request: IncomingMessage): boolean {
    if (!config.apiToken) {
        return true;
    }

    const cookie = cookies(request)[COOKIE] ?? '';
    const bearer = request.headers.authorization ?? '';

    return same(cookie, SIGNED_IN) || same(bearer, `Bearer ${config.apiToken}`);
}

/**
 * The Set-Cookie header that signs a browser in (or, with an empty value, out). Secure when the request came over
 * HTTPS (directly, or through a reverse proxy that says so).
 *
 * @param {IncomingMessage} request The HTTP request
 * @param {string}          value   The cookie's value; empty to sign out
 *
 * @return {string}
 */
function cookieHeader(request: IncomingMessage, value: string): string {
    const https  = (request.socket as { encrypted?: boolean }).encrypted
        || request.headers['x-forwarded-proto'] === 'https';
    const secure = https ? '; Secure' : '';
    const age    = value ? '; Max-Age=2592000' : '; Max-Age=0';

    return `${COOKIE}=${value}; Path=/admin; HttpOnly; SameSite=Strict${age}${secure}`;
}

/**
 * Read a small request body as text (at most MAX_BODY_BYTES; anything past that is ignored).
 *
 * @param {IncomingMessage} request The HTTP request
 *
 * @return {Promise<string>}
 */
async function readBody(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let   size             = 0;

    for await (const chunk of request) {
        size += (chunk as Buffer).length;

        if (size > MAX_BODY_BYTES) {
            break;
        }

        chunks.push(chunk as Buffer);
    }

    return Buffer.concat(chunks).toString('utf8');
}

/**
 * Send a response that is never cached.
 *
 * @param {ServerResponse}         response     The HTTP response
 * @param {number}                 status       The status code
 * @param {string}                 type         The content type
 * @param {string | Buffer}        body         The body
 * @param {Record<string, string>} [headers={}] Extra headers
 *
 * @return {void}
 */
function send(
    response: ServerResponse,
    status: number,
    type: string,
    body: string | Buffer,
    headers: Record<string, string> = {},
): void {
    response.writeHead(status, {
        'Content-Type':           type,
        'Cache-Control':          'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy':        'no-referrer',
        ...headers,
    });
    response.end(body);
}

/**
 * Send JSON.
 *
 * @param {ServerResponse} response The HTTP response
 * @param {number}         status   The status code
 * @param {unknown}        body     The value to send
 *
 * @return {void}
 */
function json(response: ServerResponse, status: number, body: unknown): void {
    send(response, status, 'application/json; charset=utf-8', JSON.stringify(body));
}

/**
 * Send an HTML page, with a Content Security Policy that only lets its own (nonced) style and script run.
 *
 * @param {ServerResponse}            response     The HTTP response
 * @param {number}                    status       The status code
 * @param {(nonce: string) => string} page         The page, given the nonce
 * @param {Record<string, string>}    [headers={}] Extra headers
 *
 * @return {void}
 */
function html(
    response: ServerResponse,
    status: number,
    page: (nonce: string) => string,
    headers: Record<string, string> = {},
): void {
    const nonce = randomBytes(16).toString('base64');
    const csp   = [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        "img-src 'self' blob:",
        "connect-src 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
        "base-uri 'none'",
    ].join('; ');

    send(response, status, 'text/html; charset=utf-8', page(nonce), { 'Content-Security-Policy': csp, ...headers });
}

// ---------------------------------------------------------------------------------------------
// State and actions
// ---------------------------------------------------------------------------------------------

/**
 * Everything the page shows.
 *
 * @return {Promise<Record<string, unknown>>}
 */
async function state(): Promise<Record<string, unknown>> {
    const pages = stats();

    return {
        version:  VERSION,
        node:     process.version,
        software: await softwareVersions(),
        uptimeS:  Math.round((Date.now() - STARTED) / 1000),
        signOut:  Boolean(config.apiToken),
        memory:   {
            serviceMb:     Math.round(process.memoryUsage().rss / 1024 / 1024),
            systemFreeMb:  Math.round(os.freemem() / 1024 / 1024),
            systemTotalMb: Math.round(os.totalmem() / 1024 / 1024),
            load:          os.loadavg().map((l) => Math.round(l * 100) / 100),
        },
        settings: {
            maxPages:     config.maxPages,
            maxSessions:  config.maxSessions,
            restartHours: config.restartHours,
            restartPages: config.restartPages,
            cacheTtl:     config.cacheTtl,
            cacheMaxMb:   config.cacheMaxMb,
            proxied:      Boolean(config.proxy),
            proxies:      Object.keys(config.proxies),
            credentials:  Object.keys(config.credentials),
            token:        Boolean(config.apiToken),
        },
        pages:    {
            active:   pages.active,
            queued:   pages.queued,
            browsers: pages.browsers.map((b) => ({
                ...b,
                restartInMin:   config.restartHours > 0 ? Math.max(0, config.restartHours * 60 - b.uptimeMin) : null,
                pagesToRestart: config.restartPages > 0 ? Math.max(0, config.restartPages - b.pages) : null,
            })),
        },
        sessions: listSessions(),
        cache:    cacheStats(),
        youtube:  youtubeAdmin(),
        log:      recentLog().slice(-LOG_LINES),
    };
}

/**
 * Run an action from the page.
 *
 * @param {Record<string, unknown>} body The request: {action, name?}
 *
 * @return {Promise<Record<string, unknown>>} {message} and anything the action returns
 *
 * @throws {HttpError} 400 if the action or browser is unknown
 * @throws {Error}     If the action fails
 */
async function act(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const name = String(body.name ?? '');

    switch (body.action) {
        case 'restart-browser': {
            // A session holds its tab open, and the restart waits for the browser's tabs: close them first
            const inIt = listSessions().filter((s) => s.profile === name);

            if (!stats().browsers.some((b) => b.profile === name)) {
                throw new HttpError(400, `No browser [${name}] is running`);
            }

            await Promise.all(inIt.map((s) => closeSession(s.id, 'browser restarted from the admin page')));
            await restartBrowser(name);

            return { message: `Chrome [${name}] closed; the next request starts it again` };
        }

        case 'close-sessions': {
            const open = listSessions();

            await Promise.all(open.map((s) => closeSession(s.id, 'closed from the admin page')));

            return { message: `${open.length} session(s) closed` };
        }

        case 'clear-cache':
            return { message: `${cacheClear()} cached page(s) dropped` };

        case 'test-attestation': {
            const a = await testAttestation();

            return { message: `Attested in ${a.secs} s: integrity token length ${a.itLength}`, attestation: a };
        }

        case 'restart-youtube':
            return {
                message: (await restartYouTube(false))
                    ? 'Chrome [youtube] closed; its minters are gone, and the next one starts it again'
                    : "Chrome [youtube] wasn't running",
            };

        case 'reset-youtube':
            await restartYouTube(true);

            return { message: 'YouTube profile deleted; the next minter starts from a new browser identity' };

        default:
            throw new HttpError(400, `Unknown action: ${String(body.action)}`);
    }
}

/**
 * Read an action's JSON body.
 *
 * @param {IncomingMessage} request The HTTP request
 *
 * @return {Promise<Record<string, unknown>>}
 *
 * @throws {HttpError}   400 if it is not a JSON object
 * @throws {SyntaxError} If it is not JSON
 */
async function readAction(request: IncomingMessage): Promise<Record<string, unknown>> {
    const value = JSON.parse((await readBody(request)) || '{}') as unknown;

    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new HttpError(400, 'Expected a JSON object, e.g. {"action": "clear-cache"}');
    }

    return value as Record<string, unknown>;
}

// ---------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------

/**
 * Handle /admin and everything under it. Answers 404 when the admin page is off.
 *
 * @param {IncomingMessage} request  The HTTP request
 * @param {ServerResponse}  response The HTTP response
 * @param {string}          path     The request path
 *
 * @return {Promise<void>}
 */
export async function handleAdmin(request: IncomingMessage, response: ServerResponse, path: string): Promise<void> {
    const method = request.method ?? 'GET';

    if (!config.adminEnabled) {
        return send(response, 404, 'text/plain', 'Not found\n');
    }

    if (path === '/admin/login' && method === 'POST') {
        const token = new URLSearchParams(await readBody(request)).get('token') ?? '';

        if (config.apiToken && same(token, config.apiToken)) {
            log('admin page: signed in');

            return send(response, 303, 'text/plain', '', {
                'Location':   '/admin',
                'Set-Cookie': cookieHeader(request, SIGNED_IN),
            });
        }

        log('admin page: sign-in refused (wrong token)');
        await new Promise((resolve) => setTimeout(resolve, 1000));

        return html(response, 401, (nonce) => loginPage(nonce, true));
    }

    if (path === '/admin/logout' && method === 'POST') {
        return send(response, 303, 'text/plain', '', {
            'Location':   '/admin',
            'Set-Cookie': cookieHeader(request, ''),
        });
    }

    if (!signedIn(request)) {
        if (path === '/admin' || path === '/admin/') {
            return html(response, 200, (nonce) => loginPage(nonce, false));
        }

        return json(response, 401, { error: 'Sign in at /admin first' });
    }

    try {
        if ((path === '/admin' || path === '/admin/') && method === 'GET') {
            return html(response, 200, adminPage);
        }

        if (path === '/admin/state' && method === 'GET') {
            return json(response, 200, await state());
        }

        if (path === '/admin/youtube.png' && method === 'GET') {
            const png = await youtubeScreenshot();

            return png
                ? send(response, 200, 'image/png', png)
                : json(response, 404, { error: 'No YouTube tab is open: run a test attestation first' });
        }

        if (path === '/admin/action' && method === 'POST') {
            if (request.headers['x-admin'] !== '1') {
                return json(response, 403, { error: 'Actions need the X-Admin: 1 header' });
            }

            const body = await readAction(request);

            log(`admin page: ${String(body.action)}${body.name ? ` [${String(body.name)}]` : ''}`);

            return json(response, 200, await act(body));
        }
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        const status  = error instanceof HttpError ? error.status : error instanceof SyntaxError ? 400 : 500;

        log(`admin page: ${message}`);

        return json(response, status, { error: message });
    }

    return send(response, 404, 'text/plain', 'Not found\n');
}

// ---------------------------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------------------------

/** The pages' shared style. */
const STYLE = String.raw`
    :root {
        color-scheme: light dark;
        --bg: #f5f6f8; --card: #fff; --text: #1d2330; --muted: #6a7282; --line: #e3e6eb;
        --accent: #2f6fde; --good: #1d8a4e; --bad: #c8372d; --warn: #b26a00; --code: #f0f2f5;
    }
    @media (prefers-color-scheme: dark) {
        :root {
            --bg: #14171c; --card: #1d2128; --text: #e4e7ec; --muted: #9098a6; --line: #2e333c;
            --accent: #6ea0ff; --good: #4cc38a; --bad: #ff6b5e; --warn: #f0b35a; --code: #161a20;
        }
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.45 system-ui, sans-serif; }
    header {
        display: flex; align-items: center; gap: 16px; padding: 14px 24px; background: var(--card);
        border-bottom: 1px solid var(--line);
    }
    header h1 { font-size: 17px; margin: 0; }
    header .muted { flex: 1; }
    main { max-width: 1280px; margin: 0 auto; padding: 20px 24px 40px; display: grid; gap: 18px; }
    .grid { display: grid; gap: 18px; grid-template-columns: repeat(auto-fit, minmax(380px, 1fr)); }
    section { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 16px 18px; }
    h2 { font-size: 15px; margin: 0 0 12px; display: flex; align-items: center; gap: 10px; }
    h2 .tools { margin-left: auto; display: flex; gap: 8px; flex-wrap: wrap; }
    .muted { color: var(--muted); }
    .small { font-size: 12.5px; }
    table { width: 100%; border-collapse: collapse; }
    th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
    th { font-weight: 600; color: var(--muted); font-size: 12.5px; }
    tr:last-child td { border-bottom: 0; }
    td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
    .url { max-width: 420px; overflow-wrap: anywhere; }
    dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 18px; margin: 0; }
    dt { color: var(--muted); }
    dd { margin: 0; font-variant-numeric: tabular-nums; }
    button {
        font: inherit; font-size: 13px; padding: 5px 12px; border-radius: 6px; cursor: pointer;
        border: 1px solid var(--line); background: var(--bg); color: var(--text);
    }
    button:hover { border-color: var(--accent); }
    button.danger { color: var(--bad); }
    button.danger:hover { border-color: var(--bad); }
    button:disabled { opacity: .55; cursor: progress; }
    .badge { display: inline-block; padding: 1px 7px; border-radius: 9px; font-size: 12px; font-weight: 600; }
    .good { color: var(--good); } .bad { color: var(--bad); } .warn { color: var(--warn); }
    .badge.good { background: color-mix(in srgb, var(--good) 15%, transparent); }
    .badge.bad  { background: color-mix(in srgb, var(--bad) 15%, transparent); }
    .badge.warn { background: color-mix(in srgb, var(--warn) 15%, transparent); }
    pre {
        margin: 0; background: var(--code); border-radius: 8px; padding: 10px 12px; max-height: 420px; overflow: auto;
        font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap; overflow-wrap: anywhere;
    }
    input[type=search], input[type=password] {
        font: inherit; padding: 5px 9px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg);
        color: var(--text);
    }
    #toast {
        position: fixed; right: 20px; bottom: 20px; max-width: 460px; padding: 10px 14px; border-radius: 8px;
        background: var(--text); color: var(--bg); box-shadow: 0 4px 18px rgba(0, 0, 0, .25); display: none;
    }
    #toast.error { background: var(--bad); color: #fff; }
    #shot img { max-width: 100%; border: 1px solid var(--line); border-radius: 6px; margin-top: 12px; }
    h2.gap { margin-top: 18px; }
    .login { max-width: 360px; margin: 12vh auto; }
    .login form { display: grid; gap: 10px; margin-top: 12px; }
`;

/**
 * The sign-in form.
 *
 * @param {string}  nonce The page's nonce
 * @param {boolean} wrong Whether the last token was wrong
 *
 * @return {string}
 */
function loginPage(nonce: string, wrong: boolean): string {
    const error = wrong ? '<p class="bad">That isn\'t the token.</p>' : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Stealth Browser admin</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<section class="login">
    <h2>Stealth Browser admin</h2>
    <p class="muted">Sign in with the service's API token (<code>API_TOKEN</code>).</p>
    ${error}
    <form method="post" action="/admin/login">
        <input type="password" name="token" autocomplete="current-password" placeholder="API token" required autofocus>
        <button type="submit">Sign in</button>
    </form>
</section>
</body>
</html>`;
}

/** The page's script: fetches /admin/state every 5 seconds (while the page is visible) and draws it. */
const SCRIPT = String.raw`
(() => {
    const $ = (id) => document.getElementById(id);
    const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[c]);
    const dur = (s) => {
        if (s == null) return '—';
        if (s < 90) return Math.round(s) + ' s';
        const m = Math.round(s / 60);
        if (m < 90) return m + ' min';
        const h = Math.floor(m / 60);
        return h < 48 ? h + ' h ' + (m % 60) + ' min' : Math.round(h / 24) + ' days';
    };
    const time = (t) => new Date(t).toLocaleString(undefined, {
        day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    // Seen in December 2026: YouTube accepted attestations with integrity tokens of 84 or 88 characters, and
    // rejected every one of 92.
    const itBadge = (n) => n == null ? '—'
        : n === 92 ? '<span class="badge bad" title="YouTube rejected every token of this length (December 2026)">'
            + n + ' · rejected</span>'
        : n === 84 || n === 88 ? '<span class="badge good" title="YouTube accepted tokens of this length">'
            + n + ' · good</span>'
        : '<span class="badge warn">' + n + '</span>';

    let last = null;
    let logFilter = '';
    let logPaused = false;

    const toast = (text, error) => {
        const t = $('toast');
        t.textContent = text;
        t.className = error ? 'error' : '';
        t.style.display = 'block';
        clearTimeout(toast.timer);
        toast.timer = setTimeout(() => (t.style.display = 'none'), error ? 9000 : 5000);
    };

    const act = async (button, body, question) => {
        if (question && !confirm(question)) return;
        button.disabled = true;
        try {
            const res = await fetch('/admin/action', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Admin': '1' },
                body: JSON.stringify(body),
            });
            const out = await res.json().catch(() => ({ error: 'HTTP ' + res.status }));
            if (!res.ok) throw new Error(out.error || 'HTTP ' + res.status);
            toast(out.message);
        } catch (e) {
            toast(e.message, true);
        } finally {
            button.disabled = false;
            refresh();
        }
    };

    const draw = (s) => {
        last = s;
        $('version').textContent = 'v' + s.version + ' · Chrome ' + s.software.chrome + ' · Patchright '
            + s.software.patchright + ' · autoconsent ' + s.software.autoconsent + ' · Node ' + s.node
            + ' · up ' + dur(s.uptimeS);
        $('signout').hidden = !s.signOut;

        const st = s.settings;
        $('overview').innerHTML =
            '<dt>Pages open</dt><dd>' + s.pages.active + ' of ' + st.maxPages
                + (s.pages.queued ? ' <span class="warn">(' + s.pages.queued + ' waiting)</span>' : '') + '</dd>'
            + '<dt>Sessions</dt><dd>' + s.sessions.length + ' of ' + st.maxSessions + '</dd>'
            + '<dt>Cache</dt><dd>' + s.cache.entries + ' page(s), ' + s.cache.mb + ' of ' + st.cacheMaxMb + ' MB'
                + (st.cacheTtl ? ', kept ' + dur(st.cacheTtl) : ', off') + '</dd>'
            + '<dt>Memory</dt><dd>service ' + s.memory.serviceMb + ' MB · system ' + s.memory.systemFreeMb
                + ' MB free of ' + s.memory.systemTotalMb + ' MB</dd>'
            + '<dt>Load</dt><dd>' + s.memory.load.join(' · ') + '</dd>'
            + '<dt>Restarts</dt><dd>'
                + (st.restartHours ? 'every ' + st.restartHours + ' h' : 'no time limit') + ', '
                + (st.restartPages ? 'or ' + st.restartPages + ' pages' : 'no page limit') + '</dd>'
            + '<dt>Proxy</dt><dd>' + (st.proxied ? 'yes (PROXY)' : 'direct')
                + (st.proxies.length ? ' · named: ' + st.proxies.map(esc).join(', ') : '') + '</dd>'
            + '<dt>Credentials</dt><dd>'
                + (st.credentials.length ? st.credentials.map(esc).join(', ') : 'none') + '</dd>'
            + '<dt>API token</dt><dd>' + (st.token ? 'required' : '<span class="warn">not set: open to anyone'
                + ' who can reach the port</span>') + '</dd>';

        const browsers = s.pages.browsers;
        $('browsers').innerHTML = browsers.length
            ? '<table><tr><th>Profile</th><th class="num">Pages served</th><th class="num">Open</th>'
                + '<th class="num">Up</th><th>Next restart</th><th></th></tr>'
                + browsers.map((b) => '<tr><td>' + esc(b.profile)
                    + (b.proxied ? ' <span class="muted">proxied</span>' : '')
                    + '</td><td class="num">' + b.pages + '</td><td class="num">' + b.active + '</td>'
                    + '<td class="num">' + (b.uptimeMin ? dur(b.uptimeMin * 60) : '&lt; 1 min')
                    + '</td><td class="small muted">'
                    + [b.restartInMin != null ? 'in ' + dur(b.restartInMin * 60) : '',
                        b.pagesToRestart != null ? 'or ' + b.pagesToRestart + ' pages' : ''].filter(Boolean).join(' ')
                    + '</td><td><button data-restart="' + esc(b.profile) + '">Restart</button></td></tr>').join('')
                + '</table>'
            : '<p class="muted">No browser is running: the next request starts one.</p>';

        $('sessions').innerHTML = s.sessions.length
            ? '<table><tr><th>ID</th><th>Profile</th><th>Page</th><th class="num">Open</th>'
                + '<th class="num">Idle</th></tr>'
                + s.sessions.map((x) => '<tr><td>' + esc(x.id) + '</td><td>' + esc(x.profile) + '</td><td class="url">'
                    + esc(x.url) + '</td><td class="num">' + dur(x.ageS) + '</td><td class="num">' + dur(x.idleS)
                    + '</td></tr>').join('') + '</table>'
            : '<p class="muted">No sessions are open.</p>';
        $('close-sessions').disabled = !s.sessions.length;

        const yt = s.youtube;
        $('yt-state').innerHTML =
            '<dt>Browser</dt><dd>' + (yt.browser ? '<span class="good">running</span>' : 'not running (starts with the'
                + ' next minter)') + '</dd>'
            + '<dt>Profile</dt><dd><code>' + esc(yt.profileDir) + '</code>'
                + (yt.profile ? '' : ' <span class="muted">(new: none yet)</span>') + '</dd>'
            + '<dt>Minters</dt><dd>' + yt.minters.length + ' of ' + yt.maxMinters + '</dd>';
        $('minters').innerHTML = yt.minters.length
            ? '<table><tr><th>ID</th><th>Integrity token</th><th class="num">Age</th><th class="num">Expires in</th>'
                + '<th class="num">Tokens</th></tr>'
                + yt.minters.map((m) => '<tr><td>' + esc(m.id) + '</td><td>' + itBadge(m.integrityTokenLength)
                    + '</td><td class="num">' + dur(m.ageSecs) + '</td><td class="num">' + dur(m.expiresInSecs)
                    + '</td><td class="num">' + m.mints + '</td></tr>').join('') + '</table>'
            : '<p class="muted">No minters are open.</p>';
        $('attestations').innerHTML = yt.attestations.length
            ? '<table><tr><th>When</th><th>Result</th><th>Integrity token</th><th class="num">Took</th><th></th></tr>'
                + yt.attestations.map((a) => '<tr><td>' + time(a.at) + '</td><td>'
                    + (a.ok ? '<span class="good">attested</span>' : '<span class="bad" title="' + esc(a.error) + '">'
                        + 'failed</span> <span class="small muted">' + esc(a.error) + '</span>')
                    + '</td><td>' + (a.ok ? itBadge(a.itLength) : '—') + '</td><td class="num">' + a.secs + ' s</td>'
                    + '<td class="small muted">' + [a.test ? 'test' : '', a.retry ? 'second attempt' : '',
                        a.fresh ? 'fresh cookies' : '']
                        .filter(Boolean).join(', ') + '</td></tr>').join('') + '</table>'
            : '<p class="muted">No attestations since the service started.</p>';

        drawLog();
    };

    const drawLog = () => {
        if (!last || logPaused) return;
        const pre = $('log');
        const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 30;
        const lines = logFilter
            ? last.log.filter((l) => l.toLowerCase().includes(logFilter))
            : last.log;
        pre.textContent = lines.join('\n') || '(nothing)';
        if (atBottom) pre.scrollTop = pre.scrollHeight;
    };

    const refresh = async () => {
        try {
            const res = await fetch('/admin/state', { cache: 'no-store' });
            if (res.status === 401) return location.reload();
            if (!res.ok) throw new Error('HTTP ' + res.status);
            draw(await res.json());
            $('stale').hidden = true;
        } catch {
            $('stale').hidden = false;
        }
    };

    document.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        if (b.dataset.restart) {
            const name = b.dataset.restart;
            act(b, { action: 'restart-browser', name },
                'Restart Chrome [' + name + ']? Its sessions close, and pages loading in it finish first.');
        }
    });
    $('close-sessions').onclick = (e) => act(e.target, { action: 'close-sessions' }, 'Close every session?');
    $('clear-cache').onclick = (e) => act(e.target, { action: 'clear-cache' });
    $('test').onclick = (e) => act(e.target, { action: 'test-attestation' },
        'Run one attestation? It opens a youtube.com tab and counts as a request to YouTube (keep these few).');
    $('restart-yt').onclick = (e) => act(e.target, { action: 'restart-youtube' },
        'Close the YouTube browser? Its minters go with it; the clients using them open new ones.');
    $('reset-yt').onclick = (e) => act(e.target, { action: 'reset-youtube' },
        'Delete the YouTube profile? Its minters close, and the next one starts from a new browser identity'
            + ' (no cookies, storage or history).');
    $('shot-btn').onclick = async (e) => {
        const b = e.target;
        b.disabled = true;
        try {
            const res = await fetch('/admin/youtube.png', { cache: 'no-store' });
            if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'HTTP ' + res.status);
            const url = URL.createObjectURL(await res.blob());
            $('shot').innerHTML = '<img alt="What the YouTube tab shows">';
            $('shot').firstChild.src = url;
        } catch (err) {
            toast(err.message, true);
        } finally {
            b.disabled = false;
        }
    };
    $('log-filter').oninput = (e) => { logFilter = e.target.value.toLowerCase(); drawLog(); };
    $('log-pause').onclick = (e) => {
        logPaused = !logPaused;
        e.target.textContent = logPaused ? 'Resume' : 'Pause';
        drawLog();
    };

    refresh();
    setInterval(() => document.visibilityState === 'visible' && refresh(), 5000);
    document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && refresh());
})();
`;

/**
 * The admin page: its sections are filled in by its script.
 *
 * @param {string} nonce The page's nonce
 *
 * @return {string}
 */
function adminPage(nonce: string): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Stealth Browser admin</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<header>
    <h1>Stealth Browser</h1>
    <span class="muted small" id="version"></span>
    <span class="warn small" id="stale" hidden>Can't reach the service: retrying</span>
    <form method="post" action="/admin/logout" id="signout" hidden><button type="submit">Sign out</button></form>
</header>
<main>
    <div class="grid">
        <section>
            <h2>Overview <span class="tools"><button id="clear-cache">Clear the cache</button></span></h2>
            <dl id="overview"></dl>
        </section>
        <section>
            <h2>Browsers</h2>
            <div id="browsers"></div>
            <h2 class="gap">Sessions
                <span class="tools"><button class="danger" id="close-sessions">Close all</button></span></h2>
            <div id="sessions"></div>
        </section>
    </div>
    <section>
        <h2>YouTube
            <span class="tools">
                <button id="test">Test an attestation</button>
                <button id="shot-btn">Show the YouTube tab</button>
                <button class="danger" id="restart-yt">Restart its browser</button>
                <button class="danger" id="reset-yt">Reset its profile</button>
            </span>
        </h2>
        <div class="grid">
            <div>
                <dl id="yt-state"></dl>
                <h2 class="gap">Minters</h2>
                <div id="minters"></div>
            </div>
            <div>
                <h2>Last attestations</h2>
                <div id="attestations"></div>
                <p class="small muted">The integrity token's length has told good attestations from bad: in December
                2026 YouTube accepted those of 84 or 88 characters and rejected every one of 92. A minter whose token
                has a length it rejects (<code>YOUTUBE_BAD_IT_LENGTHS</code>) is replaced by one more attestation; a
                test isn't, so it shows what YouTube gave. A test is a request to YouTube like any other attestation:
                keep them few.</p>
            </div>
        </div>
        <div id="shot"></div>
    </section>
    <section>
        <h2>Log <span class="muted small">(the last ${LOG_LINES} lines; the full log is the container's)</span>
            <span class="tools">
                <input type="search" id="log-filter" placeholder="Filter">
                <button id="log-pause">Pause</button>
            </span>
        </h2>
        <pre id="log"></pre>
    </section>
</main>
<div id="toast" role="status"></div>
<script nonce="${nonce}">${SCRIPT}</script>
</body>
</html>`;
}
