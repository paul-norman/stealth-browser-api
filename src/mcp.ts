/**
 * MCP (Streamable HTTP, stateless) at /mcp, exposing fetch_page, and browser_* tools for sessions (see actions.ts). The
 * transport is stateless, but sessions live on the server: their ID is a tool argument.
 *
 *   claude mcp add --scope user --transport http patchright http://localhost:3000/mcp
 */
import type { IncomingMessage, ServerResponse }         from 'node:http';
import { McpServer }                                    from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport }                from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult }                          from '@modelcontextprotocol/sdk/types.js';
import { z }                                            from 'zod';
import type { ZodRawShape }                             from 'zod';
import { openBrowserSession, runAction }                from './actions.ts';
import type { ActionInput, ActionResult }               from './actions.ts';
import { config, redact }                               from './config.ts';
import { buildRequest, fetchPage, METHODS, WAIT_UNTIL } from './fetch.ts';

const DEFAULT_MAX_CHARS = 40000;

/** Content types that are text, even when the body arrives as bytes. */
const TEXT_TYPES = /^(text\/|application\/(json|xml|.*\+xml|.*\+json|javascript))/i;

const DESCRIPTION = 'Load a web page in a real, stealthed, headed Chrome (runs JavaScript, gets past most bot '
    + 'protection, rejects cookie banners) and return it as Markdown (default: main content only, with links), '
    + 'visible text, rendered HTML source, a PNG screenshot, or a console report (why a page failed or misbehaved: '
    + 'navigation error, status codes, failed requests, browser log). Also reads PDFs (as text), JSON and other raw '
    + 'responses. Results are cached for a few minutes, so asking for another format of the same page is cheap. '
    + 'Long results are paged: use offset to continue.';

const FORMAT_DESCRIPTION = 'markdown: main content (Readability) with links and tables; text: all visible text; '
    + 'source: rendered HTML; screenshot: PNG; console: JSON load report (errors, status codes, failed requests, '
    + 'browser log), returned even when the page fails to load';

const BLOCKED_WARNING = 'WARNING: a bot-protection challenge did not clear. The content is probably the challenge '
    + 'page, not the real one.';

/**
 * One window of a long text, with a note saying how to get the next part (or that it is the end).
 *
 * @param {string} full       The whole text
 * @param {number} [offset]   The character to start from (default 0)
 * @param {number} [maxChars] The most characters to return (default DEFAULT_MAX_CHARS)
 *
 * @return {string}
 */
function paged(full: string, offset = 0, maxChars = DEFAULT_MAX_CHARS): string {
    const slice = full.slice(offset, offset + maxChars);
    const end   = offset + slice.length;

    if (offset + maxChars < full.length) {
        const range = `characters ${offset}–${end} of ${full.length}`;

        return `${slice}\n\n[Truncated: ${range}. Call again with offset=${end} to continue.]`;
    }

    if (offset > 0) {
        return `${slice}\n\n[Characters ${offset}–${end} of ${full.length}: end of document.]`;
    }

    return slice;
}

/** A browser_* tool: its schema, and the session action it runs. */
interface BrowserTool {
    name:        string;
    title:       string;
    description: string;
    schema:      ZodRawShape;
    /** The action, 'open' for browser_open, or 'navigate' (the action is the `to` argument). */
    action:      string;
    readOnly?:   boolean;
}

const SESSION_INTRO = 'Uses a session from browser_open.';

const session  = z.string().describe('The session ID from browser_open');
const ref      = z.string().optional().describe('The element\'s ref from browser_snapshot, e.g. "e12"');
const selector = z.string().optional().describe('A CSS selector for the element (first match), if it has no ref');
const snapshot = z.boolean().optional()
    .describe('Also return a fresh snapshot of the page after the action, saving a browser_snapshot call');
const timeout  = z.number().int().min(1000).max(120000).optional()
    .describe(`How long to wait for the element or page, in ms (default ${config.defaultTimeout})`);
const offset   = z.number().int().min(0).optional()
    .describe('Character offset to start from, to page through long results');
