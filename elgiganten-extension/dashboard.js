/*
 * Dashboard: owns the work queue and does the actual scraping.
 *
 * For each product page it first tries the fast way (download the page in the
 * background and read it). If that fails or misses important data (EAN,
 * images), it opens the page in a real background tab, waits for it to load,
 * opens the specification panel, and reads it from there.
 */
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = chrome.storage.local;

let queue = []; // [{url, kind: 'product'|'listing', tries}]
let failed = []; // [{url, kind, error}]
let running = false;
let doneThisRun = 0;
let totalThisRun = 0;
let consecutiveFails = 0;
let finishedRun = false;
let dupSkipped = 0;
let goneSkipped = 0; // sold out or no longer on Elgiganten // links we did not add because the product was already saved or queued
let settings = {};
let workerTabId = null;
// "Auto" mode learns: if opening tabs keeps adding nothing, stop doing it for
// products that the fast way already read well enough.
let tabFallbackUseless = 0;
// Fast lookups so the queue can hold tens of thousands of links.
const cache = new Map(); // article number -> saved product (mirror of storage)
const queuedKeys = new Set(); // what is in the queue right now
let seenListings = new Set(); // category pages already visited (whole-store crawl)
const ORIGIN = 'https://www.elgiganten.se';
const STORE_TOKEN = 'elgiganten:hela-butiken';
const keyOf = (item) => (item.kind === 'product' ? 'p' + EG.articleId(item.url) : item.kind + ':' + item.url);
function queuePush(item, front) {
  front ? queue.unshift(item) : queue.push(item);
  queuedKeys.add(keyOf(item));
}
// Remove exactly this item (something may have been put in front of it meanwhile).
function queueRemove(item) {
  const i = queue[0] === item ? 0 : queue.indexOf(item);
  if (i >= 0) queue.splice(i, 1);
  queuedKeys.delete(keyOf(item));
}

// ---------------- logging / UI ----------------
function log(msg) {
  const el = $('log');
  const t = new Date().toLocaleTimeString();
  el.textContent += `[${t}] ${msg}\n`;
  if (el.textContent.length > 60000) el.textContent = el.textContent.slice(-50000);
  el.scrollTop = el.scrollHeight;
}
function status(msg, warn) {
  $('status').textContent = msg;
  $('status').className = warn ? 'warn' : '';
}
async function refreshStats() {
  $('sSaved').textContent = cache.size;
  $('sQueue').textContent = queue.length;
  $('sDone').textContent = doneThisRun;
  $('sFailed').textContent = failed.length;
  $('sDup').textContent = dupSkipped;
  $('sGone').textContent = goneSkipped;
  const pct = totalThisRun ? Math.min(100, (doneThisRun / totalThisRun) * 100) : 0;
  $('bar').style.width = pct + '%';
  while (completions.length && completions[0] < Date.now() - 120000) completions.shift(); // last 2 minutes
  if (running && completions.length >= 5) {
    const perMin = (completions.length / Math.max(1, Date.now() - completions[0])) * 60000;
    const h = queue.length / perMin / 60;
    $('eta').textContent = `${Math.round(perMin)} pages per minute · ${Math.min(allowedWorkers, speed().workers)} at a time · about ${h >= 1 ? h.toFixed(1) + ' hours' : Math.ceil(h * 60) + ' minutes'} left for ${queue.length} pages · ${(bytesRead / 1048576).toFixed(0)} MB downloaded`;
    if (!/Waiting|Paused/.test($('status').textContent) || backoffUntil < Date.now()) status(`Working… ${inFlight.size} pages being read right now.`);
  } else $('eta').textContent = '';
  $('start').disabled = running;
  $('pause').disabled = !running;
}
let lastPersist = 0;
async function persist(force) {
  // With a huge queue, don't rewrite it after every single product.
  // With hundreds of thousands of waiting pages, saving the list is heavy: every 30 s is plenty.
  if (!force && Date.now() - lastPersist < 30000) return;
  lastPersist = Date.now();
  const q = queue.length && inFlight.size ? [...inFlight, ...queue] : queue;
  await S.set({ queue: q.map(({ url, kind, tries, discover }) => (discover ? { url, kind, tries, discover } : { url, kind, tries })), failed, dupSkipped, goneSkipped, seenListings: Array.from(seenListings) });
}

