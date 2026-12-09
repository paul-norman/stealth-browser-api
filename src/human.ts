/**
 * Human-like input for sessions. Playwright's own click and fill send trusted events, but the pointer jumps straight to
 * the centre of the element and text arrives with no gaps between keys: behavioural bot detection scores exactly that.
 * Here the mouse follows a curved path at a varying speed, clicks land off-centre after a short hover, scrolling uses
 * uneven wheel steps, and typing has irregular gaps.
 *
 * Every page read (positions, viewport, hit tests) runs in Patchright's isolated world, so the page cannot see it.
 */
import type { Locator, Page } from 'patchright';
import { HttpError }          from './render.ts';

/** A point in viewport CSS pixels. */
interface Point {
    x: number;
    y: number;
}

/** An element's box, in viewport CSS pixels. */
interface Box extends Point {
    width:  number;
    height: number;
}

/** How to click. */
export interface ClickOptions {
    button:  'left' | 'right' | 'middle';
    /** Double-click instead of a single click. */
    double:  boolean;
    /** How long to wait for the element, in ms. */
    timeout: number;
}

/** Where the mouse was last moved to, per page (Playwright knows, but does not say). */
const positions = new WeakMap<Page, Point>();

/**
 * Wait for a number of milliseconds.
 *
 * @param {number} ms How long
 *
 * @return {Promise<void>}
 */
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A random number in a range.
 *
 * @param {number} min The lowest value
 * @param {number} max The highest value
 *
 * @return {number}
 */
const between = (min: number, max: number): number => min + Math.random() * (max - min);

/**
 * A normally distributed random number (Box-Muller), clamped to ±3 standard deviations.
 *
 * @param {number} [mean=0]   The mean
 * @param {number} [spread=1] The standard deviation
 *
 * @return {number}
 */
function gaussian(mean = 0, spread = 1): number {
    const u = 1 - Math.random();
    const v = Math.random();
    const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);

    return mean + Math.max(-3, Math.min(3, z)) * spread;
}

/**
 * The viewport size, in CSS pixels.
 *
 * @param {Page} page The page
 *
 * @return {Promise<{ width: number; height: number }>}
 */
async function viewport(page: Page): Promise<{ width: number; height: number }> {
    return await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
        .catch(() => ({ width: 1280, height: 800 }));
}

/**
 * The mouse's last position on a page. The first time, the pointer "arrives" at a random point, as when a person moves
 * the mouse into the window.
 *
 * @param {Page} page The page
 *
 * @return {Promise<Point>}
 */
async function position(page: Page): Promise<Point> {
    let point = positions.get(page);

    if (!point) {
        const { width, height } = await viewport(page);

        point = { x: Math.round(between(0.2, 0.8) * width), y: Math.round(between(0.2, 0.8) * height) };
        await page.mouse.move(point.x, point.y);
        positions.set(page, point);
    }

    return point;
}

/**
 * Move along one cubic Bézier curve from `from` to `to`, bent to one side, easing in and out, with sub-pixel jitter.
 * Longer moves take longer, roughly as Fitts's law predicts.
 *
 * @param {Page}  page The page
 * @param {Point} from The start
 * @param {Point} to   The end
 *
 * @return {Promise<void>}
 */
async function curve(page: Page, from: Point, to: Point): Promise<void> {
    const dx       = to.x - from.x;
    const dy       = to.y - from.y;
    const distance = Math.hypot(dx, dy);

    // The perpendicular, to bend the path to one side
    const nx   = -dy / distance;
    const ny   = dx / distance;
    const bend = gaussian(0, Math.min(distance * 0.15, 80));

    const c1 = {
        x: from.x + dx * between(0.2, 0.4) + nx * bend * between(0.5, 1),
        y: from.y + dy * between(0.2, 0.4) + ny * bend * between(0.5, 1),
    };
    const c2 = {
        x: from.x + dx * between(0.6, 0.8) + nx * bend * between(0.5, 1),
        y: from.y + dy * between(0.6, 0.8) + ny * bend * between(0.5, 1),
    };

    const steps    = Math.max(8, Math.min(60, Math.round(distance / 14 + between(4, 9))));
    const duration = Math.min(1400, (120 + 110 * Math.log2(distance / 10 + 1)) * between(0.8, 1.25));

    for (let i = 1; i <= steps; i++) {
        // Ease in and out: slow start, fast middle, slow finish
        const t  = i / steps;
        const e  = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
        const m  = 1 - e;
        const x  = m * m * m * from.x + 3 * m * m * e * c1.x + 3 * m * e * e * c2.x + e * e * e * to.x;
        const y  = m * m * m * from.y + 3 * m * m * e * c1.y + 3 * m * e * e * c2.y + e * e * e * to.y;
        const jx = i < steps ? between(-0.6, 0.6) : 0;
        const jy = i < steps ? between(-0.6, 0.6) : 0;

        await page.mouse.move(x + jx, y + jy);
        await sleep((duration / steps) * between(0.7, 1.3));
    }
}

