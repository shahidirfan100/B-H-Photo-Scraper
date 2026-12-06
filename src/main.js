import { Actor, Dataset, log } from 'apify';
import { Impit } from 'impit';
import { chromium } from 'playwright';

import { parseListingStateFromHtml } from './listing-html.js';
import { isSupportedListingUrl } from './listing-urls.js';

const CHROME_EXECUTABLE_PATH = process.env.APIFY_CHROME_EXECUTABLE_PATH || undefined;

// Cloudflare serves the SSR listing payload to the Firefox and okhttp TLS
// fingerprints and challenges the Chrome ones, so the fast path uses HTTP and
// the browser is only a fallback for IPs that get challenged anyway.
const HTTP_PROFILES = ['firefox', 'okhttp'];
const HTTP_ATTEMPTS_PER_PROFILE = 3;
const HTTP_RETRY_BASE_DELAY_MS = 700;
const LISTING_STATE_TIMEOUT_MS = 20000;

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

const pickString = (...values) => {
    for (const value of values) {
        if (typeof value !== 'string') continue;

        const trimmed = value.trim();
        if (trimmed) return trimmed;
    }

    return null;
};

const pickNameFromObject = (value) => {
    if (!value) return null;
    if (typeof value === 'string') return pickString(value);
    if (typeof value === 'object')
        return pickString(value.name, value.label, value.title, value.displayName, value.value);
    return null;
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

    if (normalizedSrc.includes('/cdn-cgi/image/')) {
        const httpsIndex = normalizedSrc.indexOf('https://');
        if (httpsIndex > 0) return normalizedSrc.slice(httpsIndex);
    }

    const httpIndex = normalizedSrc.indexOf('http');
    if (httpIndex >= 0) return normalizedSrc.slice(httpIndex);

    return toAbs(normalizedSrc, baseUrl);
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

    if (typeof img !== 'object') return;

    if (Array.isArray(img.images)) img.images.forEach((entry) => addImageVariant(collector, entry, baseUrl));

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

    if (Array.isArray(img.largeImages)) img.largeImages.forEach((entry) => addImageVariant(collector, entry, baseUrl));
};

const inferBrandFromName = (name) => {
    if (!name) return null;

    let cleaned = String(name).replace(/\s+/g, ' ').trim();
    if (!cleaned) return null;

    const prefixRe =
        /^(used|refurbished|open box|pre-owned|preowned|previously owned|demo|like-new|factory refurbished)\s+/i;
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
        if (!match?.[1]) return null;
        return decodeURIComponent(match[1]).replace(/-/g, ' ').trim() || null;
    } catch {
        return null;
    }
};

const extractCategoryName = (listingData, pageUrl) => {
    if (listingData?.mainCategory?.name) return listingData.mainCategory.name.trim();

    if (typeof listingData?.categoryName === 'string') {
        const cleaned = listingData.categoryName.trim();
        if (cleaned) return cleaned;
    }

    const crumbs =
        listingData?.breadcrumbs ||
        listingData?.breadCrumbs ||
        listingData?.breadcrumbList ||
        listingData?.breadCrumbList ||
        listingData?.breadcrumb ||
        null;

    let list = null;
    if (Array.isArray(crumbs)) {
        list = crumbs;
    } else if (Array.isArray(crumbs?.items)) {
        list = crumbs.items;
    }

    if (list?.length) {
        const last = list[list.length - 1];
        const crumbName = pickNameFromObject(last);
        if (crumbName) return crumbName;
    }

    const fallback = pickString(
        pickNameFromObject(listingData?.category),
        pickNameFromObject(listingData?.categoryInfo),
        pickNameFromObject(listingData?.categoryData),
        pickNameFromObject(listingData?.pageMeta?.category),
    );

    if (fallback) return fallback;
    return extractCategoryFromUrl(pageUrl);
};

const extractBrand = (item) => {
    const core = item?.core || {};

    const fromCore = pickString(
        core.brandName,
        pickNameFromObject(core.brand),
        core.brandShortName,
        core.brandLabel,
        core.manufacturer,
        core.manufacturerName,
    );

    if (fromCore) return fromCore;

    const fromItem = pickString(
        item?.brandName,
        pickNameFromObject(item?.brand),
        item?.manufacturer,
        item?.manufacturerName,
    );

    if (fromItem) return fromItem;

    return inferBrandFromName(pickString(core.shortDescription, core.brandSeriesModel, core.skuName, item?.name));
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

    return value.toUpperCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
};

