process.env.CRAWLEE_DISABLE_SYSTEM_INFO_LOGGING = 'true';
process.env.CRAWLEE_MEMORY_MB = '2048';
process.env.CRAWLEE_SYSTEM_INFO_COLLECTION_INTERVAL_MS = '3600000';
process.env.APIFY_DISABLE_MEMORY_AUTOSCALING = 'true';

import { Actor, log } from 'apify';
import { Dataset, gotScraping } from 'crawlee';
import { readFile } from 'node:fs/promises';
import { CookieJar } from 'tough-cookie';

const USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:124.0) Gecko/20100101 Firefox/124.0',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
];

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
    if (typeof value === 'object') return pickString(value.name, value.label, value.title, value.displayName, value.value);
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

    const crumbs = listingData?.breadcrumbs
        || listingData?.breadCrumbs
        || listingData?.breadcrumbList
        || listingData?.breadCrumbList
        || listingData?.breadcrumb
        || null;

    const list = Array.isArray(crumbs)
        ? crumbs
        : Array.isArray(crumbs?.items)
            ? crumbs.items
            : null;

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

    return inferBrandFromName(
        pickString(core.shortDescription, core.brandSeriesModel, core.skuName, item?.name),
    );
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

    if (['out_of_stock', 'discontinued', 'coming_soon', 'preorder', 'backorder', 'special_order'].includes(stockAvailability)) {
        return false;
    }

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

        u.pathname = pageNumber > 1
            ? `${path}/pn/${pageNumber}`
            : (path || '/');

        return u.toString();
    } catch {
        return rawUrl;
    }
};

const loadInputJsonDefaults = async () => {
    try {
        const raw = await readFile('INPUT.json', 'utf8');
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
};

const makeHtmlHeaders = ({ userAgent }) => {
    const headers = {
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
        'cache-control': 'max-age=0',
        pragma: 'no-cache',
        'upgrade-insecure-requests': '1',
    };

    if (userAgent) headers['user-agent'] = userAgent;
    return headers;
};

const decodeHtmlEntities = (value) => value
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&apos;/g, '\'')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');

const parsePreloadedStateFromHtml = (html) => {
    if (!html || typeof html !== 'string') return null;

    const match = html.match(/<div[^>]*class="[^"]*bh-preloaded-data[^"]*"[^>]*data-data="([^"]+)"[^>]*>/i);
    if (!match?.[1]) return null;

    try {
        return JSON.parse(decodeHtmlEntities(match[1]));
    } catch {
        return null;
    }
};

const parseListingStateFromPreloadedState = (preloadedState) => {
    if (!preloadedState || typeof preloadedState !== 'object') {
        return { listingData: null, responseQuery: null };
    }

    const listingData = preloadedState?.ListingStore?.response?.data;
    const responseQuery = preloadedState?.ListingStore?.responseQuery || null;
    if (!Array.isArray(listingData?.items)) {
        return { listingData: null, responseQuery };
    }

    return { listingData, responseQuery };
};

const parseListingDataFromApiBody = (body) => {
    if (!body) return null;

    let parsed;
    if (typeof body === 'string') {
        try {
            parsed = JSON.parse(body);
        } catch {
            return null;
        }
    } else {
        parsed = body;
    }

    if (parsed?.data?.items && Array.isArray(parsed.data.items)) return parsed.data;
    if (parsed?.items && Array.isArray(parsed.items)) return parsed;
    if (parsed?.response?.data?.items && Array.isArray(parsed.response.data.items)) return parsed.response.data;
    return null;
};

const makeCliReqId = (seedIndex, pageNumber) => {
    const ts = Date.now();
    const rand = Math.floor(Math.random() * 1000000);
    return `api-${seedIndex}-${pageNumber}-${ts}-${rand}`;
};

