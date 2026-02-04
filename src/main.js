// main.js - Robust Playwright Firefox implementation
process.env.CRAWLEE_DISABLE_SYSTEM_INFO_LOGGING = 'true';
process.env.CRAWLEE_MEMORY_MB = '2048';
process.env.CRAWLEE_SYSTEM_INFO_COLLECTION_INTERVAL_MS = '3600000';
process.env.APIFY_DISABLE_MEMORY_AUTOSCALING = 'true';
import { Actor, log } from 'apify';
import { PlaywrightCrawler, Dataset } from 'crawlee';
import { firefox } from 'playwright';
import * as cheerio from 'cheerio';

// ---------- CONFIGURATION & UTILS ----------

const USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:147.0) Gecko/20100101 Firefox/147.0',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 15.7; rv:147.0) Gecko/20100101 Firefox/147.0',
    'Mozilla/5.0 (X11; Linux x86_64; rv:147.0) Gecko/20100101 Firefox/147.0',
];

const getRandomUserAgent = () => USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];

const clampInt = (value, { min, max, defaultValue }) => {
    const num = Number.isFinite(Number(value)) ? Number(value) : defaultValue;
    return Math.min(max, Math.max(min, num));
};

const toAbs = (href, base) => {
    if (!href || typeof href !== 'string') return null;
    try {
        if (href.startsWith('http://') || href.startsWith('https://')) return href;
        return new URL(href, base).toString();
    } catch {
        return null;
    }
};

const normalizeProductUrl = (rawUrl) => {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    try {
        const u = new URL(rawUrl);
        u.hash = '';
        u.search = '';
        return u.toString();
    } catch {
        return rawUrl;
    }
};

const createRandomViewport = () => {
    const widths = [1366, 1440, 1536, 1600, 1680, 1920];
    const heights = [768, 800, 900, 950, 1024, 1080];
    const width = widths[Math.floor(Math.random() * widths.length)];
    const height = heights[Math.floor(Math.random() * heights.length)];
    return { width, height };
};

const buildNextPageUrl = (currentUrl, nextPage) => {
    if (!currentUrl || !nextPage) return null;
    try {
        const u = new URL(currentUrl);
        // B&H pagination uses path segment: /pn/{page}
        u.searchParams.delete('pn');
        let path = u.pathname.replace(/\/pn\/\d+\/?$/i, '');
        if (path.endsWith('/')) path = path.slice(0, -1);
        u.pathname = `${path}/pn/${nextPage}`;
        return u.toString();
    } catch {
        return null;
    }
};

const normalizeImageUrl = (src, baseUrl) => {
    if (!src || typeof src !== 'string') return null;
    const httpIdx = src.indexOf('http');
    if (httpIdx >= 0) return src.slice(httpIdx);
    return toAbs(src, baseUrl);
};

const parsePriceParts = (whole, fraction) => {
    const w = (whole || '').replace(/[^\d]/g, '');
    const f = (fraction || '').replace(/[^\d]/g, '');
    if (!w) return null;
    const composed = f ? `${w}.${f.padEnd(2, '0').slice(0, 2)}` : w;
    const num = Number(composed);
    return Number.isFinite(num) ? num : null;
};

