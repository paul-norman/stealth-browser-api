/**
 * The one entry point shared by the HTTP API and the MCP server: render (or reuse a cached snapshot), then convert to
 * the requested format.
 */
import { cacheGet, cacheKey, cacheSet }                       from './cache.ts';
import { config, redact, stripCredentials }                   from './config.ts';
import { fragmentsToText, pdfToText, selectHtml, toMarkdown } from './convert.ts';
import { HttpError, render }                                  from './render.ts';
import type { RenderOptions, Snapshot }                       from './render.ts';
import type { Profile }                                       from './browser.ts';

/** The output formats, each also the query parameter that names the target URL. */
export const FORMATS = ['source', 'text', 'markdown', 'screenshot', 'console'] as const;

/** One of FORMATS. */
export type Format = typeof FORMATS[number];

/** A validated request: what to load, how, and what to return. */
export interface FetchRequest extends RenderOptions {
    format:   Format;
    /** A CSS selector: return only the matching elements ('' for the whole page). */
    select:   string;
    /** Screenshot the whole page rather than the viewport. */
    fullPage: boolean;
    /** Bypass the cache. */
    fresh:    boolean;
    /** Markdown: the main content only (false: the whole page). */
    article:  boolean;
}

/** The response to a request. */
export interface FetchResult {
    contentType: string;
    body:        string | Buffer;
    /** X- headers describing the render. */
    headers:     Record<string, string>;
    snapshot:    Snapshot | null;
}

/** Loosely-typed request input (from a query string, a JSON body or MCP arguments), checked by buildRequest. */
export interface FetchInput {
    format:     string;
    url:        string;
    wait?:      unknown;
    waitFor?:   unknown;
    waitUntil?: unknown;
    timeout?:   unknown;
    scroll?:    unknown;
    consent?:   unknown;
    proxy?:     unknown;
    auth?:      unknown;
    select?:    unknown;
    fullPage?:  unknown;
    fresh?:     unknown;
    article?:   unknown;
    method?:    unknown;
    data?:      unknown;
    headers?:   unknown;
}

/** The navigation milestones a request can wait for. */
export const WAIT_UNTIL = ['load', 'domcontentloaded', 'networkidle', 'commit'] as const;

/** The HTTP methods a request can use. */
export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

/** Request bodies larger than this are refused. */
const MAX_DATA_BYTES = 1024 * 1024;

/**
 * Read custom headers: an object, or a JSON string of one. Names are lower-cased; values must be single-line strings.
 *
 * @param {unknown} value The raw value
 *
 * @return {Record<string, string>}
 *
 * @throws {HttpError} 400 if it is not an object of valid header names and values
 */
function parseHeaders(value: unknown): Record<string, string> {
    if (value === undefined || value === null || value === '') {
        return {};
    }

    let headers = value;

    if (typeof headers === 'string') {
        try {
            headers = JSON.parse(headers);
        } catch {
            throw new HttpError(400, 'headers must be a JSON object, e.g. {"Accept-Language":"fr"}');
        }
    }

    if (typeof headers !== 'object' || headers === null || Array.isArray(headers)) {
        throw new HttpError(400, 'headers must be a JSON object, e.g. {"Accept-Language":"fr"}');
    }

    const out: Record<string, string> = {};

    for (const [name, raw] of Object.entries(headers)) {
        const headerValue = String(raw);

        if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\r\n]/.test(headerValue)) {
            throw new HttpError(400, `Invalid header: ${name}`);
        }

        out[name.toLowerCase()] = headerValue;
    }

    return out;
}

/**
 * Read and check the proxy and credential set names.
 *
 * @param {{ proxy?: unknown; auth?: unknown }} input The raw values
 *
 * @return {Profile}
 *
 * @throws {HttpError} 400 if the proxy or credential set is not configured
 */
export function parseProfile(input: { proxy?: unknown; auth?: unknown }): Profile {
    const proxy = String(input.proxy || 'default');

    if (proxy !== 'default' && !(proxy in config.proxies)) {
        const configured = Object.keys(config.proxies).join(', ') || '(none)';

        throw new HttpError(400, `Unknown proxy "${proxy}". Configured: ${configured}`);
    }

    const auth = String(input.auth ?? '');

    if (auth && !(auth in config.credentials)) {
        const configured = Object.keys(config.credentials).join(', ') || '(none)';

        throw new HttpError(400, `Unknown credentials "${auth}". Configured: ${configured}`);
    }

    return { proxy, auth };
}

