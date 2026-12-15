/**
 * Session actions, shared by the HTTP API (POST /session/<id>) and the MCP browser_* tools: navigate, take an
 * accessibility snapshot with element refs, click, type, read, screenshot, and so on.
 *
 * Elements are targeted by `ref`, from the latest snapshot (`[ref=e12]`), or by a CSS `selector`. Input goes through
 * human.ts, and page reads run in Patchright's isolated world, never the page's own.
 */
import type { Frame, Locator, Page, Request }                                          from 'patchright';
import { config, redact }                                                              from './config.ts';
import { buildRequest, convert, parseProfile }                                         from './fetch.ts';
import type { Format }                                                                 from './fetch.ts';
import { HttpError, isChallenge, load, safeContent, scrollToBottom, waitOutChallenge } from './render.ts';
import type { Snapshot }                                                               from './render.ts';
import { closeSession, openSession, withSession }                                      from './session.ts';
import type { Session }                                                                from './session.ts';

import {
    bringIntoView,
    clearField,
    clickTarget,
    hoverTarget,
    pressKey,
    sleep,
    typeText,
    wheelScroll,
} from './human.ts';

/** The actions a session takes. */
export const ACTIONS = [
    'goto',
    'snapshot',
    'click',
    'type',
    'press',
    'hover',
    'select',
    'scroll',
    'wait',
    'back',
    'forward',
    'reload',
    'read',
    'screenshot',
    'evaluate',
    'close',
] as const;

/** One of ACTIONS. */
export type Action = typeof ACTIONS[number];

/** Loosely-typed action input (from a JSON body or MCP arguments). */
export type ActionInput = Record<string, unknown>;

/** What an action returns. */
export interface ActionResult {
    /** The session, and what its tab shows now: url, title, and whatever the action adds (navigated, blocked, …). */
    info:         Record<string, unknown>;
    /** Text: a snapshot, a page read, or a script's result. */
    content?:     string;
    contentType?: string;
    /** A screenshot. */
    png?:         Buffer;
}

/** The largest script `evaluate` accepts, and the largest result it returns. */
const MAX_SCRIPT_CHARS = 100_000;
const MAX_RESULT_BYTES = 1024 * 1024;

/** Content types that are text, even when the body arrives as bytes. */
const TEXT_TYPES = /^(text\/|application\/(json|xml|.*\+xml|.*\+json|javascript))/i;

// ---------------------------------------------------------------------------------------------
// Input helpers
// ---------------------------------------------------------------------------------------------

/**
 * Read a boolean: 1 / true / yes / on (or a real boolean) is true.
 *
 * @param {unknown} value    The raw value
 * @param {boolean} fallback The default if the value is missing or empty
 *
 * @return {boolean}
 */
function bool(value: unknown, fallback: boolean): boolean {
    if (value === undefined || value === null || value === '') {
        return fallback;
    }

    return ['1', 'true', 'yes', 'on', true, 1].includes(value as string);
}

/**
 * Read an integer, clamped to min..max.
 *
 * @param {unknown} value    The raw value
 * @param {number}  fallback The default if the value is missing or not a number
 * @param {number}  min      The lower limit
 * @param {number}  max      The upper limit
 *
 * @return {number}
 */
function num(value: unknown, fallback: number, min: number, max: number): number {
    const parsed = parseInt(String(value ?? ''));

    return Number.isNaN(parsed) ? fallback : Math.max(min, Math.min(parsed, max));
}

/**
 * Read a string ('' if missing).
 *
 * @param {unknown} value The raw value
 *
 * @return {string}
 */
const str = (value: unknown): string => value === undefined || value === null ? '' : String(value);

/**
 * The element an action targets: by `ref` from the latest snapshot, or by CSS `selector` (the first match).
 *
 * @param {Page}        page  The tab
 * @param {ActionInput} input The action input
 *
 * @return {Promise<Locator>}
 *
 * @throws {HttpError} 400 if neither is given, 404 if a ref is not on the page (any more)
 */
async function target(page: Page, input: ActionInput): Promise<Locator> {
    const ref      = str(input.ref).replace(/^\[?ref=|\]$/g, '');
    const selector = str(input.selector);

    if (ref) {
        if (!/^(f\d+)?e\d+$/.test(ref)) {
            throw new HttpError(400, `Invalid ref "${ref}": use one from a snapshot, e.g. e12`);
        }

        const locator = page.locator(`aria-ref=${ref}`);
        const count   = await locator.count().catch(() => 0);

        if (count === 0) {
            throw new HttpError(404, `No element with ref ${ref} on the page now: take a new snapshot`);
        }

        return locator;
    }

    if (selector) {
        return page.locator(selector).first();
    }

    throw new HttpError(400, 'Give the element: a ref from a snapshot (e.g. "e12"), or a CSS selector');
}

