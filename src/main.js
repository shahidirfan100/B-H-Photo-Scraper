// main.js
import { Actor, log } from 'apify';
import { CheerioCrawler, Dataset } from 'crawlee';
import { HeaderGenerator } from 'header-generator';
import { JSDOM } from 'jsdom';

// ---------- Helper utilities ----------

/**
 * Clamp and sanitize integer input.
 */
const clampInt = (value, { min, max, defaultValue }) => {
    const num = Number.isFinite(Number(value)) ? Number(value) : defaultValue;
    const clamped = Math.min(max, Math.max(min, num));
    return clamped;
};

/**
 * Build the B&H search URL from keyword and optional category.
 * Adjust params here if you want more control.
 */
const buildSearchUrl = (searchTerm, category) => {
    const base = 'https://www.bhphotovideo.com/c/search';
    const url = new URL(base);
    if (searchTerm) url.searchParams.set('q', searchTerm.trim());
    if (category) {
        // If you know B&H category "N" values, you can plug them in here.
        // For now, we just send category as a generic param to help filtering.
        url.searchParams.set('N', category.trim());
    }
    return url.toString();
};

// Some B&H search pages expect the `Ntt` query param. Use this as a conservative
// fallback for keyword searches when the standard `q` param returns zero results
// in static HTML.
const buildSearchNttUrl = (searchTerm, category) => {
    const base = 'https://www.bhphotovideo.com/c/search';
    const url = new URL(base);
    if (searchTerm) url.searchParams.set('Ntt', searchTerm.trim());
    // Provide defaults that sometimes help the site render results server-side
    url.searchParams.set('N', '0');
    url.searchParams.set('InitialSearch', 'yes');
    if (category) url.searchParams.set('N', category.trim());
    return url.toString();
};

/**
 * Convert relative URL to absolute using base.
 */
const toAbs = (href, base) => {
    if (!href) return null;
    try {
        if (href.startsWith('http://') || href.startsWith('https://')) return href;
        if (!base) return null;
        return new URL(href, base).toString();
    } catch {
        return null;
    }
};

/**
 * Normalize product URLs for deduplication.
 * Strip query/hash to avoid duplicates like ?c3api=xxx.
 */
const normalizeProductUrl = (rawUrl) => {
    if (!rawUrl) return null;
    try {
        const u = new URL(rawUrl);
        u.hash = '';
        u.search = '';
        return u.toString();
    } catch {
        return rawUrl;
    }
};

/**
 * Build Cookie header from either a string or JSON-like structure.
 */
const buildCookieHeader = (cookies, cookiesJson) => {
    if (typeof cookies === 'string' && cookies.trim()) {
        return cookies.trim();
    }

    if (cookies && typeof cookies === 'object') {
        return Object.entries(cookies)
            .filter(([, v]) => v !== undefined && v !== null)
            .map(([k, v]) => `${k}=${v}`)
            .join('; ');
    }

    if (typeof cookiesJson === 'string' && cookiesJson.trim()) {
        try {
            const parsed = JSON.parse(cookiesJson);
            if (Array.isArray(parsed)) {
                return parsed
                    .map((c) => {
                        if (!c || typeof c !== 'object') return null;
                        const name = c.name || c.key;
                        const value = c.value;
                        if (!name || value === undefined || value === null) return null;
                        return `${name}=${value}`;
                    })
                    .filter(Boolean)
                    .join('; ');
            }
            if (parsed && typeof parsed === 'object') {
                return Object.entries(parsed)
                    .filter(([, v]) => v !== undefined && v !== null)
                    .map(([k, v]) => `${k}=${v}`)
                    .join('; ');
            }
        } catch {
            // fall through
        }
    }

    if (cookiesJson && typeof cookiesJson === 'object') {
        return Object.entries(cookiesJson)
            .filter(([, v]) => v !== undefined && v !== null)
            .map(([k, v]) => `${k}=${v}`)
            .join('; ');
    }

    return null;
};

/**
 * Find product links on a B&H listing/search page.
 */