const textIncludesAny = (text, patterns) => patterns.some((pattern) => text.includes(pattern));

const stockStateToInStock = (stockAvailability) => {
    if (!stockAvailability) return null;
    if (['in_stock', 'limited_stock'].includes(stockAvailability)) return true;

    if (
        ['out_of_stock', 'discontinued', 'coming_soon', 'preorder', 'backorder', 'special_order'].includes(
            stockAvailability,
        )
    ) {
        return false;
    }

    return null;
};

const resolveStockAvailability = ({ status, message, description, inStockFlag, fallbackText } = {}) => {
    const normalizedStatus = normalizeStockToken(status);
    const normalizedText = normalizeStockText([message, description, fallbackText].filter(Boolean).join(' | '));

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

        if (
            textIncludesAny(normalizedText, [
                'OUT OF STOCK',
                'TEMPORARILY OUT OF STOCK',
                'SOLD OUT',
                'UNAVAILABLE',
                'NOT AVAILABLE',
            ])
        ) {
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

const normalizeInputStartUrls = ({ startUrls }) => {
    const normalized = [];

    if (Array.isArray(startUrls)) {
        for (const entry of startUrls) {
            const candidate = typeof entry === 'string' ? entry : entry?.url;
            if (typeof candidate === 'string' && candidate.trim()) normalized.push(candidate.trim());
        }
    }

    return [...new Set(normalized)];
};

const buildPaginatedListingUrl = (rawUrl, pageNumber) => {
    if (!rawUrl || !Number.isFinite(pageNumber) || pageNumber <= 0) return rawUrl;

    try {
        const u = new URL(rawUrl);
        let path = u.pathname.replace(/\/pn\/\d+\/?$/i, '');
        if (path.endsWith('/')) path = path.slice(0, -1);

        u.pathname = pageNumber > 1 ? `${path}/pn/${pageNumber}` : path || '/';

        return u.toString();
    } catch {
        return rawUrl;
    }
};

// Runs inside the page. The listing store is exposed as a JS global on healthy
// pages and only as SSR data in the preloaded div when hydration does not run.
const readListingState = () => {
    // eslint-disable-next-line no-underscore-dangle -- B&H page global
    const fromGlobal = window.__PRELOADED_DATA?.ListingStore?.state?.response?.data;
    if (fromGlobal && Array.isArray(fromGlobal.items)) return fromGlobal;

    for (const element of document.querySelectorAll('.bh-preloaded-data[data-data]')) {
        try {
            const fromAttribute = JSON.parse(element.getAttribute('data-data'))?.ListingStore?.state?.response?.data;
            if (fromAttribute && Array.isArray(fromAttribute.items)) return fromAttribute;
        } catch {
            // A preloaded block that is not JSON is not the listing store.
        }
    }

    return null;
};

const waitForListingState = async (page, timeout) => {
    try {
        await page.waitForFunction(readListingState, undefined, { timeout });
    } catch {
        return null;
    }

    return page.evaluate(readListingState).catch(() => null);
};

const loadListingState = async (page, url, maxAttempts = 2) => {
    let statusCode = 0;
    let blocked = false;
    let title = '';

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
            const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: LISTING_STATE_TIMEOUT_MS });
            statusCode = response?.status() ?? 0;
        } catch (error) {
            log.warning(`Navigation to ${url} failed: ${error.message.split('\n')[0]}`);
            await page.waitForTimeout(2000);
            continue;
        }

        const listingData = await waitForListingState(page, 10000);
        if (listingData) {
            return { statusCode, listingData, blocked: false };
        }

        title = await page.title().catch(() => '');
        blocked = /just a moment|access denied|attention required/i.test(title);
        if (!blocked) break;

        // The challenge solves itself in a real browser; a fresh request then gets the page.
        log.warning(`Cloudflare challenge on ${url}, retry ${attempt + 1}/${maxAttempts}`);
        await page.waitForTimeout(2000);
    }

    return { statusCode, listingData: null, blocked, title };
};