// ---------------- queue management ----------------
function classify(url) {
  if (url === STORE_TOKEN) return 'store';
  if (!/^https?:\/\/(www\.)?elgiganten\.se\//i.test(url)) return null;
  return EG.articleId(url) ? 'product' : 'listing';
}

async function addUrls(text) {
  const lines = String(text)
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  let added = 0;
  let skipped = 0;
  for (const raw of lines) {
    const kind = classify(raw);
    if (!kind) {
      log(`Skipped (not an Elgiganten link): ${raw}`);
      skipped++;
      continue;
    }
    const url = kind === 'product' ? EG.canonicalProductUrl(raw) : raw;
    if (await enqueue(url, kind, true)) added++;
    if (kind === 'store') log('Whole store added: it will first fetch the list of ALL Elgiganten products, then scrape them one by one.');
    else skipped++;
  }
  log(`Added ${added} link(s) to the queue${skipped ? `, skipped ${skipped}` : ''}.`);
  await persist(true);
  refreshStats();
}

async function enqueue(url, kind, front, extra) {
  const item = Object.assign({ url, kind, tries: 0 }, extra || {});
  if (queuedKeys.has(keyOf(item))) {
    if (kind === 'product') dupSkipped++;
    return false;
  }
  if (kind === 'product' && !settings.rescrape && cache.has(EG.articleId(url))) {
    dupSkipped++;
    return false;
  }
  if (finishedRun) {
    finishedRun = false;
    totalThisRun = doneThisRun = 0;
  }
  // Category / whole-store links go first so we quickly learn how many products there are.
  queuePush(item, front && kind !== 'product');
  totalThisRun++;
  return true;
}

// ---------------- fetching ----------------
function goneError() {
  const e = new Error('product no longer exists on Elgiganten');
  e.gone = true;
  return e;
}
// Is the product block at the top of the page already telling us it's sold out?
function soldOutEarly(html) {
  const m = html.match(/"@type"\s*:\s*"Product"/);
  if (!m) return false;
  const end = html.indexOf('</script>', m.index);
  if (end < 0) return false;
  const block = html.slice(m.index, end);
  return /"availability"\s*:\s*"https?:\/\/schema\.org\/(SoldOut|OutOfStock|Discontinued)"/i.test(block) && !/schema\.org\/InStock/i.test(block);
}

// partial: for product pages. Everything we need is in the first ~150 KB of a
// 600-900 KB page, so stop reading at 300 KB — and at ~30 KB if it's sold out.
async function fetchHtml(url, partial) {
  const ctrl = new AbortController();
  const res = await fetch(url, { credentials: 'include', headers: { Accept: 'text/html' }, signal: ctrl.signal });
  if (res.status === 404 || res.status === 410) throw goneError();
  if (res.status === 429 || res.status === 403 || res.status === 503) throw Object.assign(new Error(`HTTP ${res.status}`), { rate: true });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  // A removed product usually sends you on to a category page instead
  if (EG.articleId(url) && res.redirected && !EG.articleId(res.url)) throw goneError();
  let html = '';
  let cut = false;
  if (partial && res.body) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      html += dec.decode(value, { stream: true });
      if (html.length > 300000 || (html.length > 25000 && soldOutEarly(html))) {
        cut = true;
        break;
      }
    }
    if (cut) {
      try {
        reader.cancel();
        ctrl.abort();
      } catch (e) {}
    }
  } else html = await res.text();
  if ((!cut && html.length < 2000) || /captcha|access denied|request unsuccessful|are you a robot/i.test(html.slice(0, 5000))) {
    throw new Error('blocked or empty page');
  }
  bytesRead += html.length;
  return partial ? { html, cut } : html;
}
let bytesRead = 0;

const parse = (html) => new DOMParser().parseFromString(html, 'text/html');
async function viaFetch(url) {
  const { html, cut } = await fetchHtml(url, true);
  let p = EG.extractProduct(parse(html), url);
  // The shortened read missed something on a product we want: read the whole page once.
  if (cut && p && EG.isBuyable(p) && (!p.weightGrams || !(p.images || []).length || p.price == null)) {
    const full = EG.extractProduct(parse(await fetchHtml(url)), url);
    p = merge(full, p);
  }
  return p;
}

// ---------------- background tab ----------------
async function workerTab(url) {
  if (workerTabId !== null) {
    try {
      await chrome.tabs.get(workerTabId);
      const done = waitForLoad(workerTabId, 45000);
      await chrome.tabs.update(workerTabId, { url });
      await done;
      return workerTabId;
    } catch (e) {
      workerTabId = null;
    }
  }
  const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
  workerTabId = tab.id;
  chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
  const done = waitForLoad(tab.id, 45000);
  await chrome.tabs.update(tab.id, { url });
  await done;
  return tab.id;
}

