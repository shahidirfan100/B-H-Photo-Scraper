// B&H Photo product scraper - CheerioCrawler implementation
import { Actor, log } from 'apify';
import { CheerioCrawler, Dataset } from 'crawlee';
import { load as cheerioLoad } from 'cheerio';

// Single-entrypoint main
await Actor.init();

async function main() {
    try {
        const input = (await Actor.getInput()) || {};
        const {
            searchTerm = '', category = '', results_wanted: RESULTS_WANTED_RAW = 100,
            max_pages: MAX_PAGES_RAW = 999, collectDetails = true, startUrl, startUrls, url, proxyConfiguration,
            cookies, cookiesJson, dedupe = true,
        } = input;

        const RESULTS_WANTED = Number.isFinite(+RESULTS_WANTED_RAW) ? Math.max(1, +RESULTS_WANTED_RAW) : Number.MAX_SAFE_INTEGER;
        const MAX_PAGES = Number.isFinite(+MAX_PAGES_RAW) ? Math.max(1, +MAX_PAGES_RAW) : 999;

        const toAbs = (href, base = 'https://www.bhphotovideo.com') => {
            try { return new URL(href, base).href; } catch { return null; }
        };

        const cleanText = (html) => {
            if (!html) return '';
            const $ = cheerioLoad(html);
            $('script, style, noscript, iframe').remove();
            return $.root().text().replace(/\s+/g, ' ').trim();
        };

        const buildStartUrl = (term, cat) => {
            if (cat) {
                // Assume cat is category path like "Digital-Cameras/ci/9811"
                return `https://www.bhphotovideo.com/c/buy/${cat}`;
            }
            const u = new URL('https://www.bhphotovideo.com/c/search');
            if (term) u.searchParams.set('q', String(term).trim());
            return u.href;
        };

        const initial = [];
        if (Array.isArray(startUrls) && startUrls.length) initial.push(...startUrls);
        if (startUrl) initial.push(startUrl);
        if (url) initial.push(url);
        if (!initial.length) initial.push(buildStartUrl(searchTerm, category));

        log.info(`Starting URLs: ${initial.join(', ')}`);

        const proxyConf = proxyConfiguration ? await Actor.createProxyConfiguration({ ...proxyConfiguration }) : undefined;

        let saved = 0;

        function extractFromJsonLd($) {
            const scripts = $('script[type="application/ld+json"]');
            for (let i = 0; i < scripts.length; i++) {
                try {
                    const parsed = JSON.parse($(scripts[i]).html() || '');
                    const arr = Array.isArray(parsed) ? parsed : [parsed];
                    for (const e of arr) {
                        if (!e) continue;
                        const t = e['@type'] || e.type;
                        if (t === 'Product' || (Array.isArray(t) && t.includes('Product'))) {
                            return {
                                name: e.name || null,
                                brand: e.brand?.name || null,
                                price: e.offers?.price || null,
                                currency: e.offers?.priceCurrency || null,
                                description_html: e.description || null,
                                images: e.image ? (Array.isArray(e.image) ? e.image : [e.image]) : [],
                            };
                        }
                    }
                } catch (e) { /* ignore parsing errors */ }
            }
            return null;
        }

        function findProductLinks($, base) {
            const links = new Set();
            // B&H product links - multiple selectors for robustness
            $('a[href*="/c/product/"]').each((_, a) => {
                const href = $(a).attr('href');
                if (href) {
                    const abs = toAbs(href, base);
                    if (abs) links.add(abs);
                }
            });
            // Also check for data attributes
            $('[data-product-url], [data-url]').each((_, el) => {
                const url = $(el).attr('data-product-url') || $(el).attr('data-url');
                if (url && url.includes('/c/product/')) {
                    const abs = toAbs(url, base);
                    if (abs) links.add(abs);
                }
            });
            return [...links];
        }

        function findNextPage($, base) {
            // Multiple selectors for next page
            let nextHref = null;

            // Try data-selenium
            nextHref = $('a[data-selenium="nextPage"], a[data-selenium="paginationNext"]').attr('href');
            if (nextHref) return toAbs(nextHref, base);

            // Try common classes
            nextHref = $('.pagination a.next, .pagination-next, a:contains("Next")').not(':contains("Previous")').first().attr('href');
            if (nextHref) return toAbs(nextHref, base);

            // Try rel="next"
            nextHref = $('link[rel="next"], a[rel="next"]').attr('href');
            if (nextHref) return toAbs(nextHref, base);

            // Try URL pattern for pagination
            const currentUrl = new URL(base);
            const pageParam = currentUrl.searchParams.get('p') || currentUrl.searchParams.get('page') || '1';
            const nextPage = parseInt(pageParam) + 1;
            const nextUrl = new URL(base);
            nextUrl.searchParams.set('p', nextPage.toString());
            // Only return if we think it exists (check if current page has products)
            const hasProducts = $('a[href*="/c/product/"]').length > 0;
            if (hasProducts) return nextUrl.href;

            return null;
        }

        const crawler = new CheerioCrawler({
            proxyConfiguration: proxyConf,
            maxRequestRetries: 5, // Increased retries with backoff
            useSessionPool: true,
            sessionPoolOptions: {
                maxPoolSize: 20, // Aggressive session rotation
                sessionOptions: {
                    maxUsageCount: 5, // Rotate sessions frequently
                    maxAgeSecs: 180, // 3 minutes max session age
                },
            },
            maxConcurrency: 4, // Reduced for better stealth
            requestHandlerTimeoutSecs: 90, // Longer timeout
            retryOnBlocked: true, // Retry on 403/429
            preNavigationHooks: [
                async (crawlingContext, gotOptions) => {
                    // Exponential backoff with jitter for retries
                    const retryCount = crawlingContext.session?.retryCount || 0;
                    if (retryCount > 0) {
                        const baseDelay = Math.pow(2, retryCount) * 1000; // Exponential
                        const jitter = Math.random() * 1000; // Jitter
                        const totalDelay = baseDelay + jitter;
                        log.info(`Retry ${retryCount}: waiting ${totalDelay}ms`);
                        await new Promise(resolve => setTimeout(resolve, totalDelay));
                    }

                    // Human-like delays with reading time simulation
                    const baseDelay = Math.random() * 2000 + 1000; // 1-3 seconds base (reduced)
                    const readingDelay = Math.random() * 1500 + 500; // 0.5-2 seconds reading (reduced)
                    const totalDelay = baseDelay + readingDelay;
                    await new Promise(resolve => setTimeout(resolve, totalDelay));

                    // Extra delay for category/list pages to avoid rate limiting
                    if (crawlingContext.request.url.includes('/c/buy/')) {
                        const extraDelay = Math.random() * 3000 + 2000; // 2-5 seconds extra
                        await new Promise(resolve => setTimeout(resolve, extraDelay));
                    }

                    // Latest browser versions (Nov 2025)
                    const userAgents = [
                        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                        'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
                        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0'
                    ];
                    const selectedUA = userAgents[Math.floor(Math.random() * userAgents.length)];

                    // Complete client hint headers with version consistency
                    const isChrome = selectedUA.includes('Chrome');

                    gotOptions.headers = {
                        ...gotOptions.headers,
                        'User-Agent': selectedUA,
                        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
                        'Accept-Language': 'en-US,en;q=0.9',
                        'Accept-Encoding': 'gzip, deflate, br',
                        'Connection': 'keep-alive',
                        'Upgrade-Insecure-Requests': '1',
                        'Sec-Fetch-Dest': 'document',
                        'Sec-Fetch-Mode': 'navigate',
                        'Sec-Fetch-Site': 'none',
                        'Sec-Fetch-User': '?1',
                        'Cache-Control': 'max-age=0',
                        'Pragma': 'no-cache',
                        // No DNT header - avoid bot signatures
                        // Add client hints for Chrome
                        ...(isChrome && {
                            'Sec-Ch-Ua': `"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"`,
                            'Sec-Ch-Ua-Mobile': '?0',
                            'Sec-Ch-Ua-Platform': '"Windows"',
                        }),
                        // Add Firefox specific headers
                        ...(!isChrome && {
                            'Sec-Fetch-Site': 'cross-site',
                            'Sec-Purpose': 'prefetch',
                        }),
                    };

                    // Natural request pacing - simulate human browsing patterns
                    const referers = [
                        'https://www.google.com/',
                        'https://www.bing.com/',
                        'https://duckduckgo.com/',
                        undefined // Sometimes no referer
                    ];
                    const selectedReferer = referers[Math.floor(Math.random() * referers.length)];

                    if (selectedReferer) {
                        gotOptions.headers['Referer'] = selectedReferer;
                    }

                    // Network latency simulation
                    const latencyDelay = Math.random() * 500 + 200; // 200-700ms
                    await new Promise(resolve => setTimeout(resolve, latencyDelay));

                    log.info(`Network simulation: ${latencyDelay}ms latency, referer: ${selectedReferer || 'none'}`);
                }
            ],
            async requestHandler({ request, $, enqueueLinks, log: crawlerLog }) {
                // Check for blocking indicators
                const statusCode = request.statusCode || 200;
                if (statusCode === 403 || statusCode === 429) {
                    crawlerLog.error(`Blocked! Status: ${statusCode} for ${request.url}`);
                    throw new Error(`Request blocked with status ${statusCode}`);
                }

                const label = request.userData?.label || 'LIST';
                const pageNo = request.userData?.pageNo || 1;

                if (label === 'LIST') {
                    crawlerLog.info(`Processing LIST page: ${request.url}`);
                    const pageHtml = $.html();
                    crawlerLog.info(`Page HTML length: ${pageHtml.length} characters`);

                    const links = findProductLinks($, request.url);
                    crawlerLog.info(`Found ${links.length} product links on page`);

                    if (links.length === 0) {
                        // Debug: check what the page contains
                        const bodyText = $('body').text().substring(0, 500);
                        crawlerLog.info(`Page body preview: ${bodyText}...`);
                        const allLinks = $('a').length;
                        crawlerLog.info(`Total links on page: ${allLinks}`);
                        const productLinks = $('a[href*="/c/product/"]').length;
                        crawlerLog.info(`Product-like links: ${productLinks}`);

                        // Check for JSON data in scripts
                        const scripts = $('script').filter((_, el) => {
                            const text = $(el).html() || '';
                            return text.includes('product') || text.includes('Product');
                        });
                        crawlerLog.info(`Scripts with product data: ${scripts.length}`);
                        if (scripts.length > 0) {
                            const scriptText = scripts.first().html().substring(0, 200);
                            crawlerLog.info(`Script preview: ${scriptText}...`);
                        }
                    }

                    if (collectDetails) {
                        const remaining = RESULTS_WANTED - saved;
                        const toEnqueue = links.slice(0, Math.max(0, remaining));
                        if (toEnqueue.length) {
                            await enqueueLinks({ urls: toEnqueue, userData: { label: 'DETAIL' } });
                            crawlerLog.info(`Enqueued ${toEnqueue.length} product detail pages`);
                        } else {
                            crawlerLog.info('No products to enqueue');
                        }
                    } else {
                        const remaining = RESULTS_WANTED - saved;
                        const toPush = links.slice(0, Math.max(0, remaining));
                        if (toPush.length) {
                            await Dataset.pushData(toPush.map(u => ({ url: u, _source: 'bhphotovideo.com' })));
                            saved += toPush.length;
                            crawlerLog.info(`Saved ${toPush.length} basic product URLs`);
                        } else {
                            crawlerLog.info('No basic URLs to save');
                        }
                    }

                    if (saved < RESULTS_WANTED && pageNo < MAX_PAGES) {
                        const next = findNextPage($, request.url);
                        if (next) {
                            await enqueueLinks({ urls: [next], userData: { label: 'LIST', pageNo: pageNo + 1 } });
                            crawlerLog.info(`Enqueued next page: ${next}`);
                        } else {
                            crawlerLog.info('No next page found, ending pagination');
                        }
                    } else {
                        crawlerLog.info(`Stopping: saved=${saved}, wanted=${RESULTS_WANTED}, page=${pageNo}, max=${MAX_PAGES}`);
                    }
                    return;
                }                if (label === 'DETAIL') {
                    if (saved >= RESULTS_WANTED) {
                        crawlerLog.info('Reached results limit, skipping detail page');
                        return;
                    }
                    try {
                        const json = extractFromJsonLd($);
                        const data = json || {};
                        crawlerLog.info(`Processing product: ${request.url}`);
                        if (!data.name) data.name = $('h1[data-selenium="productTitle"], h1.product-title, .product-name, h1').first().text().trim() || null;
                        if (!data.brand) data.brand = $('[data-selenium="productBrand"], .brand, .manufacturer, .brand-name').first().text().trim() || null;
                        if (!data.category) data.category = $('[data-selenium="breadcrumb"], .breadcrumb, .breadcrumbs a').last().text().trim() || category || null;
                        if (!data.price) {
                            const priceSelectors = '[data-selenium="productPrice"], .price, .current-price, .sale-price, .price-current';
                            const priceText = $(priceSelectors).first().text().trim();
                            const priceMatch = priceText.match(/\$?(\d+(?:\.\d{2})?)/);
                            data.price = priceMatch ? parseFloat(priceMatch[1]) : null;
                        }
                        if (!data.description_html) {
                            const descSelectors = '[data-selenium="productDescription"], .description, .product-description, .details, .product-details, .specs, .overview';
                            const desc = $(descSelectors).first();
                            data.description_html = desc && desc.length ? String(desc.html()).trim() : null;
                        }
                        data.description_text = data.description_html ? cleanText(data.description_html) : null;
                        if (!data.images || !data.images.length) {
                            const imgSelectors = 'img[data-selenium*="productImage"], .product-gallery img, .gallery img, .product-images img';
                            const imgs = $(imgSelectors).map((_, img) => $(img).attr('src') || $(img).attr('data-src') || $(img).attr('data-lazy-src')).get().filter(src => src && !src.includes('placeholder') && !src.includes('lazy') && !src.includes('spinner'));
                            data.images = imgs.map(src => toAbs(src, request.url));
                        }
                        if (!data.featured_image) {
                            // Assume the first image is the featured one
                            data.featured_image = data.images.length > 0 ? data.images[0] : null;
                            // Or find specific main image: const mainImg = $('img[data-selenium="mainProductImage"], .main-image img').first().attr('src');
                            // if (mainImg) data.featured_image = toAbs(mainImg, request.url);
                        }
                        if (!data.reviews) {
                            const reviewSelectors = '[data-selenium="reviewCount"], .reviews, .review-count, .rating-count, .review-summary, [data-testid*="review"]';
                            const reviewText = $(reviewSelectors).first().text().trim();
                            const reviewMatch = reviewText.match(/(\d+)/);
                            data.reviews = reviewMatch ? parseInt(reviewMatch[1]) : null;
                        }
                        if (data.in_stock === undefined) {
                            const stockSelectors = '[data-selenium="stockStatus"], .stock, .availability, .stock-status';
                            const stockText = $(stockSelectors).first().text().trim().toLowerCase();
                            data.in_stock = stockText.includes('in stock') || stockText.includes('available') || stockText.includes('ships');
                        }

                        const item = {
                            name: data.name || null,
                            brand: data.brand || null,
                            category: category || null,
                            price: data.price || null,
                            currency: data.currency || 'USD',
                            in_stock: data.in_stock || false,
                            reviews: data.reviews || null,
                            featured_image: data.featured_image || null,
                            description_html: data.description_html || null,
                            description_text: data.description_text || null,
                            images: data.images || [],
                            url: request.url,
                        };

                        await Dataset.pushData(item);
                        saved++;
                        crawlerLog.info(`Saved product ${saved}/${RESULTS_WANTED}: ${data.name || 'Unknown'}`);
                    } catch (err) {
                        crawlerLog.error(`DETAIL ${request.url} failed: ${err.message}`);
                        // Continue processing other pages
                    }
                }
            }
        });

        await crawler.run(initial.map(u => ({ url: u, userData: { label: 'LIST', pageNo: 1 } })));
        log.info(`Finished. Saved ${saved} items`);
    } finally {
        await Actor.exit();
    }
}

main().catch(err => { console.error(err); process.exit(1); });
