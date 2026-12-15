/**
 * A tiny HTTP front-end for a headed, stealthed Chrome (Patchright).
 *
 *   GET /?markdown=<url>   Main content as Markdown, with links and tables
 *   GET /?text=<url>       All visible text
 *   GET /?source=<url>     Rendered HTML (raw body for JSON / text / XML; the PDF itself for PDFs)
 *   GET /?screenshot=<url> PNG
 *   GET /?console=<url>    JSON load report: errors, status codes, failed requests, browser log
 *   POST /                 The same, as JSON: {"format":"markdown","url":"…","method":"POST","data":…}
 *   POST /session          Open a browser session (see session.ts); GET /session lists them
 *   POST /session/<id>     A session action: {"action":"click","ref":"e12"}; DELETE /session/<id> closes it
 *   POST /mcp              MCP (Streamable HTTP) with fetch_page and browser_* tools
 *   /youtube/minters       YouTube PO token minters (see youtube.ts)
 *   GET /health            Status
 *   /admin                 The admin page (see admin.ts): on with API_TOKEN or API_ADMIN=1
 *
 * Options go BEFORE the action parameter, because everything after `markdown=` (etc.) is taken as the target URL, so it
 * need not be URL-encoded:
 *
 *   GET /?wait=2000&select=.post&markdown=https://example.com/search?q=a&page=2
 */
import { createServer }                              from 'node:http';
import type { IncomingMessage, ServerResponse }      from 'node:http';
import { openBrowserSession, runAction }             from './actions.ts';
import { handleAdmin }                               from './admin.ts';
import type { ActionResult }                         from './actions.ts';
import { closeAll, stats, warmUp }                   from './browser.ts';
import { cacheStats }                                from './cache.ts';
import { config, log, redact }                       from './config.ts';
import { buildRequest, fetchPage, FORMATS }          from './fetch.ts';
import type { FetchRequest }                         from './fetch.ts';
import { handleMcp }                                 from './mcp.ts';
import { HttpError }                                 from './render.ts';
import { closeAllSessions, listSessions }            from './session.ts';
import { closeYouTube, handleYouTube, youtubeStats } from './youtube.ts';

/** Largest JSON body accepted by POST / (the request body it carries is limited to 1 MB). */
const MAX_JSON_BYTES = 2 * 1024 * 1024;

const JSON_EXAMPLE = 'POST / expects a JSON object, e.g. {"format":"markdown","url":"https://example.com"}';

const SESSION_EXAMPLE = 'POST /session takes an optional JSON object, e.g. {"url":"https://example.com"}';

const ACTION_EXAMPLE = 'POST /session/<id> expects a JSON object, e.g. {"action":"click","ref":"e12"}';

/**
 * Parse the query string into a request. Options come first; everything after the action parameter (`markdown=`,
 * `text=`, …) is the target URL, which may be left unencoded.
 *
 * @param {IncomingMessage} request The HTTP request
 *
 * @return {FetchRequest}
 *
 * @throws {HttpError} 400 if there is no action parameter, or the options are invalid
 */
function parseQuery(request: IncomingMessage): FetchRequest {
    const raw   = (request.url ?? '/').split('?').slice(1).join('?');
    const match = raw.match(new RegExp(`(?:^|&)(${FORMATS.join('|')})=`));

    if (!match || match.index === undefined) {
        throw new HttpError(400, `Pass one of: ${FORMATS.map((a) => `?${a}=<url>`).join(', ')}`);
    }

    const params = Object.fromEntries(new URLSearchParams(raw.slice(0, match.index)));
    let   url    = raw.slice(match.index + match[0].length);

    // Accept the target URL either encoded (https%3A%2F%2F...) or not
    if (/^https?%3A/i.test(url)) {
        url = decodeURIComponent(url);
    }

    return buildRequest({ ...params, format: match[1], url });
}

/**
 * Read a request body that must be a JSON object. An empty body counts as an empty object if `emptyOk`.
 *
 * @param {IncomingMessage} request         The HTTP request
 * @param {string}          example         What a valid body looks like, for the error message
 * @param {boolean}         [emptyOk=false] Whether an empty body is allowed
 *
 * @return {Promise<Record<string, unknown>>}
 *
 * @throws {HttpError} 400 if it is not a JSON object, 413 if it is too large
 */
async function readJson(
    request: IncomingMessage,
    example: string,
    emptyOk = false,
): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let   size             = 0;

    for await (const chunk of request) {
        size += (chunk as Buffer).length;

        if (size > MAX_JSON_BYTES) {
            throw new HttpError(413, `Request is larger than ${MAX_JSON_BYTES / 1024 / 1024} MB`);
        }

        chunks.push(chunk as Buffer);
    }

    const text = Buffer.concat(chunks).toString('utf8');

    if (emptyOk && !text.trim()) {
        return {};
    }

    let input: unknown;

    try {
        input = JSON.parse(text);
    } catch {
        throw new HttpError(400, example);
    }

    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        throw new HttpError(400, example);
    }

    return input as Record<string, unknown>;
}

/**
 * Parse a POST / body: a JSON object with `format`, `url` and the same options as the query string (`headers` as an
 * object, `data` as a string or a JSON value).
 *
 * @param {IncomingMessage} request The HTTP request
 *
 * @return {Promise<FetchRequest>}
 *
 * @throws {HttpError} 400 if it is not a JSON object, 413 if it is too large, or as for buildRequest
 */
async function parseJson(request: IncomingMessage): Promise<FetchRequest> {
    const fields = await readJson(request, JSON_EXAMPLE);

    return buildRequest({ ...fields, format: String(fields.format ?? 'markdown'), url: String(fields.url ?? '') });
}