const maxChars = z.number().int().min(1000).max(200000).optional()
    .describe(`Maximum characters to return (default ${DEFAULT_MAX_CHARS})`);

/**
 * The page-loading options shared by browser_open and browser_goto.
 *
 * @return {ZodRawShape}
 */
function loadOptions(): ZodRawShape {
    return {
        waitFor:   z.string().optional().describe('CSS selector to wait for after loading'),
        wait:      z.number().int().min(0).max(30000).optional().describe('Extra milliseconds to wait after load'),
        waitUntil: z.enum(WAIT_UNTIL).optional().describe('Navigation milestone to wait for (default: load)'),
        consent:   z.boolean().optional().describe('Reject cookie/consent banners (default true)'),
        headers:   z.record(z.string(), z.string()).optional()
            .describe('Extra request headers for this navigation, sent to the target site only'),
        timeout,
    };
}

/**
 * The browser_* tools.
 *
 * @return {BrowserTool[]}
 */
function browserTools(): BrowserTool[] {
    const proxies     = Object.keys(config.proxies);
    const credentials = Object.keys(config.credentials);
    const minutes     = Math.round(config.sessionIdle / 60);

    return [
        {
            name:        'browser_open',
            title:       'Open browser session',
            description: 'Open a browser session: a tab in the same real, stealthed, headed Chrome as fetch_page, kept '
                + 'open so you can navigate, click, type and read over several calls (logins, forms, search boxes, '
                + 'multi-step flows). To just read a page, use fetch_page instead. Returns a session ID for the other '
                + 'browser_* tools. Then: browser_snapshot to see the elements and their refs, act by ref, and '
                + `browser_close when done (an idle session closes after ${minutes} min; at most `
                + `${config.maxSessions} are open at once). Cookies and logins are shared with fetch_page.`,
            schema:      {
                url: z.string().url().optional().describe('A URL to load straight away'),
                ...loadOptions(),
                ...(proxies.length ? {
                    proxy: z.enum(proxies as [string, ...string[]]).optional()
                        .describe('Route the session through a named proxy'),
                } : {}),
                ...(credentials.length ? {
                    auth: z.enum(credentials as [string, ...string[]]).optional()
                        .describe('Log in with a named HTTP auth (Basic/Digest) credential set'),
                } : {}),
                snapshot,
            },
            action:      'open',
        },
        {
            name:        'browser_goto',
            title:       'Go to URL',
            description: `${SESSION_INTRO} Load a URL in the session's tab (waits out bot challenges and rejects `
                + 'cookie banners, as fetch_page does).',
            schema:      {
                session,
                url: z.string().url().describe('The http(s) URL to load'),
                ...loadOptions(),
                snapshot,
            },
            action:      'goto',
        },
        {
            name:        'browser_snapshot',
            title:       'Snapshot page',
            description: `${SESSION_INTRO} The page's accessibility tree: headings, text, links, buttons, fields and `
                + 'their states, each element you can act on marked [ref=eN]. Use the refs with browser_click, '
                + 'browser_type and the rest. Refs belong to the latest snapshot: take a new one after the page '
                + 'changes.',
            schema:      { session, offset, maxChars, timeout },
            action:      'snapshot',
            readOnly:    true,
        },
        {
            name:        'browser_click',
            title:       'Click',
            description: `${SESSION_INTRO} Click an element, moving the mouse there as a person would.`,
            schema:      {
                session,
                ref,
                selector,
                button: z.enum(['left', 'right', 'middle']).optional().describe('Mouse button (default left)'),
                double: z.boolean().optional().describe('Double-click'),
                snapshot,
                timeout,
            },
            action:      'click',
        },
        {
            name:        'browser_type',
            title:       'Type text',
            description: `${SESSION_INTRO} Click into a field and type text, key by key as a person would.`,
            schema:      {
                session,
                ref,
                selector,
                text:   z.string().describe('The text to type'),
                clear:  z.boolean().optional().describe('Clear the field first (default true)'),
                submit: z.boolean().optional().describe('Press Enter afterwards'),
                snapshot,
                timeout,
            },
            action:      'type',
        },
        {
            name:        'browser_press',
            title:       'Press key',
            description: `${SESSION_INTRO} Press a key or combination on the focused element.`,
            schema:      {
                session,
                key: z.string().describe('e.g. Enter, Escape, Tab, ArrowDown, PageDown, Control+A'),
                snapshot,
            },
            action:      'press',
        },
        {
            name:        'browser_hover',
            title:       'Hover',
            description: `${SESSION_INTRO} Move the mouse over an element (e.g. to open a menu).`,
            schema:      { session, ref, selector, snapshot, timeout },
            action:      'hover',
        },
        {
            name:        'browser_select',
            title:       'Select option',
            description: `${SESSION_INTRO} Choose option(s) in a <select> dropdown.`,
            schema:      {
                session,
                ref,
                selector,
                values: z.array(z.string()).describe('The options to choose, by value or label'),
                snapshot,
                timeout,
            },
            action:      'select',
        },
        {
            name:        'browser_scroll',
            title:       'Scroll',
            description: `${SESSION_INTRO} Scroll with the mouse wheel: to an element (ref or selector), by a number `
                + 'of pixels, or to the bottom (loading lazy and infinite-scroll content). With none of those, '
                + 'scrolls down most of a screen.',
            schema:      {
                session,
                ref,
                selector,
                by:     z.number().int().optional().describe('Pixels to scroll (negative scrolls up)'),
                bottom: z.boolean().optional().describe('Scroll to the bottom, until the page stops growing'),
                snapshot,
                timeout,
            },
            action:      'scroll',
        },
        {
            name:        'browser_wait',
            title:       'Wait',
            description: `${SESSION_INTRO} Wait for an element or text to appear, or for a number of milliseconds.`,
            schema:      {
                session,
                selector: z.string().optional().describe('A CSS selector to wait for'),
                text:     z.string().optional().describe('Text to wait for'),
                ms:       z.number().int().min(0).max(30000).optional().describe('Milliseconds to wait'),
                snapshot,
                timeout,
            },
            action:      'wait',
        },
        {
            name:        'browser_navigate',
            title:       'Back, forward or reload',
            description: `${SESSION_INTRO} Go back or forward in the tab's history, or reload the page.`,
            schema:      { session, to: z.enum(['back', 'forward', 'reload']), snapshot, timeout },
            action:      'navigate',
        },
        {
            name:        'browser_read',
            title:       'Read page',
            description: `${SESSION_INTRO} Read the page as it is now (after your clicks and typing): Markdown (main `
                + 'content, with links), all visible text, or the HTML. Long results are paged: use offset.',
            schema:      {
                session,
                format:  z.enum(['markdown', 'text', 'source']).optional().describe('Default markdown'),
                article: z.boolean().optional()
                    .describe('markdown only: false converts the whole page instead of just the main content'),
                select:  z.string().optional().describe('CSS selector: read only the matching elements'),
                offset,
                maxChars,
            },
            action:      'read',
            readOnly:    true,
        },
        {
            name:        'browser_screenshot',
            title:       'Screenshot',
            description: `${SESSION_INTRO} A PNG of the viewport, the whole page, or one element.`,
            schema:      {
                session,
                ref,
                selector,
                fullPage: z.boolean().optional().describe('The whole page rather than the viewport'),
                timeout,
            },
            action:      'screenshot',
            readOnly:    true,
        },
        {
            name:        'browser_evaluate',
            title:       'Run script',
            description: `${SESSION_INTRO} Run JavaScript in an isolated world: it can read and change the DOM, but `
                + "cannot see the page's own scripts (their variables and functions), and they cannot see it. The "
                + 'script is the body of an async function: `return` a JSON-serialisable value.',
            schema:      {
                session,
                script: z.string()
                    .describe('e.g. return [...document.querySelectorAll("h2")].map((h) => h.textContent);'),
                offset,
                maxChars,
            },
            action:      'evaluate',
        },
        {
            name:        'browser_close',
            title:       'Close session',
            description: `${SESSION_INTRO} Close the session and its tabs. Do this when finished.`,
            schema:      { session },
            action:      'close',
        },
    ];
}

