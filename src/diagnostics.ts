/**
 * Diagnostics collected while a page loads, for the `console` format: the main document's responses, browser log
 * entries, failed requests, HTTP errors and timings.
 *
 * Only signals that need no extra instrumentation are used. Patchright disables the Console and Runtime domains (both
 * are automation leaks), so the page's own console.log output and uncaught JS errors are NOT available; what the
 * browser itself logs (network errors, CSP and security messages) still arrives through page.on('console').
 */
import type { Page } from 'patchright';

/** At most this many entries are kept per list; the rest are only counted. */
const MAX_ENTRIES = 100;

/** What was observed while a page loaded. */
export interface Diagnostics {
    /** Main-frame responses, in order. */
    documents:      { url: string; status: number }[];
    /** Browser log entries (CSP, security, …). */
    console:        { type: string; text: string; url: string }[];
    failedRequests: { url: string; type: string; error: string }[];
    httpErrors:     { url: string; status: number; type: string }[];
    requests:       { total: number; byType: Record<string, number> };
    timings:        { ttfbMs: number; domContentLoadedMs: number; loadMs: number } | null;
    /** Entries over MAX_ENTRIES, which were not kept. */
    dropped:        number;
}

/** Diagnostics being collected for a page. */
export interface Watcher {
    /** The data so far. */
    data:   Diagnostics;
    /** Adds the timings and returns the data. */
    finish: () => Promise<Diagnostics>;
}

/**
 * Start collecting diagnostics for a page. Call before navigating.
 *
 * @param {Page} page The page to watch
 *
 * @return {Watcher} The live data, and `finish()` to add the timings and stop listening
 */
export function watch(page: Page): Watcher {
    const data: Diagnostics = {
        documents:      [],
        console:        [],
        failedRequests: [],
        httpErrors:     [],
        requests:       { total: 0, byType: {} },
        timings:        null,
        dropped:        0,
    };

    /**
     * Add an entry to a list, or count it as dropped once the list is full.
     *
     * @template T
     *
     * @param {T[]} list  The list
     * @param {T}   entry The entry
     *
     * @return {void}
     */
    const push = <T>(list: T[], entry: T): void => {
        if (list.length < MAX_ENTRIES) {
            list.push(entry);
        } else {
            data.dropped++;
        }
    };

    page.on('request', (request) => {
        const type = request.resourceType();

        data.requests.total++;
        data.requests.byType[type] = (data.requests.byType[type] ?? 0) + 1;
    });

    page.on('response', (response) => {
        const request = response.request();

        if (request.isNavigationRequest() && response.frame() === page.mainFrame()) {
            push(data.documents, { url: response.url(), status: response.status() });
        } else if (response.status() >= 400) {
            push(data.httpErrors, { url: response.url(), status: response.status(), type: request.resourceType() });
        }
    });

    page.on('requestfailed', (request) => {
        push(data.failedRequests, {
            url:   request.url(),
            type:  request.resourceType(),
            error: request.failure()?.errorText ?? 'unknown',
        });
    });

    page.on('console', (message) => {
        // "Failed to load resource" duplicates failedRequests / httpErrors, which have more detail
        if (message.text().startsWith('Failed to load resource')) {
            return;
        }

        push(data.console, { type: message.type(), text: message.text(), url: message.location().url ?? '' });
    });

    return {
        data,
        finish: async () => {
            data.timings = await page.evaluate(() => {
                const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;

                return nav ? {
                    ttfbMs:             Math.round(nav.responseStart),
                    domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd),
                    loadMs:             Math.round(nav.loadEventEnd),
                } : null;
            }).catch(() => null);

            return data;
        },
    };
}