// ---------------------------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------------------------

/**
 * The page's accessibility tree, for an agent: roles, names and states, with a ref on each element it can act on.
 *
 * @param {Page}   page    The tab
 * @param {number} timeout How long it may take, in ms
 *
 * @return {Promise<string>}
 */
async function ariaTree(page: Page, timeout: number): Promise<string> {
    return redact(await page.ariaSnapshot({ mode: 'ai', timeout }));
}

/**
 * The result of an action: the session, the tab's URL and title, anything the action adds, and the events since the
 * last action (new tabs, downloads). With `snapshot: true` in the input, the new snapshot too.
 *
 * @param {Session}                 session    The session
 * @param {ActionInput}             input      The action input
 * @param {number}                  timeout    How long a snapshot may take, in ms
 * @param {Record<string, unknown>} [extra={}] What the action adds
 *
 * @return {Promise<ActionResult>}
 */
async function result(
    session: Session,
    input: ActionInput,
    timeout: number,
    extra: Record<string, unknown> = {},
): Promise<ActionResult> {
    const page = session.page;
    const info = {
        session: session.id,
        url:     redact(page.url()),
        title:   await page.title().catch(() => ''),
        ...extra,
        notes:   session.events.splice(0),
    };

    if (bool(input.snapshot, false)) {
        return { info, content: await ariaTree(page, timeout), contentType: 'text/plain; charset=utf-8' };
    }

    return { info };
}

/**
 * Do something that may change the page (click, type, …), then let the page settle: wait for a navigation it started
 * (or a new tab it opened) to load, wait out any bot challenge, and give the network a moment to go quiet.
 *
 * @param {Session}             session The session
 * @param {ActionInput}         input   The action input
 * @param {number}              timeout How long a navigation may take, in ms
 * @param {() => Promise<void>} fn      The action
 *
 * @return {Promise<ActionResult>}
 */
async function changing(
    session: Session,
    input: ActionInput,
    timeout: number,
    fn: () => Promise<void>,
): Promise<ActionResult> {
    const page       = session.page;
    const before     = page.url();
    let   navigated  = false;
    let   navigating = false;

    /**
     * Note a navigation of the tab's main frame (committed: the new document is arriving).
     *
     * @param {Frame} frame The frame that navigated
     *
     * @return {void}
     */
    const onNavigated = (frame: Frame): void => {
        if (frame === page.mainFrame()) {
            navigated = true;
        }
    };

    /**
     * Note a navigation request of the tab's main frame (started, but maybe not yet committed).
     *
     * @param {Request} request A request the tab made
     *
     * @return {void}
     */
    const onRequest = (request: Request): void => {
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
            navigating = true;
        }
    };

    page.on('framenavigated', onNavigated);
    page.on('request', onRequest);

    try {
        await fn();
        await sleep(300);

        navigated ||= page.url() !== before;

        // A navigation that has started but not committed: wait for the new document
        if (navigating && !navigated) {
            await page.waitForEvent('framenavigated', {
                predicate: (frame) => frame === page.mainFrame(),
                timeout,
            }).catch(() => {});
        }
    } finally {
        page.off('framenavigated', onNavigated);
        page.off('request', onRequest);
    }

    navigated ||= page.url() !== before;

    const current = session.page;
    const newTab  = current !== page;
    let   blocked = false;

    if (navigated || newTab) {
        session.document = null;

        await domReady(current, timeout);

        if (await isChallenge(current)) {
            blocked = !(await waitOutChallenge(current));
        }
    }

    await current.waitForLoadState('networkidle', { timeout: 2000 }).catch(() => {});

    return await result(session, input, timeout, { navigated: navigated || newTab, blocked });
}

// ---------------------------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------------------------

/**
 * Load a URL in the session's tab, as a fetch does: challenge wait, cookie banner rejection, `waitFor`, `wait`.
 *
 * @param {Session}     session The session
 * @param {ActionInput} input   url, and optionally waitUntil, waitFor, wait, scroll, consent, headers, timeout
 *
 * @return {Promise<ActionResult>}
 *
 * @throws {HttpError} 400 for a bad URL or a method other than GET, or as for a fetch
 */