const makeApiHeaders = ({ userAgent, referer }) => {
    const headers = {
        accept: 'application/json, text/plain, */*',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        origin: 'https://www.bhphotovideo.com',
        referer,
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-origin',
        'x-requested-with': 'XMLHttpRequest',
    };

    if (userAgent) headers['user-agent'] = userAgent;
    return headers;
};

const resolveOptionalProxyConfiguration = async (proxyInput) => {
    if (!proxyInput || typeof proxyInput !== 'object') return undefined;

    const customProxyUrls = Array.isArray(proxyInput.proxyUrls)
        ? proxyInput.proxyUrls.filter((entry) => typeof entry === 'string' && entry.trim())
        : [];

    if (customProxyUrls.length > 0) {
        return {
            newUrl: async () => customProxyUrls[Math.floor(Math.random() * customProxyUrls.length)],
        };
    }

    if (proxyInput.useApifyProxy !== true) return undefined;
    const proxyPassword = process.env.APIFY_PROXY_PASSWORD;
    if (!proxyPassword) return undefined;

    const proxyHostname = process.env.APIFY_PROXY_HOSTNAME || 'proxy.apify.com';
    const proxyPort = process.env.APIFY_PROXY_PORT || '8000';
    const groups = Array.isArray(proxyInput.apifyProxyGroups)
        ? proxyInput.apifyProxyGroups.filter((entry) => typeof entry === 'string' && entry.trim())
        : [];
    const country = typeof proxyInput.apifyProxyCountry === 'string' && proxyInput.apifyProxyCountry.trim()
        ? proxyInput.apifyProxyCountry.trim()
        : '';

    return {
        newUrl: async () => {
            const sessionToken = Math.random().toString(36).slice(2, 10);
            const usernameParts = [`session-${sessionToken}`];
            if (groups.length > 0) usernameParts.push(`groups-${groups.join('+')}`);
            if (country) usernameParts.push(`country-${country}`);

            const username = usernameParts.join(',');
            return `http://${username}:${proxyPassword}@${proxyHostname}:${proxyPort}`;
        },
    };
};

const getProxyUrl = async (proxyConfiguration) => {
    if (!proxyConfiguration || typeof proxyConfiguration.newUrl !== 'function') return undefined;

    try {
        return await proxyConfiguration.newUrl();
    } catch {
        return undefined;
    }
};

const fetchListingFromPageState = async ({
    pageUrl,
    userAgent,
    cookieJar,
    proxyConfiguration,
}) => {
    const candidates = [...new Set([userAgent, undefined, ...USER_AGENTS])];
    let lastStatus = 0;

    for (let attempt = 0; attempt < 3; attempt++) {
        for (const candidateUserAgent of candidates) {
            const headers = makeHtmlHeaders({ userAgent: candidateUserAgent });
            const proxyUrl = await getProxyUrl(proxyConfiguration);

            try {
                const response = await gotScraping({
                    url: pageUrl,
                    method: 'GET',
                    headers,
                    cookieJar,
                    proxyUrl,
                    timeout: { request: 45000 },
                    throwHttpErrors: false,
                    http2: true,
                });

                lastStatus = response?.statusCode || 0;
                const preloadedState = parsePreloadedStateFromHtml(response?.body || '');
                const { listingData, responseQuery } = parseListingStateFromPreloadedState(preloadedState);

                if (listingData && Array.isArray(listingData.items)) {
                    return {
                        statusCode: lastStatus,
                        listingData,
                        responseQuery,
                    };
                }
            } catch {
                // Continue retries with alternate request fingerprint.
            }
        }
    }

    return {
        statusCode: lastStatus,
        listingData: null,
        responseQuery: null,
    };
};

