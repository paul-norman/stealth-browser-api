/**
 * YouTube PO tokens ("proof of origin"), minted in this real Chrome, for SABR streaming in uTube.
 *
 *   GET    /youtube/minters              The minters that are open
 *   POST   /youtube/minters              Open one. {"fresh": true} clears YouTube's cookies first
 *   POST   /youtube/minters/<id>/mint    {"contentBinding": "<video id>"} → {"poToken": "…"}
 *   DELETE /youtube/minters/<id>         Close one
 *
 * A minter is one youtube.com tab in which BotGuard (Google's attestation VM) has run once. Its snapshot of the browser
 * is swapped for an integrity token (valid ~12 h), and BotGuard leaves a minting function in the tab that turns a
 * content binding (a video ID) into a PO token without any further network traffic. Tokens only work together with the
 * tab's visitor data, which is returned when the minter opens.
 *
 * jsdom attestations are rejected by YouTube (since about December 2026); real Chrome's pass. Even so, some of real
 * Chrome's integrity tokens come out with a length YouTube rejects (92): such a minter is replaced by one more
 * attestation before the client sees it (YOUTUBE_BAD_IT_LENGTHS).
 *
 * Stealth: BotGuard runs in the page's main world, as YouTube's own would. The code is injected with the page's script
 * nonce, keeps its state in a closure (no globals), and is reached through DOM events with random names. Nothing else
 * runs in the main world.
 *
 * The tabs live in their own browser and profile (`<PROFILE_DIR>-youtube`), outside MAX_PAGES and the periodic
 * restarts, so a restart can never take a minter away mid-stream. The browser closes once it has had no minters for 15
 * minutes. Use the same internet connection as the client that streams: YouTube expects tokens to come from the address
 * that plays.
 */
import { randomBytes }                          from 'node:crypto';
import fs                                       from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { chromium }                             from 'patchright';
import type { BrowserContext, Page }            from 'patchright';
import { clearStaleLock, stealthOptions }       from './browser.ts';
import { config, log }                          from './config.ts';
import { handleConsent }                        from './consent.ts';
import { HttpError }                            from './render.ts';

const ATTEST_TIMEOUT_MS = 60_000;
const MINT_TIMEOUT_MS   = 10_000;
const IDLE_CLOSE_MS     = 15 * 60_000;
const MAX_BODY_BYTES    = 64 * 1024;
const HISTORY_KEEP      = 20;

/**
 * Integrity token lengths YouTube has rejected every time (YOUTUBE_BAD_IT_LENGTHS): 92, from December 2026
 * (bgutil-ytdlp-pot-provider#285; the good ones were 84 and 88). About half of all attestations came out like that,
 * apparently at random, so a minter whose token has such a length is replaced by one more attestation before the
 * client sees it.
 */
const BAD_IT_LENGTHS: ReadonlySet<number> = new Set(config.youtubeBadIts);

interface Minter {
    id:          string;
    page:        Page;
    /** The event name the page script listens on. */
    request:     string;
    /** The event name the page script replies with. */
    reply:       string;
    visitorData: string;
    /** The integrity token's length (it is never shown). */
    itLength:    number;
    createdAt:   number;
    /** When the integrity token runs out, as a Date.now() timestamp. */
    expiresAt:   number;
    /** Tokens minted so far. */
    mints:       number;
}

/** A minter's public description (never its tokens). */
interface MinterDescription {
    id:                   string;
    integrityTokenLength: number;
    ageSecs:              number;
    expiresInSecs:        number;
    mints:                number;
}

/** One attestation (a minter opening), for the admin page. */
export interface Attestation {
    /** When it finished, as a Date.now() timestamp. */
    at:        number;
    ok:        boolean;
    /** The integrity token's length, when it worked. */
    itLength?: number;
    secs:      number;
    /** Whether YouTube's cookies were cleared first. */
    fresh:     boolean;
    /** A test from the admin page (closed again at once). */
    test:      boolean;
    /** A second attestation, after the first one's integrity token had a length YouTube rejects. */
    retry:     boolean;
    error?:    string;
}

