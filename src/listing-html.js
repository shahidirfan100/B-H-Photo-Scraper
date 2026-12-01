const HTML_ENTITIES = { '&quot;': '"', '&#x27;': "'", '&#39;': "'", '&lt;': '<', '&gt;': '>', '&amp;': '&' };

// The SSR payload sits HTML-escaped in a data-data attribute; &amp; is decoded
// last so an escaped ampersand does not turn the rest of the payload into junk.
const decodeHtmlAttribute = (value) => value.replace(/&(quot|#x27|#39|lt|gt|amp);/g, (entity) => HTML_ENTITIES[entity]);

export const parseListingStateFromHtml = (html) => {
    const attributeRe = /data-data="([^"]*)"/g;
    let match;

    while ((match = attributeRe.exec(html))) {
        const raw = match[1];
        if (!raw.includes('ListingStore')) continue;

        try {
            const data = JSON.parse(decodeHtmlAttribute(raw))?.ListingStore?.state?.response?.data;
            if (data && Array.isArray(data.items)) return data;
        } catch {
            // A preloaded block that is not JSON is not the listing store.
        }
    }

    return null;
};
