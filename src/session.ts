/**
 * Browser sessions: tabs held open across requests, so a client can navigate, click, type and read over several calls.
 *
 * A session lives in a profile's persistent browser (the same `Profile` as fetches), so it shares cookies and logins
 * with fetches and other sessions. Each holds one of the MAX_PAGES slots. At most MAX_SESSIONS are open at once; one is
 * closed after SESSION_IDLE seconds without an action, or SESSION_MAX seconds in all. Actions on one session run one at
 * a time.
 */
import { randomBytes }                   from 'node:crypto';
import type { BrowserContext, Page }     from 'patchright';
import { openPage }                      from './browser.ts';
import type { Profile }                  from './browser.ts';
import { config, log, redact }           from './config.ts';
import { HttpError }                     from './render.ts';
import type { Snapshot }                 from './render.ts';

/** How many ended sessions are remembered, to answer 410 rather than 404. */
const ENDED_MAX = 200;

/** One open session. */
export interface Session {
    id:        string;
    profile:   Profile;
    /** The tab actions apply to: the session's own, or the newest popup it opened. */
    page:      Page;
    /** The session's tabs, oldest first; `page` is the last. */
    tabs:      Page[];
    context:   BrowserContext;
    createdAt: number;
    lastUsed:  number;
    /** Actions running or queued. */
    busy:      number;
    /** The last action's promise: the next one waits for it. */
    queue:     Promise<unknown>;
    /** The last non-HTML document `goto` loaded (PDF, JSON, …), read back by `read` while the tab still shows it. */
    document:  Snapshot | null;
    /** Things that happened between actions (new tabs, downloads), reported with the next result. */
    events:    string[];
    /** Close the original tab and free its slot. */
    release:   () => Promise<void>;
    /** Remove the session's context listeners. */
    unlisten:  () => void;
}

/** An open session, for listings and the health endpoint. */
export interface SessionInfo {
    id:      string;
    profile: string;
    url:     string;
    ageS:    number;
    idleS:   number;
}

const sessions = new Map<string, Session>();
const ended    = new Map<string, string>();

/** Sessions being opened (counted against MAX_SESSIONS before they exist). */
let opening = 0;

/**
 * Describe a session.
 *
 * @param {Session} session The session
 *
 * @return {SessionInfo}
 */
function describe(session: Session): SessionInfo {
    const now = Date.now();

    return {
        id:      session.id,
        profile: session.profile.auth ? `${session.profile.proxy}+${session.profile.auth}` : session.profile.proxy,
        url:     redact(session.page.url()),
        ageS:    Math.round((now - session.createdAt) / 1000),
        idleS:   session.busy ? 0 : Math.round((now - session.lastUsed) / 1000),
    };
}

/**
 * The open sessions.
 *
 * @return {SessionInfo[]}
 */
export function listSessions(): SessionInfo[] {
    return [...sessions.values()].map(describe);
}

/**
 * Open a session: a fresh tab in the profile's browser, held open until closed or expired.
 *
 * @param {Profile} profile The proxy and credential set to use
 *
 * @return {Promise<Session>}
 *
 * @throws {HttpError} 429 if MAX_SESSIONS are already open
 */
export async function openSession(profile: Profile): Promise<Session> {
    if (sessions.size + opening >= config.maxSessions) {
        const open = listSessions().map((s) => `${s.id} (${s.url}, idle ${s.idleS}s)`).join(', ') || 'none yet';

        throw new HttpError(429, `Too many sessions (MAX_SESSIONS is ${config.maxSessions}). Close one first: ${open}`);
    }

    opening++;

    let opened;

    try {
        opened = await openPage(profile, true);
    } finally {
        opening--;
    }

    const { page, context, release } = opened;

    const now              = Date.now();
    const session: Session = {
        id:        `s_${randomBytes(6).toString('hex')}`,
        profile,
        page,
        tabs:      [page],
        context,
        createdAt: now,
        lastUsed:  now,
        busy:      0,
        queue:     Promise.resolve(),
        document:  null,
        events:    [],
        release,
        unlisten:  () => {},
    };

    session.unlisten = listen(session);
    sessions.set(session.id, session);
    log(`session ${session.id} opened [${describe(session).profile}]`);

    return session;
}

/**
 * Follow a session's tabs: a popup it opens becomes the tab actions apply to; when that closes, the one before it
 * does. Downloads are reported, then cancelled. If the browser closes, the session ends.
 *
 * @param {Session} session The session
 *
 * @return {() => void} Removes the listeners
 */
