// main.js
import { Actor, log } from 'apify';
import { CheerioCrawler, RequestQueue } from 'crawlee';
import HeaderGenerator from 'header-generator';

/**
 * Build the primary search URL for a keyword search.
 * We mimic B&H's typical search URLs that use `Ntt`, `N`, and `InitialSearch`.
 *
 * Example:
 * https://www.bhphotovideo.com/c/search?Ntt=sony%20a7%20iv&N=0&InitialSearch=yes
 */
const buildSearchUrl = (searchTerm, category) => {
    const base = 'https://www.bhphotovideo.com/c/search';
    const url = new URL(base);
    if (searchTerm) url.searchParams.set('Ntt', searchTerm.trim());

    // If you know B&H category "N" values, map here. Otherwise default to 0.
    if (category && category.trim()) {
        url.searchParams.set('N', category.trim());
    } else {
        url.searchParams.set('N', '0');
    }

    url.searchParams.set('InitialSearch', 'yes');
    return url.toString();
};

/**
 * Fallback search URL (in case a different pattern is ever needed).
 * Currently same as buildSearchUrl, but split out for future changes.
 */
const buildSearchFallbackUrl = (searchTerm, category) => buildSearchUrl(searchTerm, category);

/**
 * Turn cookies input into a Cookie header string.
 * Supports:
 * - Plain object: { name: value }
 * - cookiesJson: stringified array of cookie objects (Apify style)
 */
const buildCookieHeader = ({ cookies, cookiesJson }) => {
    if (cookies && typeof cookies === 'object' && !Array.isArray(cookies)) {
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
                        if (c && c.name && c.value !== undefined) return `${c.name}=${c.value}`;
                        return null;
                    })
                    .filter(Boolean)
                    .join('; ');
            }
        } catch (err) {
            log.warning(`Failed to parse cookiesJson: ${(err && err.message) || err}`);
        }
    }

    return null;
};

/**
 * Extract product links from a search/listing page.
 * We rely on both semantic selectors and fallback regex extraction.
 */
const findProductLinks = ($, baseUrl) => {
    const linksSet = new Set();

    const addHref = (href) => {
        if (!href) return;
        try {
            const url = new URL(href, baseUrl).toString();
            // Only keep B&H product URLs (usually /c/product/<id> or similar).
            if (url.includes('/c/product/')) {
                linksSet.add(url);
            }
        } catch {
            // ignore invalid URLs
        }
    };

    // 1) Highly specific selectors for B&H product tiles.
    $('a[data-selenium="listingProductLink"], a[data-selenium*="productLink"], a[data-selenium*="productDetail"], a[data-selenium*="miniProductPage"]').each(
        (_, el) => {
            addHref($(el).attr('href'));
        },
    );

    // 2) Generic "product tile" style selectors.
    $('.product-tile a, .product-list a, [data-selenium*="miniProduct"] a, [data-selenium*="productListItem"] a').each((_, el) => {
        addHref($(el).attr('href'));
    });

    // 3) Fallback: scan visible text containers that may hold a product anchor deeper.
    $('[data-selenium*="product"], .search-result-item, .productItem, .result-item').each((_, el) => {
        $(el)
            .find('a')
            .each((__, a) => {
                addHref($(a).attr('href'));
            });
    });

    // 4) Fallback: parse script tags for /c/product/ URLs.
    $('script').each((_, el) => {
        const text = $(el).html() || '';
        if (!text) return;
        const regex = /["'](\/c\/product\/[^"'?]+)["']/g;
        let match;
        while ((match = regex.exec(text)) !== null) {
            addHref(match[1]);
        }
    });

    return Array.from(linksSet);
};

/**
 * Find the "next page" URL for pagination.
 */
const findNextPage = ($, currentUrl) => {
    const current = new URL(currentUrl);

    // 1) Try explicit "next" selectors.
    const nextSelectors = [
        'a[data-selenium="pagination_item_next"]',
        'a[aria-label="Next"]',
        'a[rel="next"]',
        '.pagination a.next',
        '.pagination-next a',
    ];

    for (const sel of nextSelectors) {
        const el = $(sel).first();
        if (el && el.attr('href')) {
            try {
                return new URL(el.attr('href'), currentUrl).toString();
            } catch {
                // ignore
            }
        }
    }

    // 2) Fallback: increment a query parameter such as `page`, `pn`, or `p`.
    const url = new URL(currentUrl);
    const paramCandidates = ['page', 'pn', 'p'];

    for (const name of paramCandidates) {
        if (url.searchParams.has(name)) {
            const val = url.searchParams.get(name);
            const num = parseInt(val, 10);
            if (!Number.isNaN(num)) {
                url.searchParams.set(name, String(num + 1));
                return url.toString();
            }
        }
    }

    // 3) If none of them exist, set a page param starting at 2.
    // (Some searches may not show ?page=1 but expect ?page=2 for next.)
    url.searchParams.set('page', '2');
    return url.toString();
};