/**
 * Turn an action's result into an MCP tool result: a line of page details, notes and warnings, then the content
 * (paged) or the screenshot.
 *
 * @param {ActionResult} result     The action's result
 * @param {number}       [offset]   The character to start the content from
 * @param {number}       [maxChars] The most characters of content to return
 *
 * @return {CallToolResult}
 */
function toolResult(result: ActionResult, offset?: number, maxChars?: number): CallToolResult {
    const { notes, warnings, ...info } = result.info as Record<string, unknown> & {
        notes?:    string[];
        warnings?: string[];
    };

    const meta  = Object.entries(info).map(([key, value]) => `${key}: ${value}`).join(' | ');
    const lines = [
        ...(info.blocked ? [BLOCKED_WARNING] : []),
        ...(warnings ?? []).map((warning) => `WARNING: ${warning}`),
        ...(notes ?? []).map((note) => `NOTE: ${note}`),
        `[${meta}]`,
    ];

    if (result.png) {
        return {
            content: [
                { type: 'image' as const, data: result.png.toString('base64'), mimeType: 'image/png' },
                { type: 'text' as const, text: lines.join('\n') },
            ],
        };
    }

    if (result.content !== undefined) {
        lines.push('', paged(result.content, offset, maxChars));
    }

    return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
}

