/**
 * Browser lifecycle.
 *
 * One persistent Chrome context per "profile": `default` (direct, or via $PROXY), plus one for each named proxy in
 * $PROXIES and each credential set in $CREDENTIALS that is used. Each has its own profile directory: clearance cookies
 * such as cf_clearance are tied to the IP address they were issued to, and Playwright only allows one set of HTTP
 * credentials per context.
 *
 * Contexts are restarted after RESTART_HOURS or RESTART_PAGES (Chrome leaks memory over long uptimes). A restart waits
 * for that context's open pages to finish; new pages wait for the restart. Proxy contexts that sit idle are closed to
 * save memory.
 */
import fs                            from 'node:fs';
import os                            from 'node:os';
import path                          from 'node:path';
import { chromium }                  from 'patchright';
import type { BrowserContext, Page } from 'patchright';
import { config, log }               from './config.ts';

const IDLE_CLOSE_MS = 15 * 60 * 1000;

/** Which browser to use. */
export interface Profile {
    /** A proxy name ('default' for none, or $PROXY). */
    proxy: string;
    /** A credential set name ('' for none). */
    auth:  string;
}

/** The options chromium.launchPersistentContext takes. */
export type LaunchOptions = NonNullable<Parameters<typeof chromium.launchPersistentContext>[1]>;

/** A proxy, in the form Playwright wants. */
interface ProxySettings {
    server:    string;
    username?: string;
    password?: string;
}

/** One running browser, for the health endpoint. */
interface BrowserStats {
    profile:   string;
    proxied:   boolean;
    auth:      string | undefined;
    /** Pages opened since launch. */
    pages:     number;
    /** Pages open right now. */
    active:    number;
    uptimeMin: number;
}

/** Browser statistics, for the health endpoint. */
export interface Stats {
    /** Pages open right now, across all browsers. */
    active:   number;
    /** Requests waiting for a MAX_PAGES slot. */
    queued:   number;
    browsers: BrowserStats[];
}

interface State {
    /** 'default', '<proxy>', 'default+<auth>' or '<proxy>+<auth>'. */
    name:       string;
    proxyName:  string;
    /** The proxy URL, '' for a direct connection. */
    proxy:      string;
    /** The credential set name, '' for none. */
    auth:       string;
    context:    Promise<BrowserContext> | null;
    launchedAt: number;
    /** Pages opened since launch. */
    pages:      number;
    /** Pages open right now. */
    active:     number;
    /** Sessions open right now (each also counts in `active`). */
    sessions:   number;
    lastUsed:   number;
    /** Waiting for active to reach 0. */
    drained:    (() => void)[];
    restarting: Promise<void> | null;
}

const states = new Map<string, State>();

// ---------------------------------------------------------------------------------------------
// Global concurrency limit (across all profiles)
// ---------------------------------------------------------------------------------------------

let activeTotal = 0;

const queue: (() => void)[] = [];

/**
 * Take one of the MAX_PAGES slots, waiting in a queue if they are all in use.
 *
 * @return {Promise<void>} Resolves once a slot is held
 */
async function acquireSlot(): Promise<void> {
    if (activeTotal >= config.maxPages) {
        await new Promise<void>((resolve) => queue.push(resolve));
    }

    activeTotal++;
}

/**
 * Give a slot back, waking the next queued request.
 *
 * @return {void}
 */
function releaseSlot(): void {
    activeTotal--;
    queue.shift()?.();
}

/**
 * Browser statistics, for the health endpoint.
 *
 * @return {Stats} Open and queued page counts, and one entry per running browser
 */
export function stats(): Stats {
    return {
        active:   activeTotal,
        queued:   queue.length,
        browsers: [...states.values()].filter((s) => s.context).map((s) => ({
            profile:   s.name,
            proxied:   Boolean(s.proxy),
            auth:      s.auth || undefined,
            pages:     s.pages,
            active:    s.active,
            uptimeMin: Math.round((Date.now() - s.launchedAt) / 60000),
        })),
    };
}

// ---------------------------------------------------------------------------------------------
// Launch / restart
// ---------------------------------------------------------------------------------------------

/**
 * Split a proxy URL into the form Playwright wants: server, plus credentials separately.
 *
 * @param {string} proxy The proxy URL, e.g. http://user:pass@host:8080
 *
 * @return {ProxySettings}
 */
function parseProxy(proxy: string): ProxySettings {
    const url                = new URL(proxy);
    const out: ProxySettings = { server: `${url.protocol}//${url.host}` };

    if (url.username) {
        out.username = decodeURIComponent(url.username);
        out.password = decodeURIComponent(url.password);
    }

    return out;
}

/**
 * Remove a profile's lock if the Chrome that took it is gone. Chrome's lock (SingletonLock, a link to "<host>-<pid>")
 * outlives a container that was stopped without Chrome closing; Chrome then sees "another computer" and refuses the
 * profile for good. A lock held by a Chrome that is still running here is left alone.
 *
 * @param {string} dir The profile directory
 *
 * @return {void}
 */
