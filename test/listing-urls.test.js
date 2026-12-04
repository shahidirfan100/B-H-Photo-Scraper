import assert from 'node:assert/strict';
import test from 'node:test';

import { isSupportedListingUrl } from '../src/listing-urls.js';

test('accepts category listing URLs with and without a category id and page number', () => {
    assert.equal(isSupportedListingUrl('https://www.bhphotovideo.com/c/buy/Digital-Cameras/ci/9811/N/4288586282'), true);
    assert.equal(isSupportedListingUrl('https://www.bhphotovideo.com/c/buy/Lenses/ci/9812'), true);
    assert.equal(isSupportedListingUrl('https://www.bhphotovideo.com/c/buy/Lenses/ci/9812/pn/3?fct=x'), true);
});

test('rejects page types that do not expose a listing payload', () => {
    for (const url of [
        'https://www.bhphotovideo.com/c/search?Ntt=camera',
        'https://www.bhphotovideo.com/c/browse/Photography/ci/989/N/4294538916',
        'https://www.bhphotovideo.com/c/product/1935439-REG/sony.html',
        'https://example.com/c/buy/Digital-Cameras/ci/9811',
        'not a url',
    ]) {
        assert.equal(isSupportedListingUrl(url), false, url);
    }
});