function waitForLoad(tabId, timeout) {
  return new Promise((resolve) => {
    const timer = setTimeout(finish, timeout);
    function listener(id, info) {
      if (id === tabId && info.status === 'complete') finish();
    }
    function finish() {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function inTab(tabId, func, args) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['lib/extract.js'] });
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func, args: args || [] });
  return res && res.result;
}

async function viaTab(url) {
  const tabId = await workerTab(url);
  const t = await chrome.tabs.get(tabId);
  if (EG.articleId(url) && t.url && /elgiganten\.se/.test(t.url) && !EG.articleId(t.url)) throw goneError();
  return inTab(tabId, async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // wait until the product has rendered (max ~15 s)
    for (let i = 0; i < 30; i++) {
      if (document.querySelector('h1') && document.querySelector('script[type="application/ld+json"], [class*="price" i]')) break;
      await sleep(500);
    }
    await sleep(800);
    window.scrollTo(0, document.body.scrollHeight / 2); // trigger lazy-loaded parts
    await sleep(500);
    await EG.expandLive(document);
    return EG.extractProduct(document, location.href);
  });
}

function merge(a, b) {
  if (!a) return b;
  if (!b) return a;
  const out = Object.assign({}, a);
  for (const k of Object.keys(b)) {
    const v = out[k];
    const empty = v == null || v === '' || (Array.isArray(v) && !v.length);
    if (empty) out[k] = b[k];
  }
  if ((b.images || []).length > (a.images || []).length) out.images = b.images;
  out.specs = Object.assign({}, b.specs || {}, a.specs || {});
  if ((b.description || '').length > (a.description || '').length) out.description = b.description;
  out.sources = [...new Set([...(a.sources || []), ...(b.sources || [])])];
  return out;
}

async function scrapeProduct(url) {
  const mode = settings.mode;
  let p = null;
  let fastErr = null;
  if (mode !== 'thorough') {
    try {
      p = await viaFetch(url);
    } catch (e) {
      if (e.gone || e.rate) throw e;
      fastErr = e.message;
    }
  }
  // Sold out: nothing more to learn, don't spend time opening it in a tab
  if (p && !EG.isBuyable(p)) return p;
  const incomplete = !p || p.price == null || !(p.images || []).length || !p.ean;
  const seriouslyIncomplete = !p || p.price == null || !(p.images || []).length;
  const useTab = mode === 'thorough' || (mode === 'auto' && (seriouslyIncomplete || (incomplete && tabFallbackUseless < 5)));
  if (useTab) {
    const t = await withTab(() => viaTab(url));
    if (p && t && !seriouslyIncomplete) {
      // learn whether opening tabs is worth it
      const gained = (!p.ean && t.ean) || (!p.weightGrams && t.weightGrams);
      tabFallbackUseless = gained ? 0 : tabFallbackUseless + 1;
      if (tabFallbackUseless === 5) log('Opening tabs is not finding extra data — switching to the fast way for the rest of this run.');
    }
    // If the quick read was poor, trust the real browser tab first.
    p = seriouslyIncomplete ? merge(t, p) : merge(p, t);
  }
  if (!p) throw new Error(fastErr || 'no product found on page');
  return p;
}

// ---------------- category / search pages ----------------
async function collectListing(url, discover) {
  const found = new Map();
  // 1) Fast: walk ?page=1,2,3… until a page shows nothing new.
  if (settings.mode !== 'thorough') {
    for (let n = 1; n <= 200 && running; n++) {
      const u = new URL(url);
      if (n > 1) u.searchParams.set('page', n);
      let links;
      try {
        const html = await fetchHtml(u.href);
        links = EG.productLinks(html, u.href);
        if (n === 1 && discover) {
          let more = 0;
          for (const c of categoryLinks(html)) {
            if (seenListings.has(c) || seenListings.size > 6000) continue;
            seenListings.add(c);
            if (await enqueue(c, 'listing', false, { discover: true })) more++;
          }
          if (more) log(`  found ${more} more category pages to visit`);
        }
      } catch (e) {
        log(`  page ${n}: ${e.message}`);
        break;
      }
      const before = found.size;
      links.forEach((l) => found.set(l.id, l));
      status(`Collecting product links… page ${n}, ${found.size} found`);
      if (found.size === before) break;
      await sleep(Math.max(300, speed().delay));
    }
    log(`  fast pass: ${found.size} product links`);
  }
  // 2) Thorough: open it in a tab and press "Visa fler" / scroll until the end.
  if (settings.mode !== 'fast' && running) {
    status(`Opening the category and loading all products (pressing "Visa fler")…`);
    try {
      const links = (await withTab(async () => inTab(await workerTab(url), () => EG.collectListingLive()))) || [];
      const before = found.size;
      links.forEach((l) => found.set(l.id, l));
      log(`  tab pass: ${links.length} links (${found.size - before} new)`);
    } catch (e) {
      log(`  tab pass failed: ${e.message}`);
    }
  }
  return Array.from(found.values());
}