/**
 * Whether the request carries the API token (always true if API_TOKEN is not set).
 *
 * @param {IncomingMessage} request The HTTP request
 *
 * @return {boolean}
 */
function authorised(request: IncomingMessage): boolean {
    if (!config.apiToken) {
        return true;
    }

    const header = request.headers.authorization ?? '';
    const query  = new URLSearchParams((request.url ?? '').split('?')[1] ?? '').get('token');

    return header === `Bearer ${config.apiToken}` || query === config.apiToken;
}

/**
 * Send a response. Header values that are not plain ASCII (e.g. a final URL with Unicode) are percent-encoded, because
 * HTTP headers cannot carry them.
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
    // Header values must be ASCII / latin1: encode anything else (e.g. a final URL with unicode)
    const ascii = (value: string): string => /^[\x20-\x7e]*$/.test(value) ? value : encodeURI(value);
    const safe  = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, ascii(v)]));

    response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...safe });
    response.end(body);
}

/**
 * Send an action's result: a PNG for a screenshot (with the session and URL in X- headers), otherwise JSON with the
 * page details and any content.
 *
 * @param {ServerResponse} response The HTTP response
 * @param {ActionResult}   result   The action's result
 *
 * @return {void}
 */
function sendResult(response: ServerResponse, result: ActionResult): void {
    if (result.png) {
        const headers = { 'X-Session': String(result.info.session), 'X-Url': String(result.info.url ?? '') };

        return send(response, 200, 'image/png', result.png, headers);
    }

    const body = result.content === undefined ? result.info : { ...result.info, content: result.content };

    send(response, 200, 'application/json; charset=utf-8', JSON.stringify(body, null, 2));
}

/**
 * Handle /session (GET lists sessions, POST opens one) and /session/<id> (POST does an action, DELETE closes it).
 *
 * @param {IncomingMessage} request  The HTTP request
 * @param {ServerResponse}  response The HTTP response
 * @param {string}          path     The request path
 *
 * @return {Promise<void>}
 *
 * @throws {HttpError} As for the action, or 405 for an unsupported method
 */
async function handleSession(request: IncomingMessage, response: ServerResponse, path: string): Promise<void> {
    const id     = decodeURIComponent(path.slice('/session/'.length));
    const method = request.method ?? 'GET';

    if (path === '/session' || !id) {
        if (method === 'GET') {
            return send(response, 200, 'application/json', JSON.stringify(listSessions(), null, 2));
        }

        if (method === 'POST') {
            return sendResult(response, await openBrowserSession(await readJson(request, SESSION_EXAMPLE, true)));
        }

        throw new HttpError(405, 'Use GET /session to list sessions, or POST /session to open one');
    }

    if (method === 'DELETE') {
        return sendResult(response, await runAction(id, { action: 'close' }));
    }

    if (method === 'POST') {
        return sendResult(response, await runAction(id, await readJson(request, ACTION_EXAMPLE)));
    }

    throw new HttpError(405, `Use POST /session/${id} for an action, or DELETE /session/${id} to close it`);
}

/**
 * Route requests: /health (no token needed), /admin (signs in by itself), /mcp, /youtube, and the fetch API on / (GET
 * with a query string, or POST with JSON).
 */
const server = createServer(async (request, response) => {
    const path = (request.url ?? '/').split('?')[0];

    if (path === '/health') {
        const health = {
            ok:       true,
            ...stats(),
            sessions: listSessions(),
            cache:    cacheStats(),
            youtube:  youtubeStats(),
        };

        return send(response, 200, 'application/json', JSON.stringify(health));
    }

    // The admin page signs in with the token itself (a form and a cookie), so it comes before the token check
    if (path === '/admin' || path.startsWith('/admin/')) {
        try {
            return await handleAdmin(request, response, path);
        } catch (error: unknown) {
            log(`admin page error: ${redact(error instanceof Error ? error.message : String(error))}`);

            if (!response.headersSent) {
                return send(response, 500, 'text/plain', 'Admin page error\n');
            }

            return;
        }
    }

    if (!authorised(request)) {
        return send(response, 401, 'text/plain', 'Unauthorised\n');
    }

    try {
        if (path === '/mcp') {
            return await handleMcp(request, response);
        }

        if (path === '/session' || path.startsWith('/session/')) {
            return await handleSession(request, response, path);
        }

        if (path === '/youtube' || path.startsWith('/youtube/')) {
            return await handleYouTube(request, response, path);
        }

        if (path !== '/' || !['GET', 'HEAD', 'POST'].includes(request.method ?? '')) {
            return send(response, 404, 'text/plain', 'Not found\n');
        }

        const result = await fetchPage(request.method === 'POST' ? await parseJson(request) : parseQuery(request));

        send(response, 200, result.contentType, result.body, result.headers);
    } catch (error: unknown) {
        const status  = error instanceof HttpError ? error.status : 500;
        const message = redact(error instanceof Error ? error.message : String(error));

        log(`error ${status}: ${message}`);

        if (!response.headersSent) {
            send(response, status, 'text/plain; charset=utf-8', `${message}\n`);
        }
    }
});

server.listen(config.port, config.host, () => {
    const token = config.apiToken ? ', token required' : '';

    log(`listening on http://${config.host}:${config.port} (max ${config.maxPages} concurrent pages${token})`);
    warmUp();
});

for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
        log(`${signal} received, shutting down`);
        server.close();
        await closeAllSessions();
        await Promise.all([closeAll(), closeYouTube()]);
        process.exit(0);
    });
}