/**
 * Move the mouse to a point as a person would: a curved path, sometimes overshooting a little and correcting.
 *
 * @param {Page}   page The page
 * @param {number} x    The target, in viewport CSS pixels
 * @param {number} y    The target, in viewport CSS pixels
 *
 * @return {Promise<void>}
 */
export async function moveTo(page: Page, x: number, y: number): Promise<void> {
    let from       = await position(page);
    const to       = { x, y };
    const distance = Math.hypot(x - from.x, y - from.y);

    if (distance < 3) {
        await page.mouse.move(x, y);
        positions.set(page, to);

        return;
    }

    if (distance > 250 && Math.random() < 0.3) {
        const past      = between(0.03, 0.08);
        const overshoot = {
            x: x + (x - from.x) * past + gaussian(0, 4),
            y: y + (y - from.y) * past + gaussian(0, 4),
        };

        await curve(page, from, overshoot);
        await sleep(between(40, 140));
        from = overshoot;
    }

    await curve(page, from, to);
    positions.set(page, to);
}

/**
 * Scroll with the mouse wheel, in uneven steps with short gaps, as a person spinning a wheel or swiping a trackpad.
 *
 * @param {Page}   page The page
 * @param {number} dy   How far, in CSS pixels (negative scrolls up)
 *
 * @return {Promise<void>}
 */
export async function wheelScroll(page: Page, dy: number): Promise<void> {
    await position(page);

    let left = Math.abs(dy);

    while (left > 0) {
        const step = Math.min(left, Math.round(between(80, 240)));

        await page.mouse.wheel(0, Math.sign(dy) * step);
        await sleep(between(30, 110));
        left -= step;
    }

    await sleep(between(80, 200));
}

/**
 * An element's box, once it is visible.
 *
 * @param {Locator} locator The element
 * @param {number}  timeout How long to wait for it, in ms
 *
 * @return {Promise<Box>}
 *
 * @throws {HttpError} 404 if it does not appear, or has no box
 */
async function visibleBox(locator: Locator, timeout: number): Promise<Box> {
    await locator.waitFor({ state: 'visible', timeout }).catch(() => {
        throw new HttpError(404, `The element did not become visible within ${timeout}ms`);
    });

    const box = await locator.boundingBox({ timeout });

    if (!box || box.width === 0 || box.height === 0) {
        throw new HttpError(404, 'The element has no size on the page (hidden or collapsed)');
    }

    return box;
}

/**
 * Bring an element into view with the mouse wheel, as a person would. Falls back to Playwright's scrollIntoViewIfNeeded
 * if wheeling stops making progress (e.g. the element is in a scroll container the pointer is not over).
 *
 * @param {Page}    page    The page
 * @param {Locator} locator The element
 * @param {number}  timeout How long to wait for it, in ms
 *
 * @return {Promise<Box>} Its box once in view
 *
 * @throws {HttpError} 404 if it does not appear
 */
export async function bringIntoView(page: Page, locator: Locator, timeout: number): Promise<Box> {
    let box = await visibleBox(locator, timeout);

    const { height } = await viewport(page);
    const margin     = Math.min(80, height * 0.1);

    for (let tries = 0; tries < 30; tries++) {
        const top    = box.y;
        const bottom = box.y + Math.min(box.height, height - 2 * margin);

        if (top >= margin && bottom <= height - margin) {
            return box;
        }

        // Aim to put the element a little above the middle
        const dy    = top + Math.min(box.height, height) / 2 - height * between(0.35, 0.5);
        const limit = Math.sign(dy) * Math.min(Math.abs(dy), height * 0.9);
        const y     = box.y;

        await wheelScroll(page, limit);
        box = await visibleBox(locator, timeout);

        if (Math.abs(box.y - y) < 2) {
            break;
        }
    }

    await locator.scrollIntoViewIfNeeded({ timeout }).catch(() => {});

    return await visibleBox(locator, timeout);
}

/**
 * Pick a point in a box, as a person aiming at it would: near the middle, but rarely dead centre.
 *
 * @param {Box} box The element's box
 *
 * @return {Point}
 */
