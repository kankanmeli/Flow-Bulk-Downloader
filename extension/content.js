// Flow Bulk Downloader — content script (isolated world) for flow.google.com.
//
// Scanning: Flow renders media in a CDK virtual-scroll grid, so only tiles
// near the viewport exist in the DOM. We scroll the grid top-to-bottom and
// collect every <img data-media-id> seen along the way.
//
// Downloading: for 1K/2K/4K we drive Flow's own "More options > Download >
// <quality>" menu for each tile, exactly as a user would. Flow fetches the file
// (upscaling server-side for 2K/4K) and tries to save it; page-hook.js (MAIN
// world) intercepts that save and posts the Blob here, and we hand it to the
// background worker to save under the chosen folder/filename.
// "preview" mode skips the menu and saves the WebP shown in the grid.

(() => {
  if (window.__flowBulkDownloader) return;
  window.__flowBulkDownloader = true;

  const TILE_SEL = 'flow-grid-tile-container';
  const IMG_SEL = 'flow-image-tile img[data-media-id]';
  const SCROLLER_SEL = '.cdk-virtual-scrollable, cdk-virtual-scroll-viewport';
  const MENU_ITEM_SEL = '.cdk-overlay-container [role="menuitem"]';
  const THUMB_PX = 160;

  const QUALITIES = {
    '1k': { menu: '1K', suffix: '1K', timeout: 60_000 },
    '2k': { menu: '2K', suffix: '2K', timeout: 180_000 },
    '4k': { menu: '4K', suffix: '4K', timeout: 300_000 }
  };
  const CONCURRENCY = 3; // upscales running on Flow's side at once

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let lastScan = new Map(); // mediaId -> item
  let busy = false;
  let cancelRequested = false;

  // ---------- helpers ----------

  function findScroller() {
    const candidates = [...document.querySelectorAll(SCROLLER_SEL)];
    return (
      candidates.find((el) => el.scrollHeight > el.clientHeight + 10) ||
      candidates[0] ||
      document.scrollingElement
    );
  }

  function projectName() {
    const t = document.title.replace(/^Google Flow\s*[-–—]\s*/i, '').trim();
    return t || 'Flow project';
  }

  async function waitFor(fn, timeout = 5000, interval = 100) {
    const end = Date.now() + timeout;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(interval);
    }
  }

  function sanitize(s, max = 60) {
    return (s || '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/, '')
      .slice(0, max)
      .trim();
  }

  function extFor(mime, fallbackName = '') {
    if (/png/.test(mime)) return 'png';
    if (/jpe?g/.test(mime)) return 'jpg';
    if (/webp/.test(mime)) return 'webp';
    if (/gif/.test(mime)) return 'gif';
    const m = /\.([a-z0-9]{2,5})$/i.exec(fallbackName);
    return m ? m[1].toLowerCase() : 'png';
  }

  function blobToDataURL(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(fr.error);
      fr.readAsDataURL(blob);
    });
  }

  // Re-encode any image blob as JPEG (white background for transparency).
  async function toJpeg(blob, quality = 0.95) {
    if (blob.type === 'image/jpeg') return blob;
    const bmp = await createImageBitmap(blob);
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(bmp, 0, 0);
    bmp.close?.();
    return c.convertToBlob({ type: 'image/jpeg', quality });
  }

  function progress(data) {
    chrome.runtime.sendMessage({ type: 'progress', ...data }).catch(() => {});
  }

  // ---------- scanning ----------

  function collectVisible(map, scroller) {
    document.querySelectorAll(TILE_SEL).forEach((tile) => {
      const img = tile.querySelector(IMG_SEL);
      if (!img || !img.src) return;
      const id = img.dataset.mediaId;
      const prev = map.get(id);
      const top =
        tile.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      map.set(id, {
        id,
        src: img.src,
        label: tile.getAttribute('aria-label') || '',
        order: prev ? prev.order : map.size,
        top: prev ? prev.top : top
      });
    });
  }

  async function makeThumb(src) {
    try {
      const blob = await (await fetch(src, { credentials: 'include' })).blob();
      const bmp = await createImageBitmap(blob);
      const scale = THUMB_PX / Math.max(bmp.width, bmp.height);
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(bmp.width * scale));
      c.height = Math.max(1, Math.round(bmp.height * scale));
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      bmp.close?.();
      return c.toDataURL('image/jpeg', 0.7);
    } catch {
      return null;
    }
  }

  async function scan({ thumbs = true } = {}) {
    const scroller = findScroller();
    const map = new Map();
    const original = scroller.scrollTop;
    collectVisible(map, scroller);

    // Walk the grid in half-viewport steps so every row gets rendered.
    const step = Math.max(200, Math.floor(scroller.clientHeight * 0.5));
    let y = 0;
    let stableAtBottom = 0;
    while (stableAtBottom < 2) {
      scroller.scrollTop = y;
      await sleep(350);
      collectVisible(map, scroller);
      const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
      if (atBottom) {
        // Flow may lazy-load older items when the bottom is reached.
        const before = map.size;
        const h = scroller.scrollHeight;
        await sleep(600);
        collectVisible(map, scroller);
        stableAtBottom = map.size === before && scroller.scrollHeight === h ? stableAtBottom + 1 : 0;
      }
      y = Math.min(y + step, scroller.scrollHeight);
    }
    scroller.scrollTop = original;

    const items = [...map.values()].sort((a, b) => a.top - b.top || a.order - b.order);
    if (thumbs) {
      await Promise.all(items.map(async (it) => (it.thumb = await makeThumb(it.src))));
    }
    lastScan = new Map(items.map((it) => [it.id, it]));
    return { project: projectName(), items };
  }

  // ---------- capture of Flow's own downloads ----------

  const waiters = []; // { id8, resolve, reject, timer }

  window.addEventListener('message', (e) => {
    if (e.source !== window || e.data?.__fbd !== 'captured') return;
    const { blob, filename } = e.data;
    // Flow names files "<caption>_<first 8 chars of media id>[_2K].png".
    // Only hand a file to the request for that exact image; if Flow ever
    // stops including the id, fall back to the oldest request.
    const hasId = /[_-][0-9a-f]{8}(?:[_.]|$)/i.test(filename);
    const idx = hasId
      ? waiters.findIndex((w) => filename.includes(w.id8))
      : waiters.length ? 0 : -1;
    if (idx < 0) return; // not ours (e.g. a stray duplicate) — drop it
    const w = waiters[idx];
    waiters.splice(idx, 1);
    clearTimeout(w.timer);
    w.resolve({ blob, filename });
  });

  function expectCapture(id, timeout) {
    return new Promise((resolve, reject) => {
      const w = { id8: id.slice(0, 8), resolve, reject };
      w.timer = setTimeout(() => {
        const i = waiters.indexOf(w);
        if (i >= 0) waiters.splice(i, 1);
        reject(new Error(`Timed out after ${Math.round(timeout / 1000)}s waiting for Flow`));
      }, timeout);
      waiters.push(w);
    });
  }

  async function ensureHook() {
    if (document.documentElement.dataset.fbdHook === '1') return;
    // page-hook.js normally runs at document_start; if this tab predates the
    // extension, ask the background worker to inject it into the MAIN world.
    await chrome.runtime.sendMessage({ type: 'injectHook' });
    document.documentElement.dataset.fbdHook = '1';
  }

  function closeMenus() {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.querySelectorAll('.cdk-overlay-backdrop').forEach((b) => b.click());
  }

  async function revealTile(item) {
    const sel = `img[data-media-id="${CSS.escape(item.id)}"]`;
    let img = document.querySelector(sel);
    if (!img) {
      const scroller = findScroller();
      scroller.scrollTop = Math.max(0, item.top - 100);
      img = await waitFor(() => document.querySelector(sel), 4000);
    }
    if (!img) throw new Error('Tile not found on page (was it deleted?)');
    img.scrollIntoView({ block: 'center' });
    return img.closest(TILE_SEL);
  }

  // Finds a menu item inside the panel that `trigger` opened (via its
  // aria-controls), so a previous tile's half-closed menu is never used.
  function menuItemIn(trigger, text) {
    const panelId = trigger.getAttribute('aria-controls');
    const panel = panelId && document.getElementById(panelId);
    if (!panel || trigger.getAttribute('aria-expanded') === 'false') return null;
    const items = [...panel.querySelectorAll('[role="menuitem"]')];
    return (
      items.find((b) => b.innerText.trim().startsWith(text)) ||
      items.find((b) => b.innerText.includes(text)) ||
      null
    );
  }

  // Opens the tile's menu and clicks Download > quality. Returns once clicked.
  async function clickDownload(item, quality) {
    closeMenus();
    await waitFor(() => !document.querySelector(MENU_ITEM_SEL), 3000);
    const tile = await revealTile(item);
    const more = tile.querySelector('button[aria-label="More options"]');
    if (!more) throw new Error('"More options" button not found');
    more.click();
    const dl = await waitFor(() => menuItemIn(more, 'Download'), 4000);
    if (!dl) {
      closeMenus();
      throw new Error('Download menu did not open');
    }
    dl.click();
    const q = await waitFor(() => menuItemIn(dl, quality.menu), 4000);
    if (!q) {
      closeMenus();
      throw new Error(`${quality.menu} option not offered for this image`);
    }
    if (q.getAttribute('aria-disabled') === 'true' || q.disabled) {
      closeMenus();
      throw new Error(`${quality.menu} is disabled in Flow's menu for this image (it may need a higher Flow plan)`);
    }
    q.click();
    await sleep(150);
    closeMenus();
  }

  // Serialises menu interaction while allowing several upscales in flight.
  let menuLock = Promise.resolve();
  function withMenuLock(fn) {
    const run = menuLock.then(fn, fn);
    menuLock = run.catch(() => {});
    return run;
  }

  async function fetchViaFlow(item, quality) {
    const captured = expectCapture(item.id, quality.timeout);
    try {
      await withMenuLock(() => clickDownload(item, quality));
    } catch (e) {
      // Drop the pending waiter so it can't swallow another image's file.
      const i = waiters.findIndex((w) => w.id8 === item.id.slice(0, 8));
      if (i >= 0) {
        clearTimeout(waiters[i].timer);
        waiters.splice(i, 1);
      }
      captured.catch(() => {});
      throw e;
    }
    return captured;
  }

  async function fetchPreview(item) {
    const live = document.querySelector(`img[data-media-id="${CSS.escape(item.id)}"]`);
    const res = await fetch(live?.src || item.src, { credentials: 'include' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return { blob: await res.blob(), filename: '' };
  }

  // ---------- download orchestration ----------

  async function download({ ids, quality = '1k', folder, includeLabel = true, toJpeg: jpeg = true }) {
    busy = true;
    cancelRequested = false;
    const items = ids.map((id) => lastScan.get(id)).filter(Boolean);
    const dir = sanitize(folder || projectName(), 80) || 'Flow project';
    const pad = Math.max(2, String(items.length).length);
    const q = QUALITIES[quality];
    const stats = { done: 0, failed: 0, total: items.length, errors: [], lastPath: '' };
    progress({ ...stats, state: 'running' });

    const root = document.documentElement;
    if (q) {
      await ensureHook();
      root.dataset.fbdCapture = '1';
    }

    const saveOne = async (it, i) => {
      try {
        const got = q ? await fetchViaFlow(it, q) : await fetchPreview(it);
        const flowName = got.filename;
        const blob = jpeg ? await toJpeg(got.blob, 0.95) : got.blob;
        const parts = [String(i + 1).padStart(pad, '0')];
        if (includeLabel && it.label) parts.push(sanitize(it.label));
        parts.push(it.id.slice(0, 8) + (q && q.suffix !== '1K' ? `_${q.suffix}` : ''));
        const filename = `${dir}/${parts.join(' - ')}.${extFor(blob.type, flowName)}`;
        const url = await blobToDataURL(blob);
        const resp = await chrome.runtime.sendMessage({ type: 'download', url, filename });
        if (!resp?.ok) throw new Error(resp?.error || 'download failed');
        stats.done++;
        if (resp.path) stats.lastPath = resp.path;
      } catch (e) {
        stats.failed++;
        stats.errors.push(`#${i + 1} ${it.label || it.id}: ${e.message}`);
      }
      progress({ ...stats, state: 'running' });
    };

    try {
      let next = 0;
      const worker = async () => {
        while (!cancelRequested && next < items.length) {
          const i = next++;
          await saveOne(items[i], i);
        }
      };
      await Promise.all(Array.from({ length: q ? CONCURRENCY : 4 }, worker));
    } finally {
      delete root.dataset.fbdCapture;
      closeMenus();
      busy = false;
    }
    progress({ ...stats, state: cancelRequested ? 'cancelled' : 'finished' });
  }

  // ---------- messaging ----------

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'ping') {
      sendResponse({ ok: true, busy, project: projectName() });
      return;
    }
    if (msg?.type === 'scan') {
      if (busy) return sendResponse({ ok: false, error: 'A download is in progress.' });
      scan(msg.options)
        .then((r) => sendResponse({ ok: true, ...r }))
        .catch((e) => sendResponse({ ok: false, error: e.message }));
      return true;
    }
    if (msg?.type === 'startDownload') {
      if (busy) return sendResponse({ ok: false, error: 'Already downloading.' });
      if (!lastScan.size) return sendResponse({ ok: false, error: 'Scan first.' });
      download(msg.options);
      sendResponse({ ok: true });
      return;
    }
    if (msg?.type === 'cancel') {
      cancelRequested = true;
      sendResponse({ ok: true });
    }
  });
})();