// ---------------- whole store ----------------
async function fetchText(url) {
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    // .xml.gz file
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).text();
  }
  return new TextDecoder().decode(buf);
}

// Shops publish a "sitemap": a list of every page, made for Google. Reading it
// is the fastest and most complete way to get every product link.
async function sitemapProducts() {
  const start = [];
  try {
    const robots = await fetchText(ORIGIN + '/robots.txt');
    for (const m of robots.matchAll(/^\s*sitemap:\s*(\S+)/gim)) start.push(m[1].trim());
  } catch (e) {
    log(`  robots.txt: ${e.message}`);
  }
  if (!start.length) start.push(ORIGIN + '/sitemap.xml', ORIGIN + '/sitemap_index.xml');
  log(`  sitemap starting points: ${start.join(', ')}`);
  const todo = [...start];
  const seen = new Set();
  const found = new Map();
  while (todo.length && running && seen.size < 2000) {
    const sm = todo.shift();
    if (seen.has(sm)) continue;
    seen.add(sm);
    let xml;
    try {
      xml = await fetchText(sm);
    } catch (e) {
      log(`  sitemap ${sm}: ${e.message}`);
      continue;
    }
    const isIndex = /<sitemapindex/i.test(xml);
    const before = found.size;
    for (const m of xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]\s]+)/gi)) {
      const loc = m[1].replace(/&amp;/g, '&');
      if (isIndex || /\.xml(\.gz)?(\?|$)/i.test(loc)) todo.push(loc);
      else {
        const id = EG.articleId(loc);
        if (id && !found.has(id)) found.set(id, EG.canonicalProductUrl(loc));
      }
    }
    if (!isIndex) log(`  ${sm}: ${found.size - before} products`);
    status(`Reading Elgiganten's list of all products… ${found.size} found so far`);
    await sleep(300);
  }
  return found;
}

