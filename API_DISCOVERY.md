# API Discovery

## Discovery Context
- Target website: `www.bhphotovideo.com`
- Request layer: a real Chrome page per listing URL, because every non-browser client is rejected.
- Verified 2026-11-28 from a Windows Chrome session: HTML and `/api/*` requests from `got-scraping`/Node return `403` with `server: cloudflare`, `cf-mitigated: challenge` and the body `<title>Just a moment...</title>`.


## Proxy matrix on Apify (browser path, 2026-11-28)

| Proxy input | Result | Evidence |
|---|---|---|
| none (direct) | SUCCEEDED, 20 items | several runs; one needed the whole-run session retry after 3 challenges |
| `{ useApifyProxy: true, apifyProxyGroups: ["RESIDENTIAL"], apifyProxyCountry: "US" }` (**default**) | SUCCEEDED | chosen as the schema default; see the run matrix below |
| `{ useApifyProxy: true }` (default/auto) | SUCCEEDED, 20 items, ~6 s | run with `max_pages: 2` |
| `{ useApifyProxy: true, apifyProxyGroups: ["RESIDENTIAL"] }` | SUCCEEDED, 20 items, ~8 s | run with `max_pages: 2` |
| `apifyProxyGroups: ["DATACENTER"]` | run reached page 1 after one navigation retry | owner account has the group; a different test account was refused with `You currently do not have access to proxy groups: DATACENTER` (entitlement, not code) |

## In-page fast path probe (rejected, 2026-11-28)

Idea: reuse the browser session to call the listing source directly instead of navigating.

| Probe | Result |
|---|---|
| in-page `fetch` of the bare listing URL | 403 challenge, 0.26 s |
| in-page `fetch` of `/pn/1` | 200, 702 KB HTML with `ListingStore` in a `data-data` attribute, 10.8 s |
| in-page `fetch` of `/pn/2` | 200, 692 KB, 6.1 s |
| in-page `POST /api/navigation/category` with the page's own `responseQuery` | 200 envelope but `responseInfo: { status: 404, type: NO_RESULTS_CATEGORY }`, 1.6 to 7.5 s |

Conclusion: no faster listing source exists behind the browser session. The HTML fetches are not faster than a navigation, and the documented API returns no items even when called from inside the page with the page's own query. The actor stays on navigation; adding a fast path would only add a request that cannot win.

## Client profile matrix (tested 2026-11-28)

Same URL, same machine/IP, same minute. A row only counts if it returns the listing payload, not just a `200`.

| # | Client | Profile / headers | Status | Listing items | Verdict |
|---|---|---|---|---|---|
| 1 | got-scraping | chrome-like TLS, 3 UAs x 3 languages | 403 | 0 | rejected: JS challenge |
| 2 | impit | `chrome` | 403 | 0 | rejected: JS challenge |
| 3 | impit | `firefox` | 403 | 0 | rejected: JS challenge |
| 4 | impit | `chrome` + browser UA + full browser cookie jar (incl. `cf_clearance`) | 403 | 0 | rejected: clearance is not reusable by an HTTP client |
| 5 | Playwright Chromium, headful (Xvfb on Apify) | real browser | 200 | 28 | **winner** |

Why impit cannot substitute for the browser: the block is a JavaScript challenge, and `cf_clearance` issued to the browser is rejected when replayed by a non-browser client on the same IP with the same user agent. No TLS/HTTP2 impersonation changes that. The 6 KB 403 body in row 4 is an access-denied page, not the challenge page, so it is a different rejection, not a near miss.

Consequence for the code: no HTTP fast path is kept. Adding one would only add a guaranteed-failing request before every page.

## Selected Data Source
- Source 1: `window.__PRELOADED_DATA.ListingStore.state.response.data`
- Source 2 (same payload, used when hydration does not run): the `data-data` attribute of the first
  `div.bh-preloaded-data`, parsed with `JSON.parse(element.getAttribute('data-data'))`. The browser
  decodes the entity-escaped JSON, so no manual unescaping is needed.
- Both are read by one page function (`readListingState` in `src/main.js`): global first, then the
  attribute. Verified 2026-11-28: on a live page with `window.__PRELOADED_DATA` deleted, the reader
  still returned 28 items from the attribute.