function listen(session: Session): () => void {
    /**
     * Watch a tab for downloads and closing.
     *
     * @param {Page} tab One of the session's tabs
     *
     * @return {void}
     */
    const watchTab = (tab: Page): void => {
        tab.on('download', (download) => {
            session.events.push(`A download started (${download.suggestedFilename()}); downloads are not kept`);
            download.cancel().catch(() => {});
        });

        tab.on('close', () => {
            session.tabs = session.tabs.filter((t) => t !== tab);

            if (session.page !== tab || !sessions.has(session.id)) {
                return;
            }

            const previous = session.tabs.at(-1);

            if (previous) {
                session.page = previous;
                session.events.push(`The tab closed; back on the previous tab (${redact(previous.url())})`);
            } else {
                closeSession(session.id, 'its tab closed').catch(() => {});
            }
        });
    };

    /**
     * Adopt a new tab if one of the session's tabs opened it.
     *
     * @param {Page} tab A new tab in the browser (it may belong to a fetch or another session)
     *
     * @return {Promise<void>}
     */
    const onPage = async (tab: Page): Promise<void> => {
        const opener = await tab.opener().catch(() => null);

        if (!opener || !session.tabs.includes(opener) || !sessions.has(session.id)) {
            return;
        }

        session.tabs.push(tab);
        session.page = tab;
        watchTab(tab);
        session.events.push(`A new tab opened (${redact(tab.url()) || 'loading'}); actions now apply to it`);
    };

    /**
     * End the session when its browser closes.
     *
     * @return {void}
     */
    const onClose = (): void => {
        closeSession(session.id, 'the browser closed').catch(() => {});
    };

    watchTab(session.page);
    session.context.on('page', onPage);
    session.context.on('close', onClose);

    return () => {
        session.context.off('page', onPage);
        session.context.off('close', onClose);
    };
}

/**
 * Close a session and its tabs, and free its slot. Does nothing if it is already closed.
 *
 * @param {string} id     The session ID
 * @param {string} reason Why, for the log and for later requests to it
 *
 * @return {Promise<void>}
 */
export async function closeSession(id: string, reason: string): Promise<void> {
    const session = sessions.get(id);

    if (!session) {
        return;
    }

    sessions.delete(id);
    ended.set(id, reason);

    if (ended.size > ENDED_MAX) {
        ended.delete(ended.keys().next().value as string);
    }

    session.unlisten();

    // The original tab (closed by release(), which also frees the slot) and any popups
    await Promise.all(session.tabs.map((tab) => tab.close().catch(() => {})));
    await session.release();

    log(`session ${id} closed (${reason})`);
}

/**
 * Run work on a session, after any action already running on it, keeping it alive meanwhile.
 *
 * @template T
 *
 * @param {string}                         id The session ID
 * @param {(session: Session) => Promise<T>} fn The work
 *
 * @return {Promise<T>} Whatever `fn` returns
 *
 * @throws {HttpError} 404 for an unknown session, 410 for one that has ended
 */
export async function withSession<T>(id: string, fn: (session: Session) => Promise<T>): Promise<T> {
    const session = sessions.get(id);

    if (!session) {
        const reason = ended.get(id);

        if (reason) {
            throw new HttpError(410, `Session ${id} has ended (${reason}): open a new one`);
        }

        throw new HttpError(404, `No session ${id}: open one first`);
    }

    session.busy++;

    const run = session.queue.catch(() => {}).then(async () => {
        if (!sessions.has(id)) {
            throw new HttpError(410, `Session ${id} has ended (${ended.get(id) ?? 'closed'}): open a new one`);
        }

        session.lastUsed = Date.now();

        return await fn(session);
    });

    session.queue = run;

    try {
        return await run;
    } finally {
        session.busy--;
        session.lastUsed = Date.now();
    }
}

/**
 * Close every session (on shutdown).
 *
 * @return {Promise<void>}
 */
export async function closeAllSessions(): Promise<void> {
    await Promise.all([...sessions.keys()].map((id) => closeSession(id, 'shutting down')));
}

/**
 * Every 30 seconds, close sessions that have been idle for SESSION_IDLE, or open for SESSION_MAX. A session in the
 * middle of an action is left until it finishes.
 */
setInterval(() => {
    const now = Date.now();

    for (const session of sessions.values()) {
        if (session.busy) {
            continue;
        }

        if (config.sessionMax > 0 && now - session.createdAt > config.sessionMax * 1000) {
            closeSession(session.id, `open for SESSION_MAX (${config.sessionMax}s)`).catch(() => {});
        } else if (config.sessionIdle > 0 && now - session.lastUsed > config.sessionIdle * 1000) {
            closeSession(session.id, `idle for SESSION_IDLE (${config.sessionIdle}s)`).catch(() => {});
        }
    }
}, 30_000).unref();
