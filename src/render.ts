/**
 * Loading a page and taking a snapshot of it: navigation, challenge wait, consent rejection, selector wait, scrolling,
 * PDF / download capture, then HTML + visible text.
 */
import { readFile, stat }                         from 'node:fs/promises';
import type { Download, Page, Request, Response } from 'patchright';
import { withPage }                               from './browser.ts';
import { config, log }                            from './config.ts';
import { handleConsent }                          from './consent.ts';
import type { ConsentResult }                     from './consent.ts';
import { watch }                                  from './diagnostics.ts';
import type { Diagnostics }                       from './diagnostics.ts';

/**
 * An error that maps to an HTTP status (also reported as an MCP tool error).
 */
export class HttpError extends Error {
    /** The HTTP status code to respond with. */
    status: number;

    /** What was observed while the page was loading, if it got that far. */
    diagnostics: Diagnostics | null = null;

    /**
     * Initialise an HttpError.
     *
     * @param {number} status  The HTTP status code to respond with
     * @param {string} message The error message, sent as the response body
     */
    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

/** What to load, and how. */
export interface RenderOptions {
    url:       string;
    /** Extra milliseconds to wait after load. */
    wait:      number;
    /** A CSS selector to wait for ('' for none). */
    waitFor:   string;
    waitUntil: 'load' | 'domcontentloaded' | 'networkidle' | 'commit';
    /** The navigation timeout, in ms. */
    timeout:   number;
    scroll:    boolean;
    consent:   boolean;
    /** 'default' or a named proxy. */
    proxy:     string;
    /** A named credential set, or ''. */
    auth:      string;
    /** GET, POST, PUT, PATCH or DELETE. */
    method:    string;
    /** The request body ('' for none). */
    data:      string;
    /** Extra headers for the target origin (lower-case names). */
    headers:   Record<string, string>;
}

/** A loaded page, as captured. */
export interface Snapshot {
    kind:        'html' | 'raw' | 'pdf';
    finalUrl:    string;
    status:      number;
    blocked:     boolean;
    consent:     ConsentResult | null;
    contentType: string;
    title:       string;
    /** The page's HTML (kind html). */
    html:        string;
    /** The page's visible text, document.body.innerText (kind html). */
    text:        string;
    /** The response body (kind raw or pdf). */
    body:        Buffer;
    renderMs:    number;
    diagnostics: Diagnostics | null;
    warnings:    string[];
}

/** How to take a screenshot. */
export interface ScreenshotOptions {
    /** The whole page instead of the viewport. */
    fullPage: boolean;
    /** One element, by CSS selector ('' for none). */
    select:   string;
}

// ---------------------------------------------------------------------------------------------
// Challenges
// ---------------------------------------------------------------------------------------------

const CHALLENGE_TITLES = [
    /just a moment/i,
    /attention required/i,
    /checking your browser/i,
    /^please wait/i,
    /ddos-guard/i,
    /verify(ing)? you are human/i,
    /pardon our interruption/i,
    /client challenge/i,
];

/**
 * Whether the page is showing a bot-protection challenge: by title, or by a DataDome / PerimeterX captcha frame. A page
 * mid-navigation counts as a challenge (it is usually one redirecting).
 *
 * @param {Page} page The page to check
 *
 * @return {Promise<boolean>}
 */
export async function isChallenge(page: Page): Promise<boolean> {
    try {
        const title = await page.title();

        if (CHALLENGE_TITLES.some((re) => re.test(title))) {
            return true;
        }

        // DataDome / PerimeterX render their captcha in an iframe on an otherwise empty page
        return page.frames().some((frame) => /captcha-delivery\.com|px-captcha|perimeterx/i.test(frame.url()));
    } catch {
        return true; // Mid-navigation: likely a challenge redirecting
    }
}

/**
 * Give JS challenges (e.g. Cloudflare's managed challenge) up to CHALLENGE_WAIT to clear themselves.
 *
 * @param {Page} page The page to watch
 *
 * @return {Promise<boolean>} True if the challenge cleared (or there was none), false if still blocked
 */
export async function waitOutChallenge(page: Page): Promise<boolean> {
    const deadline = Date.now() + config.challengeWait;

    while (await isChallenge(page)) {
        if (Date.now() > deadline) {
            return false;
        }

        await page.waitForTimeout(500);
    }

    await page.waitForLoadState('load').catch(() => {});

    return true;
}

// ---------------------------------------------------------------------------------------------
// Page helpers
// ---------------------------------------------------------------------------------------------

/**
 * The page's HTML. page.content() throws if a JS redirect fires after load, so on that error this waits for the new
 * page to load and retries once.
 *
 * @param {Page} page The page
 *
 * @return {Promise<string>}
 *
 * @throws {Error} If the content still cannot be read
 */
export async function safeContent(page: Page): Promise<string> {
    try {
        return await page.content();
    } catch (error: unknown) {
        if (error instanceof Error && error.message.includes('navigating')) {
            await page.waitForLoadState('load');

            return await page.content();
        }

        throw error;
    }
}

/**
 * Scroll to the bottom with real mouse-wheel input (as a person would), until the page stops growing. Gives up after 30
 * seconds or 300 steps.
 *
 * @param {Page} page The page to scroll
 *
 * @return {Promise<void>}
 */
export async function scrollToBottom(page: Page): Promise<void> {
    const deadline   = Date.now() + 30000;
    let   lastHeight = 0;
    let   stable     = 0;

    for (let step = 0; step < 300 && stable < 3 && Date.now() < deadline; step++) {
        await page.mouse.wheel(0, 600 + Math.round(Math.random() * 400));
        await page.waitForTimeout(150 + Math.round(Math.random() * 150));

        const { y, height, viewport } = await page.evaluate(() => ({
            y:        window.scrollY,
            height:   document.documentElement.scrollHeight,
            viewport: window.innerHeight,
        })).catch(() => ({ y: 0, height: 0, viewport: 0 }));

        if (y + viewport >= height - 10) {
            stable = height === lastHeight ? stable + 1 : 0;

            if (stable > 0) {
                await page.waitForTimeout(500); // Lazy loaders often wait for the scroll to settle
            }
        }

        lastHeight = height;
    }
}

/**
 * Read a finished download from disk.
 *
 * @param {Download} download The download
 *
 * @return {Promise<Buffer>}
 *
 * @throws {HttpError} 413 if it is larger than MAX_PDF_MB
 */
async function readDownload(download: Download): Promise<Buffer> {
    const path = await download.path();
    const size = (await stat(path)).size;

    if (size > config.maxPdfMb * 1024 * 1024) {
        throw new HttpError(413, `Download is larger than ${config.maxPdfMb} MB`);
    }

    return await readFile(path);
}

/**
 * Fetch a URL from inside the page (isolated world), so the request uses Chrome's own network stack, cookies and cache.
 * Used to get the real bytes of a PDF shown in Chrome's viewer.
 *
 * @param {Page}   page The page to fetch from
 * @param {string} url  The URL to fetch
 *
 * @return {Promise<Buffer>}
 *
 * @throws {HttpError} 413 if the response is larger than MAX_PDF_MB
 */
async function fetchInPage(page: Page, url: string): Promise<Buffer> {
    const base64 = await page.evaluate(async ({ url, max }) => {
        const response = await fetch(url, { credentials: 'include' });
        const bytes    = new Uint8Array(await response.arrayBuffer());

        if (bytes.length > max) {
            return null;
        }

        let binary = '';

        for (let i = 0; i < bytes.length; i += 0x8000) {
            binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        }

        return btoa(binary);
    }, { url, max: config.maxPdfMb * 1024 * 1024 });

    if (base64 === null) {
        throw new HttpError(413, `Response is larger than ${config.maxPdfMb} MB`);
    }

    return Buffer.from(base64, 'base64');
}

/**
 * Whether a response is a PDF, by content type or by the `%PDF-` file signature.
 *
 * @param {string} contentType The response content type ('' if unknown)
 * @param {Buffer} [body]      The response body, if available
 *
 * @return {boolean}
 */
export const isPdf = (contentType: string, body?: Buffer): boolean =>
    /application\/pdf/i.test(contentType) || (body !== undefined && body.subarray(0, 5).toString() === '%PDF-');

/**
 * Apply a custom method, body and headers, by intercepting requests inside Chrome (so they still leave from Chrome's
 * own network stack). Only switched on when needed: interception has a cost.
 *
 * - Headers are added to requests to the target URL's origin only, never to third-party requests. One exception cannot
 *   be prevented: Playwright re-applies them to any redirect such a request triggers, inside Chrome, even to another
 *   site. That is detected and added to `warnings`.
 * - The method and body apply to the first main-page request only; redirects then behave as in a browser (e.g. a 303
 *   after a POST is followed with a GET).
 *
 * @param {Page}          page     The tab, before navigating
 * @param {RenderOptions} options  The request options
 * @param {string[]}      warnings Filled in as the page loads, if headers reach another site
 *
 * @return {Promise<() => Promise<void>>} Removes the interception and its listener (for a tab that stays open)
 */
async function interceptRequests(
    page: Page,
    options: RenderOptions,
    warnings: string[],
): Promise<() => Promise<void>> {
    const leakedTo = new Set<string>();
    const custom   = options.method !== 'GET' || options.data !== '' || Object.keys(options.headers).length > 0;

    if (!custom) {
        return async () => {};
    }

    const origin   = new URL(options.url).origin;
    const modified = new Set<Request>();   // Requests continued with custom headers
    let   pending  = options.method !== 'GET';

    /**
     * Spot redirects that carried custom headers off-site.
     *
     * @param {Request} request A request the page made
     *
     * @return {void}
     */
    const onRequest = (request: Request): void => {
        const target = new URL(request.url()).origin;

        for (let from = request.redirectedFrom(); from; from = from.redirectedFrom()) {
            if (modified.has(from) && target !== origin && !leakedTo.has(target)) {
                leakedTo.add(target);
                warnings.push(
                    `Custom headers were sent to ${target}: a redirect from ${origin} led there, and Chrome keeps a `
                    + "request's headers across redirects",
                );
            }
        }
    };

    /**
     * Whether a URL is on the target origin.
     *
     * @param {URL} url The request URL
     *
     * @return {boolean}
     */
    const matcher = (url: URL): boolean => url.origin === origin;

    page.on('request', onRequest);

    await page.route(matcher, async (route, request) => {
        const first = pending && request.isNavigationRequest() && request.frame() === page.mainFrame();
        const extra = { ...options.headers };

        if (first && options.data && !('content-type' in extra)) {
            // A body with no stated type: JSON if it parses as JSON, otherwise a form submission
            let json = false;

            try {
                JSON.parse(options.data);
                json = true;
            } catch {
                // Not JSON
            }

            extra['content-type'] = json ? 'application/json' : 'application/x-www-form-urlencoded';
        }

        const overrides: { method?: string; postData?: string; headers?: Record<string, string> } = {};

        if (Object.keys(extra).length) {
            // Continuing with headers replaces them all, so start from what Chrome would have sent
            const sent    = Object.entries(await request.allHeaders()).filter(([name]) => !name.startsWith(':'));
            const current = Object.fromEntries(sent);

            overrides.headers = { ...current, ...extra };
        }

        if (overrides.headers && Object.keys(options.headers).length) {
            modified.add(request);
        }

        if (first) {
            pending          = false;
            overrides.method = options.method;

            if (options.data) {
                overrides.postData = options.data;
            }
        }

        await route.continue(overrides).catch(() => {});
    });

    return async () => {
        page.off('request', onRequest);
        await page.unroute(matcher).catch(() => {});
    };
}

// ---------------------------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------------------------

/**
 * Load a page and snapshot it: navigate, wait out any challenge, reject cookie banners, wait for `waitFor`, scroll,
 * wait, then capture HTML and visible text. Non-HTML responses (PDF, JSON, …) and downloads are captured as raw bytes
 * instead.
 *
 * @param {RenderOptions} options What to load, and how
 *
 * @return {Promise<Snapshot>}
 *
 * @throws {HttpError} 401 if a login is required or rejected, 502 if navigation fails, 504 if `waitFor` never
 *                     appears, 413 if a file is too large
 */
export async function render(options: RenderOptions): Promise<Snapshot>;
/**
 * Load a page as for a snapshot, then take a PNG screenshot instead.
 *
 * @param {RenderOptions}     options    What to load, and how
 * @param {ScreenshotOptions} screenshot Whole page instead of the viewport; or one element, by CSS selector
 *
 * @return {Promise<Buffer>} The PNG
 *
 * @throws {HttpError} 404 if `select` matches nothing, 415 if the URL is a download, or as for a snapshot
 */
export async function render(options: RenderOptions, screenshot: ScreenshotOptions): Promise<Buffer>;
export async function render(options: RenderOptions, screenshot?: ScreenshotOptions): Promise<Snapshot | Buffer> {
    return withPage({ proxy: options.proxy, auth: options.auth }, async (page) => {
        const watcher = watch(page);

        try {
            const result = await load(page, options, screenshot);

            if (!Buffer.isBuffer(result)) {
                result.diagnostics = await watcher.finish();
            }

            return result;
        } catch (error: unknown) {
            // Attach what was observed, so the `console` format can still report on a failed load
            const httpError = error instanceof HttpError
                ? error
                : new HttpError(500, error instanceof Error ? error.message : String(error));

            httpError.diagnostics = await watcher.finish();

            throw httpError;
        }
    });
}

/**
 * The message for a page that asked for an HTTP login we could not give.
 *
 * @param {RenderOptions} options The request options
 *
 * @return {string}
 */
function authMessage(options: RenderOptions): string {
    if (options.auth) {
        return `HTTP auth failed: the "${options.auth}" credentials were rejected, or are for a different origin`;
    }

    const names      = Object.keys(config.credentials);
    const configured = names.length ? ` (configured: ${names.join(', ')})` : '';

    return `The site requires an HTTP login (Basic/Digest). Use ?auth=<name> with a set from CREDENTIALS${configured}, `
        + 'or https://user:pass@host/ in the URL';
}

/** The latest main-frame document response, tracked while a page loads. */
interface Tracked {
    response: Response | null;
}

/**
 * The work behind render(), in an open tab; also a session's `goto`. Its listeners and request interception are
 * removed when it finishes, so it can be called again on the same tab.
 *
 * @param {Page}              page         The tab
 * @param {RenderOptions}     options      What to load, and how
 * @param {ScreenshotOptions} [screenshot] If given, take a PNG instead of a snapshot
 *
 * @return {Promise<Snapshot | Buffer>}
 *
 * @throws {HttpError} As described for render()
 */
export async function load(
    page: Page,
    options: RenderOptions,
    screenshot?: ScreenshotOptions,
): Promise<Snapshot | Buffer> {
    // Track the latest main-frame document: after a challenge clears, that is the real page
    const tracked: Tracked = { response: null };

    /**
     * Record a main-frame document response.
     *
     * @param {Response} response A response the page received
     *
     * @return {void}
     */
    const onResponse = (response: Response): void => {
        if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
            tracked.response = response;
        }
    };

