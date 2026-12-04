// Only /c/buy/ category pages ship the SSR listing payload. Search, browse,
// and product URLs answer 200 without it, so a fetch can never yield products.
const LISTING_PATH_RE = /^\/c\/buy\/[^/]+\/ci\/\d+(?:\/N\/\d+)?(?:\/pn\/\d+)?\/?$/i;

export const isSupportedListingUrl = (value) => {
    if (typeof value !== 'string') return false;

    try {
        const u = new URL(value);
        if (!/^https?:$/i.test(u.protocol)) return false;
        if (!/(^|\.)bhphotovideo\.com$/i.test(u.hostname)) return false;
        return LISTING_PATH_RE.test(u.pathname);
    } catch {
        return false;
    }
};