- Shape: `{ items: Array, count: number, pageNumber: number, itemsPerPage: number }`
- Observed on `/c/buy/Projection-Attachments-Lenses/ci/1676`: `items=28`, `count=401`, `itemsPerPage=28`.
- Item shape used by the mapper: `itemKey.skuNo`, `core.itemCode`, `core.shortDescription`, `core.detailsUrl`,
  `priceInfo.*`, `stockInfo.*`, `reviewsStats.*`, `imageInfo/images/mainImage`, `categoryInfo.primaryCategoryPath`.

## Rejected Source
- `div.bh-preloaded-data[data-data]`: the page ships multiple such divs, the first one only holds
  `CatalogChangeWatcher/SessionKeeper/UserStore/...`. A single first-match regex never finds `ListingStore`,
  which is why the previous parser produced zero products even on a `200` page.
- Product-detail URLs (`/c/product/...`) expose no listing payload and are not valid seeds.

## Request Flow
1. Launch one headful Chrome (`xvfb` in the Actor image) and one browser context per run, so the Cloudflare
   clearance cookie is reused.
2. `page.goto(<listing URL>)`, then poll for `__PRELOADED_DATA.ListingStore.state.response.data.items`.
3. Emit products from `items`, dedupe by `bhId` / `sku` / normalized URL.
4. Paginate with `<listing path>/pn/<n>` and repeat step 2 in the same context.
5. Stop on `max_pages`, `results_wanted`, an empty page, a repeated `pageNumber`, or `count/itemsPerPage`.

Single points of failure:
- Cloudflare challenge on the first load (mitigated: 3 bounded attempts per page, challenge solves itself in Chrome).
- `window.__PRELOADED_DATA` name change (the only hard-coded page global).
- Datacenter IP reputation (mitigated: `proxyConfiguration` support).

## Failure Log
- 2026-11-28: Apify run `2026-11-28T06:26` saved 0 products. Seed returned `403`, `blocked-signals=54`
  from 54 `got-scraping` attempts (3 UA x 3 language x 3 proxy/attempt rounds). Cause: Cloudflare rejects
  all non-browser clients. Fix: browser-based listing read.
- 2026-11-28: with the browser path, page 1 loaded but page 2 returned `403 Just a moment...` for ~30 s
  while the challenge was being solved. Fix: bounded retry (`maxAttempts = 3`, 5 s apart) per page.
- 2026-11-28: a residential-proxy run (build 1.1.3) failed with diagnostics
  `{stores: [], listingKeys: null, productLinks: 101, preloadedDivs: 2}`: the page rendered but the
  hydration script never set `window.__PRELOADED_DATA`, while the SSR payload was present in the
  preloaded div. Fix: read the global first, then fall back to the div attribute. Re-verified by
  deleting the global on a live page and reading 28 items from the attribute.
- 2026-11-28: first platform build saved 0 items because the challenge outlasted one attempt round, and a
  second run failed with `Execution context was destroyed` after a proxy exit died. Fix: per-page retry
  plus one whole-run retry on a fresh browser context/proxy session.
- 2026-11-28: platform verification after the fix, no proxy, datacenter IP: runs `Um0LTHukm84ex8j2n` and
  the following run both `SUCCEEDED` with 20 items in ~45 s, one challenge retry each. With Apify
  Residential configured, run `NpN9ccuaSGHt0TCca` also `SUCCEEDED` with 20 items.
- 2026-11-28: with a datacenter proxy the first navigation failed with
  `net::ERR_NETWORK_CHANGED` (proxy exit switching under the browser). The existing retry recovered
  and the run saved 28 products from page 1. No code change was needed; the log line now names the
  navigation error so the retry is visible.
- 2026-11-28: `proxyConfiguration` schema default set to Apify Residential (US). Direct connections
  still work but are challenged often enough that every run pays for at least one retry.

## Runtime Strategy
- Browser: Playwright Chromium, `headless: false` (Xvfb in `apify/actor-node-playwright-chrome:22`),
  executable from `APIFY_CHROME_EXECUTABLE_PATH` when set.
- Tolerant read: wait up to 20 s for the listing state; retry the page up to 3 times while a Cloudflare
  challenge is shown; retry the whole URL list once in a fresh browser context (new proxy session) when
  the first session produced nothing.
- Proxy: optional `proxyConfiguration`; Apify proxy sessions use one sticky session id per browser
  context so the clearance cookie stays valid. Direct datacenter connections work but are challenged
  more often, so a residential proxy improves reliability.
- Output hygiene: recursive null/empty pruning + dedupe by `bhId`/`sku`/normalized URL/fallback key.
- Terminal error: a run that reads no product fails with an explicit message instead of reporting success.