const sleep = (ms) =>
    new Promise((resolve) => {
        setTimeout(resolve, ms);
    });

const createHttpSession = (proxy) => ({
    // Mutable order: the profile that last worked is tried first for the rest of the session.
    order: HTTP_PROFILES.map((browser) => ({
        browser,
        client: new Impit({
            browser,
            proxyUrl: proxy?.url,
            timeout: 30000,
            headers: { accept: 'text/html,application/xhtml+xml', 'accept-language': 'en-US,en;q=0.9' },
        }),
    })),
});

// A challenge says nothing about the URL, so the next attempt uses the other profile
// instead of repeating the blocked one. Server and transport errors do get a retry.
const isChallengeStatus = (status) => status === 403;
const isTransientStatus = (status) => status === 408 || status === 429 || status >= 500;

const fetchListingPage = async (httpSession, url) => {
    let lastStatus = 0;

    for (const entry of [...httpSession.order]) {
        const { browser, client } = entry;

        for (let attempt = 0; attempt < HTTP_ATTEMPTS_PER_PROFILE; attempt++) {
            try {
                const response = await client.fetch(url);
                lastStatus = response.status;

                if (response.status === 200) {
                    const listingData = parseListingStateFromHtml(await response.text());
                    if (!listingData) break;

                    if (httpSession.order[0] !== entry) {
                        httpSession.order.splice(0, httpSession.order.length, entry, ...httpSession.order.filter((item) => item !== entry));
                    }
                    return { listingData, statusCode: 200, profile: browser };
                }

                if (isTransientStatus(response.status) && attempt < HTTP_ATTEMPTS_PER_PROFILE - 1) {
                    await sleep(HTTP_RETRY_BASE_DELAY_MS * 2 ** attempt + Math.random() * 300);
                    continue;
                }
            } catch {
                if (attempt < HTTP_ATTEMPTS_PER_PROFILE - 1) {
                    await sleep(HTTP_RETRY_BASE_DELAY_MS * 2 ** attempt + Math.random() * 300);
                    continue;
                }
            }

            break;
        }
    }

    return { listingData: null, statusCode: lastStatus };
};

// `url` is kept for impit (it takes a full proxy URL); Playwright takes the parts.
const parseProxyUrl = (proxyUrl) => {
    if (!proxyUrl) return undefined;

    try {
        const u = new URL(proxyUrl);
        return {
            server: `${u.protocol}//${u.host}`,
            username: decodeURIComponent(u.username) || undefined,
            password: decodeURIComponent(u.password) || undefined,
            url: proxyUrl,
        };
    } catch {
        return undefined;
    }
};

// Returns a factory so a failed session can be retried on a fresh proxy IP.
const createProxyFactory = async (proxyInput) => {
    if (!proxyInput || typeof proxyInput !== 'object') return null;

    const customProxyUrls = Array.isArray(proxyInput.proxyUrls)
        ? proxyInput.proxyUrls.filter((entry) => typeof entry === 'string' && entry.trim())
        : [];
    if (customProxyUrls.length > 0) {
        log.info('Proxy: custom proxy URL');
        return async () => parseProxyUrl(customProxyUrls[Math.floor(Math.random() * customProxyUrls.length)]);
    }

    if (proxyInput.useApifyProxy !== true) return null;

    let proxyConfiguration;
    try {
        proxyConfiguration = await Actor.createProxyConfiguration(proxyInput);
    } catch (error) {
        throw new Error(`Apify proxy setup failed: ${error.message}`);
    }
    if (!proxyConfiguration?.newUrl) {
        throw new Error('Apify proxy was requested but no proxy URL was issued; check proxyConfiguration in the input.');
    }

    log.info('Proxy: Apify proxy session');
    return async () => {
        const sessionId = `bh${Math.random().toString(36).slice(2, 10)}`;
        const proxyUrl = await proxyConfiguration.newUrl(sessionId).catch(() => null);
        if (!proxyUrl) log.warning('Proxy: no proxy URL for this session, using a direct connection');
        return parseProxyUrl(proxyUrl);
    };
};
const pruneEmpty = (value) => {
    if (value === null || value === undefined) return undefined;
    if (typeof value === 'number' && Number.isNaN(value)) return undefined;

    if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed.length ? trimmed : undefined;
    }

    if (Array.isArray(value)) {
        const cleaned = value.map((entry) => pruneEmpty(entry)).filter((entry) => entry !== undefined);

        const seenPrimitive = new Set();
        const deduped = [];

        for (const entry of cleaned) {
            if (entry && typeof entry === 'object') {
                deduped.push(entry);
                continue;
            }

            const primitiveKey = `${typeof entry}:${String(entry)}`;
            if (seenPrimitive.has(primitiveKey)) continue;

            seenPrimitive.add(primitiveKey);
            deduped.push(entry);
        }

        return deduped.length ? deduped : undefined;
    }

    if (typeof value === 'object') {
        const output = {};

        for (const [key, nested] of Object.entries(value)) {
            const cleaned = pruneEmpty(nested);
            if (cleaned !== undefined) output[key] = cleaned;
        }

        return Object.keys(output).length ? output : undefined;
    }

    return value;
};

