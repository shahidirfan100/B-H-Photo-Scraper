import assert from 'node:assert/strict';
import test from 'node:test';

import { parseListingStateFromHtml } from '../src/listing-html.js';

const escaping = (value) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

test('reads the listing store out of an escaped data-data attribute', () => {
    const payload = {
        ListingStore: {
            state: { response: { data: { pageNumber: 1, items: [{ core: { shortDescription: 'A & B "quoted"' } }] } } },
        },
    };
    const html = `<div class="bh-preloaded-data" data-data="${escaping(JSON.stringify(payload))}"></div>`;

    const data = parseListingStateFromHtml(html);

    assert.equal(data.pageNumber, 1);
    assert.equal(data.items[0].core.shortDescription, 'A & B "quoted"');
});

test('ignores other preloaded blocks and non-JSON payloads', () => {
    const html = '<div data-data="{&quot;IconStore&quot;:{}}"></div><div data-data="ListingStore{"></div>';

    assert.equal(parseListingStateFromHtml(html), null);
});

test('returns null when the listing store has no item array', () => {
    const payload = { ListingStore: { state: { response: { data: { pageNumber: 1 } } } } };
    const html = `<div data-data="${escaping(JSON.stringify(payload))}"></div>`;

    assert.equal(parseListingStateFromHtml(html), null);
});
