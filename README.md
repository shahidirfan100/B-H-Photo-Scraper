## What does B&H Photo Product Scraper do?

B&H Photo Product Scraper collects structured product listing data from B&H Photo category listing pages. Provide one or more public B&H Photo `/c/buy/` URLs in `startUrls`, set the result and page limits, and receive a dataset containing product names, brands, prices, stock status, ratings, images, product identifiers, and source URLs.

The dataset is useful for photography equipment research, price comparison, inventory monitoring, competitor analysis, catalog building, and e-commerce data workflows. Results can be downloaded from Apify in JSON, CSV, Excel, XML, and other supported formats.

## Why use B&H Photo Product Scraper?

- **Photography catalog research** - Collect cameras, lenses, lighting, audio, computers, accessories, and other products from selected B&H Photo categories.
- **Price comparison** - Store current prices, displayed currency, sale information, savings, and product identifiers for comparison workflows.
- **Inventory monitoring** - Track whether products are in stock, out of stock, limited, discontinued, preorder, or otherwise unavailable when B&H Photo publishes that status.
- **Product discovery** - Start with category URLs to build a focused product list without manually copying each result.
- **Review and rating analysis** - Capture review counts and ratings when they are available in the listing data.
- **Image and catalog enrichment** - Save the featured image, gallery images, product descriptions, category paths, manufacturer part numbers, and B&H identifiers.
- **Repeatable data collection** - Run on demand, schedule recurring runs, send results through webhooks, or access datasets through the Apify API.

## What data can you extract from B&H Photo?

| Field | Type | Description |
|-------|------|-------------|
| `name` | String | Product name shown in the B&H Photo listing. |
| `brand` | String | Product brand or manufacturer name. |
| `price` | Number | Current numeric product price. |
| `currency` | String | Currency code, normally `USD`. |
| `price_strikethrough` | Number | Previous or crossed-out price when available. |
| `price_grayed` | Number | Grayed-out price value when supplied by the listing. |
| `price_currency_display` | String | Formatted price text shown by B&H Photo. |
| `price_savings` | String or Number | Savings information when published. |
| `price_map_message` | String | MAP pricing message when available. |
| `category` | String | Main category associated with the listing page. |
| `category_path` | Array | Category hierarchy with category names, IDs, and URLs. |
| `in_stock` | Boolean | Normalized stock flag. |
| `stock_availability` | String | Normalized status such as `in_stock`, `limited_stock`, `out_of_stock`, or `discontinued`. |
| `stock_status` | String | Original availability status when provided. |
| `stock_message` | String | Store availability message shown for the product. |
| `stock_description` | String | Additional stock description when available. |
| `reviews` | Number | Number of customer reviews. |
| `rating` | Number | Product rating when available. |
| `featured_image` | String | Primary product image URL. |
| `images` | Array | Unique product image URLs found in the listing data. |
| `description_text` | String | Product description or listing summary. |
| `url` | String | Clean B&H Photo product URL. |
| `sku` | Number or String | B&H Photo SKU when available. |
| `bhId` | String | B&H product identifier. |
| `mpn` | String | Manufacturer part number. |
| `brand_series_model` | String | Brand, series, or model label when available. |
| `selling_points` | Array | Product selling points published in the listing. |
| `_source` | String | Source identifier, normally `bhphotovideo.com`. |

Additional listing information such as promotions, rebates, buying options, shipping, store information, financing, leasing, and product flags may be included when B&H Photo provides it. Empty values are omitted from dataset records.

## How to scrape B&H Photo data

1. Open B&H Photo Product Scraper in Apify Store.
2. Add one or more public B&H Photo category listing URLs (`/c/buy/...`) to `startUrls`.
3. Set `results_wanted` and `max_pages` for the size of the collection.
4. Start the run and review the dataset preview.
5. Export the results or connect the dataset to a scheduled workflow, webhook, spreadsheet, or application.

The actor processes each supplied URL and removes duplicate products across pages and URLs. `max_pages` limits pagination for each starting URL, while `results_wanted` limits the total number of products saved in the run.

