/*
 * Runs on every elgiganten.se page. If "Auto-save while browsing" is switched
 * on, every product page you open is saved automatically.
 */
(function () {
  let lastUrl = '';
  async function check() {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    if (!EG.articleId(location.href)) return;
    const { settings } = await chrome.storage.local.get('settings');
    if (!settings || !settings.autoCapture) return;
    const url = location.href;
    await new Promise((r) => setTimeout(r, 2500)); // let the page finish loading
    if (location.href !== url) return;
    await EG.expandLive(document);
    const p = EG.extractProduct(document, url);
    if (p) {
      await EGStore.saveProduct(p);
      showToast(`Saved: ${p.title}`);
    }
  }
  function showToast(msg) {
    const d = document.createElement('div');
    d.textContent = '✓ ' + msg;
    d.style.cssText = 'position:fixed;z-index:2147483647;right:16px;bottom:16px;background:#0b7a3b;color:#fff;padding:10px 14px;border-radius:8px;font:14px system-ui;box-shadow:0 4px 16px rgba(0,0,0,.25);max-width:360px';
    document.body.appendChild(d);
    setTimeout(() => d.remove(), 3500);
  }
  check();
  setInterval(check, 1500); // the site changes page without reloading
})();
