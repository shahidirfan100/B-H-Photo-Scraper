import { Actor, log } from 'apify';
import { CheerioCrawler, Dataset } from 'crawlee';
import { load as cheerioLoad } from 'cheerio';
import HeaderGenerator from 'header-generator';

await Actor.init();

async function main() {
    try {
        const input = (await Actor.getInput()) || {};
        const {
            searchTerm = '',
            category = '',
            results_wanted: RESULTS_WANTED_RAW = 100,
            max_pages: MAX_PAGES_RAW = 999,
            collectDetails = true,
            startUrl,
            startUrls,
            url,
            proxyConfiguration,
            cookies,
            cookiesJson,
            dedupe = true,
        } = input;

        const RESULTS_WANTED = Number.isFinite(+RESULTS_WANTED_RAW)
            ? Math.max(1, +RESULTS_WANTED_RAW)
            : Number.MAX_SAFE_INTEGER;
        const MAX_PAGES = Number.isFinite(+MAX_PAGES_RAW)
            ? Math.max(1, +MAX_PAGES_RAW)
            : 999;

        const headerGenerator = new HeaderGenerator({
            browsers: ['chrome', 'firefox'],
            devices: ['desktop'],
            operatingSystems: ['windows', 'mac'],
        });

        const toAbs = (href, base = 'https://www.bhphotovideo.com') => {
            try {
                return new URL(href, base).href;
            } catch {
                return null;
            }
        };

        const normalizeUrl = (link) => {
            try {
                const normalized = new URL(link);
                normalized.hash = '';
                normalized.searchParams.sort();
                let pathname = normalized.pathname;
                if (pathname !== '/' && pathname.endsWith('/')) {
                    pathname = pathname.slice(0, -1);
                }
                return `${normalized.origin}${pathname}${normalized.search}`;
            } catch {
                return link;
            }
        };

        const cleanText = (html) => {
            if (!html) return '';
            const $ = cheerioLoad(html);
            $('script, style, noscript, iframe').remove();
            return $.root().text().replace(/\s+/g, ' ').trim();
        };

        const buildStartUrl = (term, cat) => {
            if (cat) {
                return `https://www.bhphotovideo.com/c/buy/${cat}`;
            }
            const u = new URL('https://www.bhphotovideo.com/c/search');
            if (term) {
                const trimmed = String(term).trim();
                if (trimmed) {
                    u.searchParams.set('q', trimmed);
                    u.searchParams.set('Ntt', trimmed);
                    u.searchParams.set('InitialSearch', 'yes');
                    u.searchParams.set('sts', 'ma');
                    u.searchParams.set('Ntk', 'All');
                }
            }
            return u.href;
        };

        const formatCategory = (value) => {
            if (!value) return null;
            if (Array.isArray(value)) {
                return value.filter(Boolean).join(' > ');
            }
            return String(value).trim() || null;
        };

        const extractFromJsonLd = ($) => {
            const scripts = $('script[type="application/ld+json"]');
            for (let i = 0; i < scripts.length; i++) {
                const content = $(scripts[i]).html();
                if (!content) continue;
                try {
                    const parsed = JSON.parse(content);
                    const entries = Array.isArray(parsed) ? parsed : [parsed];
                    for (const entry of entries) {
                        if (!entry) continue;
                        const typeValue = entry['@type'] || entry.type;
                        const types = Array.isArray(typeValue) ? typeValue : [typeValue];
                        if (types.some((type) => typeof type === 'string' && type.toLowerCase().includes('product'))) {
                            const offers = entry.offers || {};
                            const rating = entry.aggregateRating || {};
                            const images = entry.image
                                ? Array.isArray(entry.image)
                                    ? entry.image
                                    : [entry.image]
                                : [];
                            const normalizedImages = images.map((i) => toAbs(i)).filter(Boolean);
                            return {
                                name: entry.name || null,
                                brand: entry.brand?.name || entry.manufacturer?.name || null,
                                price: offers.price ? Number(offers.price) : null,
                                currency: offers.priceCurrency || null,
                                in_stock:
                                    typeof offers.availability === 'string'
                                        ? offers.availability.toLowerCase().includes('instock')
                                            || offers.availability.toLowerCase().includes('available')
                                        : null,
                                reviews: rating.reviewCount ? Number(rating.reviewCount) : null,
                                description_html: entry.description || null,
                                category: formatCategory(entry.category),
                                images: normalizedImages,
                                featured_image: normalizedImages.length ? normalizedImages[0] : null,
                            };
                        }
                    }
                } catch (err) {
                    log.debug('JSON-LD parse failed', { error: err.message });
                }
            }
            return null;
        };

        const parseBreadcrumbCategory = ($) => {
            const selectors = [
                '[data-selenium="breadcrumb"] a',
                'nav[aria-label="breadcrumb"] a',
                '.breadcrumb li a',
                '.breadcrumb a',
            ];
            const crumbs = [];
            selectors.forEach((selector) => {
                $(selector).each((_, el) => {
                    const value = $(el).text().trim();
                    if (value && !crumbs.includes(value)) {
                        crumbs.push(value);
                    }
                });
            });
            if (!crumbs.length) return null;
            const last = crumbs[crumbs.length - 1];
            const productName = $('h1').first().text().trim();
            if (productName && last === productName) {
                crumbs.pop();
            }
            return crumbs.length ? crumbs.join(' > ') : null;
        };

        const getReviewCountFromDom = ($) => {
            const selectors = [
                '[data-selenium="reviewCount"]',
                '.rating-count',
                '.review-count',
                '.reviews-count',
                '.product-reviews__count',
                '[itemprop="reviewCount"]',
            ];
            for (const selector of selectors) {
                const text = $(selector).first().text().replace(/,/g, '').trim();
                const match = text.match(/(\d+)/);
                if (match) return Number(match[1]);
            }
            return null;
        };

        const parseStockFromDom = ($) => {
            const selectors = [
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

        const findProductLinks = ($, base) => {
            const links = new Set();
            const add = (href) => {
                if (!href) return;
                const abs = toAbs(href, base);
                if (abs) links.add(abs);
            };
            $('a[href*="/c/product/"]').each((_, el) => add($(el).attr('href')));
            $('[data-product-url], [data-url]').each((_, el) => add($(el).attr('data-product-url') || $(el).attr('data-url')));
            $('[data-selenium*="productLink"]').each((_, el) => add($(el).attr('href')));
            return [...links];
        };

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
                if (href) return toAbs(href, currentUrl);
            }
            const relNext = $('link[rel="next"]').attr('href') || $('a[rel="next"]').attr('href');
            if (relNext) return toAbs(relNext, currentUrl);
            try {
                const current = new URL(currentUrl);
                const pageParam = current.searchParams.get('p') || current.searchParams.get('page') || '1';
                const nextPage = Number(pageParam) + 1;
                if (Number.isFinite(nextPage)) {
                    current.searchParams.set('p', `${nextPage}`);
                    if (current.searchParams.has('page')) {
                        current.searchParams.set('page', `${nextPage}`);
                    }
                    return current.href;
                }
            } catch {
                // ignore
            }
            return null;
        };

        const buildCookieHeader = () => {
            if (cookiesJson) {
                try {
                    const parsed = typeof cookiesJson === 'string' ? JSON.parse(cookiesJson) : cookiesJson;
                    if (Array.isArray(parsed)) {
                        return parsed
                            .filter((cookie) => cookie && cookie.name && cookie.value)
                            .map((cookie) => `${cookie.name}=${cookie.value}`)
                            .join('; ');
                    }
                    if (parsed && typeof parsed === 'object') {
                        return Object.entries(parsed)
                            .filter(([, value]) => value !== undefined && value !== null)
                            .map(([name, value]) => `${name}=${value}`)
                            .join('; ');
                    }
                } catch {
                    return cookiesJson;
                }
            }
            return cookies;
        };

        const detectCloudflareChallenge = ($) => {
            const challengeTexts = [
                'Enable JavaScript and cookies to continue',
                'Checking your browser before accessing',
                'Just a moment',
            ];
            const bodyText = $('body').text();
            return challengeTexts.some((needle) => bodyText.includes(needle));
        };

        const initial = [];
        if (Array.isArray(startUrls) && startUrls.length) initial.push(...startUrls);
        if (startUrl) initial.push(startUrl);
        if (url) initial.push(url);
        if (!initial.length) initial.push(buildStartUrl(searchTerm, category));

        log.info(`Starting URLs: ${initial.join(', ')}`);

        const proxyConf = await Actor.createProxyConfiguration({
            ...(proxyConfiguration || {}),
            useApifyProxy: proxyConfiguration?.useApifyProxy ?? true,
        });

        const detailSeenUrls = dedupe ? new Set() : null;
        const markDetailSeen = (normalizedLink) => {
            if (!detailSeenUrls || !normalizedLink) return;
            detailSeenUrls.add(normalizedLink);
        };
        const hasDetailSeen = (normalizedLink) => {
            if (!detailSeenUrls || !normalizedLink) return false;
            return detailSeenUrls.has(normalizedLink);
        };

        let saved = 0;

        const crawler = new CheerioCrawler({
            proxyConfiguration: proxyConf,
            maxRequestRetries: 4,
            requestHandlerTimeoutSecs: 90,
            useSessionPool: true,
            sessionPoolOptions: {
                maxPoolSize: 20,
                sessionOptions: {
                    maxUsageCount: 6,
                    maxAgeSecs: 240,
                },
            },
            maxConcurrency: 6,
            retryOnBlocked: true,
            preNavigationHooks: [
                async ({ session, request }, gotOptions) => {
                    const retryCount = session?.retryCount || 0;
                    if (retryCount > 0) {
                        const retryDelay = Math.min(5, Math.pow(2, retryCount)) * 500 + Math.random() * 500;
                        await new Promise((resolve) => setTimeout(resolve, retryDelay));
                        log.info(`Retry ${retryCount}: waiting ${retryDelay}ms`);
                    }
                    const humanDelay = Math.random() * 800 + 400;
                    const readingDelay = Math.random() * 400 + 200;
                    await new Promise((resolve) => setTimeout(resolve, humanDelay + readingDelay));
                    const latencyDelay = Math.random() * 300 + 100;
                    await new Promise((resolve) => setTimeout(resolve, latencyDelay));
                    const dynamicHeaders = headerGenerator.getHeaders();
                    gotOptions.headers = {
                        ...gotOptions.headers,
                        ...dynamicHeaders,
                        Accept:
                            'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
                        'Accept-Language': 'en-US,en;q=0.9',
                        'Cache-Control': 'max-age=0',
                        Pragma: 'no-cache',
                        'Upgrade-Insecure-Requests': '1',
                        'Sec-Fetch-Dest': 'document',
                        'Sec-Fetch-Mode': 'navigate',
                        'Sec-Fetch-Site': 'none',
                        'Sec-Fetch-User': '?1',
                        Connection: 'keep-alive',
                    };
                    const referers = [
                        'https://www.google.com/',
                        'https://www.bing.com/',
                        'https://duckduckgo.com/',
                        'https://www.bhphotovideo.com/',
                        undefined,
                    ];
                    const selectedReferer = referers[Math.floor(Math.random() * referers.length)];
                    if (selectedReferer) {
                        gotOptions.headers.Referer = selectedReferer;
                    }
                    const cookieHeader = buildCookieHeader();
                    if (cookieHeader) {
                        gotOptions.headers.Cookie = cookieHeader;
                    }
                    log.info(`Prepared headers for ${request.url}`);
                },
            ],
            async requestHandler({ request, $, enqueueLinks, log: crawlerLog }) {
                const statusCode = request.statusCode || 200;
                if (statusCode === 403 || statusCode === 429) {
                    crawlerLog.error(`Blocked request ${request.url} (${statusCode})`);
                    throw new Error(`Request blocked with status ${statusCode}`);
                }
                if (detectCloudflareChallenge($)) {
                    crawlerLog.warning(`Cloudflare challenge detected on ${request.url}`);
                    throw new Error('Cloudflare Javascript challenge blocked the page; use Playwright/Proxy or API instead.');
                }
                const label = request.userData?.label || 'LIST';
                const pageNo = request.userData?.pageNo || 1;
                if (label === 'LIST') {
                    crawlerLog.info(`Processing LIST page ${pageNo}: ${request.url}`);
                    const links = findProductLinks($, request.url);
                    crawlerLog.info(`Found ${links.length} product links`);
                    if (!links.length) {
                        const preview = $('body').text().slice(0, 400);
                        crawlerLog.info(`LIST page preview (no links): ${preview}`);
                    }
                    if (collectDetails) {
                        const remaining = Math.max(0, RESULTS_WANTED - saved);
                        if (remaining > 0) {
                            const normalizedLinks = [];
                            const seen = new Set();
                            for (const link of links) {
                                if (!link) continue;
                                const normalized = normalizeUrl(link);
                                if (!normalized || seen.has(normalized)) continue;
                                seen.add(normalized);
                                if (dedupe && hasDetailSeen(normalized)) continue;
                                if (dedupe) markDetailSeen(normalized);
                                normalizedLinks.push(link);
                                if (normalizedLinks.length >= remaining) break;
                            }
                            if (normalizedLinks.length) {
                                await enqueueLinks({
                                    urls: normalizedLinks,
                                    userData: { label: 'DETAIL' },
                                });
                                crawlerLog.info(`Enqueued ${normalizedLinks.length} detail pages`);
                            }
                        } else {
                            crawlerLog.info(`Target reached (${saved}/${RESULTS_WANTED}) - skipping enqueue`);
                        }
                    } else {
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
                            crawlerLog.info(`Saved ${toPush.length} basic URLs (${saved}/${RESULTS_WANTED})`);
                        }
                    }
                    if (saved < RESULTS_WANTED && pageNo < MAX_PAGES) {
                        const nextPage = findNextPage($, request.url);
                        if (nextPage) {
                            await enqueueLinks({
                                urls: [nextPage],
                                userData: { label: 'LIST', pageNo: pageNo + 1 },
                            });
                            crawlerLog.info(`Enqueued next page ${pageNo + 1}`);
                        } else {
                            crawlerLog.info('No next page found');
                        }
                    } else {
                        crawlerLog.info(`Stopping pagination (saved=${saved}, pageNo=${pageNo})`);
                    }
                    return;
                }
                if (label === 'DETAIL') {
                    crawlerLog.info(`Processing detail page: ${request.url}`);
                    try {
                        const json = extractFromJsonLd($) || {};
                        const data = { ...json };
                        if (!data.name) {
                            data.name = $('h1[data-selenium="productTitle"], h1.product-title, .product-name')
                                .first()
                                .text()
                                .trim() || null;
                        }
                        if (!data.brand) {
                            data.brand = $('[data-selenium="productBrand"], .brand-name, .manufacturer')
                                .first()
                                .text()
                                .trim() || null;
                        }
                        if (!data.price) {
                            const priceText = $('[data-selenium="productPrice"], .price-current, .product-price')
                                .first()
                                .text()
                                .replace(/,/g, '')
                                .trim();
                            const priceMatch = priceText.match(/(\d+(\.\d{2})?)/);
                            data.price = priceMatch ? Number(priceMatch[1]) : null;
                        }
                        if (!data.description_html) {
                            const desc = $('[data-selenium="productDescription"], .product-description, .details').first();
                            data.description_html = desc?.html()?.trim() || null;
                        }
                        data.description_text = data.description_html ? cleanText(data.description_html) : null;
                        if (!data.images || !data.images.length) {
                            const imgSelectors = 'img[data-selenium*="productImage"], .product-gallery img, .gallery img, .product-images img';
                            const imgs = $(imgSelectors)
                                .map((_, img) => $(img).attr('src') || $(img).attr('data-src') || $(img).attr('data-lazy-src'))
                                .get()
                                .filter((src) => src && !src.includes('placeholder') && !src.includes('lazy') && !src.includes('spinner'));
                            data.images = imgs.map((src) => toAbs(src, request.url)).filter(Boolean);
                        }
                        if (!data.featured_image && data.images?.length) {
                            data.featured_image = data.images[0];
                        }
                        if (!data.reviews) {
                            data.reviews = getReviewCountFromDom($);
                        }
                        if (data.in_stock === null || data.in_stock === undefined) {
                            const maybeStock = parseStockFromDom($);
                            if (maybeStock !== null) {
                                data.in_stock = maybeStock;
                            }
                        }
                        const categoryValue = data.category || category || parseBreadcrumbCategory($);
                        const item = {
                            name: data.name || null,
                            brand: data.brand || null,
                            category: categoryValue || null,
                            price: data.price || null,
                            currency: data.currency || 'USD',
                            in_stock: data.in_stock ?? false,
                            reviews: Number.isFinite(data.reviews) ? Number(data.reviews) : null,
                            featured_image: data.featured_image || null,
                            description_html: data.description_html || null,
                            description_text: data.description_text || null,
                            images: data.images || [],
                            url: request.url,
                        };
                        await Dataset.pushData(item);
                        saved++;
                        crawlerLog.info(`Saved product ${saved}/${RESULTS_WANTED}: ${item.name || 'Unknown'}`);
                    } catch (error) {
                        crawlerLog.error(`DETAIL ${request.url} failed: ${error.message}`);
                    }
                }
            },
        });

        await crawler.run(initial.map((link) => ({ url: link, userData: { label: 'LIST', pageNo: 1 } })));
        log.info(`Finished. Saved ${saved} items`);
    } finally {
        await Actor.exit();
    }
}

main().catch((err) => {
    log.error('Actor failed', { error: err.message });
    process.exit(1);
});