/** The YouTube browser in detail, for the admin page. */
export interface YouTubeAdmin {
    /** Whether the YouTube browser is running. */
    browser:      boolean;
    profileDir:   string;
    /** Whether the profile directory exists (it doesn't after a reset, until the browser starts again). */
    profile:      boolean;
    maxMinters:   number;
    minters:      MinterDescription[];
    /** The last attestations, newest first. */
    attestations: Attestation[];
}

/** Minter counts, for the health endpoint. */
export interface YouTubeStats {
    /** Whether the YouTube browser is running. */
    browser: boolean;
    minters: number;
}

/** The part of the page's Trusted Types API used to inject the page script. */
interface TrustedTypes {
    createPolicy: (name: string, policy: object) => { createScript: (code: string) => string };
}

const minters = new Map<string, Minter>();
const history: Attestation[] = [];

let context: Promise<BrowserContext> | null = null;
let emptySince                              = Date.now();
let opening: Promise<unknown>               = Promise.resolve();
/** Minters being opened right now: the browser isn't idle while there are any. */
let openingNow                              = 0;

/**
 * The script run in the page's main world. It does nothing until asked through the `request` event: `attest` runs
 * BotGuard and keeps the minting function in its closure; `mint` uses it. Every answer goes back as a `reply` event
 * whose detail is a JSON string carrying the request id.
 *
 * Kept as plain JavaScript in a string: it is not part of this program and must not change when the TypeScript does.
 * Being inside a template literal, it cannot use template literals itself.
 *
 * KEY and REQUEST_KEY are not secrets: they are the public API key and request key of BotGuard (Google's attestation
 * API), the same ones YouTube's own web player sends, and are also published in BgUtils (src/utils/constants.ts).
 */