## Input Parameters

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `startUrls` | Array | No | Digital Cameras category URL | B&H Photo category listing URLs (`/c/buy/...`), entered as `{ "url": "https://..." }` objects. Search, browse, and product URLs are blocked by the input form. |
| `results_wanted` | Integer | No | `20` | Maximum number of products to save. Use `0` or a negative value for no product limit. |
| `max_pages` | Integer | No | `3` | Maximum number of listing pages to process for each starting URL. Values are limited to the supported range of 1 to 200. |
| `proxyConfiguration` | Object | No | Apify Residential | Proxy settings. Supports `useApifyProxy`, `proxyUrls`, `apifyProxyGroups`, and `apifyProxyCountry`. Residential exits in any country work; no country pin is needed. Set `{}` to run without a proxy. Residential proxy traffic is billed to the Actor owner. |

Values you pass in the run input take priority over the schema defaults. Use complete public B&H Photo category listing URLs copied from the page you want to collect.

## Output Data

Each dataset item represents one unique B&H Photo product listing. Fields are included when the source provides a usable value.

| Field | Type | Description |
|-------|------|-------------|
| `name` | String | Product title. |
| `brand` | String | Brand name. |
| `price` | Number | Current product price. |
| `currency` | String | Currency code. |
| `category` | String | Listing category. |
| `in_stock` | Boolean | Normalized availability flag. |
| `stock_availability` | String | Normalized stock state. |
| `reviews` | Number | Review count. |
| `rating` | Number | Average rating when available. |
| `featured_image` | String | Main image URL. |
| `images` | Array | Product image URLs. |
| `description_text` | String | Product summary. |
| `url` | String | Product page URL. |
| `sku` | Number or String | B&H SKU. |
| `bhId` | String | B&H product ID. |
| `mpn` | String | Manufacturer part number. |
| `_source` | String | Source website identifier. |

## Usage Examples

### Basic Category Collection

Collect products from a B&H Photo digital cameras category:

```json
{
  "startUrls": [
    {
      "url": "https://www.bhphotovideo.com/c/buy/Digital-Cameras/ci/9811/N/4288586282"
    }
  ],
  "results_wanted": 50,
  "max_pages": 3
}
```

### Multiple Categories

Process several B&H Photo categories in one run:

```json
{
  "startUrls": [
    {
      "url": "https://www.bhphotovideo.com/c/buy/Digital-Cameras/ci/9811"
    },
    {
      "url": "https://www.bhphotovideo.com/c/buy/Lenses/ci/9812"
    }
  ],
  "results_wanted": 100,
  "max_pages": 5
}
```

### Larger Collection with Apify Proxy

Collect products across more pages with the default Apify Residential proxy:

```json
{
  "startUrls": [
    {
      "url": "https://www.bhphotovideo.com/c/buy/Digital-Cameras/ci/9811"
    }
  ],
  "results_wanted": 0,
  "max_pages": 10,
  "proxyConfiguration": {
    "useApifyProxy": true,
    "apifyProxyGroups": ["RESIDENTIAL"]
  }
}
```

## Sample Output

The following example shows one product record. Some optional fields may be absent when the listing does not publish them.

```json
{
  "name": "Ricoh GR IV Monochrome Digital Camera",
  "brand": "Ricoh",
  "price": 2196.99,
  "currency": "USD",
  "category": "Digital Cameras",
  "category_path": [
    {
      "id": 9811,
      "name": "Digital Cameras",
      "url": "https://www.bhphotovideo.com/c/buy/Digital-Cameras/ci/9811"
    }
  ],
  "in_stock": false,
  "stock_availability": "out_of_stock",
  "reviews": 0,
  "featured_image": "https://static.bhphoto.com/images/images500x500/ricoh_gr_iv_monochrome_digital_1768409134_1926946.jpg",
  "images": [
    "https://static.bhphoto.com/images/images500x500/ricoh_gr_iv_monochrome_digital_1768409134_1926946.jpg"
  ],
  "description_text": "Ricoh GR IV Monochrome Digital Camera",
  "url": "https://www.bhphotovideo.com/c/product/1926946-REG/ricoh_gr_iv_monochrome_digital.html",
  "sku": 1926946,
  "bhId": "RIGR4M",
  "_source": "bhphotovideo.com"
}
```

## Tips for best results

