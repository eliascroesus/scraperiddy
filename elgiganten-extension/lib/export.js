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
    delayMs: 1200,
    rescrape: false,
    autoCapture: false,
  };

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
  function dedupe(products) {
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

  function buildRows(products, settings) {
    settings = Object.assign({}, DEFAULT_SETTINGS, settings || {});
    const usedHandles = new Map();
    const rows = [];
    for (const p of dedupe(products)) {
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

  globalThis.EGExport = { HEADERS, DEFAULT_SETTINGS, buildRows, toXlsxBlob, toCsvBlob, toCsvBlobs, slugify, stamp, dedupe };
})();