const PAGE_SCRIPT = String.raw`(() => {
    const REQUEST     = '%REQUEST%';
    const REPLY       = '%REPLY%';
    const POLICY      = '%POLICY%';
    const KEY         = 'AIzaSyDyT5W0Jh49F30Pqqtyfdf7pDLFKLJoAnw';
    const REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';

    let mint = null;

    const reply  = (o) => document.dispatchEvent(new CustomEvent(REPLY, { detail: JSON.stringify(o) }));
    const toB64  = (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_');
    const within = (promise, ms, what) => Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(what + ' timed out')), ms)),
    ]);

    const fromB64 = (s) => {
        const binary = atob(s.replace(/-/g, '+').replace(/_/g, '/').replace(/\./g, '='));

        return Uint8Array.from(binary, (c) => c.charCodeAt(0));
    };

    // The challenge is embedded in the page as window.ytAtN({...}), in loose JS object syntax
    const looseJson = (text) => {
        let s = text.replace(/\\x([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));

        s = s.replace(/,\s*([\]}])/g, '$1');
        s = s.replace(/'((?:[^'\\]|\\[\s\S])*)'/g, (_, inner) => JSON.stringify(inner.replace(/\\'/g, "'")));
        s = s.replace(/([{,]\s*)([a-zA-Z0-9_$]+)\s*:/g, '$1"$2":');

        const out = JSON.parse(s);

        for (const k in out) {
            const v = out[k];

            if (typeof v === 'string' && /^\s*[[{]/.test(v)) {
                try {
                    out[k] = JSON.parse(v);
                } catch {
                    // Not JSON after all: keep the string
                }
            }
        }

        return out;
    };

    const findChallenge = (html) => html.match(/window\.ytAtN\(\s*({[\s\S]*?})\s*\)/)?.[1];

    async function attest() {
        let html = document.documentElement.innerHTML;
        let raw  = findChallenge(html);

        if (!raw) {
            html = await (await fetch('/')).text();
            raw  = findChallenge(html);
        }

        if (!raw) {
            throw new Error('no BotGuard challenge on the page');
        }

        const challenge = looseJson(raw).R?.bgChallenge;

        if (!challenge?.program || !challenge.globalName) {
            throw new Error('unexpected BotGuard challenge');
        }

        let src = challenge.interpreterUrl?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;

        if (!src) {
            throw new Error('no BotGuard interpreter URL');
        }

        if (src.startsWith('//')) {
            src = 'https:' + src;
        }

        await new Promise((resolve, reject) => {
            const s     = document.createElement('script');
            const nonce = document.querySelector('script[nonce]')?.nonce;

            if (nonce) {
                s.nonce = nonce;
            }

            // YouTube enforces Trusted Types: a script URL must come through a policy
            s.src = window.trustedTypes
                ? trustedTypes.createPolicy(POLICY, { createScriptURL: (u) => u }).createScriptURL(src)
                : src;
            s.onload  = resolve;
            s.onerror = () => reject(new Error('the BotGuard interpreter failed to load'));
            document.head.append(s);
        });

        const vm = window[challenge.globalName];

        if (!vm?.a) {
            throw new Error('BotGuard is unavailable');
        }

        let setUp;

        const fns = new Promise((resolve) => {
            setUp = (snapshot) => resolve(snapshot);
        });
        const noop = () => {};

        await vm.a(
            challenge.program,
            setUp,
            true,
            undefined,
            noop,
            [[], []],
            undefined,
            false,
            [noop, noop, noop, noop, noop],
        );

        const snapshotFn = await within(fns, 10000, 'BotGuard setup');
        const signals    = [];
        const snapshot   = await within(
            new Promise((resolve) => snapshotFn(resolve, [undefined, undefined, signals, undefined])),
            10000,
            'BotGuard snapshot',
        );

        const res = await fetch('/api/jnn/v1/GenerateIT', {
            method:  'POST',
            headers: {
                'content-type':   'application/json+protobuf',
                'x-goog-api-key': KEY,
                'x-user-agent':   'grpc-web-javascript/0.1',
            },
            body:    JSON.stringify([REQUEST_KEY, snapshot]),
        });

        if (!res.ok) {
            throw new Error('GenerateIT answered HTTP ' + res.status);
        }

        const [integrityToken, ttlSecs] = await res.json();

        if (typeof integrityToken !== 'string') {
            throw new Error('no integrity token');
        }

        if (typeof signals[0] !== 'function') {
            throw new Error('BotGuard gave no minter');
        }

        const fn = await signals[0](fromB64(integrityToken));

        if (typeof fn !== 'function') {
            throw new Error('BotGuard minter setup failed');
        }

        mint = fn;

        const visitorData = html.match(/"VISITOR_DATA":"([^"]+)"/)?.[1] ?? window.ytcfg?.data_?.VISITOR_DATA;

        if (!visitorData) {
            throw new Error('no visitor data on the page');
        }

        return { visitorData, ttlSecs: Number(ttlSecs) || 43200, itLength: integrityToken.length };
    }

    document.addEventListener(REQUEST, async (event) => {
        let req;

        try {
            req = JSON.parse(event.detail);
        } catch {
            return;
        }

        try {
            if (req.op === 'attest') {
                reply({ id: req.id, ...(await attest()) });
            } else if (req.op === 'mint') {
                if (!mint) {
                    throw new Error('not attested');
                }

                const token = await mint(new TextEncoder().encode(req.contentBinding));

                if (!(token instanceof Uint8Array)) {
                    throw new Error('BotGuard returned no token');
                }

                reply({ id: req.id, poToken: toB64(token) });
            }
        } catch (err) {
            reply({ id: req.id, error: String(err && err.message || err) });
        }
    });
})();`;

// ---------------------------------------------------------------------------------------------
// Browser and tabs
// ---------------------------------------------------------------------------------------------

/**
 * The YouTube browser, launched on first use with the same stealth setup as the others.
 *
 * @return {Promise<BrowserContext>}
 */
