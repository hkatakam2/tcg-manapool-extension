# TCG ↔ Mana Pool Sealed Companion

A zero-backend Chrome Manifest V3 Side Panel extension for viewing **Magic: The Gathering sealed product** prices on the other marketplace (**TCGplayer ↔ Mana Pool**).

## Load in Chrome (Unpacked)

1. Open `chrome://extensions` in Chrome (or Edge/Brave).
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked**.
4. Select the `tcg-manapool-extension` folder.
5. Click the extension toolbar icon to open the **Side Panel**.

## How It Works (Zero API Keys, Zero Backend)

- **Mana Pool Sealed Export**: Fetches the public CDN snapshot from `https://manapool.com/api/v1/prices/sealed` (~2,200+ English sealed products) and caches it in `chrome.storage.local` for 10 minutes with `ETag` (`If-None-Match` / `304 Not Modified`) support. Builds instant in-memory bidirectional maps: `tcgplayer_product_id ↔ manapool_slug`.
- **Mana Pool Market Depth & Recent Sales**: Fetches `https://manapool.com/sealed/{slug}/__data.json` (cached 5 minutes in memory) for seller count, listed median, 5th-unit price, grouped market depth bands (`At Low`, `+1–5%`, `+5–10%`, `+10–20%`, `+20%+`), and the MTGJSON sealed ID, then queries `https://sb-api.manapool.com/rest/v1/recent_sales_sealed` (`Accept-Profile: views`, cached 5 minutes) for Mana Pool's last 5 recent sales.
- **TCGplayer Product Details, Depth & Recent Sales**: Fetches:
  - `https://mp-search-api.tcgplayer.com/v2/product/{id}/details` (summary prices, listings, sellers)
  - `https://mp-search-api.tcgplayer.com/v1/product/{id}/listings` (up to 50 listings grouped into the same `At Low` / `+1–5%` / `+5–10%` / `+10–20%` / `+20%+` landed-price bands, plus 5th-unit price)
  - `https://mpapi.tcgplayer.com/v2/product/{id}/latestsales` (last 5 sales, weighted average, total units sold)
  All cached 5 minutes in memory. Both sites render the exact same dual-marketplace layout: Product → Prices (TCGplayer & Mana Pool) → Recent Sales (TCGplayer & Mana Pool side by side) → Market Depth (TCGplayer & Mana Pool side by side).

## Default Fee Formulas

- **TCGplayer** (configurable in Settings):
  - Level 1–4: `10.75%` commission (capped at `$75` per item) + `2.5% + $0.30` processing
  - Pro / Sync: `9.25%` commission (capped at `$75` per item) + `2.5% + $0.30` processing
- **Mana Pool (Sealed)**:
  - `5%` marketplace fee (capped at `$50` per item) + `2.9% + $0.30` processing
  - `$0` buyer purchase fee on sealed products

## Run Unit Tests

```bash
node --test tests/fees.test.mjs tests/depth.test.mjs
```