const findProductLinks = ($, base) => {
    const links = new Set();

    const add = (href) => {
        if (!href) return;
        const abs = toAbs(href, base);
        if (!abs) return;
        // Basic filter to make sure it's a product page
        if (abs.includes('/c/product/')) {
            links.add(abs);
        }
    };

    // hrefs containing /c/product/
    $('a[href*="/c/product/"]').each((_, el) => add($(el).attr('href')));

    // various data attributes used across B&H layouts
    $('[data-product-url], [data-url]').each((_, el) => {
        add($(el).attr('data-product-url') || $(el).attr('data-url'));
    });

    $('[data-selenium*="productLink"], [data-selenium*="miniProductPage"], [data-selenium*="productTitle"] a').each(
        (_, el) => add($(el).attr('href')),
    );

    // Fallback for cards/tile containers
    $('.product-tile a, .result-item a, .product-list a').each((_, el) => add($(el).attr('href')));

    // Script-based fallback: some search pages render items via JSON in <script>
    // Find JSON blobs that contain product URLs and extract them.
    $('script').each((_, el) => {
        const scriptText = $(el).html() || '';
        if (!scriptText) return;

        // Try to find absolute or relative product URL occurrences in the script text
        const urlRegex = /(?:https?:)?\/\/www\.bhphotovideo\.com\/c\/product\/[\w\-\/%]+|\/c\/product\/[\w\-\/%]+/g;
        const matches = scriptText.match(urlRegex);
        if (matches && matches.length) {
            matches.forEach((m) => {
                // If URL lacks protocol, prepend origin
                let candidate = m;
                if (candidate.startsWith('//')) candidate = `https:${candidate}`;
                if (!candidate.startsWith('http')) candidate = toAbs(candidate, base);
                add(candidate);
            });
        }
    });

    return [...links];
};

/**
 * Find next-page URL from pagination controls.
 */
const findNextPage = ($, currentUrl) => {
    const selectors = [
        'a[data-selenium="paginationNext"]',
        'a[data-selenium="nextPage"]',
        'a.pagination-next',
        'a.pagination__next',
        'a[aria-label="Next"]',
        '.pagination a.next',
        '.pagination a[rel="next"]',
    ];

    for (const selector of selectors) {
        const href = $(selector).attr('href');
        if (href) {
            const abs = toAbs(href, currentUrl);
            if (abs) return abs;
        }
    }

    const relNext = $('link[rel="next"]').attr('href') || $('a[rel="next"]').attr('href');
    if (relNext) return toAbs(relNext, currentUrl);

    // Fallback: increment ?p= or ?page=
    try {
        const current = new URL(currentUrl);
        const pageParam = current.searchParams.get('p') || current.searchParams.get('page') || '1';
        const nextPage = Number(pageParam) + 1;
        if (Number.isFinite(nextPage)) {
            if (current.searchParams.has('p')) {
                current.searchParams.set('p', String(nextPage));
            } else {
                current.searchParams.set('page', String(nextPage));
            }
            return current.toString();
        }
    } catch {
        // ignore
    }

    // If no next link found but there are script-created results with paging info,
    // try parsing `window.__` data or similar. Look for `data.total` patterns.
    try {
        const scripts = $('script')
            .map((_, s) => $(s).html())
            .get()
            .join('\n');
        const totalMatch = scripts.match(/"total"\s*:\s*([0-9]+)/);
        if (totalMatch) {
            const total = Number(totalMatch[1]);
            // If total > 0 and we have a page param, increment it.
            try {
                const current = new URL(currentUrl);
                const pageParam = current.searchParams.get('p') || current.searchParams.get('page') || '1';
                const nextPage = Number(pageParam) + 1;
                if (nextPage <= Math.ceil(total / 24)) {
                    if (current.searchParams.has('p')) {
                        current.searchParams.set('p', String(nextPage));
                    } else {
                        current.searchParams.set('page', String(nextPage));
                    }
                    return current.toString();
                }
            } catch (err) {
                // ignore
            }
        }
    } catch (e) {
        // ignore
    }

    return null;
};