function browser(): Promise<BrowserContext> {
    if (!context) {
        const dir = `${config.profileDir}-youtube`;

        log(`launching Chrome [youtube] (profile: ${dir}${config.proxy ? ', proxied' : ''})`);
        clearStaleLock(dir);

        const promise = chromium.launchPersistentContext(dir, stealthOptions(config.proxy));

        promise.then((ctx) => ctx.on('close', () => {
            if (context === promise) {
                log('Chrome [youtube] closed; its minters are gone');
                context = null;
                minters.clear();
                emptySince = Date.now();
            }
        })).catch(() => {
            if (context === promise) {
                context = null;
            }
        });

        context = promise;
    }

    return context;
}

/**
 * Ask the page script to do something, and wait for its answer. Runs in Patchright's isolated world; only the DOM
 * events cross over.
 *
 * @param {Pick<Minter, 'page' | 'request' | 'reply'>} m       The minter (its page and event names)
 * @param {Record<string, unknown>}                    op      The request: {op: 'attest'} or {op: 'mint', …}
 * @param {number}                                     timeout How long to wait, in ms
 *
 * @return {Promise<Record<string, unknown>>} The answer
 *
 * @throws {HttpError} 502 if the page script reports an error or does not answer
 */
async function call(
    m: Pick<Minter, 'page' | 'request' | 'reply'>,
    op: Record<string, unknown>,
    timeout: number,
): Promise<Record<string, unknown>> {
    const text = await m.page.evaluate(({ request, reply, op, timeout }) => new Promise<string>((resolve) => {
        const id    = Math.random().toString(36).slice(2);
        const timer = setTimeout(() => {
            document.removeEventListener(reply, listen);
            resolve(JSON.stringify({ error: 'the page did not answer in time' }));
        }, timeout);

        const listen = (event: Event): void => {
            const detail = String((event as CustomEvent).detail ?? '');

            if (!detail.includes(id) || JSON.parse(detail).id !== id) {
                return;
            }

            clearTimeout(timer);
            document.removeEventListener(reply, listen);
            resolve(detail);
        };

        document.addEventListener(reply, listen);
        document.dispatchEvent(new CustomEvent(request, { detail: JSON.stringify({ ...op, id }) }));
    }), { request: m.request, reply: m.reply, op, timeout });

    const answer = JSON.parse(text) as Record<string, unknown>;

    if (typeof answer.error === 'string') {
        throw new HttpError(502, answer.error);
    }

    return answer;
}

/**
 * A random name for an event or a Trusted Types policy, so nothing on the page can be recognised by name.
 *
 * @return {string}
 */
function randomName(): string {
    return `yt${randomBytes(6).toString('hex')}`;
}

/**
 * One attestation: a new youtube.com tab, BotGuard run in it, and the minter it makes (recorded for the admin page).
 *
 * @param {BrowserContext} ctx   The YouTube browser
 * @param {boolean}        fresh Whether its cookies were just cleared, for the log
 * @param {boolean}        test  A test from the admin page
 * @param {boolean}        retry A second attempt, after a bad integrity token
 *
 * @return {Promise<Minter>}
 *
 * @throws {HttpError} 502 if the page or the attestation fails
 */
