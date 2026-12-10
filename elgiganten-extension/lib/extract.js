/*
 * Elgiganten product extractor.
 *
 * Works on either the live page (inside a browser tab) or on an HTML string
 * fetched in the background and parsed with DOMParser. It reads the product
 * from several independent sources and merges them, so if Elgiganten changes
 * one part of their page the others still work:
 *   1. schema.org JSON-LD   (<script type="application/ld+json">)
 *   2. Next.js page data    (__NEXT_DATA__ / self.__next_f flight data)
 *   3. Meta tags            (og:title, og:image, product:price:amount ...)
 *   4. The visible page     (h1, breadcrumbs, specification tables, gallery)
 *
 * Exposes on globalThis:
 *   EG.extractProduct(doc, url) -> product object (or null if not a product)
 *   EG.productLinks(htmlOrDoc, baseUrl) -> [{id, url}]
 *   EG.expandLive(doc) -> Promise  (opens spec panels on a live page)
 *   EG.collectListingLive(opts) -> Promise<[{id,url}]> (scrolls / clicks "Visa fler")
 *   EG.articleId(url) -> "123456" | null
 */
(function () {
  if (globalThis.EG && globalThis.EG.version) return;

  const ORIGIN = 'https://www.elgiganten.se';

  // ---------- small helpers ----------
  const clean = (s) => String(s == null ? '' : s).replace(/[\s  ]+/g, ' ').trim();
  const textOf = (el) => (el ? clean(el.textContent) : '');
  const first = (...vals) => {
    for (const v of vals) if (v !== undefined && v !== null && clean(v) !== '') return v;
    return null;
  };
  // Text of an element with line breaks kept between paragraphs / list items,
  // so "10 st" and "Munstycken" don't get glued into "10 stMunstycken".
  const BLOCK = /^(P|DIV|LI|BR|H[1-6]|UL|OL|TR|SECTION|ARTICLE|TABLE|DT|DD)$/;
  function blockText(el) {
    let out = '';
    const walk = (n) => {
      if (n.nodeType === 3) out += n.nodeValue;
      else if (n.nodeType === 1) {
        if (/^(SCRIPT|STYLE|NOSCRIPT|BUTTON|SVG)$/i.test(n.tagName)) return;
        const block = BLOCK.test(n.tagName.toUpperCase());
        if (block) out += '\n';
        if (n.tagName.toUpperCase() === 'LI') out += '- ';
        n.childNodes.forEach(walk);
        if (block) out += '\n';
      }
    };
    walk(el);
    return tidyLines(out);
  }
  const HEADING_LINE = /^(produktbeskrivning|beskrivning|om produkten|product description|description)\s*:?$/i;
  // Clean every line, drop empty lines and a leading "Produktbeskrivning" heading.
  function tidyLines(text) {
    const lines = String(text || '')
      .split(/\n+/)
      .map((l) => clean(l))
      .filter((l) => l && !/^[-–•*]+$/.test(l)); // drop empty bullet lines
    while (lines.length && HEADING_LINE.test(lines[0])) lines.shift();
    if (lines.length) lines[0] = lines[0].replace(/^produktbeskrivning\s*:?\s*(?=\S)/i, '');
    return lines.join('\n');
  }
  const stripHtml = (html) => {
    if (!html) return '';
    return tidyLines(
      String(html)
        .replace(/<\s*br\s*\/?>/gi, '\n')
        .replace(/<\/(p|li|div|h\d)>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
    );
  };

  function absUrl(u, base) {
    if (!u) return null;
    try {
      return new URL(String(u).trim(), base || ORIGIN).href;
    } catch (e) {
      return null;
    }
  }

  // Article number = the last all-digits path segment of a /product/ URL.
  function articleId(url) {
    if (!url) return null;
    let path;
    try {
      path = new URL(url, ORIGIN).pathname;
    } catch (e) {
      return null;
    }
    if (!/\/product\//i.test(path)) return null;
    const segs = path.split('/').filter(Boolean);
    for (let i = segs.length - 1; i >= 0; i--) {
      if (/^\d{4,}$/.test(segs[i])) return segs[i];
    }
    return null;
  }

  function canonicalProductUrl(url) {
    try {
      const u = new URL(url, ORIGIN);
      u.search = '';
      u.hash = '';
      return u.href.replace(/\/$/, '');
    } catch (e) {
      return url;
    }
  }

  function parseNumber(v) {
    if (v === null || v === undefined) return null;
    if (typeof v === 'number') return isFinite(v) ? v : null;
    let s = clean(v).replace(/[^\d.,-]/g, '');
    if (!s) return null;
    // "1 299,90" -> "1299.90" ; "1.299,90" -> "1299.90" ; "1299.90" stays
    if (s.includes(',') && s.includes('.')) {
      if (s.lastIndexOf(',') > s.lastIndexOf('.')) s = s.replace(/\./g, '').replace(',', '.');
      else s = s.replace(/,/g, '');
    } else if (s.includes(',')) {
      const parts = s.split(',');
      s = parts[parts.length - 1].length === 3 && parts.length > 1 ? s.replace(/,/g, '') : s.replace(',', '.');
    }
    const n = parseFloat(s);
    return isFinite(n) ? n : null;
  }

  function validEan(code) {
    const s = String(code || '').replace(/\D/g, '');
    if (![8, 12, 13, 14].includes(s.length)) return null;
    // GTIN check digit
    const digits = s.split('').map(Number);
    const check = digits.pop();
    let sum = 0;
    digits.reverse().forEach((d, i) => (sum += d * (i % 2 === 0 ? 3 : 1)));
    return (10 - (sum % 10)) % 10 === check ? s : null;
  }

  // ---------- source 1: JSON-LD ----------
  function ldObjects(doc) {
    const out = [];
    const walk = (o) => {
      if (Array.isArray(o)) o.forEach(walk);
      else if (o && typeof o === 'object') {
        out.push(o);
        if (o['@graph']) walk(o['@graph']);
        if (o.hasVariant) walk(o.hasVariant);
      }
    };
    doc.querySelectorAll('script[type="application/ld+json"]').forEach((s) => {
      try {
        walk(JSON.parse(s.textContent));
      } catch (e) {
        /* ignore broken blocks */
      }
    });
    return out;
  }
  const isType = (o, t) => {
    const ty = o && o['@type'];
    return ty === t || (Array.isArray(ty) && ty.includes(t));
  };

  function ldImages(img) {
    const out = [];
    const add = (x) => {
      if (!x) return;
      if (typeof x === 'string') out.push(x);
      else if (Array.isArray(x)) x.forEach(add);
      else if (typeof x === 'object') add(x.contentUrl || x.url || x.image);
    };
    add(img);
    return out;
  }

  // ---------- source 2: Next.js data (deep key search) ----------
  function pageScriptText(doc) {
    let t = '';
    doc.querySelectorAll('script:not([src])').forEach((s) => {
      const c = s.textContent || '';
      if (c.includes('__next_f') || s.id === '__NEXT_DATA__' || c.includes('"product') || c.includes('\\"product')) {
        t += '\n' + c;
      }
    });
    return t;
  }

  function findInFlight(text, keys, valuePattern) {
    // Handles both normal JSON ("ean":"123") and escaped flight data (\"ean\":\"123\")
    const keyAlt = keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const re = new RegExp('\\\\?"(?:' + keyAlt + ')\\\\?"\\s*:\\s*\\\\?"?(' + valuePattern + ')', 'gi');
    const found = [];
    let m;
    while ((m = re.exec(text)) && found.length < 20) found.push(m[1]);
    return found;
  }

  // ---------- source 4: specification tables ----------
  function collectSpecs(doc) {
    const specs = {};
    const put = (k, v) => {
      k = clean(k).replace(/:$/, '');
      v = clean(v);
      if (!k || !v || k.length > 80 || v.length > 400 || k === v) return;
      if (!(k in specs)) specs[k] = v;
    };
    doc.querySelectorAll('tr').forEach((tr) => {
      const cells = tr.querySelectorAll('th, td');
      if (cells.length === 2) put(textOf(cells[0]), textOf(cells[1]));
    });
    doc.querySelectorAll('dt').forEach((dt) => {
      const dd = dt.nextElementSibling;
      if (dd && dd.tagName === 'DD') put(textOf(dt), textOf(dd));
    });
    // Generic "label / value" rows built with divs, e.g. <div><span>EAN</span><span>123</span></div>
    doc.querySelectorAll('[class*="spec" i] li, [class*="spec" i] > div, [data-testid*="spec" i] li, [data-testid*="spec" i] > div').forEach((row) => {
      const kids = Array.from(row.children).filter((c) => textOf(c));
      if (kids.length === 2 && kids[0].children.length <= 2) put(textOf(kids[0]), textOf(kids[1]));
    });
    return specs;
  }

  function specLookup(specs, patterns, avoid) {
    const keys = Object.keys(specs);
    for (const p of patterns) {
      const k = keys.find((k) => p.test(k) && !(avoid && avoid.test(k)));
      if (k) return { key: k, value: specs[k] };
    }
    return null;
  }

  function parseWeightGrams(label, value) {
    if (!value) return null;
    const v = clean(value).toLowerCase();
    // Swedish weights use a decimal comma ("2,542 kg" = 2.542 kg), never a thousands comma
    const m = v.replace(/(\d)\s+(?=\d{3}\b)/g, '$1').match(/\d+(?:[.,]\d+)?/);
    const n = m ? parseFloat(m[0].replace(',', '.')) : null;
    if (n === null || n <= 0) return null;
    const l = clean(label).toLowerCase();
    let grams;
    if (/\bkg\b|kilo/.test(v) || /\(kg\)|\bkg\b/.test(l)) grams = n * 1000;
    else if (/\bg\b|gram/.test(v) || /\(g\)|\bgram/.test(l)) grams = n;
    else if (/\blbs?\b/.test(v)) grams = n * 453.6;
    else grams = n < 200 ? n * 1000 : n; // no unit given: small numbers are almost always kg
    return Math.round(grams);
  }

  // ---------- images ----------
  function imageKey(u) {
    try {
      const x = new URL(u);
      return (x.host + x.pathname).toLowerCase();
    } catch (e) {
      return u;
    }
  }
  const BAD_IMG = /(logo|icon|sprite|badge|energy|energi|placeholder|payment|klarna|flag|avatar|rating|\.svg|\.gif)/i;

  function domImages(doc, base, title) {
    const out = [];
    const titleWords = clean(title).toLowerCase().split(' ').filter((w) => w.length > 3).slice(0, 4);
    doc.querySelectorAll('img, source').forEach((el) => {
      const cands = [];
      const srcset = el.getAttribute('srcset') || el.getAttribute('data-srcset');
      if (srcset) {
        // take the largest candidate from srcset
        const parts = srcset.split(',').map((p) => p.trim().split(/\s+/));
        parts.sort((a, b) => (parseInt(b[1]) || 0) - (parseInt(a[1]) || 0));
        if (parts[0] && parts[0][0]) cands.push(parts[0][0]);
      }
      cands.push(el.getAttribute('src'), el.getAttribute('data-src'));
      const alt = (el.getAttribute('alt') || (el.parentElement && el.parentElement.querySelector('img') ? el.parentElement.querySelector('img').getAttribute('alt') : '') || '').toLowerCase();
      for (const c of cands) {
        if (!c || c.startsWith('data:')) continue;
        let u = absUrl(c, base);
        if (!u) continue;
        // Next.js image proxy: /_next/image?url=<real url>&w=...
        try {
          const x = new URL(u);
          if (x.pathname.includes('/_next/image') && x.searchParams.get('url')) u = absUrl(x.searchParams.get('url'), base);
        } catch (e) {}
        if (BAD_IMG.test(u)) continue;
        const relevant = titleWords.length === 0 || titleWords.some((w) => alt.includes(w)) || /product|media|image|gallery|pim/i.test(u);
        if (relevant) out.push(u);
        break;
      }
    });
    return out;
  }

  // Keep only real product pictures, each picture once.
  //  - Elgiganten serves the same picture from two servers (www.elgiganten.se/image/…
  //    and next-media.elkjop.com/image/…): same picture, so keep one.
  //  - Drop brand logos (/Brand/), menu icons (/resource/blob/) and tiny thumbnails.
  //  - Product pictures have the article number in the path (/image/dv_web_…/222969/…);
  //    if any do, keep only those (others belong to other products on the page).
  function cleanImages(list, id) {
    const parts = (u) => {
      try {
        return new URL(u).pathname.split('/').filter(Boolean);
      } catch (e) {
        return [];
      }
    };
    // Elgiganten gives every picture of a product the same file name; the code before
    // it (dv_web_D180001337393, …94, …95) is what tells them apart. The same picture
    // on the other server (www.elgiganten.se vs next-media.elkjop.com) or in another
    // size (?w=128) has the same "/image/<code>/<number>/<file>" part.
    const keyOf = (u) => {
      try {
        const p = new URL(u).pathname;
        const i = p.toLowerCase().indexOf('/image/');
        return (i >= 0 ? p.slice(i) : new URL(u).host + p).toLowerCase();
      } catch (e) {
        return u;
      }
    };
    const isPicture = (u) => /\.(jpe?g|png|webp|avif)$/i.test(parts(u).slice(-1)[0] || '');
    const bad = (u) =>
      BAD_IMG.test(u) || /\/brand\/|\/resource\/|noclip|sustainab|hallbar|garanti|warranty|banner|campaign|kampanj/i.test(u);
    const own = (u) => !!id && parts(u).slice(-2, -1)[0] === String(id);
    const productLike = (u) => /\/image\/dv_web_/i.test(u);
    const good = (list || []).filter((u) => u && isPicture(u) && !bad(u));
    // 1) this product's own pictures; 2) otherwise pictures that look like Elgiganten
    //    product photos; 3) otherwise nothing — no picture is better than a wrong one.
    let pick = good.filter(own);
    if (!pick.length) pick = good.filter(productLike);
    if (!pick.length && !id) pick = good;
    const seen = new Set();
    return pick
      .map((u) => u.replace(/\?.*$/, '')) // full-size version, not a small "?w=128" thumbnail
      .filter((u) => {
        const k = keyOf(u);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
  }

  // Can it be bought online right now? Unknown counts as yes.
  function isBuyable(p) {
    const a = String((p && p.availability) || '');
    return !a || /^(InStock|LimitedAvailability|OnlineOnly)$/i.test(a);
  }

  // ---------- main ----------
  function extractProduct(doc, url) {
    url = url || (doc.location && doc.location.href) || '';
    const sources = [];
    const lds = ldObjects(doc);
    let ld = lds.find((o) => isType(o, 'Product'));
    const group = lds.find((o) => isType(o, 'ProductGroup'));
    if (!ld && group) ld = group;
    if (ld) sources.push('json-ld');
    const crumbsLd = lds.find((o) => isType(o, 'BreadcrumbList'));

    const meta = (sel) => {
      const el = doc.querySelector(sel);
      return el ? clean(el.getAttribute('content')) : null;
    };
    const flight = pageScriptText(doc);
    if (flight) sources.push('page-data');
    const specs = collectSpecs(doc);
    if (ld && Array.isArray(ld.additionalProperty)) {
      ld.additionalProperty.forEach((p) => p && p.name && p.value != null && !(p.name in specs) && (specs[clean(p.name)] = clean(p.value)));
    }
    if (Object.keys(specs).length) sources.push('specs');

    // Title
    const h1 = textOf(doc.querySelector('h1'));
    let title = clean(first(ld && ld.name, h1, meta('meta[property="og:title"]'), textOf(doc.querySelector('title'))));
    title = title.replace(/\s*[|–-]\s*Elgiganten.*$/i, '').trim();

    // Article number
    const specArt = specLookup(specs, [/^artikelnummer$/i, /^art\.?\s*nr/i, /artikelnr/i], /tillverkar/i);
    const id = clean(first(articleId(url), ld && ld.sku, specArt && specArt.value)) || null;

    // Page not rendered yet (no JSON-LD, no heading, no og:title) -> not a usable product read
    if (!ld && !h1 && !meta('meta[property="og:title"]')) return null;
    if (!title || !id) return null;

    // Brand
    const ldBrand = ld && ld.brand ? (typeof ld.brand === 'string' ? ld.brand : ld.brand.name) : null;
    const specBrand = specLookup(specs, [/^(märke|varumärke|brand|tillverkare)$/i]);
    const flightBrand = findInFlight(flight, ['brand', 'brandName', 'manufacturer'], '[^"\\\\]{2,40}')[0];
    let brand = clean(first(ldBrand, specBrand && specBrand.value, flightBrand, title.split(' ')[0]));

    // Price
    // Elgiganten lists a consumer offer ("Standard Price") and a business offer
    // (price without VAT). We want the consumer one.
    let offers = ld && ld.offers;
    if (Array.isArray(offers)) offers = offers.find((o) => o && !/business|företag/i.test(o.name || '')) || offers[0];
    const specs2 = offers && offers.priceSpecification ? [].concat(offers.priceSpecification) : [];
    const strike = specs2.find((x) => x && /Strikethrough/i.test(x.priceType || '') || /original/i.test((x && x.name) || ''));
    const compareAtPrice = strike ? parseNumber(strike.price) : null;
    // Nothing at Elgiganten costs under 5 kr: a smaller number is some other figure
    // on the page (e.g. a monthly fee or a currency rate), not the price.
    const sane = (n) => (n !== null && n >= 5 && n < 1000000 ? n : null);
    let price = sane(parseNumber(first(offers && (offers.price || offers.lowPrice), offers && offers.priceSpecification && offers.priceSpecification.price)));
    if (price === null) price = sane(parseNumber(first(meta('meta[property="product:price:amount"]'), meta('meta[itemprop="price"]'))));
    if (price === null) {
      // the price shown on the page, e.g. "1 990:-"
      for (const el of doc.querySelectorAll('[data-testid*="price" i], [class*="price" i]')) {
        const m = textOf(el).match(/(\d[\d\s\u00a0]*)(?:[,.](\d{2}))?\s*(?::-|kr|SEK|\.-)/i);
        if (m && (price = sane(parseNumber(m[1].replace(/[\s\u00a0]/g, '') + (m[2] ? '.' + m[2] : ''))))) break;
      }
    }
    if (price === null) {
      // page data: take the price that appears most often
      const counts = {};
      findInFlight(flight, ['price', 'currentPrice', 'salesPrice', 'priceIncVat'], '\\d+(?:\\.\\d+)?')
        .map(parseNumber)
        .map(sane)
        .filter((n) => n !== null)
        .forEach((n) => (counts[n] = (counts[n] || 0) + 1));
      const best = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
      if (best) price = Number(best);
    }
    if (price !== null) sources.push('price');

    // Availability
    const availability = offers && offers.availability ? String(offers.availability).replace(/^https?:\/\/schema\.org\//i, '') : null;
    // Elgiganten puts a placeholder price (e.g. 0.77) on sold-out products.

    // EAN / barcode
    let ean = null;
    const ldGtin = ld && first(ld.gtin13, ld.gtin, ld.gtin14, ld.gtin12, ld.gtin8, ld.ean);
    ean = validEan(ldGtin);
    if (!ean) {
      const s = specLookup(specs, [/^ean/i, /gtin/i, /streckkod/i, /^ean-?kod/i]);
      if (s) ean = validEan(s.value.split(/[,;/ ]/)[0]);
    }
    if (!ean) {
      for (const c of findInFlight(flight, ['ean', 'eanCode', 'ean13', 'gtin', 'gtin13', 'EAN', 'barcode'], '\\d{8,14}')) {
        if ((ean = validEan(c))) break;
      }
    }

    // MPN (manufacturer part number)
    const specMpn = specLookup(specs, [/tillverkarens artikelnummer/i, /^modell(nummer|nr)?$/i, /^mpn$/i, /artikelnummer.*tillverkare/i]);
    const mpn = clean(first(ld && ld.mpn, specMpn && specMpn.value)) || null;

    // Weight -> grams (prefer weight incl. packaging, that's what shipping uses)
    let weightGrams = null;
    const wPack = specLookup(specs, [/(förpackning|emballage|brutto|frakt|paket).*vikt|vikt.*(förpackning|emballage|brutto|frakt|paket)/i]);
    const wProd = specLookup(specs, [/^vikt/i, /produktvikt/i, /nettovikt/i, /vikt/i], /(kapacitet|max|belastning|tvätt|last|bär)/i);
    if (wPack) weightGrams = parseWeightGrams(wPack.key, wPack.value);
    if (!weightGrams && wProd) weightGrams = parseWeightGrams(wProd.key, wProd.value);
    if (!weightGrams && ld && ld.weight) {
      const w = typeof ld.weight === 'object' ? `${ld.weight.value} ${ld.weight.unitCode || ld.weight.unitText || ''}` : ld.weight;
      weightGrams = parseWeightGrams(String(ld.weight.unitCode || ''), String(w).replace(/KGM/i, 'kg').replace(/GRM/i, 'g'));
    }

    // Category / breadcrumbs
    let crumbs = [];
    if (crumbsLd && Array.isArray(crumbsLd.itemListElement)) {
      crumbs = crumbsLd.itemListElement
        .slice()
        .sort((a, b) => (a.position || 0) - (b.position || 0))
        .map((e) => clean(e.name || (e.item && e.item.name)));
    }
    if (!crumbs.length) {
      const nav = doc.querySelector('nav[aria-label*="readcrumb" i], [class*="breadcrumb" i], ol[itemtype*="BreadcrumbList"]');
      if (nav) crumbs = Array.from(nav.querySelectorAll('a, span[itemprop="name"], li')).map(textOf);
    }
    crumbs = [...new Set(crumbs.filter((c) => c && !/^(hem|start|elgiganten|home)$/i.test(c) && c !== title && c.length < 60))];
    if (!crumbs.length) {
      try {
        const segs = new URL(url, ORIGIN).pathname.split('/').filter(Boolean);
        const i = segs.indexOf('product');
        crumbs = segs.slice(i + 1, -2).map((s) => decodeURIComponent(s).replace(/-/g, ' ').replace(/^\w/, (c) => c.toUpperCase()));
      } catch (e) {}
    }
    const category = clean(first(crumbs[crumbs.length - 1], ld && ld.category)) || null;

    // Description (plain text)
    let description = stripHtml(first(ld && ld.description, meta('meta[name="description"]'), meta('meta[property="og:description"]')));
    const descEl = doc.querySelector('[data-testid*="description" i], [class*="product-description" i], [class*="productDescription" i], #description');
    const domDesc = descEl ? blockText(descEl) : '';
    if (domDesc.length > description.length + 40 && domDesc.length < 6000) description = domDesc;

    // Images
    let images = ldImages(ld && ld.image).map((u) => absUrl(u, url));
    const og = meta('meta[property="og:image"]');
    if (og) images.push(absUrl(og, url));
    images = images.concat(domImages(doc, url, title));
    const src = doc.documentElement ? doc.documentElement.innerHTML : '';
    const re = new RegExp('https?:\\\\?/\\\\?/[a-z0-9.-]+\\\\?/image\\\\?/[A-Za-z0-9_]+\\\\?/' + id + '\\\\?/[^"\'\\s\\\\?)<>]+', 'gi');
    for (const m of src.match(re) || []) images.push(m.replace(/\\\//g, '/'));
    images = cleanImages(images, id);

    return {
      id: String(id),
      url: canonicalProductUrl(url),
      title,
      brand,
      category,
      breadcrumbs: crumbs,
      description,
      price,
      compareAtPrice: compareAtPrice && price && compareAtPrice > price ? compareAtPrice : null,
      currency: (offers && offers.priceCurrency) || 'SEK',
      availability,
      ean,
      mpn,
      weightGrams,
      images: images.slice(0, 12),
      specs,
      sources,
      scrapedAt: new Date().toISOString(),
    };
  }

  // ---------- listing pages ----------
  function productLinks(htmlOrDoc, baseUrl) {
    const html = typeof htmlOrDoc === 'string' ? htmlOrDoc : htmlOrDoc.documentElement.outerHTML;
    const out = new Map();
    const re = /(?:https?:\/\/(?:www\.)?elgiganten\.se)?(\/product\/[^"'\s<>\\?#]+)/gi;
    let m;
    while ((m = re.exec(html))) {
      const u = canonicalProductUrl(absUrl(m[1], baseUrl || ORIGIN));
      const id = articleId(u);
      if (id && !out.has(id)) out.set(id, { id, url: u });
    }
    return Array.from(out.values());
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Click open "Specifikationer" style panels so their rows are in the page.
  async function expandLive(doc) {
    doc = doc || document;
    const re = /(specifikation|alla specifikationer|visa mer|läs mer|produktinformation|teknisk)/i;
    const clickables = Array.from(doc.querySelectorAll('button, [role="button"], summary, a[href^="#"]')).filter((b) => re.test(textOf(b)) && textOf(b).length < 60);
    for (const b of clickables.slice(0, 6)) {
      try {
        if (b.getAttribute('aria-expanded') === 'true') continue;
        b.click();
        await sleep(400);
      } catch (e) {}
    }
    if (clickables.length) await sleep(1200);
  }

  // On a live category page: scroll + press "Visa fler" until nothing new appears.
  async function collectListingLive(opts) {
    opts = opts || {};
    const maxRounds = opts.maxRounds || 400;
    const found = new Map();
    const grab = () => productLinks(document, location.href).forEach((p) => found.set(p.id, p));
    const moreRe = /^(visa fler|ladda fler|visa mer|fler produkter|show more|load more|nästa)/i;
    let still = 0;
    for (let round = 0; round < maxRounds && still < 4; round++) {
      const before = found.size;
      window.scrollTo(0, document.body.scrollHeight);
      await sleep(900);
      const btn = Array.from(document.querySelectorAll('button, a[role="button"], [role="button"]')).find((b) => moreRe.test(textOf(b)) && !b.disabled);
      if (btn) {
        btn.scrollIntoView({ block: 'center' });
        btn.click();
        await sleep(1800);
      }
      grab();
      still = found.size === before ? still + 1 : 0;
    }
    return Array.from(found.values());
  }

  globalThis.EG = {
    version: 1,
    extractProduct,
    productLinks,
    expandLive,
    collectListingLive,
    articleId,
    canonicalProductUrl,
    cleanImages,
    tidyLines,
    validEan,
    isBuyable,
  };
})();
