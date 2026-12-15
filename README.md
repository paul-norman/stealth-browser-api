# Stealth Browser API

Headed Google Chrome, "stealthed" by [Patchright](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright), running on Xvfb in Docker behind a tiny HTTP API and an MCP server. Give it a URL and get the JS-rendered page back as Markdown, text, HTML or a screenshot, or a report of why it failed to load. It gets past most bot protection, rejects cookie banners and reads PDFs. It can also send POSTs and other methods, with a body and extra headers, from inside Chrome so that stealth is kept. For logins, forms and other multi-step work, it can keep a tab open as a [session](#sessions), to click, type, scroll and read over several calls, with human-like mouse and keyboard input.

It is designed to be controlled either by an agent *(such as Claude)* or by a program, for reliable web scraping.

## Run

```bash
docker compose up -d --build
curl 'http://localhost:3000/?markdown=https://www.snbforums.com/threads/rbr50v2-conversion.68934/'
```

If you need a different port, add `PATCHRIGHT_PORT=3917` to a `.env` file, or:

```bash
PATCHRIGHT_PORT=3917 docker compose up -d
```

A ready-built image is also published, for hosts that pull rather than build (`linux/amd64` only, as Chrome is). `.github/workflows/image.yml` builds it on each version tag and weekly (the latest Chrome stable and Debian fixes), tests it, and tags it with the version, the date and `latest`. Pin a build by its digest:

```bash
docker pull ghcr.io/paul-norman/stealth-browser-api:latest
```

Tell Claude that there's an MCP server *(with your port, if you changed it)*:

```bash
claude mcp add --scope user --transport http patchright http://localhost:3000/mcp
```

## HTTP API

| Request                  | Returns                                                                                                     |
|--------------------------|-------------------------------------------------------------------------------------------------------------|
| `GET /?markdown=<url>`   | Main content (Mozilla Readability) as Markdown, with absolute links and tables                              |
| `GET /?text=<url>`       | All visible text (`innerText`)                                                                              |
| `GET /?source=<url>`     | Rendered HTML                                                                                               |
| `GET /?screenshot=<url>` | PNG of the viewport, the full page (`fullPage=1`) or one element (`select=`)                                |
| `GET /?console=<url>`    | JSON report of the load (see [Diagnostics](#diagnostics)), returned even if the page fails                  |
| `POST /`                 | Any of the above, with the request as JSON (see [Methods, bodies and headers](#methods-bodies-and-headers)) |
| `POST /session`          | Open a [session](#sessions): a tab kept open for clicking, typing and reading; `GET /session` lists them    |
| `POST /session/<id>`     | A session action, e.g. `{"action":"click","ref":"e12"}`; `DELETE /session/<id>` closes it                   |
| `POST /mcp`              | MCP (Streamable HTTP, stateless) with `fetch_page` and `browser_*` session tools (see [MCP](#mcp))          |
| `GET /health`            | Status: open pages, queue, browsers, sessions, cache, YouTube minters                                       |
| `/youtube/minters`       | YouTube PO token minters (see [YouTube PO tokens](#youtube-po-tokens))                                      |

Markdown and text responses start with `Title:` and `URL:` lines. Some content types are handled differently:

- **PDF**: `markdown` and `text` return the extracted text page by page; `source` returns the PDF itself. This works whether Chrome opens the PDF in its viewer or downloads it.
- **JSON, plain text and XML**: the raw body, whatever format you ask for.

### Options

**Put options before the action parameter.** Everything after `markdown=` / `text=` / `source=` / `screenshot=` / `console=` is read as the target URL. So the target URL does not need encoding, even with its own `?` and `&`:

```
/?select=.message-body&scroll=1&markdown=https://example.com/search?q=a&page=2
```

Option values *are* URL-decoded, so encode `&`, `=`, `+` and `%` inside them (in `data`, for instance).

| Option      | Default | Meaning                                                                                                |
|-------------|---------|--------------------------------------------------------------------------------------------------------|
| `select`    | —       | CSS selector: return only the matching elements *(404 if none)*                                        |
| `article`   | `1`     | Markdown only: `0` converts the whole page, not just the main content                                  |
| `scroll`    | `0`     | Scroll to the bottom with mouse-wheel input first *(lazy loading / infinite scroll)*                   |
| `wait`      | `0`     | Extra milliseconds to wait after load *(max 30000)*                                                    |
| `waitFor`   | —       | CSS selector to wait for *(504 if it never appears)*                                                   |
| `waitUntil` | `load`  | `load`, `domcontentloaded`, `networkidle`, `commit`                                                    |
| `timeout`   | `30000` | Navigation / selector timeout in ms *(max 120000)*                                                     |
| `consent`   | `1`     | `0` leaves cookie banners alone                                                                        |
| `fresh`     | `0`     | `1` bypasses the cache                                                                                 |
| `proxy`     | —       | Name of a proxy from `PROXIES`                                                                         |
| `auth`      | —       | Name of a credential set from `CREDENTIALS` *(HTTP Basic / Digest login)*                              |
| `method`    | `GET`   | `POST`, `PUT`, `PATCH` or `DELETE`, sent to the target site (see [below](#methods-bodies-and-headers)) |
| `data`      | —       | Request body for the target site; needs a `method` other than `GET`                                    |
| `headers`   | —       | JSON object of extra headers for the target site, e.g. `{"Accept-Language":"fr"}`                      |
| `fullPage`  | `0`     | Full-page screenshot                                                                                   |
| `token`     | —       | This API's own token, if `API_TOKEN` is set. Or send `Authorization: Bearer <token>` to this API       |

### Responses

| Header              | Meaning                                                                                                  |
|---------------------|----------------------------------------------------------------------------------------------------------|
| `X-Final-Url`       | URL after redirects                                                                                      |
| `X-Upstream-Status` | Status of the final document (a cleared challenge's 403 is replaced by the real one)                     |
| `X-Blocked`         | `yes` if a Cloudflare / DataDome / … challenge did not clear within `CHALLENGE_WAIT`                     |
| `X-Consent`         | `rejected (cmp)`, `hidden (cmp)` (no reject button, banner hidden), `failed (cmp)`, `none`, or `skipped` |
| `X-Cache`           | `hit` or `miss`                                                                                          |
| `X-Render-Ms`       | Time spent rendering                                                                                     |
| `X-Warning`         | Only when something needs attention, e.g. a redirect carried custom headers to another site              |

`console` reports set only `X-Final-Url`, `X-Upstream-Status`, `X-Blocked` and `X-Cache`; the rest is in the JSON.

Errors come back as plain text:

- `400` bad input
- `401` the site needs an HTTP login (or rejected it) or this API's token is missing
- `404` `select` matched nothing
- `413` file or request body too large
- `415` a download cannot be screenshotted
- `422` unreadable PDF
- `502` navigation failed
- `504` the selector timed out

## Methods, bodies and headers

```sh
# POST a form in the query string (encode the body's own & and =)
curl -s 'http://localhost:3000/?method=POST&data=q%3Drouter%26page%3D2&markdown=https://example.com/search'

# Headers in the query string: -g stops curl reading { } as a pattern
curl -sg 'http://localhost:3000/?headers={"Accept-Language":"fr"}&markdown=https://example.com/'

# Or send the whole request as JSON, which is easier for anything larger
curl -s http://localhost:3000/ -d '{"format": "markdown", "url": "https://example.com/api/items", "method": "POST", "data": {"q": "router"}, "headers": {"Accept-Language": "fr"}}'
```

`POST /` takes a JSON object with `url`, `format` (default `markdown`) and any of the options above, written as JSON values: `headers` is an object, and `data` a string or any JSON value (sent as JSON). A `token` still goes in the query string or an `Authorization` header. The body sent to the site is limited to 1 MB.

- **The request is made by Chrome**, not by a separate HTTP client: the first page request is intercepted and turned into the POST, as a form submission would be, so it keeps Chrome's TLS fingerprint and cookies. The response is rendered as a page. JSON and other non-HTML responses come back raw. Interception is switched on only for requests that use `method`, `data` or `headers`; others are untouched.
- **Content type:** a body that parses as JSON is sent as `application/json`, otherwise as a form. A `Content-Type` header overrides this.
- **Redirects** behave as in a browser: a `303` (or a `301`/`302` after a POST) is followed with a GET, a `307`/`308` repeats the POST.
- **Headers** are added to requests to the target URL's origin only: the page and its own scripts and API calls, never third-party requests. One exception cannot be prevented: **Chrome keeps a request's headers across redirects, including to another site.** When that happens the response carries an `X-Warning` (and the MCP result a warning). For credentials, use [`auth=`](#http-authentication-basic--digest), which Chrome scopes to the one origin.
- **Not cached**: anything other than `GET` can have side effects, so it is never answered from the cache nor stored. (A `GET` with headers is cached, keyed by the headers.) If rejecting a cookie banner navigates away, the page is not reloaded either, as that would repeat the request as a GET.

## HTTP authentication (Basic / Digest)

Two ways to fetch pages behind a browser login prompt:

- **Named credentials (recommended).** Configure them in `compose.yaml`:

  ```yaml
  CREDENTIALS: '{"intranet":{"origin":"https://intranet.example","username":"me","password":"secret"}}'
  ```

  Then request `?auth=intranet&markdown=https://intranet.example/page`. The password never appears in requests, logs or responses. The browser answers Basic and Digest challenges **only from that origin**: a challenge from any other site, even one that would accept the same password, gets nothing. Each set runs in its own Chrome with its own profile (`./data/profile-auth-<name>`), which closes after 15 minutes idle.
- **Credentials in the URL.** `https://user:pass@host/page` also works for both Basic and Digest. Chrome then remembers the login for that site until it restarts.

Either way, passwords in URLs are replaced with `***` in the `X-Final-Url` header, the `URL:` line, error messages and the logs. Links in the Markdown are written without credentials.

A login challenge with no matching credentials fails fast with `401` (Chrome is never left waiting at a login dialog).

## Diagnostics

`?console=<url>` (MCP: `format: "console"`) reports what happened while the page loaded, for working out why a page failed or looks wrong. A failed load still returns `200` with `ok: false` and the `error`, rather than a bare 502:

| Field                                      |                                                                                           |
|--------------------------------------------|-------------------------------------------------------------------------------------------|
| `ok`, `error`                              | Whether the page loaded cleanly; if not, the status and message it would have failed with |
| `status`, `finalUrl`, `blocked`, `consent` | As in the `X-` headers                                                                    |
| `documents`                                | Every main-page response in order, e.g. a challenge's 403 and then the real 200           |
| `timings`                                  | Time to first byte, DOMContentLoaded and load, in ms                                      |
| `failedRequests`                           | Requests that failed, with the network error (DNS, refused, blocked by ORB, …)            |
| `httpErrors`                               | Sub-resources answered with a 4xx/5xx status                                              |
| `console`                                  | What the browser itself logged: CSP violations, security and policy warnings              |
| `requests`                                 | Request counts, in total and by type                                                      |
| `warnings`                                 | As in `X-Warning`                                                                         |

**Not available:** the page's own `console.log` output and uncaught JavaScript errors. Patchright disables the Console and Runtime APIs because bot detection can spot them. Listeners in the isolated world do not receive the page's error events either, so capturing these would mean hooking the page's own globals, which is detectable. Lists are capped at 100 entries (`dropped` counts the rest). The report is cached like the other formats, so `console` right after `markdown` costs nothing.

## Sessions

A session is a tab kept open across requests, for what a single fetch cannot do: logins, forms, search boxes, "load more" buttons, multi-step flows. It runs in the same browser and profile as fetches.

```bash
# Open a session, loading a page straight away (the body is optional)
curl -s localhost:3000/session -d '{"url":"https://en.wikipedia.org/wiki/Main_Page"}'
# {"session": "s_1a2b3c4d5e6f", "url": "…", "title": "…", "navigated": true, "status": 200, "blocked": false, …}

# See the page: its accessibility tree, with a ref on each element
curl -s localhost:3000/session/s_1a2b3c4d5e6f -d '{"action":"snapshot"}'
#   - searchbox "Search Wikipedia" [ref=e23]

# Act by ref, then read the result
curl -s localhost:3000/session/s_1a2b3c4d5e6f -d '{"action":"type","ref":"e23","text":"web scraping","submit":true}'
curl -s localhost:3000/session/s_1a2b3c4d5e6f -d '{"action":"read","format":"markdown"}'

curl -s -X DELETE localhost:3000/session/s_1a2b3c4d5e6f
```

`POST /session` takes `url` and the loading options of a fetch (`waitFor`, `wait`, `waitUntil`, `consent`, `headers`, `timeout`), plus `proxy` and `auth`, which apply to the whole session. Each action is a JSON object with `action` and its arguments:

| Action                        | Arguments                                                    |                                                                                                    |
|-------------------------------|--------------------------------------------------------------|----------------------------------------------------------------------------------------------------|
| `goto`                        | `url`, and the loading options above                         | Load a URL, as a fetch does: challenge wait, cookie banners rejected. `GET` only                   |
| `snapshot`                    |                                                              | The accessibility tree (roles, names, states) in `content`, with `[ref=…]` on each element         |
| `click`                       | `ref` or `selector`, `button` (`left`), `double`             | Move to the element and click it                                                                   |
| `type`                        | `ref` or `selector`, `text`, `clear` (`true`), `submit`      | Click into a field, clear it, type key by key, and press Enter if `submit`                         |
| `press`                       | `key`                                                        | A key or combination: `Enter`, `Escape`, `ArrowDown`, `Control+A`, …                               |
| `hover`                       | `ref` or `selector`                                          | Move the mouse over an element (menus, tooltips)                                                   |
| `select`                      | `ref` or `selector`, `values`                                | Choose options in a `<select>`, by value or label                                                  |
| `scroll`                      | `ref` / `selector`, or `by` (px), or `bottom`                | Wheel to an element, by an amount, or to the bottom until the page stops growing; default: a screen |
| `wait`                        | `selector`, `text` or `ms`                                   | Wait for an element or text to be visible, or for a time                                           |
| `back` / `forward` / `reload` |                                                              | History navigation                                                                                 |
| `read`                        | `format` (`markdown`, `text`, `source`), `select`, `article` | The page as it is now, converted as a fetch would be (PDFs and JSON that `goto` loaded too)        |
| `screenshot`                  | `fullPage`, or `ref` / `selector` for one element            | `image/png`, with `X-Session` and `X-Url` headers                                                  |
| `evaluate`                    | `script`                                                     | Run JavaScript in the isolated world (see below); the result is in `content` as JSON               |
| `close`                       |                                                              | The same as `DELETE /session/<id>`                                                                 |

Every action also takes `timeout` (ms, default `DEFAULT_TIMEOUT`), and `snapshot: true` to get the new snapshot back with the result. Results are JSON: `session`, `url`, `title`, what the action did (`navigated`, `blocked`, …), `notes` (a new tab opened, a download started) and any `content`.

- **Refs** come from the latest snapshot: `e12`, or `f2e23` (the `f` part names a frame). After the page changes, take a new snapshot; a ref that is gone gives a `404` saying so. `selector` takes a CSS selector instead (the first match).
- **Input is human-like.** The mouse follows a curved path at a varying speed, sometimes overshooting, and clicks a little off-centre after a short pause. Elements off screen are brought into view with the mouse wheel. Typing has irregular gaps between keys. If something covers the element, such as a cookie banner or a dialog, the action fails with `409` naming what covers it, rather than clicking it.
- **`evaluate`** runs in Patchright's isolated world. It can read and change the DOM, but cannot see the page's own scripts (their variables and functions), and they cannot see it. The script is the body of an async function: `return` a JSON-serialisable value. The page's main world is never used.
- **Tabs:** a link or script that opens a new tab moves the session to it (the result's `notes` say so); when that tab closes, it goes back to the previous one. Downloads are reported, then cancelled.
- **Limits:** at most `MAX_SESSIONS` (2) are open at once, and each takes one of the `MAX_PAGES` slots, so keep it below `MAX_PAGES` to leave room for fetches. Opening another gives `429`, listing the open sessions. A session closes after `SESSION_IDLE` seconds (300) without an action, or `SESSION_MAX` (1800) in all; it then answers `410`. Actions on one session run one at a time.
- **Cookies and logins** are shared with fetches and other sessions that use the same proxy and credential set: a login made in a session also applies to later fetches.
- Chrome's periodic restart (`RESTART_HOURS` / `RESTART_PAGES`) waits until a browser has no sessions open.
- Errors: `400` bad arguments, `404` no such session or element, `409` element covered, `410` session ended, `429` too many sessions, `504` timed out.

## MCP

`fetch_page` takes `url`, `format` (`markdown` default, `text`, `source`, `screenshot`, `console`) and the options above (`headers` as an object; `proxy` and `auth` only appear when some are configured). It also takes `offset` and `maxChars` (default 40000) for paging through long results: a truncated result says which `offset` to use next. Screenshots come back as images. Warnings come first: a page still blocked by a challenge, or headers a redirect carried to another site.

The `browser_*` tools drive [sessions](#sessions): `browser_open` returns a session ID that the others take. `browser_snapshot`, `browser_click`, `browser_type`, `browser_press`, `browser_hover`, `browser_select`, `browser_scroll`, `browser_wait`, `browser_navigate` (back, forward, reload), `browser_goto`, `browser_read`, `browser_screenshot`, `browser_evaluate` and `browser_close` match the actions above. Each result starts with a line of page details and any notes; `browser_snapshot`, `browser_read` and `browser_evaluate` page long results with `offset` and `maxChars`, as `fetch_page` does. The sessions live on the server, so they work with the stateless transport.

## YouTube PO tokens

For uTube and similar YouTube clients: BotGuard, YouTube's attestation, run in a real youtube.com tab, which mints the "proof of origin" tokens that SABR streaming needs. jsdom-based minters (BgUtils) have been rejected by YouTube since about December 2026; these pass.

| Request                                                        | Answer                                                                                     |
|----------------------------------------------------------------|--------------------------------------------------------------------------------------------|
| `POST /youtube/minters` (body optional: `{"fresh": true}`)     | `201 {"id", "visitorData", "ttlSecs", "integrityTokenLength", …}`, after ~5–10 s           |
| `POST /youtube/minters/<id>/mint` `{"contentBinding": "<video ID>"}` | `{"poToken": "<websafe base64>"}`, instantly, without network traffic                |
| `DELETE /youtube/minters/<id>`                                 | `204`                                                                                      |
| `GET /youtube/minters`                                         | `{"minters": [{"id", "integrityTokenLength", "ageSecs", "expiresInSecs", "mints"}]}`       |

- Some attestations, even in real Chrome, give an integrity token YouTube rejects: about half, apparently at random, with a length of 92 characters (good ones have had 84 or 88). A minter like that is closed and replaced by one more attestation before `POST /youtube/minters` answers; if the second is bad too, it is returned as it is, for the client to judge. The lengths are `YOUTUBE_BAD_IT_LENGTHS`.
- A minter is one tab, attested once, good for its `ttlSecs` (about 12 hours), then closed. Its tokens only work with its `visitorData`, which the client must use for its YouTube session. `fresh: true` clears the YouTube browser's cookies first, for a new visitor identity (uTube asks for that after a rejection).
- The tabs live in their own browser and profile (`<PROFILE_DIR>-youtube`), outside `MAX_PAGES` and the periodic restarts; it closes after 15 minutes without minters. A `404` from `mint` means the minter is gone (expired, closed, or the browser restarted): open a new one.
- BotGuard runs in the page's main world, as YouTube's own does: injected with the page's script nonce through a randomly named Trusted Types policy, state kept in a closure, reached through randomly named DOM events. Nothing else runs in the main world.
- Run it on the same internet connection as the client that streams, and set `API_TOKEN` if anything other than localhost can reach it. Tokens are never logged.

## Admin page

`/admin` shows what the service is doing and lets you look after it from a browser, without a shell on its host:

- **Overview**: the versions of Chrome, Patchright and autoconsent (in the header), pages open and waiting, sessions, the cache, memory and load, and the settings that shape them (proxy and credential set names only, never their URLs or passwords).
- **Browsers** (with their next automatic restart) and **sessions**: restart a browser (its sessions close; pages loading in it finish first), close every session, clear the cache.
- **YouTube**: the browser and its profile, the open minters, and the last 20 attestations with their integrity token lengths (YouTube has accepted tokens of 84 or 88 characters, and rejected every one of 92). **Test an attestation** opens a minter and closes it again at once, leaving the open ones alone. **Show the YouTube tab** is a screenshot of the newest minter's tab: a consent page, a "confirm you're not a bot" page or an error shows there. **Restart its browser** closes it and its minters (clients open new ones); **reset its profile** deletes `<PROFILE_DIR>-youtube` too, so the next minter starts from a new Chrome identity, beyond what `{"fresh": true}`'s cleared cookies give.
- **Log**: the last 300 lines (kept in memory, as redacted as the container's), with a filter.

It is on when `API_TOKEN` is set: you sign in with the token, and the browser keeps a cookie (`HttpOnly`, `SameSite=Strict`, a hash of the token rather than the token) for 30 days. Programs can send `Authorization: Bearer <token>` instead. Without a token, `API_ADMIN=1` turns it on for anyone who can reach the port; with neither, `/admin` is a 404. Its actions only answer requests with an `X-Admin: 1` header, which pages on other sites can't send, so a signed-in browser can't be made to use them from elsewhere.

| Request | |
|---|---|
| `GET /admin/state` | Everything the page shows, as JSON |
| `POST /admin/action` + `X-Admin: 1` | `{"action": "restart-browser", "name": "default"}`, or `close-sessions`, `clear-cache`, `test-attestation`, `restart-youtube`, `reset-youtube` |
| `GET /admin/youtube.png` | The newest minter's tab, as a PNG (`404` with no minter open) |

## Environment

| Variable          | Default                         |                                                                          |
|-------------------|---------------------------------|--------------------------------------------------------------------------|
| `PORT`            | `3000`                          |                                                                          |
| `MAX_PAGES`       | `4`                             | Concurrent tabs (across all browsers); further requests queue            |
| `CHALLENGE_WAIT`  | `20000`                         | ms to let a JS challenge clear itself                                    |
| `CONSENT_WAIT`    | `4000`                          | Upper bound on cookie-banner handling, ms                                |
| `DEFAULT_TIMEOUT` | `30000`                         |                                                                          |
| `CACHE_TTL`       | `600`                           | Seconds a page snapshot is reused; `0` disables the cache                |
| `CACHE_MAX_MB`    | `100`                           | Cache size (LRU)                                                         |
| `RESTART_HOURS`   | `24`                            | Restart Chrome after this uptime (`0` = never)                           |
| `RESTART_PAGES`   | `1000`                          | …or after this many pages (`0` = never)                                  |
| `MAX_PDF_MB`      | `50`                            | Largest PDF / raw response accepted                                      |
| `PROXY`           | —                               | Proxy for everything: `http://user:pass@host:port`, `socks5://host:port` |
| `PROXIES`         | `{}`                            | Named proxies as JSON, chosen per request with `?proxy=<name>`           |
| `CREDENTIALS`     | `{}`                            | Named HTTP auth sets as JSON, chosen with `?auth=<name>` (see above)     |
| `API_TOKEN`       | —                               | Require a token (and turn on the [admin page](#admin-page), signed in with it) |
| `API_ADMIN`       | —                               | `1`: turn on the [admin page](#admin-page) without a token (open to anyone who can reach the port) |
| `MAX_SESSIONS`    | `2`                             | [Sessions](#sessions) open at once; each takes a `MAX_PAGES` slot        |
| `SESSION_IDLE`    | `300`                           | Seconds without an action before a session closes (`0` = never)          |
| `SESSION_MAX`     | `1800`                          | Seconds a session may stay open in all (`0` = no limit)                  |
| `YOUTUBE_MAX_MINTERS` | `2`                         | YouTube minter tabs open at once; opening another closes the oldest      |
| `YOUTUBE_BAD_IT_LENGTHS` | `92`                     | Integrity token lengths YouTube rejects (comma-separated): a minter with one is replaced by one more attestation |
| `SCREEN`          | `1920x1080x24`                  | Xvfb screen and Chrome window size                                       |
| `LANG` / `TZ`     | `en_GB.UTF-8` / `Europe/London` | Browser language (Accept-Language) and timezone                          |

## How it works

Node 26 runs the TypeScript directly (type stripping), so there is no build step. `npm run check` type-checks.

| File                 |                                                                                                    |
|----------------------|----------------------------------------------------------------------------------------------------|
| `src/server.ts`      | HTTP routing, query string and JSON parsing, API token                                             |
| `src/fetch.ts`       | Shared by HTTP and MCP: validation, cache lookup, conversion to the requested format               |
| `src/render.ts`      | Navigation, method/body/header interception, challenge wait, consent, scroll, PDF/download capture |
| `src/diagnostics.ts` | Load diagnostics for the `console` format                                                          |
| `src/browser.ts`     | Chrome lifecycle: one persistent context per proxy and credential set, concurrency limit, restarts |
| `src/consent.ts`     | DuckDuckGo autoconsent, run in Patchright's isolated world                                         |
| `src/convert.ts`     | Readability + Turndown (Markdown), selector extraction, PDF text (pdf.js via unpdf)                |
| `src/cache.ts`       | In-memory LRU of page snapshots                                                                    |
| `src/config.ts`      | Environment, logging, password redaction                                                           |
| `src/session.ts`     | Sessions: tabs held open across requests, popups, limits, expiry                                   |
| `src/actions.ts`     | Session actions, shared by HTTP and MCP: refs, navigation, reading, `evaluate`                     |
| `src/human.ts`       | Human-like input: curved mouse paths, off-centre clicks, wheel scrolling, typing rhythm            |
| `src/mcp.ts`         | MCP server                                                                                         |
| `src/youtube.ts`     | YouTube PO token minters (see [YouTube PO tokens](#youtube-po-tokens))                             |
| `update.sh`          | Rebuild with the latest Chrome, test, switch, roll back (see [Updates](#updates))                  |

## Stealth notes

- Real Google Chrome (`channel: 'chrome'`), headed, `viewport: null`, and no UA or header overrides (unless a request asks for `headers`). This is Patchright's recommended setup.
- Persistent profiles in `./data/profile`, plus `./data/profile-<proxy>` per named proxy (clearance cookies are tied to the IP) and `-auth-<name>` per credential set. Delete a directory to reset it.
- Software WebGL (SwiftShader) and a window sized to the screen, because a missing WebGL context and a small window are both bot signals.
- **Nothing extra runs where the page can see it.**
  - Cookie banners: DuckDuckGo's [autoconsent](https://github.com/duckduckgo/autoconsent) runs in Patchright's isolated world. Messages are relayed by polling, not through autoconsent's own CDP bridge, which uses `Runtime.enable`, the main leak Patchright removes. It rejects all optional cookies. If a "reject" link navigates away, the original page is reloaded (for `GET` requests only).
  - Markdown, `select` and PDF text are all produced in Node from a copy of the page.
  - Scrolling uses real mouse-wheel input.
  - In sessions, clicks, typing and scrolling are human-like (see [Sessions](#sessions)); snapshots, `read`, hit tests and `evaluate` all run in the isolated world. There is no raw CDP or Playwright endpoint: an ordinary Playwright client would enable the CDP domains Patchright avoids.
- No extensions and no changed browser prefs. Chrome's own background traffic (updates, Google services) is left alone, as in a normal installation.
- Checked against bot.sannysoft.com (all pass), CreepJS (0% headless, 0% stealth), nowsecure.nl and Stack Overflow's Cloudflare challenge (both pass). Sessions give the same CreepJS and sannysoft results after scripted clicks and scrolling, and Google's reCAPTCHA v3 demo scores 0.9 for both a fetch and a session.
- IP reputation still counts: use `PROXY` / `PROXIES` (e.g. residential) for sites that block datacentre or known IPs.

## Security

The browser can reach anything the host can, including your LAN, `localhost` services and cloud metadata endpoints, and with `method` it can POST to them or DELETE on them, not just read. Sessions give the same reach, and a session's `evaluate` can run any script with the browser's cookies for the site it is on. `compose.yaml` therefore binds to `127.0.0.1` only. If you expose it more widely, set `API_TOKEN`. The same goes for the [admin page](#admin-page): with `API_ADMIN=1` and no token, anyone who can reach the port can restart its browsers and reset its YouTube profile.

## Updates

Chrome inside the container never updates itself, and an outdated Chrome is both a security risk and a bot signal. `update.sh` rebuilds the image with the latest Chrome stable, the latest `node:26` base image and Debian security fixes. It tests the new image in a container of its own, beside the running service, and only switches over if every check passes:

- Markdown, a JSON response, a POST and a PDF
- CreepJS still at 0% headless and 0% stealth, and bot.sannysoft.com passing

If the service is unhealthy after the switch, the previous image (`stealth-browser-api:previous`) is put back. If nothing has changed, it does not switch.

```bash
./update.sh                # Chrome, base image and system packages; npm packages stay as locked
./update.sh --autoconsent  # ...and the cookie-banner rules (@duckduckgo/autoconsent), within their version range
./update.sh --deps         # ...and every npm package within its range: run this by hand, as Patchright updates can change stealth
./update.sh --force        # switch even if nothing has changed
```

npm runs inside the base image, so the host needs no Node. A summary of each run goes to `update.log`.

**Weekly, with systemd** (user units: no root needed). It runs `./update.sh --autoconsent` on Mondays around 10:00, or at the next start if the machine was off:

```bash
systemctl --user link "$PWD/systemd/patchright-update.service"
systemctl --user enable --now "$PWD/systemd/patchright-update.timer"
loginctl enable-linger "$USER"     # run even when you are not logged in (needed under WSL)

systemctl --user list-timers patchright-update.timer   # when it runs next
journalctl --user -u patchright-update                 # the full output
systemctl --user start patchright-update               # run it now
```

It builds from this directory, so any changes to `src/` since the last build go live with the next update that switches. Each rebuild leaves build cache behind; `docker builder prune` reclaims it.

## Troubleshooting

- **Every URL returns `502 … Timeout 30000ms exceeded`**, while the host itself can browse: the compose network has lost outbound connectivity *(this has been seen with Docker under WSL)*. Recreate it with `docker compose down && docker compose up -d`. The profiles live in `./data`, so nothing is lost.

## Future ideas

- **Manual CAPTCHA solving via noVNC** (deferred): run x11vnc and noVNC against the Xvfb display (published on localhost only). When a request returns `X-Blocked: yes`, a person opens the viewer, solves the challenge in the live tab, and the clearance cookie persists in the profile. This needs the blocked page held open: a [session](#sessions) now does that, so a blocked session could wait for a person to solve the challenge in its tab.

- **Input at the X level for sessions:** send mouse and keyboard input through the Xvfb display (xdotool / XTest) instead of CDP, so Chrome receives genuine OS input. This needs page coordinates mapped to the screen (window position and browser toolbar height). Worth doing if behavioural checks ever score sessions worse than people.

## License

MIT, see [LICENSE](LICENSE).
