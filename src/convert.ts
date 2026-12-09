/**
 * Turning a page snapshot into the requested format. All of this runs in Node on a copy of the HTML: nothing extra is
 * executed in the page.
 */
import { parseHTML }                              from 'linkedom';
import { Readability }                            from '@mozilla/readability';
import TurndownService                            from 'turndown';
import { gfm }                                    from 'turndown-plugin-gfm';
import { extractText, getDocumentProxy, getMeta } from 'unpdf';

/** A page converted to Markdown. */
export interface MarkdownResult {
    title:    string;
    markdown: string;
    /** Whether Readability's article (the main content) was used, rather than the whole page. */
    readable: boolean;
}

/** The text of a PDF. */
export interface PdfText {
    title: string;
    pages: number;
    /** The text, with a `## Page n` heading per page. */
    text:  string;
}

/** Elements dropped from Markdown: they carry no readable content. */
const DROPPED = [
    'script',
    'style',
    'noscript',
    'iframe',
    'svg',
    'canvas',
    'template',
    'form',
    'button',
    'select',
    'input',
    'textarea',
];

/** Elements that end a line in plain text. */
const BLOCKS = 'br, p, div, li, tr, h1, h2, h3, h4, h5, h6, section, article, blockquote, pre';

/**
 * Parse HTML into a DOM, with relative links and image sources made absolute.
 *
 * @param {string} html    The HTML to parse
 * @param {string} baseUrl The page URL, to resolve relative links against
 *
 * @return {Document}
 */
function parse(html: string, baseUrl: string): Document {
    const { document } = parseHTML(html);

    for (const [selector, attribute] of [['a[href]', 'href'], ['img[src]', 'src']] as const) {
        for (const element of document.querySelectorAll(selector)) {
            const value = element.getAttribute(attribute) ?? '';

            try {
                element.setAttribute(attribute, new URL(value, baseUrl).href);
            } catch {
                // Leave unparseable values alone
            }
        }
    }

    return document;
}

/**
 * The outer HTML of every element matching a CSS selector.
 *
 * @param {string} html     The page HTML
 * @param {string} selector The CSS selector
 * @param {string} baseUrl  The page URL, to make links absolute
 *
 * @return {string[]} One HTML fragment per match (empty if none)
 *
 * @throws {Error} If the selector is invalid
 */
export function selectHtml(html: string, selector: string, baseUrl: string): string[] {
    const document = parse(html, baseUrl);

    try {
        return [...document.querySelectorAll(selector)].map((element) => element.outerHTML);
    } catch {
        throw new Error(`Invalid CSS selector: ${selector}`);
    }
}

/**
 * A Turndown converter set up for LLM-friendly Markdown: ATX headings, fenced code, GFM tables, no scripts / forms /
 * media, and only images with meaningful alt text.
 *
 * @return {TurndownService}
 */
function turndown(): TurndownService {
    const service = new TurndownService({
        headingStyle:     'atx',
        codeBlockStyle:   'fenced',
        bulletListMarker: '-',
        linkStyle:        'inlined',
    });

    service.use(gfm);
    service.remove(DROPPED as TurndownService.Filter);

    // Images add noise for an LLM: keep only those with meaningful alt text, as a link
    service.addRule('images', {
        filter:      'img',
        replacement: (_content, node) => {
            const alt = (node as HTMLElement).getAttribute('alt')?.trim();
            const src = (node as HTMLElement).getAttribute('src') ?? '';

            return alt && alt.length > 2 ? `![${alt}](${src})` : '';
        },
    });

    return service;
}

/**
 * Strip trailing whitespace and collapse runs of blank lines.
 *
 * @param {string} markdown The Markdown to tidy
 *
 * @return {string}
 */
function tidy(markdown: string): string {
    return markdown
        .replace(/[ \t]+$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * Convert a page to Markdown: the main content (Readability) where it can be trusted, otherwise the whole body. With
 * `selected`, converts just those HTML fragments instead.
 *
 * @param {string}   html           The page HTML
 * @param {string}   baseUrl        The page URL, to make links absolute
 * @param {string[]} [selected]     HTML fragments to convert instead of the page (from `select`)
 * @param {boolean}  [article=true] Whether to try extracting the main content (false: whole page)
 *
 * @return {MarkdownResult}
 */
export function toMarkdown(html: string, baseUrl: string, selected?: string[], article = true): MarkdownResult {
    const service = turndown();

    if (selected) {
        const markdown = selected.map((fragment) => service.turndown(fragment)).join('\n\n---\n\n');

        return { title: '', markdown: tidy(markdown), readable: false };
    }

    const document = parse(html, baseUrl);
    const title    = document.title ?? '';

    if (article) {
        try {
            // Readability mutates the DOM it is given, so give it its own copy
            const copy      = parse(html, baseUrl) as unknown as Document;
            const result    = new Readability(copy, { charThreshold: 500 }).parse();
            const found     = (result?.textContent ?? '').trim().length;
            const pageChars = (document.body?.textContent ?? '').replace(/\s+/g, ' ').length;

            // On landing pages and listings Readability tends to pick a small fragment: distrust a
            // short result that is also a small share of the page's text
            if (result?.content && found > 500 && (found > 2000 || found > pageChars * 0.15)) {
                const markdown = tidy(service.turndown(result.content));

                return { title: result.title || title, markdown, readable: true };
            }
        } catch {
            // Fall through to the whole body
        }
    }

    return { title, markdown: tidy(service.turndown(document.body?.innerHTML ?? html)), readable: false };
}

/**
 * Plain text of HTML fragments (for `select` with the text format), keeping block structure as line breaks. Fragments
 * are separated by a `---` line.
 *
 * @param {string[]} fragments The HTML fragments
 *
 * @return {string}
 */
export function fragmentsToText(fragments: string[]): string {
    return fragments.map((fragment) => {
        // linkedom only builds a real <body> from a full document; a bare <body> leaves it empty
        const { document } = parseHTML(`<!doctype html><html><body>${fragment}</body></html>`);

        for (const element of document.querySelectorAll('script, style, noscript, template')) {
            element.remove();
        }

        // Keep block structure as line breaks
        for (const element of document.querySelectorAll(BLOCKS)) {
            element.append(document.createTextNode('\n'));
        }

        return (document.body?.textContent ?? '')
            .replace(/[ \t]+/g, ' ')
            .replace(/ *\n */g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
    }).join('\n\n---\n\n');
}

/**
 * Extract the text of a PDF, page by page, plus its title from the document metadata.
 *
 * @param {Uint8Array} bytes The PDF file
 *
 * @return {Promise<PdfText>}
 *
 * @throws {Error} If the PDF cannot be parsed
 */
export async function pdfToText(bytes: Uint8Array): Promise<PdfText> {
    const pdf                  = await getDocumentProxy(bytes);
    const { totalPages, text } = await extractText(pdf, { mergePages: false });
    const meta                 = await getMeta(pdf).catch(() => null);

    return {
        title: String((meta?.info as { Title?: string } | undefined)?.Title ?? '').trim(),
        pages: totalPages,
        text:  (text as string[]).map((page, i) => `## Page ${i + 1}\n\n${page.trim()}`).join('\n\n'),
    };
}