const buildProductKey = (product) => {
    if (product?.bhId) return `bh:${String(product.bhId).toUpperCase()}`;
    if (product?.sku !== undefined && product?.sku !== null && Number.isFinite(Number(product.sku))) {
        return `sku:${Number(product.sku)}`;
    }

    const normalizedUrl = normalizeProductUrl(product?.url);
    if (normalizedUrl) return `url:${normalizedUrl}`;

    const fallbackName = pickString(product?.name)?.toLowerCase();
    if (!fallbackName) return null;

    const fallbackBrand = pickString(product?.brand)?.toLowerCase() || '';
    const fallbackPrice = Number.isFinite(Number(product?.price)) ? String(Number(product.price)) : '';
    return `fallback:${fallbackName}|${fallbackBrand}|${fallbackPrice}`;
};

const mapListingItem = (item, pageUrl, listingCategory) => {
    const allImages = [];
    addImageVariant(allImages, item.mainImage, pageUrl);
    addImageVariant(allImages, item.image, pageUrl);
    addImageVariant(allImages, item.core?.image, pageUrl);
    addImageVariant(allImages, item.core?.productImage, pageUrl);
    addImageVariant(allImages, item.images, pageUrl);
    addImageVariant(allImages, item.imageInfo?.images, pageUrl);

    const uniqueImages = [...new Set(allImages.filter(Boolean))];

    const stockStatus = item.stockInfo?.status || item.availabilityInfo?.status || item.availability?.status || null;
    const stockMessage =
        item.stockInfo?.statusMessage ||
        item.availabilityInfo?.statusMessage ||
        item.availability?.statusMessage ||
        null;
    const stockDescription =
        item.stockInfo?.statusDescription ||
        item.availabilityInfo?.statusDescription ||
        item.availability?.statusDescription ||
        null;
    const stockInStockFlag =
        item.stockInfo?.inStock ?? item.availabilityInfo?.inStock ?? item.availability?.inStock ?? null;

    const stockResolution = resolveStockAvailability({
        status: stockStatus,
        message: stockMessage,
        description: stockDescription,
        inStockFlag: stockInStockFlag,
    });
    const reviews = Number(item.reviewInfo?.reviewCount || item.reviewsStats?.reviewCount || item.reviewCount || 0);

    return {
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
            ? item.categoryInfo.primaryCategoryPath.map((categoryEntry) => ({
                  id: categoryEntry?.id ?? null,
                  name: categoryEntry?.name ?? null,
                  url: categoryEntry?.url ? toAbs(categoryEntry.url, pageUrl) : null,
              }))
            : null,
        in_stock: stockResolution.in_stock,
        stock_availability: stockResolution.stock_availability,
        reviews,
        rating: item.reviewsStats?.reviewRating ? Number(item.reviewsStats.reviewRating) : null,
        featured_image: uniqueImages[0] || null,
        images: uniqueImages,
        description_text: item.core?.shortDescription || item.description || null,
        url: item.core?.detailsUrl ? normalizeProductUrl(toAbs(item.core.detailsUrl, pageUrl)) : null,
        bitly_url: item.core?.bitlyUrl ? toAbs(item.core.bitlyUrl, pageUrl) : null,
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
            ? item.sellingPoints.map((point) => point?.description).filter(Boolean)
            : null,
        shipping: item.shippingInfo || null,
        stock_status: stockStatus,
        stock_message: stockMessage,
        stock_description: stockDescription,
        store_info: item.storeInfo || null,
        leasing: item.leasing || null,
        financing: item.financing || null,
        _source: 'bhphotovideo.com',
    };
};

