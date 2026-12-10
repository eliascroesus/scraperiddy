const $ = (id) => document.getElementById(id);
const DASH = chrome.runtime.getURL('dashboard.html');
const findDash = async () => (await chrome.tabs.query({})).find((t) => (t.url || '').startsWith(DASH));

function say(text, err) {
  const m = $('msg');
  m.style.display = 'block';
  m.className = err ? 'err' : '';
  m.textContent = text;
}

async function openDashboard(addUrls) {
  // If the dashboard is already open, hand it the URLs; otherwise open it.
  if (addUrls && addUrls.length) {
    try {
      const r = await chrome.runtime.sendMessage({ type: 'eg-add', urls: addUrls, start: true });
      if (r && r.ok) {
        const tab = await findDash();
        if (tab) {
          await chrome.tabs.update(tab.id, { active: true });
          await chrome.windows.update(tab.windowId, { focused: true });
        }
        return window.close();
      }
    } catch (e) {
      /* dashboard not open */
    }
  }
  const tab = await findDash();
  if (tab && !(addUrls && addUrls.length)) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    const q = addUrls && addUrls.length ? '?start=1&add=' + encodeURIComponent(addUrls.join('\n')) : '';
    await chrome.tabs.create({ url: DASH + q });
  }
  window.close();
}

async function init() {
  $('count').textContent = await EGStore.count();
  const settings = await EGStore.getSettings();
  $('auto').checked = !!settings.autoCapture;
  $('auto').onchange = async () => {
    const s = await EGStore.getSettings();
    s.autoCapture = $('auto').checked;
    await EGStore.setSettings(s);
  };
  $('openDash').onclick = () => openDashboard();
  $('wholeStore').onclick = () => {
    if (confirm('Scrape EVERY product on elgiganten.se?\n\nThis can take a day or more. Keep the dashboard tab open and the computer on. You can pause any time and continue later.')) openDashboard(['elgiganten:hela-butiken']);
  };

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = (tab && tab.url) || '';
  if (!/^https:\/\/(www\.)?elgiganten\.se\//.test(url)) {
    $('where').textContent = 'Open a page on elgiganten.se to start.';
    return;
  }
  const isProduct = !!EG.articleId(url);
  $('where').textContent = isProduct ? 'You are on a product page.' : 'You are on a category / search page.';
  $('saveThis').disabled = !isProduct;
  $('scrapeListing').disabled = isProduct;

  $('saveThis').onclick = async () => {
    say('Reading the page…');
    try {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: async () => {
          await EG.expandLive(document);
          return EG.extractProduct(document, location.href);
        },
      });
      if (!result) return say('Could not find a product on this page.', true);
      const isNew = await EGStore.saveProduct(result);
      $('count').textContent = await EGStore.count();
      say(
        `${isNew ? 'Saved' : 'Updated'}: ${result.title}\n` +
          `Price: ${result.price ?? '—'} kr · EAN: ${result.ean || '—'}\n` +
          `Weight: ${result.weightGrams ? result.weightGrams + ' g' : '—'} · Images: ${result.images.length}`
      );
    } catch (e) {
      say('Error: ' + e.message, true);
    }
  };

  $('scrapeListing').onclick = () => openDashboard([url]);
}
init();