async function goto(session: Session, input: ActionInput): Promise<ActionResult> {
    if (input.method !== undefined && str(input.method).toUpperCase() !== 'GET') {
        throw new HttpError(400, 'A session navigates with GET: submit forms by clicking, or use a fetch for POST');
    }

    const request = buildRequest({
        ...input,
        format:  'markdown',
        url:     str(input.url),
        proxy:   session.profile.proxy,
        auth:    session.profile.auth,
        method:  'GET',
        data:    undefined,
    });

    const snapshot = await load(session.page, request) as Snapshot;
    const consent  = snapshot.consent;

    session.document = snapshot.kind === 'html' ? null : snapshot;

    return await result(session, input, request.timeout, {
        navigated: true,
        status:    snapshot.status,
        blocked:   snapshot.blocked,
        consent:   consent ? `${consent.result}${consent.cmp ? ` (${consent.cmp})` : ''}` : 'skipped',
        ...(snapshot.kind === 'html' ? {} : { document: snapshot.kind, contentType: snapshot.contentType }),
        ...(snapshot.warnings.length ? { warnings: snapshot.warnings.map(redact) } : {}),
    });
}

/**
 * Read the page as it is now, in the format asked for, converted as a fetch would be. A PDF, JSON or other non-HTML
 * document that `goto` loaded is read from what was downloaded.
 *
 * @param {Session}     session The session
 * @param {ActionInput} input   format (markdown, text or source), select, article
 * @param {number}      timeout How long it may take, in ms
 *
 * @return {Promise<ActionResult>}
 *
 * @throws {HttpError} 400 for an unknown format, 404 if `select` matches nothing, 415 for a binary document
 */
async function read(session: Session, input: ActionInput, timeout: number): Promise<ActionResult> {
    const page   = session.page;
    const format = str(input.format) || 'markdown';

    if (!['markdown', 'text', 'source'].includes(format)) {
        throw new HttpError(400, `Unknown format: ${format} (use markdown, text or source)`);
    }

    let snapshot: Snapshot;

    if (session.document && session.document.finalUrl === page.url()) {
        snapshot = session.document;
    } else {
        const html  = await safeContent(page);
        const text  = await page.evaluate(() => document.body?.innerText ?? '', undefined, { isolatedContext: true })
            .catch(() => '');
        const title = await page.title().catch(() => '');

        snapshot = {
            kind:        'html',
            finalUrl:    page.url(),
            status:      0,
            blocked:     false,
            consent:     null,
            contentType: 'text/html',
            title,
            html,
            text,
            body:        Buffer.alloc(0),
            renderMs:    0,
            diagnostics: null,
            warnings:    [],
        };
    }

    const converted = await convert(snapshot, {
        format:  format as Format,
        select:  str(input.select),
        article: bool(input.article, true),
    });

    if (Buffer.isBuffer(converted.body) && !TEXT_TYPES.test(converted.contentType)) {
        throw new HttpError(415, `The document is binary (${converted.contentType}): use a fetch to download it`);
    }

    const content = Buffer.isBuffer(converted.body) ? converted.body.toString('utf8') : converted.body;
    const out     = await result(session, {}, timeout);

    return { ...out, content, contentType: converted.contentType };
}

/**
 * Run a script in the page's isolated world: it sees the DOM, but not the page's own JavaScript (its variables and
 * functions), and the page cannot see it. The script is the body of an async function: `return` a value to get it
 * back, as JSON.
 *
 * @param {Session}     session The session
 * @param {ActionInput} input   script
 * @param {number}      timeout How long a snapshot may take, in ms
 *
 * @return {Promise<ActionResult>}
 *
 * @throws {HttpError} 400 if the script is missing or throws, 413 if it or its result is too large
 */
async function evaluate(session: Session, input: ActionInput, timeout: number): Promise<ActionResult> {
    const script = str(input.script);

    if (!script.trim()) {
        throw new HttpError(400, 'Give a script: the body of an async function, e.g. return document.title;');
    }

    if (script.length > MAX_SCRIPT_CHARS) {
        throw new HttpError(413, `The script is longer than ${MAX_SCRIPT_CHARS} characters`);
    }

    // The isolated world: never the page's main world, where it could be detected
    const value = await session.page.evaluate(`(async () => {\n${script}\n})()`, undefined, { isolatedContext: true })
        .catch((error: unknown) => {
            const message = error instanceof Error ? error.message.split('\n')[0] : String(error);

            throw new HttpError(400, `The script failed: ${message}`);
        });

    const json = JSON.stringify(value ?? null, null, 2) ?? 'null';

    if (Buffer.byteLength(json) > MAX_RESULT_BYTES) {
        throw new HttpError(413, `The result is larger than ${MAX_RESULT_BYTES / 1024 / 1024} MB`);
    }

    const out = await result(session, {}, timeout);

    return { ...out, content: json, contentType: 'application/json; charset=utf-8' };
}