async function attest(ctx: BrowserContext, fresh: boolean, test: boolean, retry: boolean): Promise<Minter> {
    const started = Date.now();
    const page    = await ctx.newPage();
    const home    = 'https://www.youtube.com/';
    const loading = { waitUntil: 'domcontentloaded', timeout: config.defaultTimeout } as const;

    try {
        await page.goto(home, loading);
        await handleConsent(page);

        if (!page.url().startsWith(home)) {
            await page.goto(home, loading);
        }

        // Let the page settle, as a person's would before anything plays
        await page.waitForTimeout(2000);

        const names  = { request: randomName(), reply: randomName() };
        const script = PAGE_SCRIPT
            .replace('%REQUEST%', names.request)
            .replace('%REPLY%', names.reply)
            .replace('%POLICY%', randomName());

        // Inserted from the isolated world, but runs in the main world: with the page's own
        // nonce, so YouTube's Content Security Policy lets it run, and through a Trusted Types
        // policy (YouTube requires them for scripts). Removed once it has run.
        await page.evaluate(({ code, policy }) => {
            const s     = document.createElement('script');
            const nonce = (document.querySelector('script[nonce]') as HTMLScriptElement | null)?.nonce;
            const tt    = (window as unknown as { trustedTypes?: TrustedTypes }).trustedTypes;

            if (nonce) {
                s.nonce = nonce;
            }

            s.textContent = tt
                ? tt.createPolicy(policy, { createScript: (c: string) => c }).createScript(code)
                : code;
            document.documentElement.append(s);
            s.remove();
        }, { code: script, policy: randomName() });

        const answer    = await call({ page, ...names }, { op: 'attest' }, ATTEST_TIMEOUT_MS);
        const now       = Date.now();
        const m: Minter = {
            id:          randomBytes(9).toString('base64url'),
            page,
            ...names,
            visitorData: String(answer.visitorData),
            itLength:    Number(answer.itLength),
            createdAt:   now,
            expiresAt:   now + Number(answer.ttlSecs) * 1000,
            mints:       0,
        };

        minters.set(m.id, m);
        page.on('close', () => {
            if (minters.get(m.id) === m) {
                minters.delete(m.id);
                emptySince = Date.now();
            }
        });

        const secs    = Math.round((now - started) / 1000);
        const cookies = fresh ? ', fresh cookies' : '';
        const again   = retry ? ', second attempt' : '';

        log(`YouTube minter ${m.id} open (integrity token length ${m.itLength}, ${secs} s${cookies}${again})`);
        remember({ at: now, ok: true, itLength: m.itLength, secs, fresh, test, retry });

        return m;
    } catch (error: unknown) {
        await page.close().catch(() => {});

        const secs    = Math.round((Date.now() - started) / 1000);
        const message = error instanceof Error ? error.message : String(error);

        remember({ at: Date.now(), ok: false, secs, fresh, test, retry, error: message });

        if (error instanceof HttpError) {
            throw error;
        }

        throw new HttpError(502, `could not open a minter: ${message}`);
    }
}

/**
 * Open a minter: a youtube.com tab, attested. Opening is one at a time, and the oldest minter is closed when
 * YOUTUBE_MAX_MINTERS are open. A minter whose integrity token has a length YouTube rejects (BAD_IT_LENGTHS) is
 * replaced by one more attestation, except in a test, which shows what YouTube gave.
 *
 * @param {boolean} fresh        Clear the browser's cookies first (a new visitor identity)
 * @param {boolean} [test=false] A test from the admin page: no minter is closed to make room for it
 *
 * @return {Promise<Minter>}
 */
function open(fresh: boolean, test = false): Promise<Minter> {
    const run = opening.then(async () => {
        openingNow++;

        const ctx = await browser();

        if (fresh) {
            await ctx.clearCookies();
        }

        while (!test && minters.size >= config.youtubeMaxMinters) {
            const oldest = [...minters.values()].sort((a, b) => a.createdAt - b.createdAt)[0];

            await close(oldest, 'too many open');
        }

        const first = await attest(ctx, fresh, test, false);

        if (test || !BAD_IT_LENGTHS.has(first.itLength)) {
            return first;
        }

        // Most likely a bad draw (about half are): one more, with the same cookies. If that one is bad too, the
        // client gets it and decides what to do.
        await close(first, `integrity token length ${first.itLength}, which YouTube rejects: attesting once more`);

        return attest(ctx, false, test, true);
    }).finally(() => {
        openingNow--;
        emptySince = Date.now();
    });

    opening = run.catch(() => {});

    return run;
}

/**
 * Keep an attestation for the admin page (the last HISTORY_KEEP).
 *
 * @param {Attestation} a The attestation
 *
 * @return {void}
 */
