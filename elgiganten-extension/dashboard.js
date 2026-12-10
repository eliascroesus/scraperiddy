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
let dupSkipped = 0; // links we did not add because the product was already saved or queued
let settings = {};
let workerTabId = null;
// "Auto" mode learns: if opening tabs keeps adding nothing, stop doing it for
// products that the fast way already read well enough.
let tabFallbackUseless = 0;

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
  $('sSaved').textContent = await EGStore.count();
  $('sQueue').textContent = queue.length;
  $('sDone').textContent = doneThisRun;
  $('sFailed').textContent = failed.length;
  $('sDup').textContent = dupSkipped;
  const pct = totalThisRun ? Math.min(100, (doneThisRun / totalThisRun) * 100) : 0;
  $('bar').style.width = pct + '%';
  $('start').disabled = running;
  $('pause').disabled = !running;
}
async function persist() {
  await S.set({ queue, failed, dupSkipped });
}

// ---------------- queue management ----------------
function classify(url) {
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
    else skipped++;
  }
  log(`Added ${added} link(s) to the queue${skipped ? `, skipped ${skipped}` : ''}.`);
  await persist();
  refreshStats();
}

async function enqueue(url, kind, front) {
  if (kind === 'product') {
    const id = EG.articleId(url);
    if (queue.some((q) => q.kind === 'product' && EG.articleId(q.url) === id) || (!settings.rescrape && (await EGStore.has(id)))) {
      dupSkipped++;
      return false;
    }
  } else if (queue.some((q) => q.url === url)) return false;
  if (finishedRun) {
    finishedRun = false;
    totalThisRun = doneThisRun = 0;
  }
  const item = { url, kind, tries: 0 };
  // Category links go first so we quickly learn how many products there are.
  if (front && kind === 'listing') queue.unshift(item);
  else queue.push(item);
  totalThisRun++;
  return true;
}