/**
 * Wait for time to pass, an element to appear, or text to appear.
 *
 * @param {Session}     session The session
 * @param {ActionInput} input   ms, selector or text
 * @param {number}      timeout How long to wait for an element or text, in ms
 *
 * @return {Promise<ActionResult>}
 *
 * @throws {HttpError} 400 if none is given, 504 if the element or text does not appear in time
 */
async function waitFor(session: Session, input: ActionInput, timeout: number): Promise<ActionResult> {
    const page     = session.page;
    const selector = str(input.selector);
    const text     = str(input.text);

    if (selector || text) {
        const locator = selector ? page.locator(selector).first() : page.getByText(text).first();

        await locator.waitFor({ state: 'visible', timeout }).catch(() => {
            throw new HttpError(504, `Not visible within ${timeout}ms: ${selector || `the text "${text}"`}`);
        });
    } else if (input.ms !== undefined) {
        await sleep(num(input.ms, 0, 0, 30000));
    } else {
        throw new HttpError(400, 'Give what to wait for: ms, a CSS selector, or text');
    }

    return await result(session, input, timeout);
}

/**
 * Wait until the tab's document has been parsed (readyState is no longer "loading"), or the timeout passes. Asks the
 * page itself, from the isolated world: Playwright's own load-state waits can hang after a page is restored from the
 * back-forward cache.
 *
 * @param {Page}   page    The tab
 * @param {number} timeout How long to wait, in ms
 *
 * @return {Promise<void>}
 */
async function domReady(page: Page, timeout: number): Promise<void> {
    const deadline = Date.now() + timeout;

    while (Date.now() < deadline) {
        const state = await page.evaluate(() => document.readyState, undefined, { isolatedContext: true })
            .catch(() => 'loading');

        if (state !== 'loading') {
            return;
        }

        await sleep(100);
    }
}

/**
 * Wait until a tab's URL is no longer `before`, or the timeout passes.
 *
 * @param {Page}   page    The tab
 * @param {string} before  The URL to move away from
 * @param {number} timeout How long to wait, in ms
 *
 * @return {Promise<void>}
 */
async function urlChange(page: Page, before: string, timeout: number): Promise<void> {
    const deadline = Date.now() + timeout;

    while (page.url() === before && Date.now() < deadline) {
        await sleep(100);
    }
}

/**
 * Do one action on a session's current tab.
 *
 * @param {Session}     session The session
 * @param {Action}      action  The action
 * @param {ActionInput} input   Its arguments
 *
 * @return {Promise<ActionResult>}
 */