/**
 * Validate and normalise loosely-typed input (query string or MCP arguments) into a request, applying defaults and
 * limits.
 *
 * @param {FetchInput} input The format, URL and options, as strings, booleans or numbers
 *
 * @return {FetchRequest}
 *
 * @throws {HttpError} 400 if the format, URL, proxy, credential set, method, body or headers are invalid
 */
export function buildRequest(input: FetchInput): FetchRequest {
    /**
     * Read a boolean option: 1 / true / yes / on (or a real boolean) is true.
     *
     * @param {unknown} value    The raw value
     * @param {boolean} fallback The default if the value is missing or empty
     *
     * @return {boolean}
     */
    const bool = (value: unknown, fallback: boolean): boolean => {
        if (value === undefined || value === null || value === '') {
            return fallback;
        }

        return ['1', 'true', 'yes', 'on', true, 1].includes(value as string);
    };

    /**
     * Read an integer option, clamped to 0..max.
     *
     * @param {unknown} value    The raw value
     * @param {number}  fallback The default if the value is missing or not a number
     * @param {number}  max      The upper limit
     *
     * @return {number}
     */
    const num = (value: unknown, fallback: number, max: number): number => {
        const parsed = parseInt(String(value ?? ''));

        return Number.isNaN(parsed) ? fallback : Math.max(0, Math.min(parsed, max));
    };

    if (!(FORMATS as readonly string[]).includes(input.format)) {
        throw new HttpError(400, `Unknown format: ${input.format} (use ${FORMATS.join(', ')})`);
    }

    let url: URL;

    try {
        url = new URL(input.url);
    } catch {
        throw new HttpError(400, `Invalid URL: ${input.url}`);
    }

    if (!['http:', 'https:'].includes(url.protocol)) {
        throw new HttpError(400, 'Only http(s) URLs are allowed');
    }

    const { proxy, auth } = parseProfile(input);

    const method = String(input.method || 'GET').toUpperCase();

    if (!(METHODS as readonly string[]).includes(method)) {
        throw new HttpError(400, `Unsupported method: ${method} (use ${METHODS.join(', ')})`);
    }

    // A body may be given as a string, or (from JSON input) as an object to send as JSON
    const data = input.data === undefined || input.data === null ? ''
        : typeof input.data === 'string' ? input.data : JSON.stringify(input.data);

    if (data && method === 'GET') {
        throw new HttpError(400, 'A request body (data) needs a method other than GET, e.g. method=POST');
    }

    if (Buffer.byteLength(data) > MAX_DATA_BYTES) {
        throw new HttpError(413, `Request body is larger than ${MAX_DATA_BYTES / 1024 / 1024} MB`);
    }

    const waitUntil = String(input.waitUntil ?? 'load');
    const milestone = (WAIT_UNTIL as readonly string[]).includes(waitUntil) ? waitUntil : 'load';

    return {
        format:    input.format as Format,
        url:       url.href,
        wait:      num(input.wait, 0, 30000),
        waitFor:   String(input.waitFor ?? ''),
        waitUntil: milestone as FetchRequest['waitUntil'],
        timeout:   num(input.timeout, config.defaultTimeout, 120000) || config.defaultTimeout,
        scroll:    bool(input.scroll, false),
        consent:   bool(input.consent, true),
        proxy,
        auth,
        method,
        data,
        headers:   parseHeaders(input.headers),
        select:    String(input.select ?? ''),
        fullPage:  bool(input.fullPage, false),
        fresh:     bool(input.fresh, false),
        article:   bool(input.article, true),
    };
}

/**
 * The header lines that start text and Markdown responses (with any password in the URL redacted).
 *
 * @param {string} title      The page title
 * @param {string} url        The final URL
 * @param {string} [extra=''] Further header lines, each ending in a newline
 *
 * @return {string}
 */