/**
 * Try to parse a numeric price from text.
 */
const parsePriceFromText = (text) => {
    if (!text) return null;
    const cleaned = text.replace(/,/g, '');
    const match = cleaned.match(/(\d+(\.\d{1,2})?)/);
    if (!match) return null;
    const value = Number(match[1]);
    return Number.isFinite(value) ? value : null;
};

/**
 * Extract review count from DOM as fallback when JSON-LD is missing.
 */
const getReviewCountFromDom = ($) => {
    const selectors = [
        '[itemprop="reviewCount"]',
        '[data-selenium="reviewCount"]',
        '.review-count',
        '.rating__count',
        '.reviews-count',
    ];
    for (const selector of selectors) {
        const text = $(selector).first().text().trim();
        const num = parsePriceFromText(text);
        if (num !== null) return num;
    }
    return null;
};

/**
 * Extract simple in-stock boolean from DOM.
 */
const parseStockFromDom = ($) => {
    const selectors = [
        '[data-selenium="availability"]',
        '[data-selenium="stockStatus"]',
        '.stock-status',
        '.availability-status',
        '.stock',
        '[itemprop="availability"]',
    ];

    for (const selector of selectors) {
        const text = $(selector).first().text().trim().toLowerCase();
        if (!text) continue;
        if (text.includes('in stock') || text.includes('available') || text.includes('ships')) {
            return true;
        }
        if (text.includes('out of stock') || text.includes('sold out') || text.includes('backordered')) {
            return false;
        }
    }

    return null;
};

/**
 * Extract product data from JSON-LD scripts on detail page.
 */
const extractFromJsonLd = ($) => {
    const scripts = $('script[type="application/ld+json"]');

    const entries = [];

    scripts.each((_, el) => {
        const content = $(el).html();
        if (!content) return;

        try {
            const parsed = JSON.parse(content);

            const asArray = Array.isArray(parsed)
                ? parsed
                : parsed['@graph'] && Array.isArray(parsed['@graph'])
                ? parsed['@graph']
                : [parsed];

            for (const entry of asArray) {
                if (!entry || typeof entry !== 'object') continue;
                entries.push(entry);
            }
        } catch {
            // ignore malformed JSON-LD blocks
        }
    });

    if (!entries.length) return null;

    const isProductLike = (entry) => {
        const typeValue = entry['@type'] || entry.type;
        const types = Array.isArray(typeValue) ? typeValue : [typeValue];
        return types.some((t) => typeof t === 'string' && t.toLowerCase().includes('product'));
    };

    const productEntry = entries.find(isProductLike) || entries[0];
    if (!productEntry) return null;

    const offers = Array.isArray(productEntry.offers)
        ? productEntry.offers[0]
        : productEntry.offers || {};
    const rating = productEntry.aggregateRating || {};
    const images = productEntry.image
        ? Array.isArray(productEntry.image)
            ? productEntry.image
            : [productEntry.image]
        : [];

    return {
        name: productEntry.name || null,
        description_html: productEntry.description || null,
        brand: productEntry.brand?.name || productEntry.manufacturer?.name || null,
        sku: productEntry.sku || null,
        mpn: productEntry.mpn || null,
        gtin: productEntry.gtin13 || productEntry.gtin || null,
        price: offers.price ? Number(offers.price) : null,
        currency: offers.priceCurrency || null,
        in_stock:
            typeof offers.availability === 'string'
                ? offers.availability.toLowerCase().includes('instock')
                : null,
        rating: rating.ratingValue ? Number(rating.ratingValue) : null,
        reviews: rating.reviewCount ? Number(rating.reviewCount) : null,
        images,
    };
};

/**
 * Take Cheerio DOM + URL and build final product object.
 */