/**
 * Extract JSON-LD blocks (application/ld+json) as parsed objects.
 */
const extractJsonLdBlocks = ($) => {
    const blocks = [];
    $('script[type="application/ld+json"]').each((_, el) => {
        const text = $(el).contents().text().trim();
        if (!text) return;
        try {
            const parsed = JSON.parse(text);
            if (Array.isArray(parsed)) {
                blocks.push(...parsed);
            } else {
                blocks.push(parsed);
            }
        } catch {
            // ignore malformed JSON-LD
        }
    });
    return blocks;
};

/**
 * Extract product data from a detail page.
 */
const extractProduct = ($, url, context = {}) => {
    const data = {
        url,
        name: null,
        brand: null,
        sku: null,
        mpn: null,
        model: null,
        price: null,
        currency: null,
        availability: null,
        description: null,
        images: [],
        rating: null,
        reviewCount: null,
        breadcrumbs: [],
        category: context.category || null,
        searchTerm: context.searchTerm || null,
        fromUrl: context.from || null,
        scrapedAt: new Date().toISOString(),
    };

    const jsonLdBlocks = extractJsonLdBlocks($);
    const productLd =
        jsonLdBlocks.find((b) => b['@type'] === 'Product') ||
        jsonLdBlocks.find((b) => Array.isArray(b['@type']) && b['@type'].includes('Product'));

    if (productLd) {
        data.name = data.name || productLd.name || null;
        data.brand =
            data.brand ||
            (productLd.brand && (productLd.brand.name || productLd.brand['@id'] || productLd.brand)) ||
            null;
        data.sku = data.sku || productLd.sku || null;
        data.mpn = data.mpn || productLd.mpn || null;
        data.model = data.model || productLd.model || null;

        if (productLd.offers) {
            const offers = Array.isArray(productLd.offers) ? productLd.offers[0] : productLd.offers;
            data.price = data.price || (offers && offers.price) || null;
            data.currency = data.currency || (offers && (offers.priceCurrency || offers.pricecurrency)) || null;
            data.availability =
                data.availability || (offers && (offers.availability || offers.itemAvailability)) || null;
        }

        if (!data.description && productLd.description) {
            if (typeof productLd.description === 'string') {
                data.description = productLd.description;
            } else if (productLd.description.text) {
                data.description = productLd.description.text;
            }
        }

        if (!data.images && productLd.image) {
            data.images = Array.isArray(productLd.image) ? productLd.image : [productLd.image];
        }

        if (productLd.aggregateRating) {
            data.rating = Number(productLd.aggregateRating.ratingValue) || null;
            data.reviewCount = Number(
                productLd.aggregateRating.reviewCount || productLd.aggregateRating.ratingCount,
            ) || null;
        }

        if (productLd.breadcrumb) {
            const bcItems = Array.isArray(productLd.breadcrumb) ? productLd.breadcrumb : [productLd.breadcrumb];
            data.breadcrumbs = bcItems
                .map((b) => {
                    if (typeof b === 'string') return b;
                    if (b.name) return b.name;
                    return null;
                })
                .filter(Boolean);
        }
    }

    // Fallbacks for title/name
    if (!data.name) {
        data.name =
            $('[data-selenium="productTitle"], h1[itemprop="name"], h1.product-title, h1')
                .first()
                .text()
                .trim() || null;
    }

    // Fallbacks for brand
    if (!data.brand) {
        data.brand =
            $('[data-selenium="productBrand"], .brand-name, .manufacturer, [itemprop="brand"]')
                .first()
                .text()
                .trim() || null;
    }

    // Fallbacks for price
    if (!data.price) {
        const priceText =
            $('[data-selenium="productPrice"], .price-current, .product-price, [itemprop="price"]')
                .first()
                .text()
                .trim() || '';
        if (priceText) {
            const numeric = priceText.replace(/[^0-9.,]/g, '');
            data.price = numeric || null;
        }
    }
    if (!data.currency) {
        const curMeta =
            $('meta[property="product:price:currency"]').attr('content') ||
            $('[itemprop="priceCurrency"]').attr('content') ||
            null;
        data.currency = curMeta || null;
    }

    // Fallbacks for availability
    if (!data.availability) {
        const availabilityText =
            $('[data-selenium="inStockMessage"], .stock-status, [itemprop="availability"]')
                .first()
                .text()
                .trim() || '';
        if (availabilityText) data.availability = availabilityText;
    }

    // Fallbacks for description
    if (!data.description) {
        data.description =
            $('meta[name="description"]').attr('content') ||
            $('[itemprop="description"], #longDescription, .description')
                .first()
                .text()
                .trim() ||
            null;
    }

    // Fallbacks for images
    if (!data.images || data.images.length === 0) {
        const imgUrls = new Set();
        $('img[data-selenium*="productImage"], img.product-image, img[itemprop="image"], .product-image img').each(
            (_, el) => {
                const src =
                    $(el).attr('src') ||
                    $(el).attr('data-src') ||
                    $(el).attr('data-lazy') ||
                    $(el).attr('data-original');
                if (!src) return;
                try {
                    imgUrls.add(new URL(src, url).toString());
                } catch {
                    // ignore
                }
            },
        );
        data.images = Array.from(imgUrls);
    }

    // Fallbacks for rating and review count
    if (!data.rating) {
        const ratingText =
            $('[itemprop="ratingValue"], .rating-value')
                .first()
                .text()
                .trim() || '';
        const num = parseFloat(ratingText.replace(',', '.'));
        if (!Number.isNaN(num)) data.rating = num;
    }

    if (!data.reviewCount) {
        const reviewsText =
            $('[itemprop="reviewCount"], .review-count')
                .first()
                .text()
                .trim() || '';
        const revNum = parseInt(reviewsText.replace(/[^0-9]/g, ''), 10);
        if (!Number.isNaN(revNum)) data.reviewCount = revNum;
    }

    // Fallback for breadcrumbs
    if (!data.breadcrumbs || data.breadcrumbs.length === 0) {
        const crumbs = [];
        $('[data-selenium="breadcrumb"] a, .breadcrumb a, nav[aria-label="breadcrumb"] a').each((_, el) => {
            const text = $(el).text().trim();
            if (text) crumbs.push(text);
        });
        data.breadcrumbs = crumbs;
    }

    return data;
};

