import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const schema = JSON.parse(readFileSync(new URL('../.actor/input_schema.json', import.meta.url), 'utf8'));
const { startUrls } = schema.properties;
const pattern = new RegExp(startUrls.items.properties.url.pattern);

test('startUrls prefill and default match the URL pattern', () => {
    for (const entry of [...startUrls.prefill, ...startUrls.default]) {
        assert.equal(pattern.test(entry.url), true, entry.url);
    }
});

test('URL pattern accepts category listing pages and pagination', () => {
    for (const url of [
        'https://www.bhphotovideo.com/c/buy/Lenses/ci/9812',
        'https://www.bhphotovideo.com/c/buy/Lenses/ci/9812/',
        'https://www.bhphotovideo.com/c/buy/Lenses/ci/9812/pn/3?fct=x',
        'https://www.bhphotovideo.com/c/buy/Digital-Cameras/ci/9811/N/4288586282/pn/2',
        'http://www.bhphotovideo.com/c/buy/Lenses/ci/9812',
    ]) {
        assert.equal(pattern.test(url), true, url);
    }
});

test('URL pattern blocks pages that cannot produce a listing', () => {
    for (const url of [
        'https://www.bhphotovideo.com/c/search?Ntt=camera',
        'https://www.bhphotovideo.com/c/browse/Photography/ci/989/N/4294538916',
        'https://www.bhphotovideo.com/c/product/1935439-REG/sony.html',
        'https://www.bhphotovideo.com/c/buy/Digital-Cameras/ci/9811/extra',
        'https://www.bhphotovideo.com/c/buy/Digital-Cameras/ci/not-a-number',
        'https://example.com/c/buy/Digital-Cameras/ci/9811',
        'https://bhphotovideo.com.evil.com/c/buy/Digital-Cameras/ci/9811',
        'not a url',
    ]) {
        assert.equal(pattern.test(url), false, url);
    }
});
