import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { parseListingStateFromHtml } from '../src/listing-html.js';
import { isSupportedListingUrl } from '../src/listing-urls.js';

const manifest = JSON.parse(readFileSync(new URL('../.actor/input_schema.json', import.meta.url), 'utf8'));
const raw = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
const program = raw.replace(/^import .*;\r?\n/gm, '');
const standard = manifest.properties.startUrls.default;
const other = [{ url: 'https://www.bhphotovideo.com/c/buy/Lenses/ci/9812' }];
for (const [input, expected, slug, pages] of [
    [{ startUrls: standard }, 20, 'Digital-Cameras', 1],
    [{ startUrls: other, results_wanted: 2 }, 2, 'Lenses', 1],
    [{ startUrls: standard, results_wanted: 100, max_pages: 5 }, 100, 'Digital-Cameras', 5],
]) {
    test(`B&H saves ${expected} unique products from ${slug}`, async () => {
        const requests = [];
        const records = [];
        await vm.runInNewContext(program, {
            Actor: { main: (fn) => fn(), getInput: async () => input },
            Dataset: { pushData: async (rows) => records.push(...rows) },
            Impit: class {
                async fetch(url) {
                    const parsed = new URL(url);
                    const page = Number(parsed.pathname.match(/\/pn\/(\d+)/)?.[1] ?? 1);
                    requests.push({ slug: parsed.pathname.split('/')[3], page });
                    const items = Array.from({ length: 25 }, (_, i) => {
                        const id = String(1000 + ((page - 1) * 24) + i);
                        return { itemKey: { skuNo: id }, core: { itemCode: id, shortDescription: slug + ' ' + id, detailsUrl: `/c/product/${id}` } };
                    });
                    const data = { pageNumber: page, count: 193, itemsPerPage: 25, items };
                    const listing = { ListingStore: { state: { response: { data } } } };
                    const json = JSON.stringify(listing).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
                    return { status: 200, text: async () => `<div class="bh-preloaded-data" data-data="${json}"></div>` };
                }
            },
            chromium: { launch: () => assert.fail('Unexpected browser fallback in fixture') },
            log: { info() {}, warning() {} },
            parseListingStateFromHtml,
            isSupportedListingUrl,
            process: { env: {} },
            URL,
            setTimeout: (finish) => finish(),
        });
        assert.equal(records.length, expected);
        assert.equal(new Set(records.map(({ sku }) => sku)).size, expected);
        assert.ok(records.every(({ name }) => name.startsWith(slug + ' ')));
        assert.deepEqual(requests, Array.from({ length: pages }, (_, i) => ({ slug, page: i + 1 })));
    });
}