// ---------------- fetching ----------------
async function fetchHtml(url) {
  const res = await fetch(url, { credentials: 'include', headers: { Accept: 'text/html' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  if (html.length < 2000 || /captcha|access denied|request unsuccessful|are you a robot/i.test(html.slice(0, 5000))) {
    throw new Error('blocked or empty page');
  }
  return html;
}

async function viaFetch(url) {
  const html = await fetchHtml(url);
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return EG.extractProduct(doc, url);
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
      fastErr = e.message;
    }
  }
  const incomplete = !p || p.price == null || !(p.images || []).length || !p.ean;
  const seriouslyIncomplete = !p || p.price == null || !(p.images || []).length;
  const useTab = mode === 'thorough' || (mode === 'auto' && (seriouslyIncomplete || (incomplete && tabFallbackUseless < 5)));
  if (useTab) {
    const t = await viaTab(url);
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
async function collectListing(url) {
  const found = new Map();
  // 1) Fast: walk ?page=1,2,3… until a page shows nothing new.
  if (settings.mode !== 'thorough') {
    for (let n = 1; n <= 200 && running; n++) {
      const u = new URL(url);
      if (n > 1) u.searchParams.set('page', n);
      let links;
      try {
        links = EG.productLinks(await fetchHtml(u.href), u.href);
      } catch (e) {
        log(`  page ${n}: ${e.message}`);
        break;
      }
      const before = found.size;
      links.forEach((l) => found.set(l.id, l));
      status(`Collecting product links… page ${n}, ${found.size} found`);
      if (found.size === before) break;
      await sleep(Math.max(400, settings.delayMs / 2));
    }
    log(`  fast pass: ${found.size} product links`);
  }
  // 2) Thorough: open it in a tab and press "Visa fler" / scroll until the end.
  if (settings.mode !== 'fast' && running) {
    status(`Opening the category and loading all products (pressing "Visa fler")…`);
    try {
      const tabId = await workerTab(url);
      const links = (await inTab(tabId, () => EG.collectListingLive())) || [];
      const before = found.size;
      links.forEach((l) => found.set(l.id, l));
      log(`  tab pass: ${links.length} links (${found.size - before} new)`);
    } catch (e) {
      log(`  tab pass failed: ${e.message}`);
    }
  }
  return Array.from(found.values());
}

// ---------------- main loop ----------------
async function run() {
  if (running) return;
  running = true;
  consecutiveFails = 0;
  if (!totalThisRun) totalThisRun = queue.length;
  refreshStats();
  log('Started.');
  while (running && queue.length) {
    settings = await EGStore.getSettings();
    const item = queue[0];
    try {
      if (item.kind === 'listing') {
        status(`Reading category: ${item.url}`);
        log(`Category: ${item.url}`);
        const links = await collectListing(item.url);
        let added = 0;
        for (const l of links) if (await enqueue(l.url, 'product')) added++;
        log(`  → ${links.length} products found, ${added} new added to the queue.`);
        if (!links.length) throw new Error('no product links found on this page');
      } else {
        status(`Scraping product: ${item.url}`);
        const p = await scrapeProduct(item.url);
        const isNew = await EGStore.saveProduct(p);
        const missing = [p.price == null && 'price', !p.ean && 'EAN', !p.weightGrams && 'weight', !(p.images || []).length && 'images'].filter(Boolean);
        log(`${isNew ? 'Saved' : 'Updated'}: ${p.title}${missing.length ? `  (missing: ${missing.join(', ')})` : ''}`);
      }
      consecutiveFails = 0;
      queue.shift();
      doneThisRun++;
    } catch (e) {
      consecutiveFails++;
      queue.shift();
      item.tries++;
      if (item.tries < 3) {
        queue.push(item);
        log(`Problem (${e.message}) — will try again later: ${item.url}`);
      } else {
        failed.push({ url: item.url, kind: item.kind, error: e.message });
        doneThisRun++;
        log(`FAILED after 3 tries (${e.message}): ${item.url}`);
      }
      if (consecutiveFails >= 6) {
        running = false;
        status('Paused: many pages in a row failed. Elgiganten may be asking for a "are you human" check. Open elgiganten.se in a normal tab, click around for a moment, then press Start again.', true);
        log('Auto-paused after 6 failures in a row.');
      }
    }
    await persist();
    refreshStats();
    renderTableSoon();
    if (running && queue.length) await sleep(settings.delayMs + Math.random() * 600);
  }
  if (running) {
    status(`Finished. ${doneThisRun} pages done${failed.length ? `, ${failed.length} failed (press "Retry failed")` : ''}. You can export now.`);
    log('Queue finished.');
    finishedRun = true; // keep the numbers on screen until new links are added
  }
  running = false;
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
  clearTimeout(renderTimer);
  renderTimer = setTimeout(renderTable, 400);
}
async function renderTable() {
  renderPreview();
  const q = $('search').value.trim().toLowerCase();
  let list = (await EGStore.allProducts()).reverse();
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
async function renderPreview() {
  const products = await EGStore.allProducts();
  const H = EGExport.HEADERS;
  const rows = EGExport.buildRows(products, settings);
  const removed = products.length - rows.length;
  $('pvInfo').textContent =
    `${rows.length} product rows will be exported · ${removed} duplicate(s) with the same EAN removed · ` +
    `${H.length} columns, same names and order as Phoenix_nya_produkter.xlsx`;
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
const FIELDS = ['markup', 'roundTo9', 'skuPrefix', 'bodyHtml', 'mode', 'delayMs', 'rescrape', 'autoCapture'];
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
    else settings[f] = el.value;
  }
  settings.delayMs = Math.max(300, settings.delayMs);
  await EGStore.setSettings(settings);
}

// ---------------- wire up ----------------
async function init() {
  settings = await EGStore.getSettings();
  const st = await S.get(['queue', 'failed', 'dupSkipped']);
  queue = st.queue || [];
  failed = st.failed || [];
  dupSkipped = st.dupSkipped || 0;
  showSettings();
  FIELDS.forEach((f) => $(f).addEventListener('change', () => saveSettings().then(renderTableSoon)));
  $('pvHideEmpty').addEventListener('change', renderPreview);

  $('add').onclick = async () => {
    await addUrls($('urls').value);
    $('urls').value = '';
  };
  $('start').onclick = () => run();
  $('pause').onclick = () => {
    running = false;
    status('Pausing after the current page…');
    log('Paused by you.');
  };
  $('retry').onclick = async () => {
    const n = failed.length;
    failed.forEach((f) => queue.push({ url: f.url, kind: f.kind, tries: 0 }));
    totalThisRun += n;
    failed = [];
    await persist();
    log(`Moved ${n} failed page(s) back into the queue.`);
    refreshStats();
  };
  $('clearQueue').onclick = async () => {
    if (!confirm(`Remove all ${queue.length} waiting pages from the queue? (Saved products are kept.)`)) return;
    queue = [];
    dupSkipped = 0;
    totalThisRun = doneThisRun = 0;
    await persist();
    refreshStats();
  };
  $('clearAll').onclick = async () => {
    const n = await EGStore.count();
    if (!confirm(`Delete all ${n} saved products? Export first if you need them. This cannot be undone.`)) return;
    await EGStore.clearProducts();
    log(`Deleted ${n} saved products.`);
    renderTable();
    refreshStats();
  };
  $('xlsx').onclick = async () => {
    const products = await EGStore.allProducts();
    if (!products.length) return alert('No products saved yet.');
    download(EGExport.toXlsxBlob(products, settings), `Elgiganten_produkter_${EGExport.stamp()}.xlsx`);
    log(`Exported ${EGExport.dedupe(products).length} products to Excel.`);
  };
  $('csv').onclick = async () => {
    const products = await EGStore.allProducts();
    if (!products.length) return alert('No products saved yet.');
    download(EGExport.toCsvBlob(products, settings), `Elgiganten_produkter_${EGExport.stamp()}.csv`);
    log(`Exported ${EGExport.dedupe(products).length} products to CSV.`);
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
    if (Object.keys(changes).some((k) => k.startsWith('p:'))) {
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