/**
 * Register the browser_* tools.
 *
 * @param {McpServer} server The MCP server
 *
 * @return {void}
 */
function registerBrowserTools(server: McpServer): void {
    for (const tool of browserTools()) {
        server.registerTool(tool.name, {
            title:       tool.title,
            description: tool.description,
            inputSchema: tool.schema,
            annotations: { readOnlyHint: tool.readOnly ?? false, openWorldHint: true },
        }, async (args: Record<string, unknown>) => {
            try {
                const { session: id, offset: from, maxChars: most, ...input } = args as ActionInput & {
                    session?:  string;
                    offset?:   number;
                    maxChars?: number;
                };

                let result: ActionResult;

                if (tool.action === 'open') {
                    result = await openBrowserSession(input);
                } else {
                    const action = tool.action === 'navigate' ? String(input.to) : tool.action;

                    result = await runAction(String(id), { ...input, action });
                }

                return toolResult(result, from, most);
            } catch (error: unknown) {
                const text = redact(error instanceof Error ? error.message : String(error));

                return { isError: true, content: [{ type: 'text' as const, text }] };
            }
        });
    }
}

/**
 * Create an MCP server with the fetch_page and browser_* tools registered. Stateless: one is created per request.
 *
 * @return {McpServer}
 */
function createServer(): McpServer {
    const server      = new McpServer({ name: 'patchright', version: '1.0.0' });
    const proxies     = Object.keys(config.proxies);
    const credentials = Object.keys(config.credentials);

    const sets        = credentials.map((name) => `${name} (${config.credentials[name].origin})`).join(', ');

    server.registerTool('fetch_page', {
        title:       'Fetch web page',
        description: DESCRIPTION,
        inputSchema: {
            url:       z.string().url().describe('The http(s) URL to load'),
            format:    z.enum(['markdown', 'text', 'source', 'screenshot', 'console']).default('markdown')
                .describe(FORMAT_DESCRIPTION),
            article:   z.boolean().optional().describe(
                'markdown only: false converts the whole page instead of just the main content (default true)',
            ),
            select:    z.string().optional()
                .describe('CSS selector: return only matching elements (e.g. ".message-body", "table.specs")'),
            waitFor:   z.string().optional().describe('CSS selector to wait for before capturing'),
            wait:      z.number().int().min(0).max(30000).optional().describe('Extra milliseconds to wait after load'),
            waitUntil: z.enum(WAIT_UNTIL).optional().describe('Navigation milestone to wait for (default: load)'),
            scroll:    z.boolean().optional()
                .describe('Scroll to the bottom first, for lazy-loaded / infinite-scroll pages'),
            fullPage:  z.boolean().optional().describe('Screenshot the whole page rather than the viewport'),
            consent:   z.boolean().optional().describe('Reject cookie/consent banners (default true)'),
            fresh:     z.boolean().optional().describe('Bypass the cache and reload the page'),
            // Only offered when some are configured: an enum cannot be empty
            ...(proxies.length ? {
                proxy: z.enum(proxies as [string, ...string[]]).optional()
                    .describe('Route through a named proxy (for IP-blocked sites)'),
            } : {}),
            ...(credentials.length ? {
                auth: z.enum(credentials as [string, ...string[]]).optional()
                    .describe(`Log in with a named HTTP auth (Basic/Digest) credential set: ${sets}`),
            } : {}),
            method:    z.enum(METHODS).optional().describe(
                'HTTP method for the page request (default GET); the response is rendered as a page, as after a '
                + 'form submission',
            ),
            data:      z.string().optional().describe(
                'Request body for POST/PUT/PATCH/DELETE; sent as JSON if it parses as JSON, otherwise as a form '
                + '(override with a Content-Type header)',
            ),
            headers:   z.record(z.string(), z.string()).optional().describe(
                'Extra request headers, sent to the target site only, not to third parties (a redirect to another '
                + 'site still carries them: a warning says so)',
            ),
            offset:    z.number().int().min(0).optional()
                .describe('Character offset to start from, to page through long results'),
            maxChars:  z.number().int().min(1000).max(200000).optional()
                .describe(`Maximum characters to return (default ${DEFAULT_MAX_CHARS})`),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async (args) => {
        try {
            const request = buildRequest({ ...args, format: args.format ?? 'markdown' });
            const result  = await fetchPage(request);
            const meta    = Object.entries(result.headers)
                .map(([k, v]) => `${k.replace(/^X-/, '')}: ${v}`)
                .join(' | ');

            if (result.contentType === 'image/png') {
                const data = (result.body as Buffer).toString('base64');

                return {
                    content: [
                        { type: 'image' as const, data, mimeType: 'image/png' },
                        { type: 'text' as const, text: meta },
                    ],
                };
            }

            if (Buffer.isBuffer(result.body) && !TEXT_TYPES.test(result.contentType)) {
                const size = `${result.contentType}, ${result.body.length} bytes`;
                const text = `Binary response (${size}) cannot be shown as text.`;

                return { isError: true, content: [{ type: 'text' as const, text }] };
            }

            const full               = Buffer.isBuffer(result.body) ? result.body.toString('utf8') : result.body;
            const warnings: string[] = [];

            if (result.snapshot?.blocked) {
                warnings.push(BLOCKED_WARNING);
            }

            for (const warning of result.snapshot?.warnings ?? []) {
                warnings.push(`WARNING: ${redact(warning)}`);
            }

            const text = [...warnings, `[${meta}]`, paged(full, args.offset, args.maxChars)].join('\n\n');

            return { content: [{ type: 'text' as const, text }] };
        } catch (error: unknown) {
            const text = redact(error instanceof Error ? error.message : String(error));

            return { isError: true, content: [{ type: 'text' as const, text }] };
        }
    });

    registerBrowserTools(server);

    return server;
}

/**
 * Handle a request to /mcp: parse the JSON-RPC body and pass it to a fresh stateless server. Only POST is supported
 * (there are no sessions or SSE streams to resume).
 *
 * @param {IncomingMessage} request  The HTTP request
 * @param {ServerResponse}  response The HTTP response
 *
 * @return {Promise<void>}
 */
export async function handleMcp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'POST') {
        // Stateless server: no SSE stream to resume, no session to delete
        response.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST' });
        response.end(JSON.stringify({
            jsonrpc: '2.0',
            error:   { code: -32000, message: 'Method not allowed' },
            id:      null,
        }));

        return;
    }

    const chunks: Buffer[] = [];

    for await (const chunk of request) {
        chunks.push(chunk as Buffer);
    }

    let body: unknown;

    try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        response.writeHead(400, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null }));

        return;
    }

    const server    = createServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });

    response.on('close', () => {
        transport.close().catch(() => {});
        server.close().catch(() => {});
    });

    await server.connect(transport);
    await transport.handleRequest(request, response, body);
}
