/*
 * Builds the Shopify import sheet in exactly the same 66-column layout as the
 * reference file "Phoenix_nya_produkter.xlsx" (sheet "Blad1").
 */
(function () {
  const HEADERS = [
    'Handle', 'Title', 'Body (HTML)', 'Vendor', 'Product Category', 'Type', 'Tags', 'Beskrivningar', 'Published',
    'Option1 Name', 'Option1 Value', 'Option1 Linked To', 'Option2 Name', 'Option2 Value', 'Option2 Linked To',
    'Option3 Name', 'Option3 Value', 'Option3 Linked To', 'Variant SKU', 'Variant Grams', 'Variant Inventory Tracker',
    'Variant Inventory QTY', 'Variant Inventory Policy', 'Variant Fulfillment Service', 'Cost per item', 'Variant price',
    'Variant Compare At Price', 'Variant Requires Shipping', 'Variant Taxable', 'Variant Barcode',
    'Image 1', 'Image 2', 'Image 3', 'Image 4', 'Image 5', 'Image Position', 'Image Alt Text', 'Gift Card',
    'SEO Title', 'SEO Description', 'Google Shopping / Google Product Category', 'Google Shopping / Gender',
    'Google Shopping / Age Group', 'Google Shopping / MPN', 'Google Shopping / Condition', 'Google Shopping / Custom Product',
    'Google Shopping / Custom Label 0', 'Google Shopping / Custom Label 1', 'Google Shopping / Custom Label 2',
    'Google Shopping / Custom Label 3', 'Google Shopping / Custom Label 4',
    'Åldersgrupp (product.metafields.shopify.age-group)',
    'Färg (product.metafields.shopify.color-pattern)',
    'Kompletterande produkter (product.metafields.shopify--discovery--product_recommendation.complementary_products)',
    'Relaterade produkter (product.metafields.shopify--discovery--product_recommendation.related_products)',
    'Inställningar för relaterade produkter (product.metafields.shopify--discovery--product_recommendation.related_products_display)',
    'Optimerad produktsökning (product.metafields.shopify--discovery--product_search_boost.queries)',
    'Variant Image', 'Variant Weight Unit', 'Variant Tax Code', 'Included / Sweden', 'Price / Sweden',
    'Compare At Price / Sweden', '', '', 'Status',
  ];

  const DEFAULT_SETTINGS = {
    markup: 1, // selling price = Elgiganten price x markup
    roundTo9: false, // round selling price up so it ends in 9 (e.g. 1 990 -> 1 999)
    skuPrefix: '',
    bodyHtml: false, // example file leaves Body (HTML) empty
    mode: 'auto', // auto | fast | thorough
    delayMs: 1200, // (older versions) — replaced by speed
    speed: 'fast', // careful | normal | fast | turbo
    newestFirst: true,
    rescrape: false,
    autoCapture: false,
    status: 'active', // Shopify product status: active | draft
    stockQty: '', // empty = don't track stock in Shopify; a number = stock for in-stock products
    location: '', // Shopify location name, needed for the inventory CSV
    onlyInStock: true, // leave out products Elgiganten shows as sold out / not buyable
  };

  /*
   * SHOPIFY PRODUCT IMPORT (Products -> Import).
   * The Phoenix file is a Shopify product export that was edited by hand, and
   * those edits are exactly what Shopify rejects: "Variant price" must be
   * "Variant Price" (headers are case-sensitive), "Variant Inventory QTY" must
   * be "Variant Inventory Qty", "Image 1-5" must be one "Image Src" column with
   * extra rows for extra pictures, "Beskrivningar" is not a Shopify column (the
   * description belongs in "Body (HTML)"), two columns had no name, and
   * "Variant Compare At Price" must be a price, not TRUE.
   * Below is the same layout put back to Shopify's own export order and names.
   */
  const SHOPIFY_HEADERS = [
    'Handle', 'Title', 'Body (HTML)', 'Vendor', 'Product Category', 'Type', 'Tags', 'Published',
    'Option1 Name', 'Option1 Value', 'Option1 Linked To', 'Option2 Name', 'Option2 Value', 'Option2 Linked To',
    'Option3 Name', 'Option3 Value', 'Option3 Linked To', 'Variant SKU', 'Variant Grams', 'Variant Inventory Tracker',
    'Variant Inventory Qty', 'Variant Inventory Policy', 'Variant Fulfillment Service', 'Variant Price',
    'Variant Compare At Price', 'Variant Requires Shipping', 'Variant Taxable', 'Variant Barcode',
    'Image Src', 'Image Position', 'Image Alt Text', 'Gift Card', 'SEO Title', 'SEO Description',
    'Google Shopping / Google Product Category', 'Google Shopping / Gender', 'Google Shopping / Age Group',
    'Google Shopping / MPN', 'Google Shopping / Condition', 'Google Shopping / Custom Product',
    'Google Shopping / Custom Label 0', 'Google Shopping / Custom Label 1', 'Google Shopping / Custom Label 2',
    'Google Shopping / Custom Label 3', 'Google Shopping / Custom Label 4',
    'Åldersgrupp (product.metafields.shopify.age-group)',
    'Färg (product.metafields.shopify.color-pattern)',
    'Kompletterande produkter (product.metafields.shopify--discovery--product_recommendation.complementary_products)',
    'Relaterade produkter (product.metafields.shopify--discovery--product_recommendation.related_products)',
    'Inställningar för relaterade produkter (product.metafields.shopify--discovery--product_recommendation.related_products_display)',
    'Optimerad produktsökning (product.metafields.shopify--discovery--product_search_boost.queries)',
    'Variant Image', 'Variant Weight Unit', 'Variant Tax Code', 'Cost per item',
    'Included / Sweden', 'Price / Sweden', 'Compare At Price / Sweden', 'Status',
  ];

  // SHOPIFY INVENTORY IMPORT (Products -> Inventory -> Import) — Shopify's own template, word for word.
  const INVENTORY_HEADERS = [
    'Handle', 'Title', 'Option1 Name', 'Option1 Value', 'Option2 Name', 'Option2 Value', 'Option3 Name', 'Option3 Value',
    'SKU', 'HS Code', 'COO', 'Location', 'Bin name', 'Incoming (not editable)', 'Unavailable (not editable)',
    'Committed (not editable)', 'Available (not editable)', 'On hand (current)', 'On hand (new)',
    'Variant Packed Length', 'Variant Packed Width', 'Variant Packed Height', 'Variant Packed Dimension Unit',
  ];

  // Same style as the example: lower case, spaces -> "-", Swedish letters kept.
  function slugify(s) {
    return String(s || '')
      .toLowerCase()
      .normalize('NFC')
      .replace(/[^a-z0-9åäöéü]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .replace(/-{2,}/g, '-');
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  }

  function sellingPrice(price, settings) {
    if (price == null) return null;
    let p = price * (Number(settings.markup) || 1);
    if (settings.roundTo9) p = Math.ceil((p + 1) / 10) * 10 - 1;
    else p = Math.round(p * 100) / 100;
    return p;
  }

  function costText(price) {
    if (price == null) return '';
    return String(Math.round(price * 100) / 100);
  }

  // Remove duplicates: same article number is already impossible (it is the
  // storage key); here we also drop a product whose EAN was already seen.
  function dedupe(products, settings) {
    settings = Object.assign({}, DEFAULT_SETTINGS, settings || {});
    const EG = globalThis.EG;
    if (settings.onlyInStock && EG && EG.isBuyable) products = products.filter(EG.isBuyable);
    const byEan = new Set();
    const out = [];
    for (const p of products) {
      if (p.ean) {
        if (byEan.has(p.ean)) continue;
        byEan.add(p.ean);
      }
      out.push(p);
    }
    return out;
  }

  // Products saved by an older version get the same picture / description clean-up.
  function tidy(p) {
    const EG = globalThis.EG;
    if (!EG || !EG.cleanImages) return p;
    return Object.assign({}, p, { images: EG.cleanImages(p.images, p.id), description: EG.tidyLines(p.description), price: p.price != null && p.price < 5 ? null : p.price });
  }

  function buildRows(products, settings) {
    products = products.map(tidy);
    settings = Object.assign({}, DEFAULT_SETTINGS, settings || {});
    const usedHandles = new Map();
    const rows = [];
    for (const p of dedupe(products, settings)) {
      const brand = (p.brand || '').trim();
      const nameForHandle = brand && !p.title.toLowerCase().startsWith(brand.toLowerCase()) ? `${brand} ${p.title}` : p.title;
      let handle = slugify(nameForHandle) || `produkt-${p.id}`;
      if (usedHandles.has(handle) && usedHandles.get(handle) !== p.id) handle = `${handle}-${p.id}`;
      usedHandles.set(handle, p.id);

      let body = '';
      if (settings.bodyHtml) {
        const paras = String(p.description || '')
          .split(/\n+/)
          .filter(Boolean)
          .map((t) => `<p>${escapeHtml(t)}</p>`)
          .join('');
        const specRows = Object.entries(p.specs || {})
          .map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(v)}</td></tr>`)
          .join('');
        body = paras + (specRows ? `<table>${specRows}</table>` : '');
      }

      const r = {};
      HEADERS.forEach((h, i) => (r[i] = ''));
      const set = (name, v) => (r[HEADERS.indexOf(name)] = v == null ? '' : v);
      set('Handle', handle);
      set('Title', p.title);
      set('Body (HTML)', body);
      set('Vendor', brand.toUpperCase());
      set('Tags', p.category || '');
      set('Beskrivningar', p.description || '');
      set('Variant SKU', (settings.skuPrefix || '') + p.id);
      set('Variant Grams', p.weightGrams || '');
      set('Cost per item', costText(p.price));
      set('Variant price', sellingPrice(p.price, settings));
      set('Variant Compare At Price', true);
      set('Variant Requires Shipping', true);
      set('Variant Barcode', p.ean || '');
      (p.images || []).slice(0, 5).forEach((u, i) => set(`Image ${i + 1}`, u));
      rows.push(HEADERS.map((h, i) => r[i]));
    }
    return rows;
  }

  function sourceRows(products) {
    const head = ['Artikelnummer', 'URL', 'Titel', 'Märke', 'Kategori (hela vägen)', 'Pris (Elgiganten)', 'EAN', 'Tillverkarens art.nr', 'Vikt (g)', 'Lagerstatus', 'Antal bilder', 'Alla bilder', 'Skrapad'];
    return [head].concat(
      products.map((p) => [p.id, p.url, p.title, p.brand, (p.breadcrumbs || []).join(' > '), p.price, p.ean || '', p.mpn || '', p.weightGrams || '', p.availability || '', (p.images || []).length, (p.images || []).join(' | '), p.scrapedAt])
    );
  }

  function stamp() {
    const d = new Date();
    const z = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}`;
  }

  function toXlsxBlob(products, settings) {
    const XLSX = globalThis.XLSX;
    const rows = buildRows(products, settings);
    const ws = XLSX.utils.aoa_to_sheet([HEADERS].concat(rows));
    // Barcodes and SKUs as text so Excel doesn't turn 7350000000000 into 7.35E+12
    const skuCol = HEADERS.indexOf('Variant SKU');
    const eanCol = HEADERS.indexOf('Variant Barcode');
    for (let r = 1; r <= rows.length; r++) {
      [skuCol, eanCol].forEach((c) => {
        const ref = XLSX.utils.encode_cell({ r, c });
        if (ws[ref] && ws[ref].v !== '') {
          ws[ref].t = 's';
          ws[ref].v = String(ws[ref].v);
          ws[ref].z = '@';
        }
      });
    }
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Blad1');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sourceRows(products)), 'Källdata');
    const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    return new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  }

  function toCsvBlob(products, settings) {
    const rows = buildRows(products, settings);
    const cell = (v) => {
      if (v === true) return 'TRUE';
      if (v === false) return 'FALSE';
      const s = String(v == null ? '' : v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const text = [HEADERS].concat(rows).map((r) => r.map(cell).join(',')).join('\r\n');
    return new Blob(['﻿' + text], { type: 'text/csv;charset=utf-8' });
  }

  // Handles for Shopify: only a-z, 0-9 and "-" (å/ä/ö become a/a/o).
  function shopifyHandle(h) {
    return String(h)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  function stockFor(p, settings) {
    const n = parseInt(settings.stockQty, 10);
    if (!(n >= 0)) return null; // not tracking stock
    return /OutOfStock|SoldOut|Discontinued/i.test(p.availability || '') ? 0 : n;
  }

  function descriptionHtml(p, withSpecs) {
    const paras = String(p.description || '')
      .split(/\n+/)
      .map((t) => t.trim())
      .filter(Boolean)
      .map((t) => `<p>${escapeHtml(t)}</p>`)
      .join('');
    const specRows = withSpecs
      ? Object.entries(p.specs || {}).map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(v)}</td></tr>`).join('')
      : '';
    return paras + (specRows ? `<table>${specRows}</table>` : '');
  }

  // Returns [{handle, rows:[...]}] — one group per product (main row + one row per extra picture).
  function buildShopifyGroups(products, settings) {
    settings = Object.assign({}, DEFAULT_SETTINGS, settings || {});
    products = products.map(tidy);
    const phoenix = buildRows(products, settings); // same products, same handles, same prices
    const H = HEADERS;
    const col = (row, name) => row[H.indexOf(name)];
    const groups = [];
    const used = new Set();
    dedupe(products, settings).forEach((p, i) => {
      const src = phoenix[i];
      let handle = shopifyHandle(col(src, 'Handle')) || `produkt-${p.id}`;
      if (used.has(handle)) handle = `${handle}-${p.id}`;
      used.add(handle);
      const qty = stockFor(p, settings);
      const images = (p.images || []).slice(0, 10); // Shopify file: up to 10 pictures
      const row = SHOPIFY_HEADERS.map(() => '');
      const set = (name, v) => (row[SHOPIFY_HEADERS.indexOf(name)] = v == null ? '' : v);
      set('Handle', handle);
      set('Title', p.title);
      set('Body (HTML)', descriptionHtml(p, settings.bodyHtml));
      set('Vendor', col(src, 'Vendor'));
      set('Tags', col(src, 'Tags'));
      set('Published', 'TRUE');
      set('Option1 Name', 'Title');
      set('Option1 Value', 'Default Title');
      set('Variant SKU', col(src, 'Variant SKU'));
      set('Variant Grams', col(src, 'Variant Grams') || 0);
      set('Variant Inventory Tracker', qty == null ? '' : 'shopify');
      set('Variant Inventory Qty', qty == null ? '' : qty);
      set('Variant Inventory Policy', 'deny');
      set('Variant Fulfillment Service', 'manual');
      set('Variant Price', col(src, 'Variant price') === '' || col(src, 'Variant price') == null ? 0 : col(src, 'Variant price'));
      // Elgiganten's "was" price (strikethrough), with the same markup, if it's higher
      const cmp = p.compareAtPrice ? sellingPrice(p.compareAtPrice, settings) : null;
      const now = Number(col(src, 'Variant price')) || 0;
      if (cmp && cmp > now) set('Variant Compare At Price', cmp);
      set('Variant Requires Shipping', 'TRUE');
      set('Variant Taxable', 'TRUE');
      set('Variant Barcode', col(src, 'Variant Barcode'));
      if (images[0]) {
        set('Image Src', images[0]);
        set('Image Position', 1);
        set('Image Alt Text', p.title);
      }
      set('Gift Card', 'FALSE');
      set('Google Shopping / MPN', p.mpn || '');
      set('Google Shopping / Condition', 'new');
      set('Variant Weight Unit', 'kg');
      set('Cost per item', col(src, 'Cost per item'));
      set('Included / Sweden', 'TRUE');
      set('Status', settings.status === 'draft' ? 'draft' : 'active');
      const rows = [row];
      images.slice(1).forEach((u, k) => {
        const r = SHOPIFY_HEADERS.map(() => '');
        r[SHOPIFY_HEADERS.indexOf('Handle')] = handle;
        r[SHOPIFY_HEADERS.indexOf('Image Src')] = u;
        r[SHOPIFY_HEADERS.indexOf('Image Position')] = k + 2;
        r[SHOPIFY_HEADERS.indexOf('Image Alt Text')] = p.title;
        rows.push(r);
      });
      groups.push({ handle, product: p, sku: col(src, 'Variant SKU'), qty, rows });
    });
    return groups;
  }

  function buildShopifyRows(products, settings) {
    return buildShopifyGroups(products, settings).flatMap((g) => g.rows);
  }

  function buildInventoryRows(products, settings) {
    settings = Object.assign({}, DEFAULT_SETTINGS, settings || {});
    return buildShopifyGroups(products, settings).map((g) => {
      const r = INVENTORY_HEADERS.map(() => '');
      const set = (name, v) => (r[INVENTORY_HEADERS.indexOf(name)] = v == null ? '' : v);
      set('Handle', g.handle);
      set('Title', g.product.title);
      set('Option1 Name', 'Title');
      set('Option1 Value', 'Default Title');
      set('SKU', g.sku);
      set('Location', settings.location);
      set('On hand (new)', g.qty == null ? '' : g.qty);
      return r;
    });
  }

  const csvCell = (v) => {
    if (v === true) return 'TRUE';
    if (v === false) return 'FALSE';
    const s = String(v == null ? '' : v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };

  // Shopify CSV files: plain UTF-8 without the invisible "BOM" mark (it can make
  // Shopify misread the first header), split under ~14 MB, never splitting a product.
  function shopifyCsvBlobs(headers, groups, maxBytes) {
    maxBytes = maxBytes || 14 * 1024 * 1024;
    const enc = new TextEncoder();
    const head = headers.map(csvCell).join(',');
    const parts = [];
    let cur = [head];
    let size = enc.encode(head).length;
    for (const g of groups) {
      const lines = g.map((r) => r.map(csvCell).join(','));
      const n = lines.reduce((a, l) => a + enc.encode(l).length + 2, 0);
      if (size + n > maxBytes && cur.length > 1) {
        parts.push(cur);
        cur = [head];
        size = enc.encode(head).length;
      }
      cur.push(...lines);
      size += n;
    }
    parts.push(cur);
    return parts.map((lines) => new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' }));
  }
  function toShopifyProductCsvBlobs(products, settings) {
    return shopifyCsvBlobs(SHOPIFY_HEADERS, buildShopifyGroups(products, settings).map((g) => g.rows));
  }
  function toInventoryCsvBlobs(products, settings) {
    return shopifyCsvBlobs(INVENTORY_HEADERS, buildInventoryRows(products, settings).map((r) => [r]));
  }

  // Several CSV files, each under ~14 MB (Shopify's import limit is 15 MB).
  function toCsvBlobs(products, settings, maxBytes) {
    maxBytes = maxBytes || 14 * 1024 * 1024;
    const rows = buildRows(products, settings);
    const cell = (v) => {
      if (v === true) return 'TRUE';
      if (v === false) return 'FALSE';
      const s = String(v == null ? '' : v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const enc = new TextEncoder();
    const head = HEADERS.map(cell).join(',');
    const parts = [];
    let cur = [head];
    let size = enc.encode(head).length;
    for (const r of rows) {
      const line = r.map(cell).join(',');
      const n = enc.encode(line).length + 2;
      if (size + n > maxBytes && cur.length > 1) {
        parts.push(cur);
        cur = [head];
        size = enc.encode(head).length;
      }
      cur.push(line);
      size += n;
    }
    parts.push(cur);
    return parts.map((lines) => new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' }));
  }

  globalThis.EGExport = { SHOPIFY_HEADERS, INVENTORY_HEADERS, buildShopifyRows, buildInventoryRows, toShopifyProductCsvBlobs, toInventoryCsvBlobs, HEADERS, DEFAULT_SETTINGS, buildRows, toXlsxBlob, toCsvBlob, toCsvBlobs, slugify, stamp, dedupe };
})();
