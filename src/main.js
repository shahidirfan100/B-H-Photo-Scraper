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
const DEFAULT_START_URL = 'https://www.bhphotovideo.com/c/buy/Digital-Cameras/ci/9811/N/4288586282';

const getRandomUserAgent = () => USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];

const clampInt = (value, { min, max, defaultValue }) => {
    const num = Number.isFinite(Number(value)) ? Number(value) : defaultValue;
    return Math.min(max, Math.max(min, num));
};

const parseResultsLimit = (value, defaultValue = 20) => {
    if (value === undefined) return defaultValue;
    if (value === null || value === '') return null;

    const num = Number(value);
    if (!Number.isFinite(num)) return defaultValue;

    const intNum = Math.floor(num);
    if (intNum <= 0) return null;
    return intNum;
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

const decodeHtmlEntities = (value) => {
    if (!value || typeof value !== 'string') return value;
    return value
        .replace(/&quot;/g, '"')
        .replace(/&#34;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>');
};

const extractPreloadedDataFromHtml = (html) => {
    if (!html || typeof html !== 'string') return null;

    // B&H embeds JSON in a data attribute on .bh-preloaded-data
    const attrMatch = html.match(/class=["']bh-preloaded-data["'][^>]*data-data=(["'])([\s\S]*?)\1/i);
    if (attrMatch?.[2]) {
        try {
            const decoded = decodeHtmlEntities(attrMatch[2]);
            return JSON.parse(decoded);
        } catch { /* ignore */ }
    }

    // Legacy fallbacks: window globals
    const patterns = [
        /window\.__PRELOADED_DATA__\s*=\s*({[\s\S]*?})\s*;/,
        /window\.__PRELOADED_STATE__\s*=\s*({[\s\S]*?})\s*;/,
        /window\.__INITIAL_STATE__\s*=\s*({[\s\S]*?})\s*;/,
    ];

    for (const pattern of patterns) {
        const match = html.match(pattern);
        if (match?.[1]) {
            try {
                return JSON.parse(match[1]);
            } catch { /* ignore */ }
        }
    }

    return null;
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

const pickFromSrcset = (srcset) => {
    if (!srcset || typeof srcset !== 'string') return null;
    if (srcset.includes(',')) {
        const last = srcset.split(',').pop()?.trim();
        return last ? last.split(' ')[0] : null;
    }
    if (srcset.includes(' ')) return srcset.trim().split(' ')[0];
    return srcset.trim();
};

const normalizeImageUrl = (src, baseUrl) => {
    if (!src || typeof src !== 'string') return null;
    const normalizedSrc = pickFromSrcset(src) || src;

    // Handle Cloudflare CDN prefix (e.g., /cdn-cgi/image/fit=scale-down,width=345/https://...)
    if (normalizedSrc.includes('/cdn-cgi/image/')) {
        const httpsIndex = normalizedSrc.indexOf('https://');
        if (httpsIndex > 0) {
            return normalizedSrc.slice(httpsIndex);
        }
    }

    // Handle URLs that already start with http
    const httpIdx = normalizedSrc.indexOf('http');
    if (httpIdx >= 0) return normalizedSrc.slice(httpIdx);

    // Handle relative URLs
    return toAbs(normalizedSrc, baseUrl);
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

const normalizeStockToken = (value) => {
    if (!value || typeof value !== 'string') return '';
    return value
        .trim()
        .toUpperCase()
        .replace(/[^\w\s-]/g, '')
        .replace(/[\s-]+/g, '_');
};

const normalizeStockText = (value) => {
    if (!value || typeof value !== 'string') return '';
    return value
        .toUpperCase()
        .replace(/[-_]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
};

const textIncludesAny = (text, patterns) => patterns.some((pattern) => text.includes(pattern));

const stockStateToInStock = (stockAvailability) => {
    if (!stockAvailability) return null;
    if (['in_stock', 'limited_stock'].includes(stockAvailability)) return true;
    if (['out_of_stock', 'discontinued', 'coming_soon', 'preorder', 'backorder', 'special_order'].includes(stockAvailability)) return false;
    return null;
};

const resolveStockAvailability = ({
    status,
    message,
    description,
    inStockFlag,
    fallbackText,
} = {}) => {
    const normalizedStatus = normalizeStockToken(status);
    const normalizedText = normalizeStockText(
        [message, description, fallbackText].filter(Boolean).join(' | '),
    );

    // Prefer explicit message/description, because B&H can report IN_STOCK with a contradictory status message.
    if (normalizedText) {
        if (textIncludesAny(normalizedText, ['DISCONTINUED', 'NO LONGER AVAILABLE'])) {
            return { stock_availability: 'discontinued', in_stock: false };
        }
        if (textIncludesAny(normalizedText, ['COMING SOON', 'ARRIVING SOON', 'SOON AVAILABLE'])) {
            return { stock_availability: 'coming_soon', in_stock: false };
        }
        if (textIncludesAny(normalizedText, ['PREORDER', 'PRE-ORDER', 'PRE ORDER'])) {
            return { stock_availability: 'preorder', in_stock: false };
        }
        if (textIncludesAny(normalizedText, ['BACKORDER', 'BACK ORDER', 'MORE ON THE WAY'])) {
            return { stock_availability: 'backorder', in_stock: false };
        }
        if (textIncludesAny(normalizedText, ['SPECIAL ORDER'])) {
            return { stock_availability: 'special_order', in_stock: false };
        }
        if (textIncludesAny(normalizedText, ['OUT OF STOCK', 'TEMPORARILY OUT OF STOCK', 'SOLD OUT', 'UNAVAILABLE', 'NOT AVAILABLE'])) {
            return { stock_availability: 'out_of_stock', in_stock: false };
        }
        if (/\b(LOW STOCK|LIMITED STOCK|ONLY \d+\s+LEFT|FEW LEFT|LEFT IN STOCK)\b/.test(normalizedText)) {
            return { stock_availability: 'limited_stock', in_stock: true };
        }
        if (textIncludesAny(normalizedText, ['IN STOCK', 'AVAILABLE NOW', 'READY TO SHIP', 'SHIPS TODAY'])) {
            return { stock_availability: 'in_stock', in_stock: true };
        }
    }

    const statusMap = {
        IN_STOCK: 'in_stock',
        AVAILABLE: 'in_stock',
        SHIPS_TODAY: 'in_stock',
        LOW_STOCK: 'limited_stock',
        LIMITED_STOCK: 'limited_stock',
        OUT_OF_STOCK: 'out_of_stock',
        TEMPORARILY_OUT_OF_STOCK: 'out_of_stock',
        SOLD_OUT: 'out_of_stock',
        NOT_AVAILABLE: 'out_of_stock',
        UNAVAILABLE: 'out_of_stock',
        DISCONTINUED: 'discontinued',
        PREORDER: 'preorder',
        PRE_ORDER: 'preorder',
        BACKORDER: 'backorder',
        BACKORDERED: 'backorder',
        SPECIAL_ORDER: 'special_order',
        COMING_SOON: 'coming_soon',
        ARRIVING_SOON: 'coming_soon',
        NEW_ITEM_COMING_SOON: 'coming_soon',
    };

    const stockAvailability = statusMap[normalizedStatus] || null;
    if (stockAvailability) {
        return {
            stock_availability: stockAvailability,
            in_stock: stockStateToInStock(stockAvailability),
        };
    }

    if (typeof inStockFlag === 'boolean') {
        return {
            stock_availability: inStockFlag ? 'in_stock' : 'out_of_stock',
            in_stock: inStockFlag,
        };
    }

    return { stock_availability: 'unknown', in_stock: null };
};

const pushImageUrl = (collector, url, baseUrl) => {
    const normalized = normalizeImageUrl(url, baseUrl);
    if (normalized) collector.push(normalized);
};

const addImageVariant = (collector, img, baseUrl) => {
    if (!img) return;

    if (Array.isArray(img)) {
        img.forEach((entry) => addImageVariant(collector, entry, baseUrl));
        return;
    }

    if (typeof img === 'string') {
        pushImageUrl(collector, img, baseUrl);
        return;
    }

    if (typeof img === 'object') {
        // If this object wraps nested images, unpack them
        if (Array.isArray(img.images)) {
            img.images.forEach((entry) => addImageVariant(collector, entry, baseUrl));
        }

        const ordered = [
            img.seo?.url,
            img.detail?.url,
            img.default?.url,
            img.medium?.url,
            img.listing?.url,
            img.thumbnail?.url,
            img.url,
        ];

        ordered.forEach((entry) => pushImageUrl(collector, entry, baseUrl));

        if (Array.isArray(img.largeImages)) {
            img.largeImages.forEach((entry) => addImageVariant(collector, entry, baseUrl));
        }
    }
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

        // Enhanced image extraction - try multiple sources and resolutions
        const imgSrc = card.find('[data-selenium="miniProductPageImg"]').attr('src')
            || card.find('[data-selenium="miniProductPageImg"]').attr('data-src')
            || card.find('img[data-selenium="miniProductPageImg"]').attr('data-original')
            || card.find('img').first().attr('src')
            || card.find('img').first().attr('data-src')
            || card.find('source').first().attr('srcset');

        let featured_image = normalizeImageUrl(imgSrc, baseUrl);

        // Fallback: Check for generic image inside the card if specific selectors failed
        if (!featured_image) {
            const genericImg = card.find('img').filter((i, el) => {
                const src = $(el).attr('src') || $(el).attr('data-src');
                return src && src.includes('images');
            }).first();
            const genericSrc = genericImg.attr('src') || genericImg.attr('data-src');
            featured_image = normalizeImageUrl(genericSrc, baseUrl);
        }

        // Collect all image variations
        const allImages = [];
        if (featured_image) allImages.push(featured_image);
        // Try to get higher res version by replacing resolution in URL
        if (featured_image) {
            const largerImg = featured_image.replace(/images\d+x\d+/, 'images500x500');
            if (largerImg !== featured_image) allImages.push(largerImg);
        }

        const priceWhole = card.find('[data-selenium="uppedDecimalPriceFirst"]').first().text();
        const priceFrac = card.find('[data-selenium="uppedDecimalPriceSecond"]').first().text();
        const price = parsePriceParts(priceWhole, priceFrac);

        // Enhanced SKU/bhId extraction
        const skuInfo = card.find('[data-selenium="miniProductPageProductSkuInfo"]').text()
            || card.find('.sku-info').text()
            || card.find('[class*="sku"]').text();
        const bhId = parseBhIdFromSkuInfo(skuInfo);

        // Enhanced stock status extraction - try multiple selectors
        const stockText = [
            card.find('[data-selenium="miniProductPageBuyBoxStockAvailabilityText"]').first().text(),
            card.find('[data-selenium="stockAvailability"]').first().text(),
            card.find('[data-selenium="miniProductPageShipping"]').first().text(),
            card.find('.stock-availability').first().text(),
            card.find('[class*="availability"]').first().text(),
            card.find('[class*="stock"]').first().text(),
        ]
            .filter(Boolean)
            .join(' | ')
            .trim();

        const stockResolution = resolveStockAvailability({ message: stockText });

        // Enhanced reviews extraction
        const reviewsText = card.find('[data-selenium="miniProductPageProductRating"]').text()
            || card.find('.reviews-count').text()
            || card.find('[class*="review"]').text()
            || '';
        const reviewsMatch = reviewsText.match(/(\d+)\s*(review|rating)/i);
        const reviews = reviewsMatch ? Number(reviewsMatch[1]) : 0;

        items.push({
            name: name || null,
            brand: inferBrandFromName(name),
            price,
            currency: 'USD',
            category: extractCategoryFromUrl(baseUrl),
            in_stock: stockResolution.in_stock,
            stock_availability: stockResolution.stock_availability,
            reviews,
            featured_image,
            images: [...new Set(allImages.filter(Boolean))],
            description_text: name || null,
            url,
            sku: parseSkuFromUrl(url),
            bhId,
            stock_message: stockText || null,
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
    // Priority 0: Check mainCategory (new B&H structure)
    if (data?.mainCategory?.name) {
        return data.mainCategory.name.trim();
    }

    // Priority 1: Try categoryName at root level first
    if (data?.categoryName && typeof data.categoryName === 'string') {
        const cleaned = data.categoryName.trim();
        if (cleaned) return cleaned;
    }

    // Priority 2: Try categoryHeader
    const categoryHeader = data?.categoryHeader;
    if (categoryHeader) {
        const headerName = pickString(
            categoryHeader.name,
            categoryHeader.title,
            categoryHeader.displayName,
            categoryHeader.label
        );
        if (headerName) return headerName;
    }

    // Priority 3: Try breadcrumbs (most reliable for category path)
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
        // Get the last breadcrumb (most specific category)
        const last = list[list.length - 1];
        const categoryName = pickNameFromObject(last);
        if (categoryName) return categoryName;
    }

    // Priority 4: Try other category fields
    const fallback = pickString(
        pickNameFromObject(data?.category),
        pickNameFromObject(data?.categoryInfo),
        pickNameFromObject(data?.categoryData),
        pickNameFromObject(data?.pageMeta?.category),
    );
    if (fallback) return fallback;

    // Priority 5: Fallback to URL parsing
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

const normalizeInputStartUrls = ({ startUrls, url }) => {
    const normalized = [];

    if (Array.isArray(startUrls)) {
        for (const entry of startUrls) {
            const candidate = typeof entry === 'string' ? entry : entry?.url;
            if (typeof candidate === 'string' && candidate.trim()) {
                normalized.push(candidate.trim());
            }
        }
    }

    if (typeof url === 'string' && url.trim()) {
        normalized.push(url.trim());
    }

    return [...new Set(normalized)];
};

// ---------- MAIN ACTOR ----------

Actor.main(async () => {
    await Actor.init();
    log.info('Actor started ✅ (Robust Playwright Firefox)');

    const input = (await Actor.getInput()) || {};
    log.debug('Input received', {
        startUrls: input.startUrls,
        hasStartUrls: !!input.startUrls,
        url: input.url,
        hasUrl: !!input.url,
        inputKeys: Object.keys(input)
    });

    const {
        startUrls,
        url,
        results_wanted,
        max_pages = 3,
        proxyConfiguration: proxyInput,
    } = input;

    const resultsLimit = parseResultsLimit(results_wanted, 20);
    const RESULTS_WANTED = resultsLimit ?? Number.POSITIVE_INFINITY;
    const resultsTargetLabel = Number.isFinite(RESULTS_WANTED) ? RESULTS_WANTED : 'unlimited';
    const MAX_PAGES = clampInt(max_pages, { min: 1, max: 200, defaultValue: 3 });
    log.info(`Run limits: products=${resultsTargetLabel}, max_pages=${MAX_PAGES}`);

    const proxyConfiguration = await Actor.createProxyConfiguration(proxyInput);

    let saved = 0;
    const seenDetails = new Set();

    // Prepare initial requests
    const inputUrls = normalizeInputStartUrls({ startUrls, url });
    if (inputUrls.length === 0) {
        log.warning(`No start URL in input, using fallback prefill URL: ${DEFAULT_START_URL}`);
        inputUrls.push(DEFAULT_START_URL);
    }

    const initialRequests = inputUrls
        .filter((candidateUrl) => /^https?:\/\//i.test(candidateUrl))
        .map((candidateUrl) => ({ url: candidateUrl, userData: { label: 'LIST', pageNo: 1 } }));

    if (initialRequests.length === 0) throw new Error('No valid starting URLs provided in input.');

    const crawler = new PlaywrightCrawler({
        proxyConfiguration,
        launchContext: {
            launcher: firefox,
            launchOptions: {
                headless: true,
                args: [
                    '--disable-blink-features=AutomationControlled',
                    '--ignore-certificate-errors',
                ],
                ignoreHTTPSErrors: true,
            },
            userAgent: getRandomUserAgent(),
        },
        useSessionPool: true,
        persistCookiesPerSession: true,
        sessionPoolOptions: {
            sessionOptions: {
                maxUsageCount: 15,
                maxErrorScore: 3,
            },
        },
        maxConcurrency: 3, // Safe concurrency to avoid blocking
        maxRequestRetries: 3,
        requestHandlerTimeoutSecs: 180,
        navigationTimeoutSecs: 60,

        preNavigationHooks: [
            async ({ page, request }) => {
                const viewport = createRandomViewport();
                await page.setViewportSize(viewport);
                await page.emulateMedia({ colorScheme: 'light' });

                // Enhanced stealth headers with referer for pagination
                const headers = {
                    'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
                    'accept-language': 'en-US,en;q=0.9',
                    'accept-encoding': 'gzip, deflate, br',
                    'upgrade-insecure-requests': '1',
                    'sec-fetch-dest': 'document',
                    'sec-fetch-mode': 'navigate',
                    'sec-fetch-site': 'same-origin',
                    'sec-fetch-user': '?1',
                    'cache-control': 'max-age=0',
                };

                // Add referer for pagination requests
                if (request.userData?.pageNo && request.userData.pageNo > 1) {
                    const prevPage = request.userData.pageNo - 1;
                    if (prevPage === 1) {
                        // First page doesn't have /pn/ in URL
                        headers['referer'] = request.url.replace(/\/pn\/\d+\/?$/, '');
                    } else {
                        headers['referer'] = buildNextPageUrl(request.url.replace(/\/pn\/\d+\/?$/, ''), prevPage);
                    }
                }

                await page.setExtraHTTPHeaders(headers);

                // Advanced webdriver masking
                await page.addInitScript(() => {
                    // Remove webdriver property
                    Object.defineProperty(navigator, 'webdriver', {
                        get: () => undefined,
                    });

                    // Mock plugins
                    Object.defineProperty(navigator, 'plugins', {
                        get: () => [1, 2, 3, 4, 5],
                    });

                    // Mock languages
                    Object.defineProperty(navigator, 'languages', {
                        get: () => ['en-US', 'en'],
                    });

                    // Override permissions
                    const originalQuery = window.navigator.permissions.query;
                    window.navigator.permissions.query = (parameters) => (
                        parameters.name === 'notifications' ?
                            Promise.resolve({ state: Notification.permission }) :
                            originalQuery(parameters)
                    );
                });

                await page.route('**/*', (route) => {
                    const type = route.request().resourceType();
                    // Block unnecessary resources for speed
                    if (['image', 'font', 'media', 'stylesheet'].includes(type)) {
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

            // Optimized human-like delay (longer for pagination)
            const isFirstPage = pageNo === 1;
            const delay = isFirstPage
                ? Math.floor(Math.random() * 500) + 300
                : Math.floor(Math.random() * 1500) + 1000;
            await new Promise(r => setTimeout(r, delay));

            try {
                // Wait for DOM and then a bit more for JS to execute
                await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
                // Additional short wait for __PRELOADED_DATA to be set
                await new Promise(r => setTimeout(r, 500));
            } catch (e) {
                log.warning(`Wait for page load failed: ${e.message}`);
            }

            if (await detectBlock(page)) {
                session?.markBad();
                throw new Error('Blocked by anti-bot protection');
            }

            // Extract data directly from preloaded DOM payloads
            let preloadedData = null;
            let html = '';
            try {
                preloadedData = await page.evaluate(() => {
                    const el = document.querySelector('.bh-preloaded-data');
                    if (!el) return null;
                    try {
                        return JSON.parse(el.getAttribute('data-data'));
                    } catch {
                        return null;
                    }
                });
                if (preloadedData) log.debug('Found preloaded data in .bh-preloaded-data');
            } catch (e) {
                log.debug(`Preloaded data evaluation failed: ${e.message}`);
            }

            // Fallback: parse HTML for embedded data or legacy globals
            try {
                html = await page.content();
                if (!preloadedData && html) {
                    preloadedData = extractPreloadedDataFromHtml(html);
                    if (preloadedData) log.debug('Extracted preloaded data from HTML source');
                }
            } catch (e) {
                log.warning(`Error reading HTML for preloaded data: ${e.message}`);
            }

            // Final fallback: window globals (legacy)
            if (!preloadedData) {
                try {
                    preloadedData = await page.evaluate(() =>
                        window.__PRELOADED_DATA__ || window.__PRELOADED_STATE__ || window.__INITIAL_STATE__,
                    );
                } catch { /* ignore */ }
            }

            if (!preloadedData || !preloadedData.ListingStore || !preloadedData.ListingStore.response || !preloadedData.ListingStore.response.data) {
                log.debug(`No preloaded data structure. Has __PRELOADED_DATA: ${!!preloadedData}`);
                log.warning(`Failed to find preloaded data on ${request.url}. Falling back to DOM check.`);

                // Use already fetched HTML or get it if not available
                if (!html) html = await page.content().catch(() => '');

                // Fallback: Check if there's any listing items in the DOM anyway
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
                    log.info(`Saved ${toPush.length} products. Total saved: ${saved}/${resultsTargetLabel}`);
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

                // Enhanced image extraction - include all resolutions and fallbacks
                const allImages = [];
                addImageVariant(allImages, item.mainImage, request.url);
                addImageVariant(allImages, item.image, request.url);
                addImageVariant(allImages, item.core?.image, request.url);
                addImageVariant(allImages, item.core?.productImage, request.url);
                addImageVariant(allImages, item.images, request.url);
                addImageVariant(allImages, item.imageInfo?.images, request.url);

                const uniqueImages = [...new Set(allImages.filter(Boolean))];

                // Enhanced stock status - B&H uses stockInfo.status
                // Possible values: "IN_STOCK", "OUT_OF_STOCK", "BACKORDERED", "PREORDER", "DISCONTINUED"
                // Note: "IN_STOCK" might still show "Temporarily Out of Stock" in statusMessage
                const stockStatus = item.stockInfo?.status || item.availabilityInfo?.status || item.availability?.status || null;
                const stockMessage = item.stockInfo?.statusMessage || item.availabilityInfo?.statusMessage || item.availability?.statusMessage || null;
                const stockDescription = item.stockInfo?.statusDescription || item.availabilityInfo?.statusDescription || item.availability?.statusDescription || null;
                const stockInStockFlag = item.stockInfo?.inStock ?? item.availabilityInfo?.inStock ?? item.availability?.inStock ?? null;
                const stockResolution = resolveStockAvailability({
                    status: stockStatus,
                    message: stockMessage,
                    description: stockDescription,
                    inStockFlag: stockInStockFlag,
                });

                const product = {
                    name: item.core?.shortDescription || item.core?.brandSeriesModel || item.name || null,
                    brand: extractBrand(item),
                    price: item.priceInfo?.price ? Number(item.priceInfo.price) : null,
                    currency: item.priceInfo?.currencyCode || 'USD',
                    price_strikethrough: item.priceInfo?.strikethroughPrice ? Number(item.priceInfo.strikethroughPrice) : null,
                    price_grayed: item.priceInfo?.grayedOutPrice ? Number(item.priceInfo.grayedOutPrice) : null,
                    price_currency_display: item.priceInfo?.currencyPrice || null,
                    price_savings: item.priceInfo?.savings || null,
                    price_map_message: item.priceInfo?.mapMessage || null,
                    category: listingCategory,
                    category_path: Array.isArray(item.categoryInfo?.primaryCategoryPath)
                        ? item.categoryInfo.primaryCategoryPath.map((c) => ({
                            id: c?.id ?? null,
                            name: c?.name ?? null,
                            url: c?.url ? toAbs(c.url, request.url) : null,
                        }))
                        : null,
                    in_stock: stockResolution.in_stock,
                    stock_availability: stockResolution.stock_availability,
                    reviews: item.reviewInfo?.reviewCount
                        ? Number(item.reviewInfo.reviewCount)
                        : (item.reviewsStats?.reviewCount
                            ? Number(item.reviewsStats.reviewCount)
                            : (item.reviewCount ? Number(item.reviewCount) : 0)),
                    rating: item.reviewsStats?.reviewRating ? Number(item.reviewsStats.reviewRating) : null,
                    featured_image: uniqueImages[0] || null,
                    images: uniqueImages,
                    description_text: item.core?.shortDescription || item.description || null,
                    url: item.core?.detailsUrl ? normalizeProductUrl(toAbs(item.core.detailsUrl, request.url)) : null,
                    bitly_url: item.core?.bitlyUrl ? toAbs(item.core.bitlyUrl, request.url) : null,
                    sku: item.itemKey?.skuNo || item.sku || null,
                    bhId: item.core?.itemCode || item.itemCode || item.bhId || null,
                    mpn: item.core?.manufacturerCatalogNumber || null,
                    brand_series_model: item.core?.brandSeriesModel || null,
                    is_download: item.core?.isDownload ?? null,
                    is_bh_kit: item.core?.isBHKit ?? null,
                    is_j_kit: item.core?.isJKit ?? null,
                    is_gift_card: item.core?.isGiftCard ?? null,
                    is_mfr_bundle: item.core?.isMfrBundle ?? null,
                    has_essential_kits: item.core?.hasEssentialKits ?? null,
                    is_used: item.core?.isUsed ?? null,
                    quantity: item.quantityInfo || null,
                    buying_options: item.buyingOptions || null,
                    promotions: item.promotions || null,
                    rebates: item.rebates || null,
                    flags: item.flags || null,
                    condition_flags: item.conditionFlags || null,
                    notes: item.notesInfo || null,
                    selling_points: Array.isArray(item.sellingPoints)
                        ? item.sellingPoints.map((p) => p?.description).filter(Boolean)
                        : null,
                    shipping: item.shippingInfo || null,
                    stock_status: stockStatus,
                    stock_message: stockMessage,
                    stock_description: stockDescription,
                    store_info: item.storeInfo || null,
                    leasing: item.leasing || null,
                    financing: item.financing || null,
                    _source: 'bhphotovideo.com'
                };

                if (product.name) {
                    toPush.push(product);
                    saved++;
                }
            }

            if (toPush.length > 0) {
                await Dataset.pushData(toPush);
                log.info(`Saved ${toPush.length} products. Total saved: ${saved}/${resultsTargetLabel}`);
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