/**
 * Heuristic to guess if a URL is a product detail page.
 */
const isProductDetailUrl = (url) => {
    return url.includes('/c/product/');
};

Actor.main(async () => {
    const input = await Actor.getInput();

    const {
        searchTerm,
        category,
        // URL inputs
        url,
        startUrl,
        startUrls,
        // controls
        results_wanted,
        RESULTS_WANTED,
        max_pages,
        MAX_PAGES,
        maxConcurrency,
        collectDetails = true,
        dedupe = true,
        // headers / cookies / proxy
        cookies,
        cookiesJson,
        proxyConfig,
        useApifyProxy = true,
    } = input || {};

    const RESULTS_TARGET = Number(
        RESULTS_WANTED || results_wanted || input?.resultsWanted || input?.results || 50,
    );
    const MAX_PAGES_LIMIT = Number(MAX_PAGES || max_pages || 20);
    const MAX_CONCURRENCY = Math.max(
        1,
        Math.min(Number(maxConcurrency || input?.maxConcurrency || 3), 16),
    );

    if (
        !searchTerm &&
        !url &&
        !startUrl &&
        !startUrls &&
        !input?.startUrls &&
        !input?.url &&
        !input?.startUrl
    ) {
        throw new Error(
            'You must provide either `searchTerm`, `url`, `startUrl`, or `startUrls` in the input!',
        );
    }

    const cookieHeader = buildCookieHeader({ cookies, cookiesJson });

    const headerGenerator = new HeaderGenerator({
        browsers: [
            { name: 'chrome', minVersion: 90, maxVersion: 125 },
            { name: 'firefox', minVersion: 90, maxVersion: 120 },
        ],
        devices: ['desktop'],
        operatingSystems: ['windows', 'linux', 'macos'],
    });

    /** GLOBAL STATE **/
    let saved = 0;
    const dedupeSet = new Set(); // for URL-level dedupe, in addition to RequestQueue uniqueness

    const requestQueue = await RequestQueue.open();

    // Normalize start URLs
    const initialUrls = [];

    if (url) initialUrls.push(url);
    if (startUrl) initialUrls.push(startUrl);
    if (Array.isArray(startUrls)) initialUrls.push(...startUrls);
    if (Array.isArray(input?.startUrls)) initialUrls.push(...input.startUrls);
    if (input?.url && !url) initialUrls.push(input.url);
    if (input?.startUrl && !startUrl) initialUrls.push(input.startUrl);

    // If no explicit URLs, build from search term
    if (!initialUrls.length && searchTerm) {
        const searchUrl = buildSearchUrl(searchTerm, category);
        initialUrls.push(searchUrl);
    }

    if (!initialUrls.length) {
        throw new Error(
            'No initial URLs could be derived from your input. Provide at least one of: searchTerm, url, startUrl, startUrls.',
        );
    }

    // Enqueue initial requests
    for (const u of initialUrls) {
        if (!u) continue;
        const clean = String(u).trim();
        if (!clean) continue;

        const isDetail = isProductDetailUrl(clean);
        await requestQueue.addRequest({
            url: clean,
            uniqueKey: clean,
            userData: {
                label: isDetail ? 'DETAIL' : 'LIST',
                pageNo: 1,
                searchTerm: searchTerm || null,
                category: category || null,
                from: null,
                nttTried: true, // initial URLs already use Ntt-style when built from searchTerm
            },
        });
    }

    log.info('Starting crawler', {
        RESULTS_TARGET,
        MAX_PAGES_LIMIT,
        MAX_CONCURRENCY,
        collectDetails,
        dedupe,
        initialUrlsCount: initialUrls.length,
        searchTerm: searchTerm || null,
        category: category || null,
    });

    const crawler = new CheerioCrawler({
        requestQueue,
        maxConcurrency: MAX_CONCURRENCY,
        maxRequestRetries: 3,
        useSessionPool: true,
        sessionPoolOptions: {
            maxPoolSize: 50,
            sessionOptions: {
                maxUsageCount: 50,
            },
        },
        proxyConfiguration: await Actor.createProxyConfiguration(
            proxyConfig || (useApifyProxy ? { useApifyProxy: true } : { useApifyProxy: false }),
        ),

        preNavigationHooks: [
            async ({ request, session, proxyInfo }, gotoOptions) => {
                const headers = headerGenerator.getHeaders({
                    webGLMetadata: true,
                    connection: {
                        httpVersion: '2',
                    },
                });

                // Improve realism: referer from userData.from when present.
                if (request.userData?.from) {
                    headers.Referer = request.userData.from;
                } else if (!headers.Referer) {
                    headers.Referer = 'https://www.bhphotovideo.com/';
                }

                if (cookieHeader) {
                    headers.Cookie = cookieHeader;
                }

                // Attach headers
                gotoOptions.headers = {
                    ...headers,
                    ...request.headers,
                };

                // Randomized delay per request for stealth.
                const baseDelay = 1000 + Math.random() * 1500; // 1s–2.5s base
                let sessionFactor = 1;
                if (session && session.id) {
                    // simple heuristic: vary per-session delay based on hash-like last char
                    const lastChar = session.id.charCodeAt(session.id.length - 1) || 0;
                    sessionFactor = 0.8 + ((lastChar % 40) / 100); // 0.8 – 1.2
                }
                const finalDelay = baseDelay * sessionFactor;
                await Actor.sleep(finalDelay);

                log.debug('Navigating', {
                    url: request.url,
                    label: request.userData?.label,
                    sessionId: session?.id,
                    proxyUrl: proxyInfo?.url,
                });
            },
        ],

        /**
         * Detect block / challenge responses.
         */
        failedRequestHandler: async ({ request, error, session }) => {
            log.error('Request failed too many times', { url: request.url, error: error?.message });
            if (session) {
                session.markBad();
            }
        },

        handlePageFunction: async ({ request, $, session, response }) => {
            const { label, pageNo = 1 } = request.userData;

            // Quick block / challenge detection
            const status = response?.statusCode;
            if (status === 403 || status === 429) {
                log.warning('Potential blocking detected', {
                    url: request.url,
                    status,
                });
                if (session) {
                    session.markBad();
                }
                throw new Error(`Blocked with status ${status}`);
            }

            if (!$) {
                log.warning('No Cheerio handle ($) available, skipping', { url: request.url });
                return;
            }

            const title = $('title').first().text().trim();
            log.debug('Page loaded', { url: request.url, label, pageNo, title });

            if (label === 'LIST') {
                // Stop early if we already have enough.
                if (saved >= RESULTS_TARGET) {
                    log.info('Already reached RESULTS_TARGET, skipping LIST page', {
                        url: request.url,
                        saved,
                        RESULTS_TARGET,
                    });
                    return;
                }

                const links = findProductLinks($, request.url);
                log.info('LIST page product link extraction', {
                    url: request.url,
                    pageNo,
                    linksFound: links.length,
                    saved,
                });

                // If no links for page 1 + searchTerm, try an explicit fallback Ntt URL (just in case).
                if (
                    pageNo === 1 &&
                    request.userData?.searchTerm &&
                    links.length === 0 &&
                    !request.userData?.nttTried
                ) {
                    const fallbackUrl = buildSearchFallbackUrl(
                        request.userData.searchTerm,
                        request.userData.category,
                    );
                    log.warning('No links found on page 1, enqueuing fallback Ntt search URL', {
                        originalUrl: request.url,
                        fallbackUrl,
                    });

                    await requestQueue.addRequest({
                        url: fallbackUrl,
                        uniqueKey: `fallback-${fallbackUrl}`,
                        userData: {
                            ...request.userData,
                            label: 'LIST',
                            pageNo: 1,
                            nttTried: true,
                            from: request.url,
                        },
                    });

                    // Also log HTML preview for debugging
                    const preview = $.root().text().slice(0, 400).replace(/\s+/g, ' ').trim();
                    log.debug('LIST page no-results HTML preview', { url: request.url, preview });
                    return;
                }

                // Enqueue DETAIL requests
                for (const productUrl of links) {
                    if (saved >= RESULTS_TARGET) break;

                    if (dedupe) {
                        if (dedupeSet.has(productUrl)) continue;
                        dedupeSet.add(productUrl);
                    }

                    await requestQueue.addRequest({
                        url: productUrl,
                        uniqueKey: productUrl,
                        userData: {
                            label: 'DETAIL',
                            searchTerm: request.userData.searchTerm || null,
                            category: request.userData.category || null,
                            from: request.url,
                        },
                    });
                }

                // Handle pagination
                if (pageNo < MAX_PAGES_LIMIT && saved < RESULTS_TARGET) {
                    const nextPageUrl = findNextPage($, request.url);
                    if (nextPageUrl && nextPageUrl !== request.url) {
                        log.info('Enqueuing next LIST page', {
                            from: request.url,
                            nextPageUrl,
                            nextPage: pageNo + 1,
                        });
                        await requestQueue.addRequest({
                            url: nextPageUrl,
                            uniqueKey: `${nextPageUrl}`,
                            userData: {
                                ...request.userData,
                                label: 'LIST',
                                pageNo: pageNo + 1,
                                from: request.url,
                            },
                        });
                    } else {
                        log.info('No next page found for LIST', { url: request.url, pageNo });
                    }
                } else if (pageNo >= MAX_PAGES_LIMIT) {
                    log.info('Reached MAX_PAGES_LIMIT, not paginating further', {
                        url: request.url,
                        pageNo,
                        MAX_PAGES_LIMIT,
                    });
                }

                return;
            }

            if (label === 'DETAIL') {
                if (!collectDetails) {
                    // Only save the URL in fast mode
                    await Actor.pushData({
                        url: request.url,
                        category: request.userData.category || null,
                        searchTerm: request.userData.searchTerm || null,
                        fromUrl: request.userData.from || null,
                        scrapedAt: new Date().toISOString(),
                    });
                    saved += 1;
                    log.info('Saved DETAIL URL only (collectDetails=false)', {
                        url: request.url,
                        saved,
                        RESULTS_TARGET,
                    });
                    return;
                }

                const product = extractProduct($, request.url, {
                    searchTerm: request.userData.searchTerm,
                    category: request.userData.category,
                    from: request.userData.from,
                });

                if (!product || !product.name) {
                    const preview = $.root().text().slice(0, 400).replace(/\s+/g, ' ').trim();
                    log.warning('Failed to extract product data, saving minimal record', {
                        url: request.url,
                        preview,
                    });
                    await Actor.pushData({
                        url: request.url,
                        error: 'EXTRACTION_FAILED',
                        title: $('title').first().text().trim() || null,
                        searchTerm: request.userData.searchTerm || null,
                        category: request.userData.category || null,
                        fromUrl: request.userData.from || null,
                        scrapedAt: new Date().toISOString(),
                    });
                } else {
                    await Actor.pushData(product);
                    saved += 1;
                    log.info('Saved product DETAIL', {
                        url: request.url,
                        name: product.name,
                        saved,
                        RESULTS_TARGET,
                    });
                }

                return;
            }

            // If label is unknown, just log.
            log.warning('Unknown label, skipping', { url: request.url, label });
        },
    });

    await crawler.run();

    log.info('Crawler finished', {
        saved,
        RESULTS_TARGET,
    });
});
