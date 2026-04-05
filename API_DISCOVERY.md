# API Discovery

## Discovery Context
- Target website: `www.bhphotovideo.com`
- Discovery method: URLScan + in-page state inspection
- Relevant URLScan scan for endpoint shortlist: `0197c0c7-7cd0-761f-b66c-45b953860d29`
- Critical page-state signal: `ListingStore.responseQuery.type = "/api/navigation/category"`

## Candidate Endpoints (Ranked)

| Endpoint | Method | JSON | Pagination | Estimated Score |
|---|---|---:|---|---:|
| `/api/navigation/category` | POST | Yes | `query.pageNumber` | 90 |
| `/api/item/p/product-details` | GET | Yes | parameterized | 60 |
| `/api/marketing/featured/items` | GET | Yes | limited | 55 |
| `/api/header/megamenu` | GET | Yes | none | 55 |
| `/api/marketing/categoryexperts/all` | GET | Yes | none | 50 |

Scoring model:
- Returns JSON directly: +30
- >15 usable fields: +25
- No auth secrets in actor code: +20
- Pagination support: +15
- Field parity/extension vs old actor: +10

## Selected API
- Endpoint: `https://www.bhphotovideo.com/api/navigation/category`
- Method: `POST`
- Query string: `aperture=1` + generated `cliReqId`
- Request body:
  - `query.pageNumber`
  - `query.filters`
  - `query.categoryId`
  - `query.nValue`
  - `query.descriptionForUrl`
  - `state`
- Pagination: `query.pageNumber`, bounded by `count/itemsPerPage`
- Response path: `data.items` (plus tolerant fallback parsers for equivalent shapes)

Why selected:
- Native listing endpoint used by B&H listing state.
- Rich nested payload with significantly broader coverage than DOM scraping.
- Deterministic pagination and consistent query shape.

## Fields Mapped In Actor Output
- `name`, `brand`, `price`, `currency`, `category`, `category_path`
- `in_stock`, `stock_availability`, `stock_status`, `stock_message`, `stock_description`
- `reviews`, `rating`
- `featured_image`, `images`
- `description_text`, `url`, `bitly_url`
- `sku`, `bhId`, `mpn`, `brand_series_model`
- `is_download`, `is_bh_kit`, `is_j_kit`, `is_gift_card`, `is_mfr_bundle`, `has_essential_kits`, `is_used`
- `quantity`, `buying_options`, `promotions`, `rebates`, `flags`, `condition_flags`, `notes`, `selling_points`, `shipping`, `store_info`, `leasing`, `financing`, `_source`

## Runtime Strategy
- Primary path: direct `gotScraping` API request to `/api/navigation/category`
- Secondary fallback: `gotScraping` page-state extraction from `.bh-preloaded-data` (`ListingStore.response.data`)
- Final fallback: Playwright Firefox page-state extraction (still using listing payload, no Cheerio/DOM-field scraping logic)
- Output hygiene: recursive null/empty pruning + dedupe by `bhId`/`sku`/normalized URL/fallback composite key
- Input schema was intentionally left unchanged