const parseBhIdFromSkuInfo = (text) => {
    if (!text) return null;
    const match = String(text).match(/BH\\s*#\\s*([A-Z0-9]+)/i);
    return match ? match[1].toUpperCase() : null;
};

const parseSkuFromUrl = (url) => {
    if (!url) return null;
    const match = String(url).match(/\/c\/product\/(\d+)-/i);
    return match ? Number(match[1]) : null;
};

const extractListingItemsFromDom = ($, baseUrl) => {
    const cards = $('[data-selenium="miniProductPage"]').length
        ? $('[data-selenium="miniProductPage"]')
        : $('[data-selenium="miniProductPageProduct"]');

    const items = [];
    const seen = new Set();

    cards.each((_, el) => {
        const card = $(el);

        const name = pickString(
            card.find('[data-selenium="miniProductPageProductName"]').first().text(),
            card.find('h3').first().text(),
        );

        const href = card.find('[data-selenium="miniProductPageProductNameLink"]').attr('href')
            || card.find('[data-selenium="miniProductPageProductImgLink"]').attr('href')
            || card.find('a[href*="/c/product/"]').first().attr('href');

        const url = toAbs(href, baseUrl);
        if (!url || seen.has(url)) return;
        seen.add(url);

        const imgSrc = card.find('[data-selenium="miniProductPageImg"]').attr('src')
            || card.find('[data-selenium="miniProductPageImg"]').attr('data-src')
            || card.find('img').first().attr('src')
            || card.find('img').first().attr('data-src');

        const featured_image = normalizeImageUrl(imgSrc, baseUrl);

        const priceWhole = card.find('[data-selenium="uppedDecimalPriceFirst"]').first().text();
        const priceFrac = card.find('[data-selenium="uppedDecimalPriceSecond"]').first().text();
        const price = parsePriceParts(priceWhole, priceFrac);

        const skuInfo = card.find('[data-selenium="miniProductPageProductSkuInfo"]').text();

        items.push({
            name: name || null,
            brand: inferBrandFromName(name),
            price,
            currency: 'USD',
            category: extractCategoryFromUrl(baseUrl),
            in_stock: null,
            reviews: null,
            featured_image,
            images: featured_image ? [featured_image] : [],
            description_text: name || null,
            url,
            sku: parseSkuFromUrl(url),
            bhId: parseBhIdFromSkuInfo(skuInfo),
            _source: 'bhphotovideo.com',
        });
    });

    return items;
};

const pickString = (...values) => {
    for (const v of values) {
        if (typeof v === 'string') {
            const s = v.trim();
            if (s) return s;
        }
    }
    return null;
};

const pickNameFromObject = (value) => {
    if (!value) return null;
    if (typeof value === 'string') return pickString(value);
    if (typeof value === 'object') {
        return pickString(value.name, value.label, value.title, value.displayName, value.value);
    }
    return null;
};

const inferBrandFromName = (name) => {
    if (!name) return null;
    let cleaned = String(name).replace(/\s+/g, ' ').trim();
    if (!cleaned) return null;

    const prefixRe = /^(used|refurbished|open box|pre-owned|preowned|previously owned|demo|like-new|factory refurbished)\s+/i;
    cleaned = cleaned.replace(prefixRe, '').trim();
    if (!cleaned) return null;

    const multiWordBrands = [
        'OM SYSTEM',
        'BLACKMAGIC DESIGN',
        'RED DIGITAL CINEMA',
        'PHASE ONE',
        'GO PRO',
        'B + W',
        'B+W',
    ];

    const upper = cleaned.toUpperCase();
    for (const brand of multiWordBrands) {
        if (upper.startsWith(brand)) return brand.replace(/\s+/g, ' ').replace('GO PRO', 'GoPro');
    }

    return cleaned.split(' ')[0];
};

const extractCategoryFromUrl = (pageUrl) => {
    if (!pageUrl) return null;
    try {
        const u = new URL(pageUrl);
        const match = u.pathname.match(/\/c\/buy\/([^/]+)/i);
        if (match?.[1]) {
            return decodeURIComponent(match[1]).replace(/-/g, ' ').trim() || null;
        }
    } catch {
        return null;
    }
    return null;
};

const extractCategoryName = (data, pageUrl) => {
    const direct = pickString(
        data?.categoryName,
        pickNameFromObject(data?.category),
        pickNameFromObject(data?.categoryInfo),
        pickNameFromObject(data?.categoryData),
        pickNameFromObject(data?.pageMeta?.category),
    );
    if (direct) return direct;

    const crumbs =
        data?.breadcrumbs ||
        data?.breadCrumbs ||
        data?.breadcrumbList ||
        data?.breadCrumbList ||
        data?.breadcrumb ||
        null;

    const list = Array.isArray(crumbs)
        ? crumbs
        : Array.isArray(crumbs?.items)
            ? crumbs.items
            : null;

    if (list && list.length > 0) {
        const last = list[list.length - 1];
        return pickNameFromObject(last);
    }

    return extractCategoryFromUrl(pageUrl);
};

const extractBrand = (item) => {
    const core = item?.core || {};
    const fromCore =
        pickString(
            core.brandName,
            pickNameFromObject(core.brand),
            core.brandShortName,
            core.brandLabel,
            core.manufacturer,
            core.manufacturerName,
        ) || null;

    if (fromCore) return fromCore;

    const fromItem =
        pickString(
            item?.brandName,
            pickNameFromObject(item?.brand),
            item?.manufacturer,
            item?.manufacturerName,
        ) || null;

    if (fromItem) return fromItem;

    return inferBrandFromName(
        pickString(core.shortDescription, core.brandSeriesModel, core.skuName, item?.name),
    );
};

const detectBlock = async (page) => {
    try {
        const title = (await page.title()) || '';
        if (/just a moment|attention required|cloudflare/i.test(title)) return true;
    } catch { /* ignore */ }

    try {
        const html = await page.content();
        if (/cf-chl|cloudflare|checking your browser|access denied/i.test(html)) return true;
    } catch { /* ignore */ }

    return false;
};

// ---------- EXTRACTION LOGIC ----------

const extractFromJsonLd = ($) => {
    const scripts = $('script[type="application/ld+json"]');
    const entries = [];

    scripts.each((_, el) => {
        try {
            const content = $(el).html() || '';
            const parsed = JSON.parse(content);
            const asArray = Array.isArray(parsed) ? parsed : parsed['@graph'] || [parsed];
            if (Array.isArray(asArray)) {
                entries.push(...asArray);
            } else {
                entries.push(asArray);
            }
        } catch { /* ignore */ }
    });

    const isProductLike = (e) => {
        if (!e) return false;
        const type = e['@type'] || e.type;
        if (Array.isArray(type)) return type.some(t => typeof t === 'string' && t.toLowerCase().includes('product'));
        return typeof type === 'string' && type.toLowerCase().includes('product');
    };

    const productEntry = entries.find(isProductLike) || entries[0];
    if (!productEntry) return null;

    const offers = Array.isArray(productEntry.offers) ? productEntry.offers[0] : productEntry.offers || {};
    const rating = productEntry.aggregateRating || {};

    return {
        name: productEntry.name || null,
        description_html: productEntry.description || null,
        brand: (productEntry.brand?.name || productEntry.manufacturer?.name) || (typeof productEntry.brand === 'string' ? productEntry.brand : null),
        sku: productEntry.sku || null,
        mpn: productEntry.mpn || null,
        gtin: productEntry.gtin13 || productEntry.gtin || null,
        price: offers.price ? Number(offers.price) : null,
        currency: offers.priceCurrency || null,
        in_stock: typeof offers.availability === 'string' ? offers.availability.toLowerCase().includes('instock') : null,
        rating: rating.ratingValue ? Number(rating.ratingValue) : null,
        reviews: rating.reviewCount ? Number(rating.reviewCount) : null,
        images: Array.isArray(productEntry.image) ? productEntry.image : (productEntry.image ? [productEntry.image] : []),
    };
};

const findProductLinks = ($, base) => {
    const links = new Set();
    $('a[href*="/c/product/"]').each((_, el) => {
        const href = $(el).attr('href');
        // Filter out reviews and other noisy links
        if (href && !href.includes('/reviews') && !href.includes('?')) {
            const abs = toAbs(href, base);
            if (abs && abs.includes('/c/product/')) links.add(abs);
        }
    });
    $('[data-product-url], [data-url]').each((_, el) => {
        const href = $(el).attr('data-product-url') || $(el).attr('data-url');
        if (href && !href.includes('/reviews') && !href.includes('?')) {
            const abs = toAbs(href, base);
            if (abs && abs.includes('/c/product/')) links.add(abs);
        }
    });
    return [...links];
};

const findNextPage = ($, currentUrl) => {
    const nextLink = $('a[data-selenium="paginationNext"], a[rel="next"], a.pagination-next').first().attr('href');
    return nextLink ? toAbs(nextLink, currentUrl) : null;
};

// ---------- MAIN ACTOR ----------

Actor.main(async () => {
    log.info('Actor started ✅ (Robust Playwright Firefox)');

    const input = (await Actor.getInput()) || {};
    log.debug('Input received', {
        url: !!input.url,
        startUrls: Array.isArray(input.startUrls) ? input.startUrls.length : 0
    });

    const {
        startUrls = [],
        url: singleUrl,
        results_wanted = 100,
        max_pages = 50,
        proxyConfiguration: proxyInput,
    } = input;

    const RESULTS_WANTED = clampInt(results_wanted, { min: 1, max: 1000, defaultValue: 100 });
    const MAX_PAGES = clampInt(max_pages, { min: 1, max: 200, defaultValue: 50 });

    const proxyConfiguration = await Actor.createProxyConfiguration(proxyInput);

    let saved = 0;
    const seenDetails = new Set();

    // Prepare initial requests
    const initialRequests = [];
    if (singleUrl) initialRequests.push({ url: singleUrl, userData: { label: 'LIST', pageNo: 1 } });
    if (Array.isArray(startUrls)) {
        for (const item of startUrls) {
            const u = typeof item === 'string' ? item : item.url;
            if (u) initialRequests.push({ url: u, userData: { label: 'LIST', pageNo: 1 } });
        }
    }

    if (initialRequests.length === 0) {
        throw new Error('No starting URLs provided in input. Please specify "url" or "startUrls".');
    }

    const crawler = new PlaywrightCrawler({
        proxyConfiguration,
        launchContext: {
            launcher: firefox,
            launchOptions: { headless: true },
            userAgent: getRandomUserAgent(),
        },
        useSessionPool: true,
        persistCookiesPerSession: true,
        sessionPoolOptions: {
            sessionOptions: {
                maxUsageCount: 5,
                maxErrorScore: 3,
            },
        },
        maxConcurrency: 1, // Max stealth: lower concurrency reduces blocks
        maxRequestRetries: 5, // More retries for transient blocks
        requestHandlerTimeoutSecs: 120, // Longer timeout for slow responses

        preNavigationHooks: [
            async ({ page }) => {
                const viewport = createRandomViewport();
                await page.setViewportSize(viewport);
                await page.emulateMedia({ colorScheme: 'light' });
                await page.setExtraHTTPHeaders({
                    'accept-language': 'en-US,en;q=0.9',
                    'upgrade-insecure-requests': '1',
                });
                await page.addInitScript(() => {
                    // Best-effort webdriver masking
                    try {
                        Object.defineProperty(navigator, 'webdriver', {
                            get: () => undefined,
                        });
                    } catch { /* ignore */ }
                });
                await page.route('**/*', (route) => {
                    const type = route.request().resourceType();
                    // Keep stylesheets to ensure BH sets window.__PRELOADED_DATA.
                    if (['image', 'font', 'media'].includes(type)) {
                        return route.abort();
                    }
                    return route.continue();
                });
            },
        ],

        requestHandler: async ({ page, request, crawler, session }) => {
            if (!request) {
                log.warning('Undefined request object passed to handler');
                return;
            }

            const { label = 'LIST', pageNo = 1 } = request.userData || {};
            log.debug(`Processing ${label}: ${request.url} (Page ${pageNo})`);

            if (saved >= RESULTS_WANTED) {
                log.debug('Results wanted reached, skipping request.');
                return;
            }

            // Human-like delay
            const delay = Math.floor(Math.random() * 2000) + 1000;
            log.debug(`Sleeping for ${delay}ms before processing`);
            await new Promise(r => setTimeout(r, delay));

            try {
                await page.waitForLoadState('load', { timeout: 30000 });
                // We don't need networkidle as the data is injected in the HTML or early JS
            } catch (e) {
                log.warning(`Wait for page load failed: ${e.message}`);
            }

            if (await detectBlock(page)) {
                session?.markBad();
                throw new Error('Blocked by anti-bot protection');
            }

            // Extract data directly from the window global
            const preloadedData = await page
                .waitForFunction(() => window.__PRELOADED_DATA, { timeout: 15000 })
                .then((handle) => handle.jsonValue())
                .catch(async () => {
                    try {
                        return await page.evaluate(() => window.__PRELOADED_DATA);
                    } catch {
                        return null;
                    }
                });

            if (!preloadedData || !preloadedData.ListingStore || !preloadedData.ListingStore.response || !preloadedData.ListingStore.response.data) {
                log.warning(`Failed to find preloaded data on ${request.url}. Falling back to DOM check.`);

                // Fallback: Check if there's any listing items in the DOM anyway
                const html = await page.content().catch(() => '');
                if (/cf-chl|cloudflare|checking your browser|access denied/i.test(html)) {
                    session?.markBad();
                    throw new Error('Blocked by anti-bot protection');
                }
                const $ = cheerio.load(html);
                const domItems = extractListingItemsFromDom($, request.url);
                log.debug(`DOM Fallback: Extracted ${domItems.length} items.`);

                const toPush = [];
                for (const product of domItems) {
                    if (saved >= RESULTS_WANTED) break;
                    if (product?.name) {
                        toPush.push(product);
                        saved++;
                    }
                }

                if (toPush.length > 0) {
                    await Dataset.pushData(toPush);
                    log.info(`Saved ${toPush.length} products. Total saved: ${saved}/${RESULTS_WANTED}`);
                }

                // Pagination fallback: advance by /pn/{page}
                if (saved < RESULTS_WANTED && pageNo < MAX_PAGES && domItems.length > 0) {
                    const nextPageNo = pageNo + 1;
                    const nextUrl = buildNextPageUrl(request.url, nextPageNo);
                    if (nextUrl) {
                        log.info(`Queueing next page ${nextPageNo}`);
                        await crawler.addRequests([{
                            url: nextUrl,
                            userData: { label: 'LIST', pageNo: nextPageNo },
                        }]);
                    }
                }
                return;
            }

            const listingData = preloadedData.ListingStore.response.data || {};
            const items = listingData.items || [];
            const listingCategory = extractCategoryName(listingData, request.url);
            const pageNumber = Number(listingData.pageNumber || pageNo) || pageNo;
            const itemsPerPage = Number(listingData.itemsPerPage || items.length) || items.length || 0;
            const totalCount = Number(listingData.count) || null;
            const totalPages = totalCount && itemsPerPage ? Math.ceil(totalCount / itemsPerPage) : null;
            log.debug(`Extracted ${items.length} items from preloaded data.`);

            const toPush = [];
            for (const item of items) {
                if (saved >= RESULTS_WANTED) break;

                const product = {
                    name: item.core?.shortDescription || item.core?.brandSeriesModel || null,
                    brand: extractBrand(item),
                    price: item.priceInfo?.price ? Number(item.priceInfo.price) : null,
                    currency: item.priceInfo?.currencyCode || 'USD',
                    category: listingCategory,
                    in_stock: item.availabilityInfo?.status === 'IN_STOCK',
                    reviews: item.reviewInfo?.reviewCount ? Number(item.reviewInfo.reviewCount) : 0,
                    featured_image: item.mainImage?.detail?.url || null,
                    images: item.mainImage?.detail?.url ? [item.mainImage.detail.url] : [],
                    description_text: item.core?.shortDescription || null,
                    url: item.core?.detailsUrl ? toAbs(item.core.detailsUrl, request.url) : null,
                    sku: item.itemKey?.skuNo || null,
                    bhId: item.core?.itemCode || null,
                    _source: 'bhphotovideo.com'
                };

                if (product.name) {
                    toPush.push(product);
                    saved++;
                }
            }

            if (toPush.length > 0) {
                await Dataset.pushData(toPush);
                log.info(`Saved ${toPush.length} products. Total saved: ${saved}/${RESULTS_WANTED}`);
            }

            // Pagination
            if (saved < RESULTS_WANTED && pageNumber < MAX_PAGES) {
                let nextPageNo = pageNumber + 1;
                if (totalPages && nextPageNo > totalPages) nextPageNo = null;

                let nextPageUrl = nextPageNo ? buildNextPageUrl(request.url, nextPageNo) : null;

                if (!nextPageUrl) {
                    const html = await page.content().catch(() => '');
                    const $ = cheerio.load(html);
                    nextPageUrl = findNextPage($, request.url);
                    if (nextPageUrl) {
                        nextPageNo = pageNumber + 1;
                    }
                }

                if (nextPageUrl) {
                    log.info(`Queueing next page ${nextPageNo}${totalPages ? `/${totalPages}` : ''}`);
                    await crawler.addRequests([{
                        url: nextPageUrl,
                        userData: { label: 'LIST', pageNo: nextPageNo }
                    }]);
                }
            }
        },

        failedRequestHandler: async ({ request, log: crawlerLog }, error) => {
            if (request) {
                crawlerLog.error(`Request ${request.url} failed: ${error.message}`);
            } else {
                crawlerLog.error(`Unknown request failed: ${error.message}`);
            }
        },
    });

    log.info(`Starting crawl with ${initialRequests.length} requests`);
    await crawler.run(initialRequests);
    log.info('Actor finished ✅');
});