function remember(a: Attestation): void {
    history.unshift(a);
    history.splice(HISTORY_KEEP);
}

/**
 * Close a minter's tab.
 *
 * @param {Minter} m      The minter
 * @param {string} reason Why, for the log
 *
 * @return {Promise<void>}
 */
async function close(m: Minter, reason: string): Promise<void> {
    minters.delete(m.id);
    emptySince = minters.size ? emptySince : Date.now();
    log(`YouTube minter ${m.id} closed (${reason}, ${m.mints} tokens)`);
    await m.page.close().catch(() => {});
}

/**
 * Every minute: close expired minters, and the browser once it has been empty for IDLE_CLOSE_MS.
 */
setInterval(() => {
    for (const m of [...minters.values()]) {
        if (Date.now() > m.expiresAt) {
            void close(m, 'expired');
        }
    }

    if (context && minters.size === 0 && openingNow === 0 && Date.now() - emptySince > IDLE_CLOSE_MS) {
        log('closing idle Chrome [youtube]');

        const old = context;

        context = null;
        old.then((ctx) => ctx.close()).catch(() => {});
    }
}, 60_000).unref();

/**
 * Close the YouTube browser and forget its minters (on shutdown), so Chrome can save its profile.
 *
 * @return {Promise<void>}
 */
export async function closeYouTube(): Promise<void> {
    const old = context;

    context = null;
    minters.clear();
    await (await old?.catch(() => null))?.close().catch(() => {});
}

// ---------------------------------------------------------------------------------------------
// Admin page
// ---------------------------------------------------------------------------------------------

/**
 * Open a minter and close it again at once, to see whether YouTube's attestation works and how long the integrity
 * token is. Open minters are left alone: the test may make one more than YOUTUBE_MAX_MINTERS for a few seconds.
 *
 * @return {Promise<Attestation>}
 *
 * @throws {HttpError} 502 if the attestation fails
 */
export async function testAttestation(): Promise<Attestation> {
    const m = await open(false, true);

    await close(m, 'admin page test');

    return history[0];
}

/**
 * Close the YouTube browser (its minters with it: the clients that use them open new ones), and with `reset`, delete
 * its profile too, so the next minter starts from a new Chrome identity: no cookies, storage or history at all. Waits
 * for a minter being opened to finish first.
 *
 * @param {boolean} reset Delete the profile as well
 *
 * @return {Promise<boolean>} Whether the browser was running
 */
export function restartYouTube(reset: boolean): Promise<boolean> {
    const run = opening.then(async () => {
        const old = context;
        const dir = `${config.profileDir}-youtube`;

        context = null;
        minters.clear();
        emptySince = Date.now();
        await (await old?.catch(() => null))?.close().catch(() => {});

        if (reset) {
            await fs.promises.rm(dir, { recursive: true, force: true });
            log(`YouTube profile deleted (${dir}): the next minter starts from a new browser identity`);
        } else if (old) {
            log('Chrome [youtube] closed from the admin page');
        }

        return Boolean(old);
    });

    opening = run.catch(() => {});

    return run;
}

/**
 * A screenshot of the newest minter's youtube.com tab, to see what YouTube is showing it (a consent page, a "confirm
 * you're not a bot" page, an error).
 *
 * @return {Promise<Buffer | null>} The PNG, or null if no minter is open
 */
export async function youtubeScreenshot(): Promise<Buffer | null> {
    const newest = [...minters.values()].sort((a, b) => b.createdAt - a.createdAt)[0];

    return newest ? newest.page.screenshot({ timeout: 15_000 }) : null;
}

/**
 * The YouTube browser in detail, for the admin page.
 *
 * @return {YouTubeAdmin}
 */
export function youtubeAdmin(): YouTubeAdmin {
    const profileDir = `${config.profileDir}-youtube`;

    return {
        browser:      Boolean(context),
        profileDir,
        profile:      fs.existsSync(profileDir),
        maxMinters:   config.youtubeMaxMinters,
        minters:      [...minters.values()].map(describe),
        attestations: [...history],
    };
}