const extractProduct = ($, url, opts) => {
    const { collectDetails, category } = opts;
    const json = extractFromJsonLd($) || {};
    const data = { ...json };

    // Basic text fallbacks
    if (!data.name) {
        data.name =
            $('h1[data-selenium="productTitle"], h1.product-title, .product-name, h1').first().text().trim() ||
            null;
    }

    if (!data.brand) {
        data.brand =
            $('[data-selenium="productBrand"], .brand-name, .manufacturer, [itemprop="brand"]').first().text().trim() ||
            null;
    }

    if (!data.price) {
        const priceText =
            $('[data-selenium="productPrice"], .price-current, .product-price, [itemprop="price"]')
                .first()
                .text()
                .trim() || '';
        data.price = parsePriceFromText(priceText);
    }

    if (!data.currency) {
        const currencyMeta =
            $('meta[itemprop="priceCurrency"]').attr('content') ||
            $('[itemprop="priceCurrency"]').attr('content') ||
            null;
        data.currency = currencyMeta || null;
    }

    if (data.in_stock === null || data.in_stock === undefined) {
        const fromDom = parseStockFromDom($);
        if (fromDom !== null) data.in_stock = fromDom;
    }

    // Description
    if (!data.description_html && collectDetails) {
        const descriptionEl = $(
            '[data-selenium="productDescription"], .product-description, .details, #Overview, #description',
        ).first();
        data.description_html = descriptionEl.html()?.trim() || null;
    }

    if (!data.description_text && data.description_html) {
        const dom = new JSDOM(`<div id="tmp">${data.description_html}</div>`);
        const text = dom.window.document.getElementById('tmp')?.textContent || '';
        data.description_text = text.trim() || null;
    }

    // Images fallback
    if ((!data.images || !data.images.length) && collectDetails) {
        const imgs = $(
            'img[data-selenium="productImage"], .product-image img, [data-selenium="mainImage"] img, .swiper-slide img',
        )
            .map((_, img) => $(img).attr('src') || $(img).attr('data-src') || $(img).attr('data-lazy-src'))
            .get()
            .filter(
                (src) =>
                    src &&
                    !src.includes('placeholder') &&
                    !src.includes('lazy') &&
                    !src.includes('spinner') &&
                    !src.startsWith('data:'),
            );
        data.images = imgs.map((src) => toAbs(src, url)).filter(Boolean);
    }

    if (!data.featured_image && data.images?.length) {
        data.featured_image = data.images[0];
    }

    // Reviews fallback
    if (!data.reviews) {
        data.reviews = getReviewCountFromDom($);
    }

    // Always include base fields
    data.url = url;
    data._source = 'bhphotovideo.com';
    data.category = category || data.category || null;

    // For non-detail mode we can keep it minimal
    if (!collectDetails) {
        return {
            url: data.url,
            name: data.name || null,
            category: data.category,
            _source: data._source,
        };
    }

    return data;
};

// ---------- Main actor logic ----------