const fetchListingViaApiQuery = async ({
    apiPath,
    query,
    state,
    seedIndex,
    pageNumber,
    referer,
    userAgent,
    cookieJar,
    proxyConfiguration,
}) => {
    if (!apiPath || typeof apiPath !== 'string') return { statusCode: 0, listingData: null };

    const proxyUrl = await getProxyUrl(proxyConfiguration);
    const apiBase = new URL(apiPath, 'https://www.bhphotovideo.com').toString();
    const separator = apiBase.includes('?') ? '&' : '?';
    const apiUrl = `${apiBase}${separator}aperture=1&cliReqId=${encodeURIComponent(makeCliReqId(seedIndex, pageNumber))}`;

    try {
        const response = await gotScraping({
            url: apiUrl,
            method: 'POST',
            headers: makeApiHeaders({ userAgent, referer }),
            cookieJar,
            proxyUrl,
            timeout: { request: 45000 },
            throwHttpErrors: false,
            http2: true,
            json: {
                query,
                state: state && typeof state === 'object' ? state : {},
            },
        });

        return {
            statusCode: response?.statusCode || 0,
            listingData: parseListingDataFromApiBody(response?.body),
        };
    } catch {
        return {
            statusCode: 0,
            listingData: null,
        };
    }
};

const pruneEmpty = (value) => {
    if (value === null || value === undefined) return undefined;
    if (typeof value === 'number' && Number.isNaN(value)) return undefined;

    if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed.length ? trimmed : undefined;
    }

    if (Array.isArray(value)) {
        const cleaned = value
            .map((entry) => pruneEmpty(entry))
            .filter((entry) => entry !== undefined);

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
    const stockMessage = item.stockInfo?.statusMessage || item.availabilityInfo?.statusMessage || item.availability?.statusMessage || null;
    const stockDescription = item.stockInfo?.statusDescription || item.availabilityInfo?.statusDescription || item.availability?.statusDescription || null;
    const stockInStockFlag = item.stockInfo?.inStock ?? item.availabilityInfo?.inStock ?? item.availability?.inStock ?? null;

    const stockResolution = resolveStockAvailability({
        status: stockStatus,
        message: stockMessage,
        description: stockDescription,
        inStockFlag: stockInStockFlag,
    });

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
        reviews: item.reviewInfo?.reviewCount
            ? Number(item.reviewInfo.reviewCount)
            : (item.reviewsStats?.reviewCount
                ? Number(item.reviewsStats.reviewCount)
                : (item.reviewCount ? Number(item.reviewCount) : 0)),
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
    log.info('Actor started ✅ (fully API-based listing extraction)');

    const input = (await Actor.getInput()) || {};
    const inputDefaults = await loadInputJsonDefaults();

    const inputHasStartUrls = Array.isArray(input.startUrls) && input.startUrls.some((entry) => {
        const candidate = typeof entry === 'string' ? entry : entry?.url;
        return typeof candidate === 'string' && candidate.trim().length > 0;
    });

    const {
        startUrls = inputHasStartUrls ? input.startUrls : inputDefaults.startUrls,
        results_wanted = inputDefaults.results_wanted,
        max_pages = inputDefaults.max_pages,
        proxyConfiguration: proxyInput = input.proxyConfiguration ?? inputDefaults.proxyConfiguration,
    } = input;

    const resultsLimit = parseResultsLimit(results_wanted, 20);
    const RESULTS_WANTED = resultsLimit ?? Number.POSITIVE_INFINITY;
    const resultsTargetLabel = Number.isFinite(RESULTS_WANTED) ? RESULTS_WANTED : 'unlimited';
    const MAX_PAGES = clampInt(max_pages, { min: 1, max: 200, defaultValue: 3 });

    log.info(`Run limits: products=${resultsTargetLabel}, max_pages=${MAX_PAGES}`);

    const proxyConfiguration = await resolveOptionalProxyConfiguration(proxyInput);

    const inputUrls = normalizeInputStartUrls({ startUrls });
    if (inputUrls.length === 0) {
        throw new Error('Missing start URLs. Provide `startUrls` in actor input or INPUT.json.');
    }

    const seenProducts = new Set();
    let saved = 0;

    for (let seedIndex = 0; seedIndex < inputUrls.length; seedIndex++) {
        if (saved >= RESULTS_WANTED) break;

        const seedUrl = inputUrls[seedIndex];
        const sessionUserAgent = getRandomUserAgent();
        const cookieJar = new CookieJar();
        let totalPagesHint = null;
        let pagesVisited = 0;

        const firstPageResult = await fetchListingFromPageState({
            pageUrl: seedUrl,
            userAgent: sessionUserAgent,
            cookieJar,
            proxyConfiguration,
        });

        let listingData = firstPageResult.listingData;
        const responseQuery = firstPageResult.responseQuery;

        if (!listingData || !Array.isArray(listingData.items)) {
            log.info(`No API payload detected on seed URL (status=${firstPageResult.statusCode || 'n/a'}): ${seedUrl}`);
            continue;
        }

        const apiPath = typeof responseQuery?.type === 'string' ? responseQuery.type : null;
        const queryTemplate = responseQuery?.query && typeof responseQuery.query === 'object' ? responseQuery.query : null;
        const stateTemplate = responseQuery?.state && typeof responseQuery.state === 'object' ? responseQuery.state : {};

        let pageNumber = Number(listingData.pageNumber) || 1;
        let currentPageUrl = seedUrl;
        let currentSource = 'api-page-state';

        while (pagesVisited < MAX_PAGES && saved < RESULTS_WANTED) {
            const listingCategory = extractCategoryName(listingData, currentPageUrl);
            const items = listingData.items;
            const pageNoFromApi = Number(listingData.pageNumber || pageNumber) || pageNumber;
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
                log.info(`Saved ${toPush.length} products from page ${pageNoFromApi}. source=${currentSource}. Total: ${saved}/${resultsTargetLabel}`);
            }

            pagesVisited++;
            if (items.length === 0) break;
            if (saved >= RESULTS_WANTED) break;
            if (totalPagesHint && pageNoFromApi >= totalPagesHint) break;

            const nextPage = pageNoFromApi + 1;
            const nextPageUrl = buildPaginatedListingUrl(seedUrl, nextPage);

            let nextListingData = null;
            let nextSource = null;

            if (apiPath && queryTemplate) {
                const nextQuery = {
                    ...queryTemplate,
                    pageNumber: nextPage,
                };

                const nextPageResult = await fetchListingViaApiQuery({
                    apiPath,
                    query: nextQuery,
                    state: stateTemplate,
                    seedIndex: seedIndex + 1,
                    pageNumber: nextPage,
                    referer: currentPageUrl,
                    userAgent: sessionUserAgent,
                    cookieJar,
                    proxyConfiguration,
                });

                if (nextPageResult.listingData && Array.isArray(nextPageResult.listingData.items)) {
                    nextListingData = nextPageResult.listingData;
                    nextSource = 'api-query';
                }
            }

            if (!nextListingData) {
                if (!nextPageUrl || nextPageUrl === currentPageUrl) break;

                const nextPageResult = await fetchListingFromPageState({
                    pageUrl: nextPageUrl,
                    userAgent: sessionUserAgent,
                    cookieJar,
                    proxyConfiguration,
                });

                if (!nextPageResult.listingData || !Array.isArray(nextPageResult.listingData.items)) {
                    break;
                }

                nextListingData = nextPageResult.listingData;
                nextSource = 'api-page-state';
            }

            const returnedPageNumber = Number(nextListingData.pageNumber || nextPage);
            if (Number.isFinite(returnedPageNumber) && returnedPageNumber <= pageNoFromApi) {
                break;
            }

            listingData = nextListingData;
            pageNumber = returnedPageNumber;
            currentPageUrl = buildPaginatedListingUrl(seedUrl, returnedPageNumber);
            currentSource = nextSource || currentSource;
        }
    }

    log.info(`Actor finished ✅ Total saved products: ${saved}`);
});