    const warnings: string[] = [];

    page.on('response', onResponse);

    const stopIntercepting = await interceptRequests(page, options, warnings).catch(async (error: unknown) => {
        page.off('response', onResponse);

        throw error;
    });

    try {
        return await navigate(page, options, tracked, warnings, screenshot);
    } finally {
        page.off('response', onResponse);
        await stopIntercepting();
    }
}

/**
 * Navigate and capture, for load().
 *
 * @param {Page}              page         The tab
 * @param {RenderOptions}     options      What to load, and how
 * @param {Tracked}           tracked      The latest main-frame document response, kept up to date by load()
 * @param {string[]}          warnings     Warnings already raised (by the request interception)
 * @param {ScreenshotOptions} [screenshot] If given, take a PNG instead of a snapshot
 *
 * @return {Promise<Snapshot | Buffer>}
 *
 * @throws {HttpError} As described for render()
 */
async function navigate(
    page: Page,
    options: RenderOptions,
    tracked: Tracked,
    warnings: string[],
    screenshot?: ScreenshotOptions,
): Promise<Snapshot | Buffer> {
    const started = Date.now();

    // A URL that downloads (e.g. a PDF served as an attachment) never renders: capture the file
    const downloadPromise = page.waitForEvent('download', { timeout: options.timeout }).catch(() => null);

    const snapshot: Snapshot = {
        kind:        'html',
        finalUrl:    options.url,
        status:      0,
        blocked:     false,
        consent:     null,
        contentType: '',
        title:       '',
        html:        '',
        text:        '',
        body:        Buffer.alloc(0),
        renderMs:    0,
        diagnostics: null,
        warnings,
    };

    try {
        await page.goto(options.url, { waitUntil: options.waitUntil, timeout: options.timeout });
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);

        // A login challenge we had no credentials for (Chrome gives up rather than showing a dialog)
        if (message.includes('ERR_INVALID_AUTH_CREDENTIALS')) {
            throw new HttpError(401, authMessage(options));
        }

        if (!message.includes('Download is starting')) {
            throw new HttpError(502, `Navigation failed: ${message.split('\n')[0]}`);
        }

        const download = await downloadPromise;

        if (!download) {
            throw new HttpError(502, 'The URL started a download that never arrived');
        }

        snapshot.body        = await readDownload(download);
        snapshot.finalUrl    = download.url();
        snapshot.status      = 200;
        snapshot.kind        = isPdf('', snapshot.body) ? 'pdf' : 'raw';
        snapshot.contentType = snapshot.kind === 'pdf' ? 'application/pdf' : 'application/octet-stream';
        snapshot.title       = download.suggestedFilename();
        snapshot.renderMs    = Date.now() - started;

        if (screenshot) {
            throw new HttpError(415, 'The URL is a file download, which cannot be screenshotted');
        }

        log(`download ${options.url} -> ${snapshot.kind}, ${snapshot.body.length} bytes`);

        return snapshot;
    }

    snapshot.blocked = !(await waitOutChallenge(page));

    const finalResponse = tracked.response;

    snapshot.finalUrl    = page.url();
    snapshot.status      = finalResponse?.status() ?? 0;
    snapshot.contentType = finalResponse?.headers()['content-type'] ?? '';

    // Non-HTML documents (JSON, text, XML, PDF in Chrome's viewer): the raw body, not the viewer markup
    if (!snapshot.blocked && finalResponse && snapshot.contentType && !/html/i.test(snapshot.contentType)) {
        let body = await finalResponse.body().catch(() => null);

        // Headed Chrome shows PDFs in its viewer, and the body we get back is the viewer's wrapper
        // page. Fetch the real bytes from inside the page (Chrome's own network stack and cookies).
        if (/application\/pdf/i.test(snapshot.contentType) && !screenshot && !isPdf('', body ?? undefined)) {
            body = await fetchInPage(page, page.url());
        }

        if (body !== null && !screenshot) {
            if (body.length > config.maxPdfMb * 1024 * 1024) {
                throw new HttpError(413, `Response is larger than ${config.maxPdfMb} MB`);
            }

            snapshot.kind     = isPdf(snapshot.contentType, body) ? 'pdf' : 'raw';
            snapshot.body     = body;
            snapshot.renderMs = Date.now() - started;

            log(`${snapshot.kind} ${options.url} -> ${snapshot.status}, ${body.length} bytes`);

            return snapshot;
        }
    }

    if (options.consent && !snapshot.blocked) {
        const before = page.url();

        snapshot.consent = await handleConsent(page);

        // Some "reject" buttons are links that save the choice then redirect elsewhere (often the
        // home page), sometimes so fast that autoconsent's report of the click is lost with the
        // old page. So if a consent platform was found and the page moved, go back to the
        // requested URL: the consent cookie is set now, so the banner should be gone. (A URL change
        // with no consent platform is the site's own doing, e.g. a challenge redirecting to the
        // canonical URL, and is left alone.)
        const acted = snapshot.consent.cmp !== '' && snapshot.consent.result !== 'hidden';

        // Not for other methods: going back would repeat the request as a GET
        if (acted && page.url() !== before && options.method === 'GET') {
            log(`consent handling navigated to ${page.url()}; returning to ${options.url}`);

            await page.goto(options.url, { waitUntil: options.waitUntil, timeout: options.timeout }).catch(() => {});
            snapshot.blocked = !(await waitOutChallenge(page));

            const first   = snapshot.consent;
            const recheck = await handleConsent(page);

            // Nothing to dismiss on the way back means the rejection stuck
            snapshot.consent = recheck.result === 'none'
                ? { cmp: first.cmp, result: 'rejected', ms: first.ms + recheck.ms }
                : { ...recheck, ms: first.ms + recheck.ms };
        }
    }

    if (options.waitFor) {
        const target = page.locator(options.waitFor).first();

        await target.waitFor({ state: 'attached', timeout: options.timeout }).catch(() => {
            throw new HttpError(504, `Selector not found within ${options.timeout}ms: ${options.waitFor}`);
        });
    }

    if (options.scroll) {
        await scrollToBottom(page);
    }

    if (options.wait) {
        await page.waitForTimeout(options.wait);
    }

    // Final check: a challenge can reappear (e.g. after consent handling navigated)
    if (!snapshot.blocked && await isChallenge(page)) {
        snapshot.blocked = !(await waitOutChallenge(page));
    }

    snapshot.finalUrl = page.url();
    snapshot.status   = tracked.response?.status() ?? snapshot.status;
    snapshot.title    = await page.title().catch(() => '');

    const what    = screenshot ? 'screenshot' : 'render';
    const method  = options.method !== 'GET' ? `${options.method} ` : '';
    const blocked = snapshot.blocked ? ' BLOCKED' : '';
    const consent = snapshot.consent && snapshot.consent.result !== 'none'
        ? ` consent:${snapshot.consent.cmp}:${snapshot.consent.result}`
        : '';

    log(`${what} ${method}${options.url} -> ${snapshot.status}${blocked}${consent} ${Date.now() - started}ms`);

    if (screenshot) {
        if (screenshot.select) {
            const target = page.locator(screenshot.select).first();

            if (await target.count() === 0) {
                throw new HttpError(404, `No element matches: ${screenshot.select}`);
            }

            return await target.screenshot();
        }

        return await page.screenshot({ fullPage: screenshot.fullPage });
    }

    snapshot.html     = await safeContent(page);
    snapshot.text     = await page.evaluate(() => document.body?.innerText ?? '').catch(() => '');
    snapshot.renderMs = Date.now() - started;

    return snapshot;
}
