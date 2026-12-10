/*
 * Storage. Each product is its own key "p:<article number>", so a product can
 * never be saved twice and two parts of the extension can't overwrite each other.
 */
(function () {
  const S = chrome.storage.local;
  const PFX = 'p:';

  async function allProducts() {
    const all = await S.get(null);
    return Object.keys(all)
      .filter((k) => k.startsWith(PFX))
      .map((k) => all[k])
      .sort((a, b) => String(a.scrapedAt).localeCompare(String(b.scrapedAt)));
  }
  async function count() {
    const all = await S.get(null);
    return Object.keys(all).filter((k) => k.startsWith(PFX)).length;
  }
  async function has(id) {
    const r = await S.get(PFX + id);
    return !!r[PFX + id];
  }
  // Merge with what we already had, so a later scrape never wipes a field
  // (e.g. EAN) that an earlier scrape found.
  async function saveProduct(p) {
    const key = PFX + p.id;
    const old = (await S.get(key))[key];
    if (old) {
      for (const k of Object.keys(old)) {
        const v = p[k];
        const empty = v == null || v === '' || (Array.isArray(v) && !v.length) || (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length);
        if (empty) p[k] = old[k];
      }
      p.firstScrapedAt = old.firstScrapedAt || old.scrapedAt;
    }
    await S.set({ [key]: p });
    return !old;
  }
  async function remove(id) {
    await S.remove(PFX + id);
  }
  async function clearProducts() {
    const all = await S.get(null);
    await S.remove(Object.keys(all).filter((k) => k.startsWith(PFX)));
  }
  async function getSettings() {
    const r = await S.get('settings');
    return Object.assign({}, globalThis.EGExport ? EGExport.DEFAULT_SETTINGS : {}, r.settings || {});
  }
  async function setSettings(s) {
    await S.set({ settings: s });
  }
  globalThis.EGStore = { allProducts, count, has, saveProduct, remove, clearProducts, getSettings, setSettings };
})();
