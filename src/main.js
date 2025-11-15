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
    return Math.min(Math.max(num, min), max);
};

/**
 * Safely parse JSON from string, returning fallback on failure.
 */
const safeJsonParse = (str, fallback = null) => {
    if (!str || typeof str !== 'string') return fallback;
    try {
        return JSON.parse(str);
    } catch {
        return fallback;
    }
};

/**
 * Build B&H keyword search URL.
 *
 * We mimic B&H's typical search URLs that use `Ntt`, `N`, and `InitialSearch`.
 * Example:
 *   https://www.bhphotovideo.com/c/search?Ntt=sony%20a7%20iv&N=0&InitialSearch=yes
 */
const buildSearchUrl = (searchTerm, category) => {
    const base = 'https://www.bhphotovideo.com/c/search';
    const url = new URL(base);
    if (searchTerm) url.searchParams.set('Ntt', searchTerm.trim());
    // Default to a general search, B&H often expects N=0 for global search.
    url.searchParams.set('N', '0');
    // Helps ensure the site treats this as an initial keyword search.
    url.searchParams.set('InitialSearch', 'yes');
    // If you know B&H category "N" values, you can plug them in here.
    // If category is provided, override the default N.
    if (category) url.searchParams.set('N', category.trim());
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
 * Normalize product URLs for dedupe if you want more control.
 */
const normalizeProductUrl = (url) => {
    try {
        const u = new URL(url);
        // Strip tracking parameters commonly used by B&H
        ['BI', 'smp', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'].forEach((p) =>
            u.searchParams.delete(p),
        );
        return u.toString();
    } catch {
        return url;
    }
};

// ---------- Extraction helpers ----------

/**
 * Parse currency from meta tags or visible price strings.
 */
const detectCurrency = ($) => {
    const metaCurrency =
        $('meta[property="product:price:currency"]').attr('content') ||
        $('meta[itemprop="priceCurrency"]').attr('content') ||
        $('meta[name="currency"]').attr('content');

    if (metaCurrency) return metaCurrency.trim();

    // fallback: search for $, €, £, etc.
    const text = $('body').text();
    if (text.includes('$')) return 'USD';
    if (text.includes('€')) return 'EUR';
    if (text.includes('£')) return 'GBP';

    return null;
};

/**
 * Extract JSON-LD blocks from the page.
 */
const extractJsonLdBlocks = ($) => {
    const blocks = [];
    $('script[type="application/ld+json"]').each((_, el) => {
        const txt = $(el).contents().text().trim();
        if (!txt) return;
        try {
            const parsed = JSON.parse(txt);
            if (Array.isArray(parsed)) {
                blocks.push(...parsed);
            } else {
                blocks.push(parsed);
            }
        } catch (err) {
            // ignore invalid JSON-LD
        }
    });
    return blocks;
};

/**
 * Extract product core fields from JSON-LD, if present.
 */
const extractProductFromJsonLd = (jsonLdBlocks) => {
    if (!jsonLdBlocks || !jsonLdBlocks.length) return null;

    // Find Product or array containing Product
    const productLd =
        jsonLdBlocks.find((b) => b['@type'] === 'Product') ||
        jsonLdBlocks.find((b) => Array.isArray(b['@type']) && b['@type'].includes('Product')) ||
        jsonLdBlocks.find((b) => Array.isArray(b) && b.some((item) => item['@type'] === 'Product'));

    if (!productLd) return null;

    const product = Array.isArray(productLd) ? productLd.find((p) => p['@type'] === 'Product') : productLd;

    if (!product) return null;

    const result = {
        name: product.name || null,
        brand: null,
        sku: product.sku || null,
        mpn: product.mpn || null,
        model: product.model || null,
        description: null,
        images: [],
        price: null,
        currency: null,
        availability: null,
        rating: null,
        reviewCount: null,
        breadcrumbs: [],
    };

    if (product.brand) {
        if (typeof product.brand === 'string') {
            result.brand = product.brand;
        } else if (product.brand.name) {
            result.brand = product.brand.name;
        }
    }

    if (product.description) {
        if (typeof product.description === 'string') {
            result.description = product.description;
        } else if (product.description.text) {
            result.description = product.description.text;
        }
    }

    if (product.image) {
        if (Array.isArray(product.image)) {
            result.images = product.image;
        } else {
            result.images = [product.image];
        }
    }

    if (product.offers) {
        const offers = Array.isArray(product.offers) ? product.offers[0] : product.offers;
        if (offers) {
            if (offers.price) result.price = Number(offers.price) || offers.price;
            if (offers.priceCurrency) result.currency = offers.priceCurrency;
            if (offers.availability) result.availability = offers.availability;
        }
    }

    if (product.aggregateRating) {
        const ar = product.aggregateRating;
        if (ar.ratingValue) result.rating = Number(ar.ratingValue) || ar.ratingValue;
        if (ar.reviewCount || ar.ratingCount) {
            result.reviewCount = Number(ar.reviewCount || ar.ratingCount) || ar.reviewCount || ar.ratingCount;
        }
    }

    // Breadcrumbs from JSON-LD (sometimes present)
    if (product.breadcrumb) {
        const bc = Array.isArray(product.breadcrumb) ? product.breadcrumb : [product.breadcrumb];
        result.breadcrumbs = bc
            .map((item) => {
                if (typeof item === 'string') return item;
                if (item.name) return item.name;
                return null;
            })
            .filter(Boolean);
    }

    return result;
};

/**
 * Fallback: extract product details from DOM if JSON-LD is missing or incomplete.
 */
const extractProductFromDom = ($) => {
    const name =
        $('[data-selenium="productTitle"]').text().trim() ||
        $('h1.product-title').text().trim() ||
        $('h1[itemprop="name"]').text().trim() ||
        $('h1').first().text().trim() ||
        null;

    const brand =
        $('[data-selenium="productBrand"]').text().trim() ||
        $('.product-brand').text().trim() ||
        $('[itemprop="brand"] [itemprop="name"]').text().trim() ||
        $('[itemprop="brand"]').text().trim() ||
        null;

    const sku =
        $('[data-selenium="sku"]').text().trim() ||
        $('.sku-number').text().trim() ||
        $('[itemprop="sku"]').text().trim() ||
        null;

    const mpn = $('[data-selenium="mpn"]').text().trim() || $('[itemprop="mpn"]').text().trim() || null;

    const model =
        $('[data-selenium="model"]').text().trim() || $('[data-model]').attr('data-model') || null;

    const desc =
        $('[data-selenium="productOverview"]').text().trim() ||
        $('.product-overview').text().trim() ||
        $('[itemprop="description"]').text().trim() ||
        $('#description').text().trim() ||
        null;

    const priceText =
        $('[data-selenium="productPrice"]').first().text().trim() ||
        $('.price__value').first().text().trim() ||
        $('[itemprop="price"]').first().text().trim() ||
        null;

    const price = priceText ? Number(priceText.replace(/[^0-9.]/g, '')) || priceText : null;

    const availability =
        $('[data-selenium="availability"]').text().trim() ||
        $('[itemprop="availability"]').text().trim() ||
        $('.availability').text().trim() ||
        null;

    const ratingText =
        $('[data-selenium="ratingValue"]').text().trim() ||
        $('[itemprop="ratingValue"]').text().trim() ||
        $('.rating-value').text().trim() ||
        null;

    const rating = ratingText ? Number(ratingText.replace(',', '.')) || ratingText : null;

    const reviewCountText =
        $('[data-selenium="reviewCount"]').text().trim() ||
        $('[itemprop="reviewCount"]').text().trim() ||
        $('.review-count').text().trim() ||
        null;

    const reviewCount = reviewCountText
        ? Number(reviewCountText.replace(/[^0-9]/g, '')) || reviewCountText
        : null;

    const breadcrumbs = [];
    $('[data-selenium="breadcrumb"] li a, nav[aria-label="breadcrumb"] a, .breadcrumbs a').each((_, el) => {
        const txt = $(el).text().trim();
        if (txt) breadcrumbs.push(txt);
    });

    const images = new Set();
    $('img').each((_, el) => {
        const src = $(el).attr('src') || $(el).attr('data-src') || $(el).attr('data-lazy') || '';
        if (!src) return;
        if (!/product|hero|zoom|_G\d+/.test(src)) return;
        images.add(src);
    });

    return {
        name: name || null,
        brand: brand || null,
        sku: sku || null,
        mpn: mpn || null,
        model: model || null,
        description: desc || null,
        price: price || null,
        currency: null, // handle separately
        availability: availability || null,
        rating: rating || null,
        reviewCount: reviewCount || null,
        images: [...images],
        breadcrumbs,
    };
};

/**
 * Merge two product objects, preferring fields from primary when present.
 */
const mergeProducts = (primary, secondary) => {
    const result = { ...(secondary || {}), ...(primary || {}) };

    if (primary && primary.images && primary.images.length) {
        const set = new Set(primary.images.concat(secondary?.images || []));
        result.images = [...set];
    } else if (secondary && secondary.images && secondary.images.length) {
        result.images = [...new Set(secondary.images)];
    }

    if (primary && primary.breadcrumbs && primary.breadcrumbs.length) {
        result.breadcrumbs = primary.breadcrumbs;
    } else if (secondary && secondary.breadcrumbs && secondary.breadcrumbs.length) {
        result.breadcrumbs = secondary.breadcrumbs;
    }

    return result;
};

/**
 * Decide whether a URL is a B&H product detail URL.
 */
const isProductDetailUrl = (url) => {
    try {
        const u = new URL(url);
        return u.pathname.includes('/c/product/');
    } catch {
        return false;
    }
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
 * Extract review count from text like "23 Reviews".
 */
const parseReviewCountFromText = (text) => {
    if (!text) return null;
    const match = text.replace(/,/g, '').match(/(\d+)/);
    if (!match) return null;
    const value = Number(match[1]);
    return Number.isFinite(value) ? value : null;
};

// ---------- Main actor ----------

Actor.main(async () => {
    const input = (await Actor.getInput()) || {};

    const {
        searchTerm,
        category,
        url,
        startUrl,
        startUrls,
        results_wanted,
        RESULTS_WANTED,
        max_pages,
        MAX_PAGES,
        maxConcurrency,
        collectDetails = true,
        dedupe = true,
        cookies,
        cookiesJson,
        proxyConfig: proxyInput,
    } = input;

    const RESULTS_WANTED_VAL = clampInt(RESULTS_WANTED || results_wanted || 50, {
        min: 1,
        max: 1000,
        defaultValue: 50,
    });

    const MAX_PAGES_VAL = clampInt(MAX_PAGES || max_pages || 20, {
        min: 1,
        max: 100,
        defaultValue: 20,
    });

    const MAX_CONCURRENCY_VAL = clampInt(maxConcurrency || 3, {
        min: 1,
        max: 16,
        defaultValue: 3,
    });

    if (!searchTerm && !url && !startUrl && !startUrls && !input.startUrls) {
        throw new Error(
            'You must provide either `searchTerm`, `url`, `startUrl`, or `startUrls` in the input.',
        );
    }

    // Prepare cookies header from simple key-value or Apify cookiesJson
    let cookieHeader = '';
    if (cookies && typeof cookies === 'object' && !Array.isArray(cookies)) {
        cookieHeader = Object.entries(cookies)
            .filter(([, v]) => v !== undefined && v !== null)
            .map(([k, v]) => `${k}=${v}`)
            .join('; ');
    } else if (typeof cookiesJson === 'string' && cookiesJson.trim()) {
        const parsed = safeJsonParse(cookiesJson, []);
        if (Array.isArray(parsed)) {
            cookieHeader = parsed
                .filter((c) => c && c.name && c.value !== undefined)
                .map((c) => `${c.name}=${c.value}`)
                .join('; ');
        }
    }

    const headerGenerator = new HeaderGenerator({
        browsers: ['chrome', 'firefox', 'edge'],
        devices: ['desktop'],
        operatingSystems: ['windows', 'macos', 'linux'],
        locales: [
            'en-US',
            'en-GB',
            'en-CA',
            'en-AU',
            'en',
        ],
    });

    const proxyConf = await Actor.createProxyConfiguration({
        ...(proxyInput || {}),
        useApifyProxy: proxyInput?.useApifyProxy ?? true,
    });

    if (!proxyConf) {
        throw new Error(
            'Proxy configuration could not be created. Ensure you have access to Apify proxy or provide a valid proxyConfig.',
        );
    }

    const requestQueue = await Actor.openRequestQueue();

    // Build initial URLs
    const initialUrls = [];

    if (url) initialUrls.push(url);
    if (startUrl) initialUrls.push(startUrl);
    if (Array.isArray(startUrls)) initialUrls.push(...startUrls);
    if (Array.isArray(input.startUrls)) initialUrls.push(...input.startUrls);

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
            label: isProductDetailUrl(u) ? 'DETAIL' : 'LIST',
            pageNo: 1,
        },
    }));

    // Add searchTerm metadata to LIST requests so we can fallback to alternative
    // search endpoint when the initial search yields zero HTML-visible results.
    for (const req of startRequests) {
        if (req.userData.label === 'LIST' && searchTerm) {
            req.userData.searchTerm = searchTerm;
        }
    }

    for (const req of startRequests) {
        await requestQueue.addRequest(req);
    }

    log.info('Initial URLs prepared', {
        count: startRequests.length,
        urls: startRequests.map((r) => r.url),
    });

    let saved = 0;
    const seenProductUrls = new Set();

    const crawlerLog = log.child({ crawler: 'B&H' });

    const crawler = new CheerioCrawler({
        requestQueue,
        proxyConfiguration: proxyConf,
        maxConcurrency: MAX_CONCURRENCY_VAL,
        maxRequestRetries: 3,
        useSessionPool: true,
        sessionPoolOptions: {
            maxPoolSize: 50,
            sessionOptions: {
                maxUsageCount: 50,
            },
        },

        preNavigationHooks: [
            async ({ request, session }, gotoOptions) => {
                const headers = headerGenerator.getHeaders({
                    operatingSystems: ['windows', 'macos', 'linux'],
                    devices: ['desktop'],
                    locales: ['en-US', 'en-GB', 'en'],
                });

                const mergedHeaders = {
                    ...headers,
                    ...request.headers,
                };

                mergedHeaders['Accept'] =
                    mergedHeaders['Accept'] ||
                    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8';
                mergedHeaders['Accept-Language'] =
                    mergedHeaders['Accept-Language'] || 'en-US,en;q=0.9';
                mergedHeaders['Upgrade-Insecure-Requests'] = '1';

                if (cookieHeader) {
                    mergedHeaders.Cookie = cookieHeader;
                }

                gotoOptions.headers = mergedHeaders;

                const baseDelay = 1000 + Math.random() * 1500;
                let sessionFactor = 1;
                if (session && session.id) {
                    const hash = Array.from(session.id).reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
                    sessionFactor = 0.8 + ((hash % 40) / 100);
                }

                const finalDelayMs = baseDelay * sessionFactor;
                await Actor.sleep(finalDelayMs);

                crawlerLog.debug('Navigating', {
                    url: request.url,
                    label: request.userData?.label,
                    sessionId: session?.id,
                    delayMs: Math.round(finalDelayMs),
                });
            },
        ],

        postNavigationHooks: [
            async ({ response, request, session }) => {
                const status = response?.statusCode;

                if (status === 403 || status === 429) {
                    crawlerLog.warning('Possible block detected', {
                        url: request.url,
                        status,
                    });
                    if (session) {
                        session.markBad();
                    }
                }
            },
        ],

        handlePageFunction: async ({ request, $, response, session }) => {
            const { label, pageNo = 1 } = request.userData;

            if (!$) {
                crawlerLog.warning('No Cheerio handle present; skipping page', {
                    url: request.url,
                });
                return;
            }

            const title = $('title').first().text().trim();
            crawlerLog.debug('Page loaded', { url: request.url, label, pageNo, title });

            if (label === 'LIST') {
                if (saved >= RESULTS_WANTED_VAL) {
                    crawlerLog.info('RESULTS_WANTED reached, skipping further LIST pages', {
                        url: request.url,
                        saved,
                        RESULTS_WANTED: RESULTS_WANTED_VAL,
                    });
                    return;
                }

                const links = findProductLinks($, request.url);

                if (
                    pageNo === 1 &&
                    request.userData?.searchTerm &&
                    links.length === 0 &&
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
                    const remaining = Math.max(0, RESULTS_WANTED_VAL - saved);
                    if (remaining > 0) {
                        const normalizedLinks = [];

                        for (const link of links) {
                            const normalized = normalizeProductUrl(link);
                            if (dedupe && seenProductUrls.has(normalized)) continue;
                            seenProductUrls.add(normalized);
                            normalizedLinks.push(normalized);
                            if (normalizedLinks.length >= remaining) break;
                        }

                        if (normalizedLinks.length) {
                            crawlerLog.info(`Enqueuing ${normalizedLinks.length} DETAIL pages`, {
                                remaining,
                                normalizedLinksSample: normalizedLinks.slice(0, 5),
                            });

                            for (const detailUrl of normalizedLinks) {
                                await requestQueue.addRequest({
                                    url: detailUrl,
                                    userData: {
                                        label: 'DETAIL',
                                        from: request.url,
                                        searchTerm: request.userData.searchTerm || null,
                                        category: category || request.userData.category || null,
                                    },
                                });
                            }
                        }
                    }
                } else {
                    const remaining = Math.max(0, RESULTS_WANTED_VAL - saved);
                    const unique = [];

                    for (const link of links) {
                        const normalized = normalizeProductUrl(link);
                        if (dedupe && seenProductUrls.has(normalized)) continue;
                        seenProductUrls.add(normalized);
                        unique.push(normalized);
                        if (unique.length >= remaining) break;
                    }

                    if (unique.length) {
                        const now = new Date().toISOString();
                        const items = unique.map((productUrl) => ({
                            url: productUrl,
                            fromUrl: request.url,
                            category: category || request.userData.category || null,
                            searchTerm: request.userData.searchTerm || null,
                            scrapedAt: now,
                        }));

                        await Dataset.pushData(items);
                        saved += items.length;
                        crawlerLog.info(`Saved ${items.length} product URLs from LIST (collectDetails=false)`, {
                            totalSaved: saved,
                            RESULTS_WANTED: RESULTS_WANTED_VAL,
                        });
                    }
                }

                if (saved < RESULTS_WANTED_VAL && pageNo < MAX_PAGES_VAL) {
                    const nextUrl = findNextPage($, request.url);
                    if (nextUrl && nextUrl !== request.url) {
                        crawlerLog.info('Enqueuing next LIST page', {
                            from: request.url,
                            nextUrl,
                            nextPage: pageNo + 1,
                        });
                        await requestQueue.addRequest({
                            url: nextUrl,
                            userData: {
                                label: 'LIST',
                                pageNo: pageNo + 1,
                                searchTerm: request.userData.searchTerm || null,
                                category: category || request.userData.category || null,
                            },
                        });
                    } else {
                        crawlerLog.info('No next page found for LIST', {
                            url: request.url,
                            pageNo,
                        });
                    }
                } else if (pageNo >= MAX_PAGES_VAL) {
                    crawlerLog.info('Reached MAX_PAGES limit on LIST', {
                        url: request.url,
                        pageNo,
                        MAX_PAGES: MAX_PAGES_VAL,
                    });
                }

                return;
            }

            if (label === 'DETAIL') {
                if (!collectDetails) {
                    const record = {
                        url: request.url,
                        fromUrl: request.userData.from || null,
                        category: category || request.userData.category || null,
                        searchTerm: request.userData.searchTerm || null,
                        scrapedAt: new Date().toISOString(),
                    };
                    await Dataset.pushData(record);
                    saved += 1;
                    crawlerLog.info('Saved DETAIL URL only (collectDetails=false)', {
                        url: request.url,
                        totalSaved: saved,
                        RESULTS_WANTED: RESULTS_WANTED_VAL,
                    });
                    return;
                }

                const jsonLdBlocks = extractJsonLdBlocks($);
                const jsonLdProduct = extractProductFromJsonLd(jsonLdBlocks);
                const domProduct = extractProductFromDom($);

                const merged = mergeProducts(jsonLdProduct, domProduct);

                if (!merged.name) {
                    const preview = $('body').text().slice(0, 400);
                    crawlerLog.warning('Failed to extract product name; saving minimal record', {
                        url: request.url,
                        preview,
                    });
                }

                if (!merged.currency) {
                    merged.currency = detectCurrency($);
                }

                const now = new Date().toISOString();
                const record = {
                    url: request.url,
                    fromUrl: request.userData.from || null,
                    category: category || request.userData.category || null,
                    searchTerm: request.userData.searchTerm || null,
                    scrapedAt: now,
                    ...merged,
                };

                await Dataset.pushData(record);
                saved += 1;

                crawlerLog.info('Saved product DETAIL', {
                    url: request.url,
                    name: merged.name,
                    totalSaved: saved,
                    RESULTS_WANTED: RESULTS_WANTED_VAL,
                });

                return;
            }

            crawlerLog.warning('Unknown request label; skipping page', {
                url: request.url,
                label,
            });
        },

        failedRequestHandler: async ({ request, error, session }) => {
            crawlerLog.error('Request failed too many times', {
                url: request.url,
                errorMessage: error?.message,
            });

            if (session) {
                session.markBad();
            }

            await Dataset.pushData({
                url: request.url,
                failed: true,
                errorMessage: error?.message || 'Unknown error',
            });
        },
    });

    const enqueueLinks = async ({ urls, userData }) => {
        for (const url of urls) {
            await requestQueue.addRequest({
                url,
                userData,
            });
        }
    };

    await crawler.run();

    crawlerLog.info('Crawl finished', {
        totalSaved: saved,
        RESULTS_WANTED: RESULTS_WANTED_VAL,
        MAX_PAGES: MAX_PAGES_VAL,
    });
});