// Links to other category pages on a page (used only if there is no sitemap).
const NOT_CATEGORY = /\/(product|kundservice|customer|konto|account|login|logga|varukorg|cart|checkout|kassa|butik|store-?locator|stores|om-oss|about|jobb|karriar|press|villkor|integritet|cookie|nyhetsbrev|blogg?|artiklar|inspiration|tjanster|services|search|sok)(\/|$)/i;
function categoryLinks(html) {
  const out = new Set();
  for (const m of html.matchAll(/href="((?:https:\/\/www\.elgiganten\.se)?\/[a-z0-9][^"#?]*)"/gi)) {
    const u = new URL(m[1].replace(/&amp;/g, '&'), ORIGIN);
    if (u.host !== 'www.elgiganten.se' || NOT_CATEGORY.test(u.pathname) || /\.(js|css|png|jpe?g|svg|webp|xml|json|pdf)$/i.test(u.pathname)) continue;
    out.add(u.origin + u.pathname.replace(/\/$/, ''));
  }
  return Array.from(out);
}

async function discoverStore() {
  status('Fetching the list of every product in the store…');
  const found = await sitemapProducts();
  let added = 0;
  for (const url of found.values()) if (await enqueue(url, 'product')) added++;
  log(`  → sitemap: ${found.size} products in the store, ${added} new added to the queue (the rest are already saved or queued).`);
  if (found.size < 50) {
    log('  The sitemap gave too few products, so it will walk through every category instead.');
    seenListings.add(ORIGIN);
    await enqueue(ORIGIN + '/', 'listing', true, { discover: true });
  }
}

// ---------------- main loop (several pages at once) ----------------
// Speed presets: how many pages are downloaded at the same time, and the pause
// each of those "workers" takes between pages.
const SPEEDS = {
  careful: { workers: 2, delay: 1200 },
  normal: { workers: 4, delay: 600 },
  fast: { workers: 8, delay: 300 },
  turbo: { workers: 16, delay: 100 },
};
const MAX_WORKERS = 16;
const speed = () => SPEEDS[settings.speed] || SPEEDS.fast;
let allowedWorkers = 1; // lowered automatically if Elgiganten says "slow down"
let backoffUntil = 0;
let okSinceBackoff = 0;
const inFlight = new Set();
const completions = []; // finish times, for pages-per-minute and time left

// Only one background tab at a time (several workers can't share it).
let tabChain = Promise.resolve();
function withTab(fn) {
  const p = tabChain.then(fn, fn);
  tabChain = p.catch(() => {});
  return p;
}

// Newer products have higher article numbers and are far more likely to still be
// sold, so do them first. Category / whole-store items stay at the front.
function sortNewestFirst() {
  const t = Date.now();
  const ranked = queue.map((q) => [q.kind === 'product' ? Number(EG.articleId(q.url)) || 0 : Infinity, q]);
  ranked.sort((a, b) => b[0] - a[0]);
  queue = ranked.map((r) => r[1]);
  log(`Sorted ${queue.length} waiting pages: newest products first (${Date.now() - t} ms).`);
}

function takeNext() {
  const item = queue.shift();
  if (item) inFlight.add(item);
  return item;
}
function finishItem(item) {
  inFlight.delete(item);
  queuedKeys.delete(keyOf(item));
}

async function handle(item) {
  try {
    if (item.kind === 'store') {
      log('Whole store: reading the full product list…');
      await discoverStore();
      if (settings.newestFirst !== false) sortNewestFirst();
    } else if (item.kind === 'listing') {
      log(`Category: ${item.url}`);
      const links = await collectListing(item.url, item.discover);
      let added = 0;
      for (const l of links) if (await enqueue(l.url, 'product')) added++;
      log(`  → ${links.length} products found, ${added} new added to the queue.`);
      if (!links.length && !item.discover) throw new Error('no product links found on this page');
    } else {
      const p = await scrapeProduct(item.url);
      if (settings.onlyInStock && !EG.isBuyable(p) && !cache.has(p.id)) {
        throw Object.assign(new Error(`${p.availability} on Elgiganten`), { skip: true, title: p.title });
      }
      cache.set(p.id, p);
      const isNew = await EGStore.saveProduct(p);
      const missing = [p.price == null && 'price', !p.ean && 'EAN', !p.weightGrams && 'weight', !(p.images || []).length && 'images'].filter(Boolean);
      log(`${isNew ? 'Saved' : 'Updated'}: ${p.title}${missing.length ? `  (missing: ${missing.join(', ')})` : ''}`);
      renderTableSoon();
    }
    consecutiveFails = 0;
    finishItem(item);
    doneThisRun++;
    completions.push(Date.now());
    // Going well: carefully add workers back after a slow-down
    if (++okSinceBackoff >= 150 && allowedWorkers < speed().workers) {
      allowedWorkers++;
      okSinceBackoff = 0;
    }
  } catch (e) {
    if (e.skip || e.gone) {
      goneSkipped++;
      if (goneSkipped % 25 === 1 || e.title) log(`Skipped (${e.gone ? 'no longer exists' : e.message}): ${e.title || item.url}`);
      consecutiveFails = 0;
      finishItem(item);
      doneThisRun++;
      completions.push(Date.now());
    } else if (e.rate) {
      // Elgiganten asked us to slow down: put the page back, halve the speed, wait.
      inFlight.delete(item);
      queue.unshift(item);
      allowedWorkers = Math.max(1, Math.floor(allowedWorkers / 2));
      okSinceBackoff = 0;
      backoffUntil = Math.max(backoffUntil, Date.now() + 60000);
      log(`Elgiganten said "too many requests" — slowing down to ${allowedWorkers} at a time and waiting 1 minute.`);
    } else {
      consecutiveFails++;
      finishItem(item);
      item.tries++;
      if (item.tries < 3) {
        queuePush(item);
        log(`Problem (${e.message}) — will try again later: ${item.url}`);
      } else {
        failed.push({ url: item.url, kind: item.kind, error: e.message });
        doneThisRun++;
        log(`FAILED after 3 tries (${e.message}): ${item.url}`);
      }
      if (consecutiveFails >= 12) {
        running = false;
        status('Paused: many pages in a row failed. Elgiganten may be asking for a "are you human" check. Open elgiganten.se in a normal tab, click around for a moment, then press Start again.', true);
        log('Auto-paused after 12 failures in a row.');
      }
    }
  }
  persist();
  refreshStats();
}

async function worker(n) {
  while (running) {
    if (n >= Math.min(allowedWorkers, speed().workers)) {
      if (!queue.length && !inFlight.size) return;
      await sleep(1500);
      continue;
    }
    const wait = backoffUntil - Date.now();
    if (wait > 0) {
      status(`Waiting ${Math.ceil(wait / 1000)} s because Elgiganten asked to slow down…`, true);
      await sleep(Math.min(wait, 5000));
      continue;
    }
    // Category / whole-store pages: one at a time, and only by worker 0.
    if (queue[0] && queue[0].kind !== 'product' && n !== 0) {
      await sleep(1000);
      continue;
    }
    const item = takeNext();
    if (!item) {
      if (!inFlight.size) return;
      await sleep(500);
      continue;
    }
    await handle(item);
    const d = speed().delay;
    if (running) await sleep(d + Math.random() * d);
  }
}

async function run() {
  if (running) return;
  running = true;
  consecutiveFails = 0;
  allowedWorkers = speed().workers;
  okSinceBackoff = 0;
  try {
    chrome.power.requestKeepAwake('system'); // stop the computer from going to sleep while scraping
  } catch (e) {}
  if (settings.newestFirst !== false && queue.length > 1) sortNewestFirst();
  if (!totalThisRun) totalThisRun = queue.length;
  refreshStats();
  log(`Started: up to ${speed().workers} pages at the same time.`);
  await Promise.all(Array.from({ length: MAX_WORKERS }, (_, i) => worker(i)));
  // anything still marked in progress goes back into the queue
  for (const it of inFlight) queue.unshift(it);
  inFlight.clear();
  if (running) {
    status(`Finished. ${doneThisRun} pages done${failed.length ? `, ${failed.length} failed (press "Retry failed")` : ''}. You can export now.`);
    log('Queue finished.');
    finishedRun = true; // keep the numbers on screen until new links are added
  }
  running = false;
  try {
    chrome.power.releaseKeepAwake();
  } catch (e) {}
  await persist(true);
  renderTable();
  if (workerTabId !== null) {
    chrome.tabs.remove(workerTabId).catch(() => {});
    workerTabId = null;
  }
  refreshStats();
}

// ---------------- products table ----------------
let renderTimer = null;
function renderTableSoon() {
  if (renderTimer) return; // at most one redraw every ~1.5 s, even with huge lists
  renderTimer = setTimeout(() => {
    renderTimer = null;
    renderTable();
  }, running ? 1500 : 300);
}
const allProducts = () => Array.from(cache.values());
async function renderTable() {
  renderPreview();
  const q = $('search').value.trim().toLowerCase();
  let list = allProducts().reverse();
  const total = list.length;
  if (q) list = list.filter((p) => [p.title, p.brand, p.ean, p.id, p.category].join(' ').toLowerCase().includes(q));
  const shown = list.slice(0, 300);
  $('shown').textContent = `(${total} total${q ? `, ${list.length} match` : ''}${shown.length < list.length ? ', showing newest 300' : ''})`;
  const tb = $('rows');
  tb.textContent = '';
  for (const p of shown) {
    const tr = document.createElement('tr');
    const td = (v, miss) => {
      const c = document.createElement('td');
      if (v instanceof Node) c.appendChild(v);
      else c.textContent = v == null || v === '' ? '—' : v;
      if (miss && (v == null || v === '')) c.className = 'miss';
      tr.appendChild(c);
    };
    const img = document.createElement('img');
    if (p.images && p.images[0]) img.src = p.images[0];
    td(img);
    const a = document.createElement('a');
    a.href = p.url;
    a.target = '_blank';
    a.textContent = p.title;
    td(a);
    td(p.brand);
    td(p.category);
    td(p.price != null ? `${p.price} kr` : '', true);
    td(p.ean, true);
    td(p.weightGrams ? `${p.weightGrams} g` : '', true);
    td((p.images || []).length);
    td(p.id);
    const del = document.createElement('button');
    del.textContent = 'Remove';
    del.onclick = async () => {
      await EGStore.remove(p.id);
      cache.delete(p.id);
      renderTable();
      refreshStats();
    };
    td(del);
    tb.appendChild(tr);
  }
}


// ---------------- spreadsheet preview ----------------
function colLetter(i) {
  let s = '';
  for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s;
  return s;
}
let lastPreviewCount = 0;
let lastPreviewMode = '';
async function renderPreview() {
  const products = allProducts();
  const mode = $('pvMode').value;
  const unique = EGExport.dedupe(products, settings).length;
  const soldOut = settings.onlyInStock ? products.filter((p) => !EG.isBuyable(p)).length : 0;
  const removed = products.length - soldOut - unique;
  let H, rows, what;
  if (mode === 'phoenix') {
    H = EGExport.HEADERS;
    rows = EGExport.buildRows(products, settings);
    what = 'same names and order as Phoenix_nya_produkter.xlsx';
  } else if (mode === 'inventory') {
    H = EGExport.INVENTORY_HEADERS;
    rows = EGExport.buildInventoryRows(products, settings);
    what = "Shopify's inventory template, word for word";
  } else {
    H = EGExport.SHOPIFY_HEADERS;
    rows = EGExport.buildShopifyRows(products, settings);
    what = "Shopify's product import names and order";
  }
  if (lastPreviewMode !== mode) lastPreviewCount = 0;
  lastPreviewMode = mode;
  $('pvInfo').textContent =
    `${unique} products (${rows.length} rows) · ${removed} duplicate(s) with the same EAN removed · ` +
    (soldOut ? `${soldOut} sold-out product(s) left out · ` : '') +
    `${H.length} columns, ${what}`;
  const hide = $('pvHideEmpty').checked;
  const cols = H.map((h, i) => i).filter((i) => !hide || rows.some((r) => r[i] !== '' && r[i] != null));

  const head = $('pvHead');
  head.textContent = '';
  const letters = document.createElement('tr');
  letters.className = 'letters';
  const names = document.createElement('tr');
  names.className = 'names';
  letters.appendChild(document.createElement('th'));
  const corner = document.createElement('th');
  corner.textContent = '1';
  names.appendChild(corner);
  for (const i of cols) {
    const l = document.createElement('th');
    l.textContent = colLetter(i);
    letters.appendChild(l);
    const n = document.createElement('th');
    n.textContent = H[i];
    n.title = H[i] || '(empty header, same as in the Phoenix file)';
    names.appendChild(n);
  }
  head.append(letters, names);

  const wrap = $('pvWrap');
  const atBottom = wrap.scrollTop + wrap.clientHeight >= wrap.scrollHeight - 40;
  const start = Math.max(0, rows.length - 300);
  const body = $('pvBody');
  body.textContent = '';
  rows.slice(start).forEach((r, k) => {
    const idx = start + k;
    const tr = document.createElement('tr');
    if (lastPreviewCount && idx >= lastPreviewCount) tr.className = 'new';
    const num = document.createElement('td');
    num.textContent = idx + 2; // Excel row number (row 1 = headers)
    tr.appendChild(num);
    for (const i of cols) {
      const td = document.createElement('td');
      const v = r[i];
      td.textContent = v === true ? 'TRUE' : v === false ? 'FALSE' : v == null ? '' : String(v);
      if (td.textContent) td.title = td.textContent;
      tr.appendChild(td);
    }
    body.appendChild(tr);
  });
  lastPreviewCount = rows.length;
  if (atBottom) wrap.scrollTop = wrap.scrollHeight;
}

// ---------------- export ----------------
function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 2000);
}