async function perform(session: Session, action: Action, input: ActionInput): Promise<ActionResult> {
    const page    = session.page;
    const timeout = num(input.timeout, config.defaultTimeout, 1000, 120000);

    switch (action) {
        case 'goto':
            return await goto(session, input);

        case 'snapshot': {
            const out = await result(session, {}, timeout);

            return { ...out, content: await ariaTree(page, timeout), contentType: 'text/plain; charset=utf-8' };
        }

        case 'click': {
            const locator = await target(page, input);
            const button  = str(input.button) || 'left';

            if (!['left', 'right', 'middle'].includes(button)) {
                throw new HttpError(400, `Unknown button: ${button} (use left, right or middle)`);
            }

            return await changing(session, input, timeout, () => clickTarget(page, locator, {
                button:  button as 'left' | 'right' | 'middle',
                double:  bool(input.double, false),
                timeout,
            }));
        }

        case 'type': {
            const locator = await target(page, input);
            const text    = str(input.text);

            return await changing(session, input, timeout, async () => {
                await clickTarget(page, locator, { button: 'left', double: false, timeout });

                if (bool(input.clear, true)) {
                    await clearField(page);
                }

                await typeText(page, text);

                if (bool(input.submit, false)) {
                    await pressKey(page, 'Enter');
                }
            });
        }

        case 'press': {
            const key = str(input.key);

            if (!key) {
                throw new HttpError(400, 'Give a key, e.g. Enter, Escape, ArrowDown or Control+A');
            }

            return await changing(session, input, timeout, async () => {
                await pressKey(page, key).catch((error: unknown) => {
                    throw new HttpError(400, error instanceof Error ? error.message.split('\n')[0] : String(error));
                });
            });
        }

        case 'hover': {
            const locator = await target(page, input);

            return await changing(session, input, timeout, async () => {
                await hoverTarget(page, locator, timeout);
            });
        }

        case 'select': {
            const locator = await target(page, input);
            const raw     = Array.isArray(input.values) ? input.values : [input.values ?? input.value];
            const values  = raw.filter((value) => value !== undefined && value !== null).map(String);

            if (!values.length) {
                throw new HttpError(400, 'Give the option(s) to select: values, by value or label');
            }

            return await changing(session, input, timeout, async () => {
                await hoverTarget(page, locator, timeout);
                await locator.selectOption(values, { timeout });
            });
        }

        case 'scroll':
            return await changing(session, input, timeout, async () => {
                if (input.ref || input.selector) {
                    await bringIntoView(page, await target(page, input), timeout);
                } else if (bool(input.bottom, false)) {
                    await scrollToBottom(page);
                } else {
                    const height = await page.evaluate(() => window.innerHeight, undefined, { isolatedContext: true })
                        .catch(() => 800);

                    await wheelScroll(page, num(input.by, Math.round(height * 0.8), -100000, 100000));
                }
            });

        case 'wait':
            return await waitFor(session, input, timeout);

        case 'back':
        case 'forward':
        case 'reload':
            return await changing(session, input, timeout, async () => {
                if (action === 'reload') {
                    await page.reload({ waitUntil: 'commit', timeout });

                    return;
                }

                // Playwright can miss a page restored from the back-forward cache, and wait for it until the timeout:
                // stop waiting once the URL has changed (changing() then waits for the page to load)
                const before = page.url();
                const moved  = action === 'back'
                    ? page.goBack({ waitUntil: 'commit', timeout })
                    : page.goForward({ waitUntil: 'commit', timeout });

                await Promise.race([moved.catch(() => null), urlChange(page, before, timeout)]);
            });

        case 'read':
            return await read(session, input, timeout);

        case 'screenshot': {
            const png = input.ref || input.selector
                ? await (await target(page, input)).screenshot({ timeout })
                : await page.screenshot({ fullPage: bool(input.fullPage, false), timeout });

            return { ...await result(session, {}, timeout), png };
        }

        case 'evaluate':
            return await evaluate(session, input, timeout);

        case 'close':
            await closeSession(session.id, 'closed by the client');

            return { info: { session: session.id, closed: true } };
    }
}

/**
 * Do an action on a session, after any it is already doing. Playwright errors become HTTP errors: 504 for a timeout,
 * 410 if the tab or browser closed.
 *
 * @param {string}      id    The session ID
 * @param {ActionInput} input The action (`action`) and its arguments
 *
 * @return {Promise<ActionResult>}
 *
 * @throws {HttpError} 400 for an unknown action or bad arguments, 404 / 410 for an unknown or ended session, and
 *                     action-specific errors
 */
export async function runAction(id: string, input: ActionInput): Promise<ActionResult> {
    const action = str(input.action);

    if (!(ACTIONS as readonly string[]).includes(action)) {
        throw new HttpError(400, `Unknown action: ${action || '(none)'} (use ${ACTIONS.join(', ')})`);
    }

    return await withSession(id, async (session) => {
        try {
            return await perform(session, action as Action, input);
        } catch (error: unknown) {
            if (error instanceof HttpError) {
                throw error;
            }

            const message = error instanceof Error ? error.message.split('\n')[0] : String(error);

            if (error instanceof Error && error.name === 'TimeoutError') {
                throw new HttpError(504, message);
            }

            if (/has been closed|Target closed/i.test(message)) {
                throw new HttpError(410, `The tab or browser closed: ${message}`);
            }

            throw new HttpError(500, message);
        }
    });
}

/**
 * Open a session, and load a URL in it if one is given.
 *
 * @param {ActionInput} input proxy, auth, and optionally url with goto's options
 *
 * @return {Promise<ActionResult>}
 *
 * @throws {HttpError} 400 for an unknown proxy or credential set, 429 if MAX_SESSIONS are open, or as for goto (the
 *                     message then gives the session ID, which stays open)
 */
export async function openBrowserSession(input: ActionInput): Promise<ActionResult> {
    const session = await openSession(parseProfile(input));

    if (!input.url) {
        return { info: { session: session.id, url: 'about:blank', title: '', notes: [] } };
    }

    try {
        return await runAction(session.id, { ...input, action: 'goto' });
    } catch (error: unknown) {
        if (error instanceof HttpError) {
            error.message += ` (session ${session.id} is open: try goto again, or close it)`;
        }

        throw error;
    }
}
