/**
 * A short-lived in-memory LRU of page snapshots, so fetching the same page twice (e.g. as text, then as HTML to find a
 * selector) does not load it twice. Keyed by everything that changes the render.
 */
import { config }                       from './config.ts';
import type { RenderOptions, Snapshot } from './render.ts';

interface Entry {
    snapshot: Snapshot;
    /** When it expires, as a Date.now() timestamp. */
    expires:  number;
    /** Its approximate size in memory. */
    bytes:    number;
}

/** Cache statistics, for the health endpoint. */
export interface CacheStats {
    entries: number;
    /** The approximate size of all entries, in MB, to one decimal place. */
    mb:      number;
}

const entries    = new Map<string, Entry>();
let   totalBytes = 0;

/**
 * Build the cache key for a render: everything that changes what the page looks like.
 *
 * @param {RenderOptions} options The render options
 *
 * @return {string}
 */
export function cacheKey(options: RenderOptions): string {
    const { url, wait, waitFor, waitUntil, scroll, consent, proxy, auth, method, data, headers } = options;

    return JSON.stringify([url, wait, waitFor, waitUntil, scroll, consent, proxy, auth, method, data, headers]);
}

/**
 * Estimate the memory a snapshot takes (strings are UTF-16 in memory).
 *
 * @param {Snapshot} snapshot The snapshot to measure
 *
 * @return {number} The approximate size in bytes
 */
const sizeOf = (snapshot: Snapshot): number =>
    snapshot.html.length * 2 + snapshot.text.length * 2 + snapshot.body.length;

/**
 * Remove an entry and release its size from the running total.
 *
 * @param {string} key The cache key
 *
 * @return {void}
 */
function remove(key: string): void {
    const entry = entries.get(key);

    if (entry) {
        totalBytes -= entry.bytes;
        entries.delete(key);
    }
}

/**
 * Get a snapshot if it is cached and not expired, marking it as recently used.
 *
 * @param {string} key The cache key
 *
 * @return {Snapshot | null} The snapshot, or null on a miss
 */
export function cacheGet(key: string): Snapshot | null {
    const entry = entries.get(key);

    if (!entry) {
        return null;
    }

    if (entry.expires < Date.now()) {
        remove(key);

        return null;
    }

    // Move to the most-recently-used end
    entries.delete(key);
    entries.set(key, entry);

    return entry.snapshot;
}

/**
 * Cache a snapshot, evicting the least recently used entries to stay within CACHE_MAX_MB. Blocked pages, and any single
 * snapshot over a quarter of the limit, are not cached.
 *
 * @param {string}   key      The cache key
 * @param {Snapshot} snapshot The snapshot to store
 *
 * @return {void}
 */
export function cacheSet(key: string, snapshot: Snapshot): void {
    // Blocked pages are not worth keeping: the next attempt might get through
    if (config.cacheTtl <= 0 || snapshot.blocked) {
        return;
    }

    const bytes = sizeOf(snapshot);
    const limit = config.cacheMaxMb * 1024 * 1024;

    if (bytes > limit / 4) {
        return;
    }

    remove(key);
    entries.set(key, { snapshot, expires: Date.now() + config.cacheTtl * 1000, bytes });
    totalBytes += bytes;

    for (const oldest of entries.keys()) {
        if (totalBytes <= limit) {
            break;
        }

        remove(oldest);
    }
}

/**
 * Cache statistics, for the health endpoint.
 *
 * @return {CacheStats} The number of entries and their approximate size
 */
export function cacheStats(): CacheStats {
    return { entries: entries.size, mb: Math.round(totalBytes / 1024 / 1024 * 10) / 10 };
}

/**
 * Empty the cache (from the admin page).
 *
 * @return {number} How many entries were dropped
 */
export function cacheClear(): number {
    const dropped = entries.size;

    entries.clear();
    totalBytes = 0;

    return dropped;
}