// ---------------- settings ----------------
const FIELDS = ['onlyInStock', 'markup', 'roundTo9', 'skuPrefix', 'bodyHtml', 'status', 'stockQty', 'location', 'mode', 'speed', 'newestFirst', 'rescrape', 'autoCapture'];
function showSettings() {
  for (const f of FIELDS) {
    const el = $(f);
    if (el.type === 'checkbox') el.checked = !!settings[f];
    else el.value = settings[f];
  }
}
async function saveSettings() {
  for (const f of FIELDS) {
    const el = $(f);
    if (el.type === 'checkbox') settings[f] = el.checked;
    else if (el.type === 'number') settings[f] = Number(el.value) || EGExport.DEFAULT_SETTINGS[f];
    else settings[f] = el.value.trim();
  }
  settings.delayMs = Math.max(300, settings.delayMs);
  await EGStore.setSettings(settings);
}

// ---------------- wire up ----------------
async function init() {
  settings = await EGStore.getSettings();
  const st = await S.get(['queue', 'failed', 'dupSkipped', 'goneSkipped', 'seenListings']);
  (await EGStore.allProducts()).forEach((p) => cache.set(p.id, p));
  (st.queue || []).forEach((q) => queuePush(q));
  seenListings = new Set(st.seenListings || []);
  try {
    const me = await chrome.tabs.getCurrent();
    if (me) chrome.tabs.update(me.id, { autoDiscardable: false }); // Chrome must not put this tab to sleep
  } catch (e) {}
  failed = st.failed || [];
  dupSkipped = st.dupSkipped || 0;
  goneSkipped = st.goneSkipped || 0;
  showSettings();
  FIELDS.forEach((f) => $(f).addEventListener('change', () => saveSettings().then(renderTableSoon)));
  $('pvHideEmpty').addEventListener('change', renderPreview);
  $('pvMode').addEventListener('change', renderPreview);

  $('add').onclick = async () => {
    await addUrls($('urls').value);
    $('urls').value = '';
  };
  $('start').onclick = () => run();
  $('wholeStore').onclick = async () => {
    if (!confirm('Scrape EVERY product on elgiganten.se?\n\nThis can take a day or more. Keep this tab open and the computer on. You can pause any time and continue later.')) return;
    await addUrls(STORE_TOKEN);
    run();
  };
  $('pause').onclick = () => {
    running = false;
    status('Pausing after the current page…');
    log('Paused by you.');
  };
  $('retry').onclick = async () => {
    const n = failed.length;
    failed.forEach((f) => queuePush({ url: f.url, kind: f.kind, tries: 0 }));
    totalThisRun += n;
    failed = [];
    await persist();
    log(`Moved ${n} failed page(s) back into the queue.`);
    refreshStats();
  };
  $('clearQueue').onclick = async () => {
    if (!confirm(`Remove all ${queue.length} waiting pages from the queue? (Saved products are kept.)`)) return;
    queue = [];
    queuedKeys.clear();
    seenListings.clear();
    dupSkipped = 0;
    goneSkipped = 0;
    totalThisRun = doneThisRun = 0;
    await persist(true);
    refreshStats();
  };
  $('clearAll').onclick = async () => {
    const n = await EGStore.count();
    if (!confirm(`Delete all ${n} saved products? Export first if you need them. This cannot be undone.`)) return;
    await EGStore.clearProducts();
    cache.clear();
    log(`Deleted ${n} saved products.`);
    renderTable();
    refreshStats();
  };
  $('xlsx').onclick = async () => {
    const products = allProducts();
    if (!products.length) return alert('No products saved yet.');
    download(EGExport.toXlsxBlob(products, settings), `Elgiganten_produkter_${EGExport.stamp()}.xlsx`);
    log(`Exported ${EGExport.dedupe(products, settings).length} products to Excel.`);
  };
  const downloadParts = (parts, base) => {
    const st = EGExport.stamp();
    parts.forEach((b, i) => setTimeout(() => download(b, `${base}_${st}${parts.length > 1 ? `_del${i + 1}av${parts.length}` : ''}.csv`), i * 800));
    if (parts.length > 1) log(`Split into ${parts.length} files (Shopify's limit is 15 MB per file). Import them one after another.`);
  };
  $('csv').onclick = async () => {
    const products = allProducts();
    if (!products.length) return alert('No products saved yet.');
    downloadParts(EGExport.toShopifyProductCsvBlobs(products, settings), 'Shopify_produkter_Elgiganten');
    log(`Exported ${EGExport.dedupe(products, settings).length} products as a Shopify product import file.`);
  };
  $('inv').onclick = async () => {
    const products = allProducts();
    if (!products.length) return alert('No products saved yet.');
    if (!(parseInt(settings.stockQty, 10) >= 0)) return alert('First fill in "Stock quantity for in-stock products" in Settings (for example 10).');
    if (!settings.location) return alert('First fill in "Shopify location name" in Settings, spelled exactly as in Shopify (Settings → Locations).');
    downloadParts(EGExport.toInventoryCsvBlobs(products, settings), 'Shopify_lager_Elgiganten');
    log(`Exported stock for ${EGExport.dedupe(products, settings).length} products as a Shopify inventory file.`);
  };
  $('search').addEventListener('input', renderTableSoon);

  // From the popup while this tab is open
  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (msg && msg.type === 'eg-add') {
      addUrls(msg.urls.join('\n')).then(() => {
        if (msg.start) run();
      });
      reply({ ok: true });
    }
  });
  // Products saved from the popup / auto-save
  chrome.storage.onChanged.addListener((changes) => {
    const keys = Object.keys(changes).filter((k) => k.startsWith('p:'));
    keys.forEach((k) => (changes[k].newValue ? cache.set(k.slice(2), changes[k].newValue) : cache.delete(k.slice(2))));
    if (keys.length) {
      refreshStats();
      renderTableSoon();
    }
  });

  // Opened from the popup with links to add
  const params = new URLSearchParams(location.search);
  if (params.get('add')) {
    await addUrls(params.get('add'));
    history.replaceState(null, '', location.pathname);
    if (params.get('start')) run();
  }
  if (queue.length && !running) status(`${queue.length} pages are waiting from last time. Press Start to continue.`);
  refreshStats();
  renderTable();
}
init();