// ---------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------

/**
 * A minter's public description (never its tokens).
 *
 * @param {Minter} m The minter
 *
 * @return {MinterDescription}
 */
function describe(m: Minter): MinterDescription {
    return {
        id:                   m.id,
        integrityTokenLength: m.itLength,
        ageSecs:              Math.round((Date.now() - m.createdAt) / 1000),
        expiresInSecs:        Math.round((m.expiresAt - Date.now()) / 1000),
        mints:                m.mints,
    };
}

/**
 * Minter counts, for the health endpoint.
 *
 * @return {YouTubeStats}
 */
export function youtubeStats(): YouTubeStats {
    return { browser: Boolean(context), minters: minters.size };
}

/**
 * Read a small JSON object body ({} if empty).
 *
 * @param {IncomingMessage} request The HTTP request
 *
 * @return {Promise<Record<string, unknown>>}
 *
 * @throws {HttpError} 400 if it is not a JSON object, 413 if it is too large
 */
async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let   size             = 0;

    for await (const chunk of request) {
        size += (chunk as Buffer).length;

        if (size > MAX_BODY_BYTES) {
            throw new HttpError(413, 'Request body too large');
        }

        chunks.push(chunk as Buffer);
    }

    const text = Buffer.concat(chunks).toString('utf8').trim();

    if (!text) {
        return {};
    }

    try {
        const value = JSON.parse(text);

        if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
            return value as Record<string, unknown>;
        }
    } catch {
        // Fall through
    }

    throw new HttpError(400, 'Expected a JSON object');
}

/**
 * Handle /youtube/minters requests (the caller has checked the API token).
 *
 * @param {IncomingMessage} request  The HTTP request
 * @param {ServerResponse}  response The HTTP response
 * @param {string}          path     The request path
 *
 * @return {Promise<void>}
 *
 * @throws {HttpError} 404 for unknown paths or minters, 405 for wrong methods, 502 if YouTube or the page fails
 */
export async function handleYouTube(request: IncomingMessage, response: ServerResponse, path: string): Promise<void> {
    const json = (status: number, body: unknown): void => {
        response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        response.end(body === undefined ? '' : JSON.stringify(body));
    };

    const parts  = path.split('/').filter(Boolean);   // ['youtube', 'minters', id?, 'mint'?]
    const method = request.method ?? 'GET';

    if (parts[1] !== 'minters' || parts.length > 4 || (parts.length === 4 && parts[3] !== 'mint')) {
        throw new HttpError(404, 'Not found');
    }

    if (parts.length === 2) {
        if (method === 'GET') {
            return json(200, { minters: [...minters.values()].map(describe) });
        }

        if (method === 'POST') {
            const body = await readJson(request);
            const m    = await open(body.fresh === true);
            const ttl  = Math.round((m.expiresAt - m.createdAt) / 1000);

            return json(201, { ...describe(m), visitorData: m.visitorData, ttlSecs: ttl });
        }

        throw new HttpError(405, 'Use GET or POST');
    }

    const m = minters.get(parts[2]);

    if (!m) {
        throw new HttpError(404, 'No such minter (closed, expired, or the browser restarted)');
    }

    if (parts.length === 3) {
        if (method !== 'DELETE') {
            throw new HttpError(405, 'Use DELETE');
        }

        await close(m, 'asked to');

        return json(204, undefined);
    }

    if (method !== 'POST') {
        throw new HttpError(405, 'Use POST');
    }

    const body    = await readJson(request);
    const binding = body.contentBinding;

    if (typeof binding !== 'string' || !binding || binding.length > 256) {
        throw new HttpError(400, 'contentBinding (e.g. a video ID) is required');
    }

    const answer = await call(m, { op: 'mint', contentBinding: binding }, MINT_TIMEOUT_MS);

    m.mints++;

    return json(200, { poToken: answer.poToken });
}
