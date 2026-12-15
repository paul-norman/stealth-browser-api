/**
 * Cookie / consent banner handling with DuckDuckGo's autoconsent rules, set to opt OUT (reject analytics, advertising
 * and personalisation; keep only what is strictly necessary).
 *
 * Autoconsent's own Playwright helper bridges messages over CDP with `Runtime.enable`, which is the exact automation
 * leak Patchright removes. Instead, the content script runs in Patchright's isolated (utility) world, which keeps its
 * globals between `evaluate` calls, and messages are relayed by polling an outbox. The page itself never sees the
 * script; it only sees "Reject all" being clicked.
 */
import { readFileSync }       from 'node:fs';
import { fileURLToPath }      from 'node:url';
import { filterCompactRules } from '@duckduckgo/autoconsent';
import type { Frame, Page }   from 'patchright';
import { config }             from './config.ts';

const CONTENT_SCRIPT = readFileSync(
    fileURLToPath(new URL('autoconsent.playwright.js', import.meta.resolve('@duckduckgo/autoconsent'))),
    'utf8',
);
const COMPACT_RULES  = JSON.parse(readFileSync(
    fileURLToPath(import.meta.resolve('@duckduckgo/autoconsent/rules/compact-rules.json')),
    'utf8',
));

const AUTOCONSENT_CONFIG = {
    enabled:                  true,
    autoAction:               'optOut',
    disabledCmps:             [],
    enablePrehide:            false,
    enableCosmeticRules:      true,   // Hide banners that offer no "reject" button
    enableGeneratedRules:     true,
    enableHeuristicDetection: true,
    detectRetries:            20,
    isMainWorld:              false,
    prehideTimeout:           2000,
    logs: {
        lifecycle:      false,
        rulesteps:      false,
        detectionsteps: false,
        evals:          false,
        errors:         false,
        messages:       false,
        waits:          false,
    },
};

/** If no consent platform is detected within this long, stop looking. */
const DETECT_GRACE_MS = 2000;
/** If a platform is present but shows no popup this long after detection (e.g. consent already stored), stop. */
const POPUP_GRACE_MS  = 1500;
const POLL_MS         = 100;
const MAX_INJECTIONS  = 3;  // Per frame (re-inject after the frame navigates)

/** A message from the autoconsent content script. */
interface Message {
    type:          string;
    [key: string]: unknown;
}

/** What consent handling found on a page, and what it did. */
export interface ConsentResult {
    /** The consent platform's name, '' if none was found. */
    cmp:    string;
    result: 'none' | 'rejected' | 'hidden' | 'failed' | 'pending';
    /** How long it took. */
    ms:     number;
}

const BOOTSTRAP = `
    window.__acOut = [];
    window.autoconsentSendMessage = (message) => { window.__acOut.push(message); return Promise.resolve(); };
`;

/**
 * Whether autoconsent should run in a frame: it must be an attached http(s) document.
 *
 * @param {Frame} frame The frame to check
 *
 * @return {boolean}
 */
function eligible(frame: Frame): boolean {
    return /^https?:/.test(frame.url()) && !frame.isDetached();
}

/**
 * Detect and dismiss consent banners on the page, rejecting all optional cookies. Never throws: consent handling is
 * best-effort.
 *
 * @param {Page} page The loaded page
 *
 * @return {Promise<ConsentResult>} The consent platform found (if any) and what happened
 */