Actor.main(async () => {
    log.info('Actor started: reading B&H Photo listing state');

    const input = (await Actor.getInput()) || {};
    const resultsLimit = parseResultsLimit(input.results_wanted, 20);
    const RESULTS_WANTED = resultsLimit ?? Number.POSITIVE_INFINITY;
    const resultsTargetLabel = Number.isFinite(RESULTS_WANTED) ? RESULTS_WANTED : 'unlimited';
    const MAX_PAGES = clampInt(input.max_pages, { min: 1, max: 200, defaultValue: 3 });
    const inputUrls = normalizeInputStartUrls({ startUrls: input.startUrls });

    if (inputUrls.length === 0) {
        throw new Error('Missing start URLs. Provide `startUrls` in the Actor input.');
    }

    const validUrls = inputUrls.filter(isSupportedListingUrl);
    if (validUrls.length === 0) {
        throw new Error(
            `No usable B&H category listing URL in ${inputUrls.join(', ')}. Supported URLs have the form /c/buy/<slug>/ci/<id>[/N/<id>][/pn/<n>]. Search, browse, and product pages do not expose a product listing.`,
        );
    }
    if (validUrls.length < inputUrls.length) {
        log.warning(
            `Ignored ${inputUrls.length - validUrls.length} URL(s) without a /c/buy/ listing payload: ${inputUrls.filter((url) => !validUrls.includes(url)).join(', ')}`,
        );
    }

    log.info(`Run limits: products=${resultsTargetLabel}, max_pages=${MAX_PAGES}`);

    const createProxy = await createProxyFactory(input.proxyConfiguration);

    let browser = null;
    const getBrowser = async () => {
        if (!browser) {
            browser = await chromium.launch({
                executablePath: CHROME_EXECUTABLE_PATH,
                headless: false,
                args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
            });
        }
        return browser;
    };

    const seenProducts = new Set();
    let saved = 0;
    let usedSource = null;
    let diagnostics = null;

    try {
        // One retry with a fresh browser session covers a blocked or dead proxy exit.
        for (let session = 0; session < 2 && saved === 0; session++) {
            const proxy = createProxy ? await createProxy() : undefined;
            const httpSession = createHttpSession(proxy);
            let challengeLogged = false;
            let context = null;
            let page = null;

            const loadPage = async (url) => {
                const httpResult = await fetchListingPage(httpSession, url);
                if (httpResult.listingData) return { ...httpResult, source: 'http' };

                // The challenge is per IP, so a later page can still succeed over HTTP.
                if (isChallengeStatus(httpResult.statusCode) && !challengeLogged) {
                    challengeLogged = true;
                    log.info('HTTP listing challenged, using the browser for blocked pages');
                }

                try {
                    if (!page) {
                        context = await (await getBrowser()).newContext({
                            proxy: proxy ? { server: proxy.server, username: proxy.username, password: proxy.password } : undefined,
                            locale: 'en-US',
                            timezoneId: 'America/New_York',
                            viewport: { width: 1366, height: 768 },
                        });
                        page = await context.newPage();
                    }

                    return { ...(await loadListingState(page, url)), source: 'browser' };
                } catch (error) {
                    log.warning(`Browser fallback unavailable: ${error.message.split('\n')[0]}`);
                    return { listingData: null, statusCode: 0, blocked: false, title: '' };
                }
            };

            try {
                for (const seedUrl of validUrls) {
                    if (saved >= RESULTS_WANTED) break;

                    const firstPageResult = await loadPage(seedUrl);
                    if (!firstPageResult.listingData) {
                        const reason = firstPageResult.blocked ? 'Cloudflare challenge' : 'no listing payload';
                        log.warning(
                            `Seed URL skipped (${reason}, status=${firstPageResult.statusCode || 'n/a'}, title="${firstPageResult.title || ''}"): ${seedUrl}`,
                        );
                        continue;
                    }

                    usedSource = firstPageResult.source;
                    let { listingData } = firstPageResult;
                    let currentPageUrl = seedUrl;
                    let pagesVisited = 0;
                    let totalPagesHint = null;

                    while (pagesVisited < MAX_PAGES && saved < RESULTS_WANTED) {
                        const listingCategory = extractCategoryName(listingData, currentPageUrl);
                        const { items } = listingData;
                        const pageNoFromApi = Number(listingData.pageNumber || pagesVisited + 1);
                        const itemsPerPage = Number(listingData.itemsPerPage || items.length) || items.length || 0;
                        const totalCount = Number(listingData.count) || null;

                        if (totalCount && itemsPerPage) {
                            totalPagesHint = Math.ceil(totalCount / itemsPerPage);
                        }

                        const toPush = [];
                        for (const item of items) {
                            if (saved >= RESULTS_WANTED) break;

                            const mapped = mapListingItem(item, currentPageUrl, listingCategory);
                            const cleaned = pruneEmpty(mapped);
                            if (!cleaned || !cleaned.name) continue;

                            const dedupeKey = buildProductKey(cleaned);
                            if (!dedupeKey || seenProducts.has(dedupeKey)) continue;
                            seenProducts.add(dedupeKey);

                            toPush.push(cleaned);
                            saved++;
                        }

                        if (toPush.length > 0) {
                            await Dataset.pushData(toPush);
                            log.info(
                                `Saved ${toPush.length} products from page ${pageNoFromApi}. Total: ${saved}/${resultsTargetLabel}`,
                            );
                        }

                        pagesVisited++;
                        if (pagesVisited >= MAX_PAGES || items.length === 0) break;
                        if (saved >= RESULTS_WANTED) break;
                        if (totalPagesHint && pageNoFromApi >= totalPagesHint) break;

                        const nextPageUrl = buildPaginatedListingUrl(seedUrl, pageNoFromApi + 1);
                        if (!nextPageUrl || nextPageUrl === currentPageUrl) break;

                        const nextPageResult = await loadPage(nextPageUrl);
                        if (!nextPageResult.listingData) break;
                        usedSource = nextPageResult.source;

                        const nextListingData = nextPageResult.listingData;
                        const returnedPageNumber = Number(nextListingData.pageNumber || pageNoFromApi + 1);
                        if (Number.isFinite(returnedPageNumber) && returnedPageNumber <= pageNoFromApi) break;

                        listingData = nextListingData;
                        currentPageUrl = buildPaginatedListingUrl(seedUrl, returnedPageNumber);
                    }
                }

                if (saved === 0 && page) {
                    diagnostics = await page
                        .evaluate(() => {
                            // eslint-disable-next-line no-underscore-dangle -- B&H page global
                            const stores = window.__PRELOADED_DATA || {};
                            const listing = stores.ListingStore;
                            const divs = [...document.querySelectorAll('.bh-preloaded-data[data-data]')];
                            return {
                                title: document.title,
                                url: location.href,
                                globalListing: Boolean(listing?.state?.response?.data),
                                storeCount: Object.keys(stores).length,
                                divStores: divs.map((element) => {
                                    try {
                                        return Object.keys(JSON.parse(element.getAttribute('data-data'))).join(',');
                                    } catch {
                                        return 'parse-fail';
                                    }
                                }),
                                productLinks: document.querySelectorAll('a[href*="/c/product/"]').length,
                                webdriver: navigator.webdriver,
                            };
                        })
                        .catch((error) => ({ error: error.message }));
                }
            } finally {
                await context?.close().catch(() => {});
            }
        }
    } finally {
        await browser?.close().catch(() => {});
    }

    if (saved === 0) {
        throw new Error(
            `No products extracted: no B&H Photo product could be read from the supplied URLs. Diagnostics: ${JSON.stringify(diagnostics)}`,
        );
    }

    log.info(`Actor finished. Total saved products: ${saved} (source=${usedSource || 'unknown'})`);
});