export function clearStaleLock(dir: string): void {
    let target: string;

    try {
        target = fs.readlinkSync(path.join(dir, 'SingletonLock'));
    } catch {
        return;
    }

    const at   = target.lastIndexOf('-');
    const host = target.slice(0, at);
    const pid  = Number(target.slice(at + 1));

    if (host === os.hostname() && Number.isInteger(pid) && isRunning(pid)) {
        return;
    }

    for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
        fs.rmSync(path.join(dir, name), { force: true });
    }

    log(`removed a stale Chrome lock from ${dir} (left by ${target})`);
}

/**
 * Whether a process is running here.
 *
 * @param {number} pid The process ID
 *
 * @return {boolean}
 */
function isRunning(pid: number): boolean {
    try {
        process.kill(pid, 0);

        return true;
    } catch (error: unknown) {
        // EPERM: it exists, but belongs to someone else
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/**
 * Patchright's recommended stealth setup: real Chrome, headed, no viewport / UA / header overrides. Shared with
 * youtube.ts, which keeps its own browser.
 *
 * @param {string} proxy Proxy URL, '' for a direct connection
 *
 * @return {LaunchOptions} Options for chromium.launchPersistentContext
 */
export function stealthOptions(proxy: string): LaunchOptions {
    return {
        channel:  'chrome',
        headless: false,
        viewport: null,
        proxy:    proxy ? parseProxy(proxy) : undefined,
        args:     [
            // No window manager under Xvfb, so size the window to the screen explicitly
            `--window-size=${config.screenWidth},${config.screenHeight}`,
            '--window-position=0,0',
            // No GPU in the container: software WebGL (a missing WebGL context is a bot signal)
            '--enable-unsafe-swiftshader',
            '--use-angle=swiftshader',
        ],

        // server.ts closes the browsers on these. Patchright's own handlers would start closing them
        // too, and a second close of a closing browser kills it, leaving its profile unsaved.
        handleSIGINT:  false,
        handleSIGTERM: false,
    };
}

/**
 * Launch Chrome for a profile, with Patchright's recommended stealth setup, and record it in the profile's state. If
 * the context later closes (crash or restart), the state is cleared so the next request relaunches it.
 *
 * @param {State} state The profile's state
 *
 * @return {Promise<BrowserContext>}
 */
function launch(state: State): Promise<BrowserContext> {
    const dir = config.profileDir
        + (state.proxyName !== 'default' ? `-${state.proxyName}` : '')
        + (state.auth ? `-auth-${state.auth}` : '');

    const proxied = state.proxy ? ', proxied' : '';
    const auth    = state.auth ? `, HTTP auth for ${config.credentials[state.auth].origin}` : '';

    log(`launching Chrome [${state.name}] (profile: ${dir}${proxied}${auth})`);
    clearStaleLock(dir);

    state.launchedAt = Date.now();
    state.pages      = 0;

    const promise = chromium.launchPersistentContext(dir, {
        ...stealthOptions(state.proxy),
        // Answers Basic and Digest challenges, from the credential set's origin only
        httpCredentials: state.auth ? { ...config.credentials[state.auth], send: 'unauthorized' } : undefined,
    }).then((context) => {
        context.on('close', () => {
            if (state.context === promise) {
                log(`Chrome [${state.name}] closed; it will be relaunched on the next request`);
                state.context = null;
            }
        });

        return context;
    }).catch((error: unknown) => {
        state.context = null;

        throw error;
    });

    state.context = promise;

    return promise;
}

/**
 * Whether a profile's browser has passed RESTART_HOURS of uptime or RESTART_PAGES pages.
 *
 * @param {State} state The profile's state
 *
 * @return {boolean}
 */
function restartDue(state: State): boolean {
    return (config.restartHours > 0 && Date.now() - state.launchedAt > config.restartHours * 3600_000)
        || (config.restartPages > 0 && state.pages >= config.restartPages);
}

/**
 * Close a profile's browser once its open pages have finished, so the next request relaunches it. Concurrent callers
 * share the same restart.
 *
 * @param {State}  state  The profile's state
 * @param {string} reason Why it is restarting, for the log
 *
 * @return {Promise<void>} Resolves once the old browser is closed
 */
async function restart(state: State, reason: string): Promise<void> {
    if (!state.restarting) {
        state.restarting = (async () => {
            if (state.active > 0) {
                log(`Chrome [${state.name}] restart pending (${reason}); waiting for ${state.active} page(s)`);
                await new Promise<void>((resolve) => state.drained.push(resolve));
            }

            log(`restarting Chrome [${state.name}] (${reason})`);

            const old = state.context;

            state.context = null;
            await (await old?.catch(() => null))?.close().catch(() => {});
        })().finally(() => {
            state.restarting = null;
        });
    }

    await state.restarting;
}

/**
 * Get a profile's state, creating it on first use.
 *
 * @param {Profile} profile The proxy and credential set names
 *
 * @return {State}
 *
 * @throws {Error} If the proxy or credential set is not configured
 */
function getState(profile: Profile): State {
    const name  = profile.auth ? `${profile.proxy}+${profile.auth}` : profile.proxy;
    let   state = states.get(name);

    if (!state) {
        const proxy = profile.proxy === 'default' ? config.proxy : config.proxies[profile.proxy];

        if (proxy === undefined) {
            throw new Error(`Unknown proxy: ${profile.proxy}`);
        }

        if (profile.auth && !config.credentials[profile.auth]) {
            throw new Error(`Unknown credentials: ${profile.auth}`);
        }

        state = {
            name,
            proxyName:  profile.proxy,
            proxy,
            auth:       profile.auth,
            context:    null,
            launchedAt: 0,
            pages:      0,
            active:     0,
            sessions:   0,
            lastUsed:   0,
            drained:    [],
            restarting: null,
        };
        states.set(name, state);
    }

    return state;
}

/**
 * The names of the configured proxies.
 *
 * @return {string[]}
 */
export function proxyNames(): string[] {
    return Object.keys(config.proxies);
}

// ---------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------

/** A tab opened by openPage, and how to give it back. */
export interface OpenedPage {
    page:    Page;
    context: BrowserContext;
    /** Close the tab and free its slot. Safe to call more than once. */
    release: () => Promise<void>;
}

/**
 * Open a fresh tab in the given profile's browser, holding one of the MAX_PAGES slots until it is released. Restarts or
 * launches the browser first if needed. A restart is not started while the profile has sessions open: closing the
 * browser would end them, so it waits until they have all closed.
 *
 * @param {Profile} profile         The proxy and credential set to use
 * @param {boolean} [session=false] Whether the tab is a session's, held open across requests
 *
 * @return {Promise<OpenedPage>}
 */
export async function openPage(profile: Profile, session = false): Promise<OpenedPage> {
    const state = getState(profile);

    await acquireSlot();

    let context: BrowserContext;
    let page: Page;

    try {
        if (state.restarting) {
            await state.restarting;
        }

        if (state.context && state.sessions === 0 && restartDue(state)) {
            const reason = state.pages >= config.restartPages
                ? `${state.pages} pages`
                : `${config.restartHours}h uptime`;

            await restart(state, reason);
        }

        context = await (state.context ?? launch(state));
        page    = await context.newPage();
    } catch (error: unknown) {
        releaseSlot();

        throw error;
    }

    state.active++;
    state.pages++;
    state.lastUsed = Date.now();

    if (session) {
        state.sessions++;
    }

    let released = false;

    /**
     * Close the tab, update the profile's counts and free the slot (once).
     *
     * @return {Promise<void>}
     */
    const release = async (): Promise<void> => {
        if (released) {
            return;
        }

        released = true;

        await page.close().catch(() => {});
        state.active--;
        state.lastUsed = Date.now();

        if (session) {
            state.sessions--;
        }

        if (state.active === 0) {
            state.drained.splice(0).forEach((resolve) => resolve());
        }

        releaseSlot();
    };

    return { page, context, release };
}

/**
 * Run `fn` with a fresh tab in the given profile's browser, then close the tab. Holds one of the MAX_PAGES slots
 * throughout, and restarts or launches the browser first if needed.
 *
 * @template T
 *
 * @param {Profile}                                             profile The proxy and credential set to use
 * @param {(page: Page, context: BrowserContext) => Promise<T>} fn      The work to do with the tab
 *
 * @return {Promise<T>} Whatever `fn` returns
 */
export async function withPage<T>(
    profile: Profile,
    fn: (page: Page, context: BrowserContext) => Promise<T>,
): Promise<T> {
    const { page, context, release } = await openPage(profile);

    try {
        return await fn(page, context);
    } finally {
        await release();
    }
}

/**
 * Start the default browser now, so the first request is not slow.
 *
 * @return {void}
 */
export function warmUp(): void {
    launch(getState({ proxy: 'default', auth: '' }))
        .catch((error: unknown) => log('initial browser launch failed:', error));
}

/**
 * Every minute, close proxy and credential browsers that have been idle for IDLE_CLOSE_MS.
 */
setInterval(() => {
    for (const state of states.values()) {
        const idle = state.active === 0 && Date.now() - state.lastUsed > IDLE_CLOSE_MS;

        if (state.name !== 'default' && state.context && idle) {
            log(`closing idle Chrome [${state.name}]`);

            const old = state.context;

            state.context = null;
            old.then((context) => context.close()).catch(() => {});
        }
    }
}, 60_000).unref();

/**
 * Restart one browser now (from the admin page): it closes once its open pages have finished, ending any sessions in
 * it, and the next request launches it again.
 *
 * @param {string} name The browser's profile name, as stats() gives it
 *
 * @return {Promise<void>} Resolves once the old browser is closed
 *
 * @throws {Error} If no browser of that name is running
 */
export async function restartBrowser(name: string): Promise<void> {
    const state = states.get(name);

    if (!state?.context) {
        throw new Error(`No browser [${name}] is running`);
    }

    await restart(state, 'asked to on the admin page');
}

/**
 * Close every browser (on shutdown).
 *
 * @return {Promise<void>}
 */
export async function closeAll(): Promise<void> {
    await Promise.all([...states.values()].map(async (state) => {
        await (await state.context?.catch(() => null))?.close().catch(() => {});
    }));
}