function aim(box: Box): Point {
    const x = box.x + box.width * Math.max(0.2, Math.min(0.8, gaussian(0.5, 0.12)));
    const y = box.y + box.height * Math.max(0.2, Math.min(0.8, gaussian(0.5, 0.12)));

    return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
}

/**
 * What is on top at a point, if it is not the element or something inside it. Skipped (null) inside iframes, whose
 * coordinates differ from the page's.
 *
 * @param {Locator} locator The element
 * @param {Point}   point   The point, in viewport CSS pixels
 *
 * @return {Promise<string | null>} A short description of the covering element, or null if the point reaches it
 */
async function coveredBy(locator: Locator, point: Point): Promise<string | null> {
    return await locator.evaluate((element, { x, y }) => {
        if (window !== window.top) {
            return null;
        }

        const top = document.elementFromPoint(x, y);

        if (!top || top === element || element.contains(top) || top.contains(element)) {
            return null;
        }

        const id      = top.id ? `#${top.id}` : '';
        const classes = typeof top.className === 'string' && top.className.trim()
            ? `.${top.className.trim().split(/\s+/).slice(0, 3).join('.')}`
            : '';

        return `<${top.tagName.toLowerCase()}${id}${classes}>`;
    }, point).catch(() => null);
}

/**
 * Move to an element and pick the point to act on: scroll it into view, aim, and check nothing covers it (scrolling
 * once more if something does, e.g. a sticky header).
 *
 * @param {Page}    page    The page
 * @param {Locator} locator The element
 * @param {number}  timeout How long to wait for it, in ms
 *
 * @return {Promise<Point>} Where the pointer now is
 *
 * @throws {HttpError} 404 if the element does not appear, 409 if something else covers it
 */
export async function hoverTarget(page: Page, locator: Locator, timeout: number): Promise<Point> {
    let box   = await bringIntoView(page, locator, timeout);
    let point = aim(box);
    let cover = await coveredBy(locator, point);

    if (cover) {
        const { height } = await viewport(page);

        await wheelScroll(page, box.y < height / 2 ? -height * 0.25 : height * 0.25);
        box   = await visibleBox(locator, timeout);
        point = aim(box);
        cover = await coveredBy(locator, point);
    }

    if (cover) {
        throw new HttpError(409, `The element is covered by ${cover} (a banner or dialog?): deal with that first`);
    }

    await moveTo(page, point.x, point.y);
    await sleep(between(60, 180));

    return point;
}

/**
 * Click an element as a person would: move there on a curved path, pause, press and release with a human hold.
 *
 * @param {Page}         page    The page
 * @param {Locator}      locator The element
 * @param {ClickOptions} options The button, double-click and timeout
 *
 * @return {Promise<void>}
 *
 * @throws {HttpError} 404 if the element does not appear, 409 if something else covers it
 */
export async function clickTarget(page: Page, locator: Locator, options: ClickOptions): Promise<void> {
    await hoverTarget(page, locator, options.timeout);

    const clicks = options.double ? 2 : 1;

    for (let click = 1; click <= clicks; click++) {
        await page.mouse.down({ button: options.button, clickCount: click });
        await sleep(between(40, 120));
        await page.mouse.up({ button: options.button, clickCount: click });

        if (click < clicks) {
            await sleep(between(60, 140));
        }
    }
}

/**
 * Press a key or combination (e.g. `Enter`, `Control+A`), held for a human length of time.
 *
 * @param {Page}   page The page
 * @param {string} key  The key, in Playwright's notation
 *
 * @return {Promise<void>}
 */
export async function pressKey(page: Page, key: string): Promise<void> {
    await page.keyboard.press(key, { delay: Math.round(between(50, 130)) });
    await sleep(between(60, 160));
}

/**
 * Type text one character at a time, with irregular gaps: longer after spaces and punctuation, and an occasional pause
 * as if thinking.
 *
 * @param {Page}   page The page
 * @param {string} text The text
 *
 * @return {Promise<void>}
 */
export async function typeText(page: Page, text: string): Promise<void> {
    let nextPause = Math.round(between(5, 12));

    for (const char of text) {
        await page.keyboard.type(char);

        let gap = between(40, 160);

        if (/[\s.,;:!?]/.test(char)) {
            gap += between(30, 120);
        }

        if (--nextPause <= 0) {
            gap      += between(150, 450);
            nextPause = Math.round(between(5, 12));
        }

        await sleep(gap);
    }
}

/**
 * Clear the focused field: select all, then delete.
 *
 * @param {Page} page The page
 *
 * @return {Promise<void>}
 */
export async function clearField(page: Page): Promise<void> {
    await pressKey(page, 'ControlOrMeta+A');
    await pressKey(page, 'Backspace');
}
