/**
 * MCP (Streamable HTTP, stateless) at /mcp, exposing one tool: fetch_page.
 *
 *   claude mcp add --scope user --transport http patchright http://localhost:3000/mcp
 */
import type { IncomingMessage, ServerResponse }         from 'node:http';
import { McpServer }                                    from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport }                from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z }                                            from 'zod';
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

/**
 * Create an MCP server with the fetch_page tool registered. Stateless: one is created per request.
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

            const full            = Buffer.isBuffer(result.body) ? result.body.toString('utf8') : result.body;
            const offset          = args.offset ?? 0;
            const maxChars        = args.maxChars ?? DEFAULT_MAX_CHARS;
            const slice           = full.slice(offset, offset + maxChars);
            const end             = offset + slice.length;
            const notes: string[] = [];

            if (result.snapshot?.blocked) {
                notes.push(
                    'WARNING: a bot-protection challenge did not clear. The content is probably the challenge page, '
                    + 'not the real one.',
                );
            }

            for (const warning of result.snapshot?.warnings ?? []) {
                notes.push(`WARNING: ${redact(warning)}`);
            }

            if (offset + maxChars < full.length) {
                const range = `characters ${offset}–${end} of ${full.length}`;

                notes.push(`[Truncated: ${range}. Call again with offset=${end} to continue.]`);
            } else if (offset > 0) {
                notes.push(`[Characters ${offset}–${end} of ${full.length}: end of document.]`);
            }

            const warnings = notes.filter((note) => note.startsWith('WARNING'));
            const paging   = notes.filter((note) => !note.startsWith('WARNING'));

            const text     = [...warnings, `[${meta}]`, slice, ...paging].join('\n\n');

            return { content: [{ type: 'text' as const, text }] };
        } catch (error: unknown) {
            const text = redact(error instanceof Error ? error.message : String(error));

            return { isError: true, content: [{ type: 'text' as const, text }] };
        }
    });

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