function heading(title: string, url: string, extra = ''): string {
    return `Title: ${title}\nURL: ${redact(url)}\n${extra}`;
}

/**
 * Fetch a page in the requested format: render it (or reuse a cached snapshot), then convert. PDFs become text (or the
 * file itself for `source`); JSON, text and XML are returned raw.
 *
 * @param {FetchRequest} request The validated request (see buildRequest)
 *
 * @return {Promise<FetchResult>} The body, its content type, X- headers describing the render, and the snapshot
 *
 * @throws {HttpError} 404 if `select` matches nothing, 422 for an unreadable PDF, or any render error
 */
export async function fetchPage(request: FetchRequest): Promise<FetchResult> {
    if (request.format === 'screenshot') {
        const png = await render(request, { fullPage: request.fullPage, select: request.select });

        return {
            contentType: 'image/png',
            body:        png,
            snapshot:    null,
            headers:     { 'X-Cache': 'none' },
        };
    }

    if (request.format === 'console') {
        return await consoleReport(request);
    }

    // Other methods can have side effects: never answer them from the cache, nor cache them
    const key       = cacheKey(request);
    const cacheable = request.method === 'GET';
    let   snapshot  = request.fresh || !cacheable ? null : cacheGet(key);
    const hit       = snapshot !== null;

    if (!snapshot) {
        snapshot = await render(request);

        if (cacheable) {
            cacheSet(key, snapshot);
        }
    }

    const consent = snapshot.consent
        ? `${snapshot.consent.result}${snapshot.consent.cmp ? ` (${snapshot.consent.cmp})` : ''}`
        : 'skipped';

    const headers: Record<string, string> = {
        'X-Final-Url':       redact(snapshot.finalUrl),
        'X-Upstream-Status': String(snapshot.status),
        'X-Blocked':         snapshot.blocked ? 'yes' : 'no',
        'X-Consent':         consent,
        'X-Cache':           hit ? 'hit' : 'miss',
        'X-Render-Ms':       String(snapshot.renderMs),
    };

    if (snapshot.warnings.length) {
        headers['X-Warning'] = redact(snapshot.warnings.join('; '));
    }

    return { ...await convert(snapshot, request), headers, snapshot };
}

/** A converted page. */
export interface Converted {
    contentType: string;
    body:        string | Buffer;
}

/** What to convert a snapshot to. */
export interface ConvertOptions {
    /** source, text or markdown. */
    format:  Format;
    /** A CSS selector: return only the matching elements ('' for the whole page). */
    select:  string;
    /** Markdown: the main content only (false: the whole page). */
    article: boolean;
}

/**
 * Convert a snapshot to the requested format. PDFs become text (or the file itself for `source`); JSON, text and XML
 * are returned raw.
 *
 * @param {Snapshot}       snapshot The captured page
 * @param {ConvertOptions} options  The format, selector and article mode
 *
 * @return {Promise<Converted>}
 *
 * @throws {HttpError} 400 for an invalid selector or format, 404 if `select` matches nothing, 422 for an unreadable PDF
 */