export async function handleConsent(page: Page): Promise<ConsentResult> {
    const started            = Date.now();
    const injections         = new Map<Frame, number>();
    const out: ConsentResult = { cmp: '', result: 'none', ms: 0 };

    let detectedAt = 0;
    let popup      = false;
    let finished   = false;

    /**
     * Inject the outbox bootstrap and the autoconsent content script into a frame's isolated world, at most
     * MAX_INJECTIONS times per frame.
     *
     * @param {Frame} frame The frame to inject into
     *
     * @return {Promise<void>}
     */
    const inject = async (frame: Frame): Promise<void> => {
        const count = injections.get(frame) ?? 0;

        if (count >= MAX_INJECTIONS || !eligible(frame)) {
            return;
        }

        injections.set(frame, count + 1);

        try {
            await frame.evaluate(BOOTSTRAP);
            await frame.evaluate(CONTENT_SCRIPT);
        } catch {
            // Frame navigated or detached mid-injection
        }
    };

    /**
     * Deliver a message to a frame's autoconsent content script.
     *
     * @param {Frame}  frame   The frame to send to
     * @param {object} message The message
     *
     * @return {Promise<unknown>}
     */
    const send = (frame: Frame, message: object): Promise<unknown> => {
        const code = `window.autoconsentReceiveMessage && window.autoconsentReceiveMessage(${JSON.stringify(message)})`;

        return frame.evaluate(code).catch(() => {});
    };

    /**
     * Act on one message from a frame's content script: answer `init` and `eval` requests, and track detection and
     * opt-out progress in `out`.
     *
     * @param {Frame}   frame   The frame the message came from
     * @param {Message} message The message
     *
     * @return {Promise<void>}
     */
    const handle = async (frame: Frame, message: Message): Promise<void> => {
        switch (message.type) {
            case 'init': {
                const target = { url: String(message.url), mainFrame: frame === page.mainFrame() };

                await send(frame, {
                    type:   'initResp',
                    config: AUTOCONSENT_CONFIG,
                    rules:  { compact: filterCompactRules(COMPACT_RULES, target) },
                });
                break;
            }

            case 'eval': {
                // Some rules check page state (e.g. a CMP's JS API): this has to run in the main world
                let result: unknown = false;

                try {
                    result = await frame.evaluate(String(message.code), undefined, { isolatedContext: false });
                } catch {
                    // Leave it false
                }

                await send(frame, { type: 'evalResp', id: message.id, result });
                break;
            }

            case 'cmpDetected':
                detectedAt ||= Date.now();
                out.cmp ||= String(message.cmp);
                break;

            case 'popupFound':
                detectedAt ||= Date.now();
                popup      = true;
                out.cmp    = String(message.cmp);
                out.result = 'pending';
                break;

            case 'optOutResult':
                out.cmp    = String(message.cmp);
                out.result = message.result ? 'rejected' : 'failed';

                if (!message.result) {
                    finished = true;
                }
                break;

            case 'report': {
                // The main frame has finished looking and found nothing: no need to wait out the grace period
                const lifecycle = (message.state as { lifecycle?: string } | undefined)?.lifecycle;

                if (frame === page.mainFrame() && !detectedAt && lifecycle === 'nothingDetected') {
                    finished = true;
                }
                break;
            }

            case 'autoconsentDone':
                out.cmp = String(message.cmp);

                if (message.isCosmetic) {
                    out.result = 'hidden';
                } else if (out.result !== 'failed') {
                    out.result = 'rejected';
                }

                finished = true;
                break;
        }
    };

    try {
        await Promise.all(page.frames().map(inject));

        while (!finished) {
            const elapsed = Date.now() - started;

            if (elapsed > config.consentWait
                || (!detectedAt && elapsed > DETECT_GRACE_MS)
                || (detectedAt && !popup && Date.now() - detectedAt > POPUP_GRACE_MS)) {
                break;
            }

            for (const frame of page.frames()) {
                if (!eligible(frame)) {
                    continue;
                }

                const messages = await frame.evaluate('window.__acOut ? window.__acOut.splice(0) : null')
                    .catch(() => undefined) as Message[] | null | undefined;

                if (messages === null) {
                    await inject(frame);  // New frame, or the frame navigated: (re)inject
                    continue;
                }

                for (const message of messages ?? []) {
                    await handle(frame, message);
                }
            }

            await page.waitForTimeout(POLL_MS);
        }

        if (out.result === 'rejected') {
            // Rejecting sometimes reloads the page
            await page.waitForLoadState('load', { timeout: 5000 }).catch(() => {});
        }
    } catch {
        // Page closed or crashed: best-effort only
    }

    if (out.result === 'pending') {
        out.result = 'failed';
    }

    out.ms = Date.now() - started;

    return out;
}