- Use direct B&H Photo category listing URLs instead of shortened or tracking-heavy links.
- Start with `results_wanted: 20` and `max_pages: 1` to confirm that a URL returns the products you need.
- Increase both limits gradually for larger catalog collections.
- Use multiple starting URLs when you need to compare separate categories.
- Use `sku`, `bhId`, or `url` to match products between scheduled runs.
- Expect some fields to be missing when B&H Photo does not show that information in the listing data.
- Review the dataset preview after a run because retailer pages, categories, and availability messages can change.

## Integrations

- **Google Sheets** - Review product prices, stock states, and catalog changes in a spreadsheet.
- **Airtable** - Build a searchable product catalog with images and identifiers.
- **Webhooks** - Send completed run notifications and dataset information to another service.
- **Make or Zapier** - Trigger price, stock, or catalog workflows.
- **Apify API** - Start runs and retrieve dataset records programmatically.
- **JSON, CSV, Excel, and XML** - Export results for analysis, reporting, imports, and data pipelines.

## Frequently Asked Questions

### Can I scrape multiple B&H Photo categories at once?

Yes. Add multiple category listing URLs to `startUrls`. Products are deduplicated across the supplied URLs before they are saved.

### Can I use a search, browse, or product URL?

No. Those pages do not ship the listing data that the actor reads. Supply a category listing URL such as `https://www.bhphotovideo.com/c/buy/Digital-Cameras/ci/9811/N/4288586282`; other page types are blocked by the input form, and an API input that bypasses the form still fails fast when no usable category URL is supplied.

### Does the actor collect out-of-stock products?

Yes. Products remain in the dataset when the listing includes them, with `in_stock` set to `false` and a normalized value in `stock_availability` when the status can be determined.

### How do `results_wanted` and `max_pages` work together?

`results_wanted` limits the total products saved in a run, while `max_pages` limits pagination for each starting URL. Setting `results_wanted` to `0` removes the product cap, but `max_pages` still limits how far each URL is processed.

### Can I export B&H Photo data to CSV or Excel?

Yes. Apify datasets can be downloaded as JSON, CSV, Excel, XML, and other supported formats, or accessed through the Apify API.

### Why is a field missing from a product record?

Fields are omitted when the B&H Photo listing does not provide a usable value. Availability, ratings, savings, descriptions, and category details can vary by product and page type.

### Can I run this Actor on a schedule?

Yes. Create an Apify schedule to collect the same categories hourly, daily, weekly, or at another interval supported by your workflow.

### How fast is a run?

Each listing page is read in about a second, so 20 products normally arrive in a few seconds and a three-page run of 60 products takes a few more. If an IP is challenged, the actor tries a second connection profile and then a full browser page for that request; a challenged IP can still make the run fail.

### Do I need a proxy in a specific country?

No. The actor does not depend on a US exit; any residential exit works. Connect from a residential or office IP and a proxy is optional. Runs started from a datacenter IP are usually challenged by B&H Photo, so the default residential proxy is recommended on Apify.

### What happens when B&H Photo blocks a request?

The actor retries the page, then switches to a full browser session, which usually passes the challenge. If a whole session produces no products, it repeats the run once with a fresh proxy session. A run that still reads no product fails with an explicit error instead of reporting an empty success.

### Is it legal to collect B&H Photo data?

Public web data collection may be subject to applicable laws, privacy requirements, and B&H Photo's terms. You are responsible for choosing lawful inputs, respecting access limits, and using the collected data responsibly.

## Related Actors

- [Walmart Product Scraper](https://apify.com/shahidirfan/walmart-product-scraper) - Collect product prices, ratings, availability, seller information, and listing data from Walmart.
- [Target Product Scraper](https://apify.com/shahidirfan/target-product-scraper) - Gather structured product listings from Target for retail research and comparison workflows.
- [AutoZone Products Scraper](https://apify.com/shahidirfan/autozone-products-scraper) - Extract automotive product catalogs, prices, availability, and related retail listing data from AutoZone.

## Support

For issues, feature requests, or changes to supported B&H Photo page formats, use the Issues tab on the Actor page in Apify Console.

## Legal Notice

This Actor is intended for legitimate collection of publicly available product listing data. Users are responsible for complying with applicable laws, website terms, privacy rules, and any restrictions that apply to their intended use of the data.
