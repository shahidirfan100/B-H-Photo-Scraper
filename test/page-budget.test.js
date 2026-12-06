import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');

for (const [maxPages, resultsWanted, expected] of [[1, 5, 1], [2, 5, 2], [5, 1, 1]]) {
    test(`requests and saves exactly ${expected} pages with max_pages=${maxPages} and results_wanted=${resultsWanted}`, async () => {
        const input = { startUrls: ['https://example.invalid/pn/1'], max_pages: maxPages, results_wanted: resultsWanted };
        const requests = [];
        const writes = [];
        const prefix = source.indexOf('Actor.main(async');
        assert.ok(prefix >= 0);
        const actor = vm.runInNewContext(source.slice(prefix), {
            Actor: { main: (fn) => fn(), getInput: async () => input },
            Dataset: { pushData: async (items) => writes.push(...items) },
            log: { info() {}, warning() {} },
            parseResultsLimit: (x, fallback) => x ?? fallback,
            clampInt: (x, options) => x ?? options.defaultValue,
            normalizeInputStartUrls: (x) => x.startUrls,
            isSupportedListingUrl: () => true,
            createProxyFactory: async () => null,
            createHttpSession: () => ({}),
            fetchListingPage: async (_, url) => {
                requests.push(url);
                const page = Number(url.split('/').at(-1));
                return { listingData: { items: [{ name: `entry-${page}` }], pageNumber: page, count: 5, itemsPerPage: 1 } };
            },
            extractCategoryName: () => null,
            mapListingItem: (item) => item,
            pruneEmpty: (item) => item,
            buildProductKey: (item) => item.name,
            buildPaginatedListingUrl: (url, page) => url.replace(/\/\d+$/, `/${page}`),
        });
        await actor;
        assert.equal(requests.length, expected);
        assert.equal(writes.length, expected);
    });
}
