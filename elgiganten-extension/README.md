# Elgiganten Product Scraper (Chrome extension)

Collects products from **elgiganten.se** and exports them as a Shopify import
sheet with **exactly the same 66 columns** as `Phoenix_nya_produkter.xlsx`.

## Install (one time, ~1 minute)

1. Download this folder (`elgiganten-extension`) to your computer and unzip it if needed.
2. In Chrome, go to `chrome://extensions`.
3. Turn on **Developer mode** (switch in the top-right corner).
4. Click **Load unpacked** and choose the `elgiganten-extension` folder.
5. Click the puzzle-piece icon in Chrome's toolbar and pin **Elgiganten Product Scraper**.

## Use

- **The whole store:** click the extension icon (or the dashboard) → **Scrape the ENTIRE store**.
  It first reads Elgiganten's own list of every product page (the sitemap made for
  Google), so it knows about all products within seconds, then scrapes them one by
  one. If that list isn't available it walks through every category instead.
  Expect it to take a day or more for the full store; the dashboard shows the time
  left. It keeps the computer awake while running, and you can pause and continue
  later (even after closing Chrome).

- **A whole category:** open the category on elgiganten.se (e.g. *Spelkonsoler*),
  click the extension icon → **Scrape every product in this category**. The
  dashboard opens and works through every product by itself. Keep the dashboard tab open.
- **Many categories at once:** open the dashboard and paste the links, one per line → **Add to queue** → **Start**.
- **One product:** open the product page → extension icon → **Save this product**.
- **While browsing:** tick **Auto-save every product page I open**.
- **Export:** dashboard → section 3. There are three downloads:
  - **Shopify PRODUCT import file (.csv)** → in Shopify go to **Products → Import**.
    (Not the Inventory page — that importer only accepts stock numbers and gives the
    "Column Headers … are misspelled or do not exist" error for a product file.)
  - **Shopify INVENTORY file (.csv)** → optional, after the products exist:
    **Products → Inventory → Import**. Columns are Shopify's inventory template word for
    word. Fill in *Stock quantity* and *Shopify location name* in Settings first.
  - **Excel — exact Phoenix layout** → the 66 Phoenix columns, for your records.

### Why the Shopify product file differs from the Phoenix file

The Phoenix file is a Shopify export that was edited by hand, and those edits are
what Shopify rejects: headers are case-sensitive (`Variant price` must be
`Variant Price`, `Variant Inventory QTY` must be `Variant Inventory Qty`), pictures
go in one `Image Src` column with an extra row per extra picture (not `Image 1–5`),
`Beskrivningar` isn't a Shopify column (the description goes in `Body (HTML)`), two
columns had no name, and `Variant Compare At Price` must be a price, not TRUE.
The Shopify file keeps everything else in the same order with the same names.

You can close Chrome at any time; saved products and the waiting queue are kept.
Press **Start** again to continue where it stopped.

## What goes in each column

| Column | Filled with |
|---|---|
| Handle | brand + title, e.g. `sony-playstation-5-slim` |
| Title | product name |
| Vendor | brand in CAPITALS |
| Tags | Elgiganten category (deepest breadcrumb) |
| Beskrivningar | product description (plain text) |
| Variant SKU | Elgiganten article number (optional prefix in Settings) |
| Variant Grams | weight in grams (package weight if shown, else product weight) |
| Cost per item | Elgiganten's price |
| Variant price | Elgiganten's price × markup (Settings, default 1.0) |
| Variant Compare At Price / Requires Shipping | TRUE (same as the Phoenix file) |
| Variant Barcode | EAN |
| Image 1–5 | product image links |

Everything else is left empty, as in the Phoenix file. The Excel file also has a
second sheet, **Källdata**, with the product link, full category path, stock
status and all image links, for checking.

## Live preview

The dashboard shows a **spreadsheet preview** that updates while it scrapes: the
same 66 column names in the same order (with Excel column letters A, B, C …),
exactly as the downloaded file will look. New rows flash green. Tick *Hide columns
that are empty in every row* to see only the filled ones (the download always
has all 66).

## Big exports

Shopify accepts CSV files up to 15 MB, so a large CSV export is automatically split
into several files (`…_del1av3.csv`, `…_del2av3.csv`, …). Import them one after another.
The Excel file is always one file.

## Duplicates

A product is stored by its Elgiganten article number, so it can never be saved
twice; links to products that are already saved or already waiting are skipped
and counted under **duplicates skipped**. On export, a product with the same EAN as one already exported is also skipped.

## How it reads a page (why it's reliable)

It reads each product from four independent places — the page's hidden
product data (schema.org), the site's own app data, the page's share tags and the
visible page (heading, breadcrumbs, specification table, pictures) — and combines
them. It first downloads pages quickly in the background; if something important
is missing it opens the page in a real background tab, opens the
"Specifikationer" panel and reads it there. Failed pages are retried 3 times, and
the run pauses itself if Elgiganten starts blocking.