export async function convert(
    snapshot: Snapshot,
    options: ConvertOptions,
): Promise<Converted> {
    /**
     * Build the result.
     *
     * @param {string}          contentType The response content type
     * @param {string | Buffer} body        The response body
     *
     * @return {Converted}
     */
    const result = (contentType: string, body: string | Buffer): Converted => ({ contentType, body });

    // PDF: raw bytes for `source`, extracted text otherwise
    if (snapshot.kind === 'pdf') {
        if (options.format === 'source') {
            return result('application/pdf', snapshot.body);
        }

        const pdf = await pdfToText(new Uint8Array(snapshot.body)).catch((error: unknown) => {
            throw new HttpError(422, `Could not read PDF: ${error instanceof Error ? error.message : error}`);
        });
        const top = heading(pdf.title || snapshot.title, snapshot.finalUrl, `Pages: ${pdf.pages}\n`);

        return result('text/plain; charset=utf-8', `${top}\n${pdf.text}`);
    }

    // JSON, plain text, XML, …: always the raw body
    if (snapshot.kind === 'raw') {
        return result(snapshot.contentType || 'application/octet-stream', snapshot.body);
    }

    // Resolve the page's links against the URL without credentials, so they are not copied into every link
    const baseUrl = stripCredentials(snapshot.finalUrl);

    let fragments: string[] | undefined;

    if (options.select) {
        try {
            fragments = selectHtml(snapshot.html, options.select, baseUrl);
        } catch (error: unknown) {
            throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }

        if (!fragments.length) {
            throw new HttpError(404, `No element matches: ${options.select}`);
        }
    }

    switch (options.format) {
        case 'source':
            return result('text/html; charset=utf-8', fragments ? fragments.join('\n') : snapshot.html);

        case 'text': {
            const text = fragments ? fragmentsToText(fragments) : snapshot.text.trim();

            return result('text/plain; charset=utf-8', `${heading(snapshot.title, snapshot.finalUrl)}\n${text}`);
        }

        case 'markdown': {
            const { title, markdown } = toMarkdown(snapshot.html, baseUrl, fragments, options.article);
            const top                 = heading(title || snapshot.title, snapshot.finalUrl);

            return result('text/markdown; charset=utf-8', `${top}\n${markdown}`);
        }
    }

    throw new HttpError(400, `Unknown format: ${options.format}`);
}

/**
 * The `console` format: a JSON report of what happened while the page loaded. A failed load is reported (`ok: false`,
 * with the error) rather than thrown, since that is when it is most useful.
 *
 * @param {FetchRequest} request The validated request
 *
 * @return {Promise<FetchResult>}
 *
 * @throws {HttpError} Only for errors before the page was opened (e.g. an unknown proxy)
 */
async function consoleReport(request: FetchRequest): Promise<FetchResult> {
    // Other methods can have side effects: never answer them from the cache, nor cache them
    const key       = cacheKey(request);
    const cacheable = request.method === 'GET';
    let   snapshot  = request.fresh || !cacheable ? null : cacheGet(key);
    const hit       = snapshot !== null;

    let error: HttpError | null = null;

    if (!snapshot) {
        try {
            snapshot = await render(request);

            if (cacheable) {
                cacheSet(key, snapshot);
            }
        } catch (caught: unknown) {
            if (!(caught instanceof HttpError) || !caught.diagnostics) {
                throw caught;
            }

            error = caught;
        }
    }

    const diagnostics = snapshot?.diagnostics ?? error?.diagnostics ?? null;
    const lastDoc     = diagnostics?.documents.at(-1);
    const status      = snapshot?.status ?? lastDoc?.status ?? 0;
    const finalUrl    = snapshot?.finalUrl ?? lastDoc?.url ?? request.url;

    const report = {
        url:            request.url,
        ok:             !error && !snapshot?.blocked && status > 0 && status < 400,
        error:          error ? { status: error.status, message: error.message } : null,
        finalUrl,
        status,
        title:          snapshot?.title ?? '',
        contentType:    snapshot?.contentType ?? '',
        blocked:        snapshot?.blocked ?? false,
        consent:        snapshot?.consent ?? null,
        renderMs:       snapshot?.renderMs ?? null,
        timings:        diagnostics?.timings ?? null,
        documents:      diagnostics?.documents ?? [],
        console:        diagnostics?.console ?? [],
        failedRequests: diagnostics?.failedRequests ?? [],
        httpErrors:     diagnostics?.httpErrors ?? [],
        requests:       diagnostics?.requests ?? { total: 0, byType: {} },
        dropped:        diagnostics?.dropped ?? 0,
        warnings:       snapshot?.warnings ?? [],
        unavailable:    "The page's own console.log output and uncaught JS errors: Patchright disables the Console "
            + 'and Runtime APIs, which bot detection can spot. `console` holds what the browser itself logs '
            + '(network, CSP and security messages).',
    };

    return {
        contentType: 'application/json; charset=utf-8',
        body:        redact(JSON.stringify(report, null, 2)),
        snapshot,
        headers:     {
            'X-Final-Url':       redact(finalUrl),
            'X-Upstream-Status': String(status),
            'X-Blocked':         report.blocked ? 'yes' : 'no',
            'X-Cache':           hit ? 'hit' : 'miss',
        },
    };
}