Actor.main(async () => {
    log.info('Actor started ✅');

    const input = (await Actor.getInput()) || {};
    const {
        searchTerm = '',
        category = '',
        results_wanted: RESULTS_WANTED_RAW = 100,
        max_pages: MAX_PAGES_RAW = 50,
        collectDetails = true,
        startUrl,
        startUrls,
        url,
        proxyConfiguration: proxyInput,
        cookies,
        cookiesJson,
        dedupe = true,
        maxConcurrency: maxConcurrencyInput,
    } = input;

    const RESULTS_WANTED = clampInt(RESULTS_WANTED_RAW, {
        min: 1,
        max: 1000,
        defaultValue: 100,
    });

    const MAX_PAGES = clampInt(MAX_PAGES_RAW, {
        min: 1,
        max: 200,
        defaultValue: 50,
    });

    const maxConcurrency = clampInt(maxConcurrencyInput, {
        min: 1,
        max: 16,
        defaultValue: 3,
    });

    log.info('Input received', {
        searchTerm,
        category,
        RESULTS_WANTED,
        MAX_PAGES,
        collectDetails,
        hasStartUrl: !!startUrl,
        startUrlsCount: Array.isArray(startUrls) ? startUrls.length : 0,
        hasUrl: !!url,
        maxConcurrency,
        dedupe,
    });

    // Build starting URLs
    const initialUrls = [];

    if (Array.isArray(startUrls) && startUrls.length) {
        for (const item of startUrls) {
            if (!item) continue;
            if (typeof item === 'string') {
                initialUrls.push(item);
            } else if (typeof item === 'object' && item.url) {
                initialUrls.push(item.url);
            }
        }
    }

    if (startUrl) {
        if (typeof startUrl === 'string') {
            initialUrls.push(startUrl);
        } else if (typeof startUrl === 'object' && startUrl.url) {
            initialUrls.push(startUrl.url);
        }
    }

    if (url) {
        if (typeof url === 'string') {
            initialUrls.push(url);
        } else if (typeof url === 'object' && url.url) {
            initialUrls.push(url.url);
        }
    }

    if (!initialUrls.length && searchTerm) {
        const searchUrl = buildSearchUrl(searchTerm, category);
        initialUrls.push(searchUrl);
        log.info('Using keyword search URL', { searchUrl });
    }

    if (!initialUrls.length) {
        throw new Error('You must provide either `searchTerm`, `url`, `startUrl`, or `startUrls` in the input.');
    }

    // Deduplicate initial URLs
    const startRequests = [...new Set(initialUrls.filter(Boolean))].map((u) => ({
        url: u,
        userData: {
            label: 'LIST',
            pageNo: 1,
        },
    }));

    // Add searchTerm metadata to LIST requests so we can fallback to alternative
    // search endpoint when the initial 'q' search returns no product cards.
    for (const r of startRequests) {
        if (r.url && r.url.includes('/c/search') && searchTerm) {
            r.userData.searchTerm = searchTerm;
        }
    }

    log.info('Starting URLs prepared', {
        count: startRequests.length,
        urls: startRequests.map((r) => r.url),
    });

    const headerGenerator = new HeaderGenerator({
        browsers: ['chrome', 'firefox', 'edge'],
        devices: ['desktop'],
        operatingSystems: ['windows', 'macos', 'linux'],
        locales: ['en-US', 'en'],
    });

    const proxyConf = await Actor.createProxyConfiguration({
        ...(proxyInput || {}),
        useApifyProxy: proxyInput?.useApifyProxy ?? true,
    });

    if (!proxyConf) {
        throw new Error('Proxy configuration failed. Please configure `proxyConfiguration` for this actor.');
    }

    log.info('Proxy configuration initialized');

    let saved = 0;
    const detailSeen = new Set();

    const hasDetailSeen = (u) => detailSeen.has(u);
    const markDetailSeen = (u) => detailSeen.add(u);

    const crawler = new CheerioCrawler({
        proxyConfiguration: proxyConf,
        maxConcurrency,
        // Raise retry attempts to recover from transient 403/429 blocks
        maxRequestRetries: 8,
        requestHandlerTimeoutSecs: 60,
        retryOnBlocked: true,
        sessionPoolOptions: {
            maxPoolSize: 20,
            sessionOptions: {
                maxUsageCount: 4,
                maxAgeSecs: 180,
            },
            blockedStatusCodes: [403, 429],
        },
        preNavigationHooks: [
            async ({ request, session }, gotOptions) => {
                // Add realistic delays
                const baseDelay = 400 + Math.random() * 800;
                const readDelay = 200 + Math.random() * 400;
                const latencyDelay = 100 + Math.random() * 300;
                // If a session has previously been blocked, add an exponential backoff
                const blockedCount = session?.userData?.blockedCount || 0;
                const extraBackoff = blockedCount > 0 ? 750 * Math.min(6, blockedCount) : 0;
                await new Promise((resolve) => setTimeout(resolve, baseDelay + readDelay + latencyDelay + extraBackoff));

                const dynamicHeaders = headerGenerator.getHeaders({
                    // let the library randomize UA etc.
                });

                // Add standard request headers that B&H checks for
                // Use a Referer for navigation context — this helps with anti-bot rules
                const defaultReferer = 'https://www.bhphotovideo.com/';
                const referer = request?.userData?.from || defaultReferer;

                // Merge and normalize headers; prefer dynamicHeaders but ensure important headers exist
                gotOptions.headers = {
                    ...(gotOptions.headers || {}),
                    ...dynamicHeaders,
                    Referer: referer,
                    Origin: 'https://www.bhphotovideo.com',
                    'Accept':
                        'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
                    'Accept-Language': 'en-US,en;q=0.9',
                    'Cache-Control': 'max-age=0',
                    'Upgrade-Insecure-Requests': '1',
                    'Sec-Fetch-Dest': 'document',
                    'Sec-Fetch-Mode': 'navigate',
                    'Sec-Fetch-Site': 'same-origin',
                    'Sec-Fetch-User': '?1',
                    Connection: 'keep-alive',
                };

                // Respect any client hints returned by header-generator if available
                // header-generator sometimes uses lowercase header names; add the canonical forms
                if (dynamicHeaders['sec-ch-ua']) gotOptions.headers['Sec-CH-UA'] = dynamicHeaders['sec-ch-ua'];
                if (dynamicHeaders['sec-ch-ua-platform']) gotOptions.headers['Sec-CH-UA-Platform'] = dynamicHeaders['sec-ch-ua-platform'];
                if (dynamicHeaders['sec-ch-ua-mobile']) gotOptions.headers['Sec-CH-UA-Mobile'] = dynamicHeaders['sec-ch-ua-mobile'];

                gotOptions.headers = {
                    ...(gotOptions.headers || {}),
                    ...dynamicHeaders,
                    Accept:
                        'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
                    'Accept-Language': 'en-US,en;q=0.9',
                    'Cache-Control': 'max-age=0',
                    'Upgrade-Insecure-Requests': '1',
                    'Sec-Fetch-Dest': 'document',
                    'Sec-Fetch-Mode': 'navigate',
                    'Sec-Fetch-Site': 'same-origin',
                    'Sec-Fetch-User': '?1',
                    Connection: 'keep-alive',
                };

                const cookieHeader = buildCookieHeader(cookies, cookiesJson);
                if (cookieHeader) {
                    gotOptions.headers.Cookie = cookieHeader;
                }

                log.debug('Prepared headers', {
                    url: request.url,
                    referer: gotOptions.headers.Referer,
                    ua: gotOptions.headers['user-agent'] || gotOptions.headers['User-Agent'],
                });
            },
        ],
        failedRequestHandler: async ({ request, error, log: crawlerLog, session }) => {
            crawlerLog.error(`Request ${request.url} failed too many times`, {
                error: error?.message,
                retryCount: request.retryCount,
                // Expose some contextual info to debug 403s. Don't leak secrets.
                sessionId: session?.id,
                userData: request.userData,
            });

            // If this looks like a block, give the system a short cooldown to rotate IPs
            if (error?.message?.includes('Blocked') || error?.message?.includes('Challenge')) {
                try {
                    // Small sleep to allow proxy / session rotation
                    await Actor.sleep(2_500 + Math.random() * 2_500);
                } catch (e) {
                    // ignore
                }
            }
        },
        requestHandler: async ({ request, response, $, enqueueLinks, log: crawlerLog, session }) => {
            const statusCode = response?.statusCode ?? 200;

            if (statusCode === 403 || statusCode === 429) {
                crawlerLog.warning(`Blocked request ${request.url} (${statusCode})`);

                // Mark session as bad so it's not re-used
                // Track blocked count to help with smart backoff and session retirement
                try {
                    if (session) {
                        session.userData = session.userData || {};
                        session.userData.blockedCount = (session.userData.blockedCount || 0) + 1;

                        // If this session keeps being blocked, retire it from pool
                        if (session.userData.blockedCount > 2 && typeof session.markBad === 'function') {
                            await session.markBad();
                        }
                    }
                } catch (e) {
                    crawlerLog.warning('Failed to mark session as bad', { error: e?.message });
                }

                // Throw to let retryOnBlocked handle the retry with a new session
                throw new Error(`Blocked request ${request.url} (${statusCode})`);
            }

            // Also detect typical playback of anti-bot captcha or challenge inside HTML
            const bodyText = $('body').text() || '';
            const blockedSignatures = [
                'Checking your browser',
                'Just a moment...',
                'Access Denied',
                'cf-rocket-loader',
                'Cloudflare',
                'captcha',
            ];

            if (blockedSignatures.some((s) => bodyText.includes(s))) {
                crawlerLog.warning(`Detected likely challenge page for ${request.url}`);
                try {
                    if (session && typeof session.markBad === 'function') await session.markBad();
                } catch (e) {
                    crawlerLog.error('Failed to mark session as bad after challenge detection', { error: e?.message });
                }

                throw new Error(`Challenge detected on ${request.url}`);
            }

            const label = request.userData?.label || 'LIST';
            const pageNo = request.userData?.pageNo || 1;

            if (label === 'LIST') {
                if (saved >= RESULTS_WANTED) {
                    crawlerLog.info(
                        `Skipping list page because target reached (saved=${saved}, wanted=${RESULTS_WANTED})`,
                    );
                    return;
                }

                crawlerLog.info(`Processing LIST page #${pageNo}`, {
                    url: request.url,
                    statusCode,
                });

                const links = findProductLinks($, request.url);
                // If this was a keyword search and we found very few links on page 1,
                // suspect server-side rendering might be missing and try an alternative
                // search endpoint that sometimes returns results server-side.
                if (
                    pageNo === 1 &&
                    request.userData?.searchTerm &&
                    links.length < 5 &&
                    !request.userData?.nntTried
                ) {
                    crawlerLog.info('Search page had few results; will try `Ntt` fallback', {
                        searchTerm: request.userData.searchTerm,
                        found: links.length,
                    });
                    const nttUrl = buildSearchNttUrl(request.userData.searchTerm, category);
                    await enqueueLinks({
                        urls: [nttUrl],
                        userData: { label: 'LIST', pageNo: 1, nntTried: true, searchTerm: request.userData.searchTerm },
                    });
                    crawlerLog.info('Enqueued Ntt fallback search URL', { nttUrl });
                    // Continue processing this page: don't return or block the flow
                }
                crawlerLog.info(`Found ${links.length} potential product links on LIST page ${pageNo}`, {
                    sampleLinks: links.slice(0, 8),
                });

                if (!links.length) {
                    const preview = $('body').text().slice(0, 400);
                    crawlerLog.info(`List page preview (no links found): ${preview}`);
                }

                if (collectDetails) {
                    const remaining = Math.max(0, RESULTS_WANTED - saved);
                    if (remaining > 0) {
                        const normalizedLinks = [];
                        const seenLocal = new Set();

                        for (const link of links) {
                            if (!link) continue;
                            const normalized = normalizeProductUrl(link);
                            if (!normalized) continue;
                            if (seenLocal.has(normalized)) continue;

                            seenLocal.add(normalized);

                            if (dedupe && hasDetailSeen(normalized)) continue;
                            if (dedupe) markDetailSeen(normalized);

                            normalizedLinks.push(link);

                            if (normalizedLinks.length >= remaining) break;
                        }

                        if (normalizedLinks.length) {
                            await enqueueLinks({
                                urls: normalizedLinks,
                                userData: { label: 'DETAIL', from: request.url },
                            });

                            crawlerLog.info(`Enqueued ${normalizedLinks.length} DETAIL pages from LIST page ${pageNo}`);
                        } else {
                            crawlerLog.info(
                                `No new DETAIL links to enqueue from LIST page ${pageNo} (remaining=${remaining})`,
                            );

                            // Offer additional debug info for cases when the LIST page contains only a few results
                            // This helps debug keyword searches that return only a handful of items.
                            // DO NOT change selectors here - just log what the page shows.
                            const totalText = $('*[data-selenium="searchResultsMessage"], .search-results__count, .result-count')
                                .text()
                                .trim();
                            crawlerLog.debug('List page total text (if available)', { totalText });
                        }
                    } else {
                        crawlerLog.info(`Target already reached (${saved}/${RESULTS_WANTED}), not enqueuing DETAIL pages`);
                    }
                } else {
                    // Simple mode: just push URLs
                    const remaining = Math.max(0, RESULTS_WANTED - saved);
                    const uniqueLinks = [...new Set(links.filter(Boolean))];
                    const toPush = uniqueLinks.slice(0, remaining).map((link) => ({
                        url: link,
                        category: category || null,
                        _source: 'bhphotovideo.com',
                    }));

                    if (toPush.length) {
                        await Dataset.pushData(toPush);
                        saved += toPush.length;
                        crawlerLog.info(`Saved ${toPush.length} URLs (saved=${saved}/${RESULTS_WANTED})`);
                    }
                }

                if (saved < RESULTS_WANTED && pageNo < MAX_PAGES) {
                    let nextPageUrl = findNextPage($, request.url);
                    // Fallback for search pages where the 'Next' link may be rendered via JS.
                    // If we don't find a next page but we're on the first page of a search, try constructing
                    // a second page via query param `p=2` as a safe fallback.
                    if (!nextPageUrl && request.url.includes('/c/search') && pageNo === 1) {
                        try {
                            const urlObj = new URL(request.url);
                            // If p/page exists already findNextPage would have returned it; add page param
                            if (!urlObj.searchParams.has('p') && !urlObj.searchParams.has('page')) {
                                urlObj.searchParams.set('page', '2');
                                nextPageUrl = urlObj.toString();
                            }
                        } catch (e) {
                            // ignore
                        }
                    }
                    if (nextPageUrl) {
                        await enqueueLinks({
                            urls: [nextPageUrl],
                            userData: { label: 'LIST', pageNo: pageNo + 1, from: request.url },
                        });
                        crawlerLog.info(`Enqueued LIST page #${pageNo + 1}`, { url: nextPageUrl });
                    } else {
                        crawlerLog.info(`No next page found from LIST page ${pageNo}`);
                    }
                } else {
                    crawlerLog.info(
                        `Stopping pagination (saved=${saved}, page=${pageNo}, MAX_PAGES=${MAX_PAGES}) from LIST`,
                    );
                }

                return;
            }

            if (label === 'DETAIL') {
                // Mark session as healthy when DETAIL pages are successfully fetched
                try {
                    if (session && typeof session.markGood === 'function' && statusCode < 400) await session.markGood();
                } catch (e) {
                    crawlerLog.debug('Failed to mark session as good', { err: e?.message });
                }
                if (!collectDetails) {
                    crawlerLog.info(`Detail page visited while collectDetails=false, skipping: ${request.url}`);
                    return;
                }

                if (saved >= RESULTS_WANTED) {
                    crawlerLog.info(
                        `Skipping DETAIL page because target reached (saved=${saved}, wanted=${RESULTS_WANTED})`,
                    );
                    return;
                }

                crawlerLog.info(`Processing DETAIL page`, { url: request.url, statusCode });

                try {
                    const product = extractProduct($, request.url, {
                        collectDetails,
                        category: category || null,
                    });

                    if (!product) {
                        // Log hints for QA: does the page include JSON-LD or Open Graph tags?
                        const jsonld = extractFromJsonLd($);
                        const ogTitle = $('meta[property="og:title"]').attr('content') || null;
                        const pagePreview = $('body').text().slice(0, 400);
                        crawlerLog.warn(`No product data extracted from ${request.url}`, {
                            jsonldExists: !!jsonld,
                            ogTitle,
                            preview: pagePreview,
                        });
                        return;
                    }

                    await Dataset.pushData(product);
                    saved += 1;

                    crawlerLog.info(`Saved product ${saved}/${RESULTS_WANTED}`, {
                        url: request.url,
                        name: product.name || null,
                    });
                } catch (err) {
                    crawlerLog.error(`Failed to parse DETAIL page ${request.url}`, {
                        error: err?.message,
                    });
                }
            }
        },
    });

    await crawler.run(startRequests);

    log.info('Actor finished ✅', {
        saved,
        RESULTS_WANTED,
        MAX_PAGES,
    });
});
