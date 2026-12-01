// Flow Bulk Downloader — content script (isolated world) for flow.google.com.
//
// SCAN: Flow renders media in a CDK virtual-scroll grid that also loads older
// items in pages (a "loadMoreSentinel" at the bottom). We scroll the grid top to
// bottom, wait for the list to stop growing, and collect every
// <img data-media-id> inside a flow-grid-tile-container.
//
// DOWNLOAD (1K/2K/4K/8K): for each tile we drive Flow's own
// "⋮ More options > Download > <quality>" menu, exactly as a user would, so
// upscaling, reCAPTCHA and credit accounting all happen in Flow's normal flow.
// Flow then saves the file through a single helper (<a download>.click() on a
// blob: URL); page-hook.js (MAIN world) diverts that one download to us when it
// matches what we're waiting for. We optionally convert it to JPEG and hand it
// to the background worker, which saves it under the chosen folder/filename.
//
// Matching files to images: when Flow includes the media id in its filenames
// ("<caption>_<id8>[_2K].png", behind a Flow feature flag) we can run several
// upscales at once. Until we've seen that, or if Flow doesn't include ids, we
// run strictly one at a time so every file is attributable.
//
// "preview" quality skips the menu and saves the WebP shown in the grid.

(() => {
  if (window.__flowBulkDownloader) return;
  window.__flowBulkDownloader = true;

  // ---------- constants ----------

  const TILE_SEL = 'flow-grid-tile-container';
  const IMG_SEL = 'flow-image-tile img[data-media-id]';
  const SCROLLER_SEL = '.cdk-virtual-scrollable, cdk-virtual-scroll-viewport';
  const MENU_PANEL_SEL = '.cdk-overlay-container .mat-mdc-menu-panel';
  const DIALOG_SEL = 'mat-dialog-container, .cdk-overlay-container [role="dialog"], .cdk-overlay-container [role="alertdialog"]';
  const SNACKBAR_SEL = 'flow-snackbar';
  const THUMB_PX = 160;

  const QUALITIES = {
    '1k': { menu: '1K', suffix: '', timeout: 90_000 },
    '2k': { menu: '2K', suffix: '_2K', timeout: 150_000 },
    '4k': { menu: '4K', suffix: '_4K', timeout: 240_000 },
    '8k': { menu: '8K', suffix: '_8K', timeout: 360_000 }
  };
  const MAX_PARALLEL = 3; // only once Flow filenames are known to carry media ids
  const LATE_GRACE_MS = 10 * 60 * 1000; // keep catching files that arrive after a timeout
  const ERROR_TOAST_RE = /fail|error|couldn.t|could not|unable|not enough|insufficient|limit/i;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const root = document.documentElement;

  // ---------- state ----------

  let lastScan = null; // { project, path, items, at }
  let scanning = null; // { cancel: bool, found: number }
  let run = null; // see download()
  let idMode = 'unknown'; // 'unknown' | 'id' | 'noid' — do Flow filenames carry media ids?
  const waiters = new Map(); // mediaId -> waiter
  const late = new Map(); // mediaId -> late entry (timed out / cancelled, file may still come)

  // ---------- small helpers ----------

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

  const projectPath = () => location.pathname;

  async function waitFor(fn, timeout = 5000, interval = 80) {
    const end = Date.now() + timeout;
    for (;;) {
      let v;
      try {
        v = fn();
      } catch {
        v = null;
      }
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(interval);
    }
  }

  const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)(\..*)?$/i;

  // Makes one path component safe for chrome.downloads on Windows/macOS/Linux.
  function sanitize(s, max = 60) {
    let out = String(s || '')
      .normalize('NFC')
      .replace(/[​-‏‪-‮⁦-⁩﻿]/g, '') // zero-width & bidi controls
      .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, ' ')
      .replace(/~(?=\d)/g, '-') // "x~1" looks like an 8.3 short name; Chrome rejects it
      .replace(/\s+/g, ' ')
      .replace(/^[\s.]+/, '') // no leading dots/spaces
      .replace(/[\s.]+$/, '');
    out = [...out].slice(0, max).join(''); // don't split surrogate pairs
    out = out.replace(/[\s.]+$/, ''); // truncation can expose a trailing dot/space
    if (RESERVED.test(out)) out = `_${out}`;
    return out;
  }

  function extFor(mime, fallbackName = '') {
    if (/png/i.test(mime)) return 'png';
    if (/jpe?g/i.test(mime)) return 'jpg';
    if (/webp/i.test(mime)) return 'webp';
    if (/gif/i.test(mime)) return 'gif';
    const m = /\.([a-z0-9]{2,5})$/i.exec(fallbackName);
    return m ? m[1].toLowerCase() : 'png';
  }

  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  // Flow's own filename starts with the first five words of the caption.
  const flowNameKey = (label) =>
    (label || '').trim().split(/\s+/).filter(Boolean).slice(0, 5).join('_').toLowerCase() || 'image';

  async function toJpeg(blob, quality = 0.95) {
    if (blob.type === 'image/jpeg') return blob;
    const bmp = await createImageBitmap(blob);
    try {
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(bmp, 0, 0);
      return await c.convertToBlob({ type: 'image/jpeg', quality });
    } finally {
      bmp.close?.();
    }
  }

  function send(msg) {
    return chrome.runtime.sendMessage(msg);
  }

  // ---------- on-page status pill ----------

  let pill = null;
  function showPill(text, { cancellable = true } = {}) {
    if (!pill) {
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;left:16px;bottom:16px;z-index:2147483647;';
      const shadow = host.attachShadow({ mode: 'closed' });
      shadow.innerHTML = `
        <style>
          .p{display:flex;gap:10px;align-items:center;background:#1c1d22;color:#e8e9ee;border:1px solid #2c2e35;
             border-radius:10px;padding:8px 12px;font:13px system-ui,sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.4)}
          button{font:inherit;background:#2c2e35;color:#e8e9ee;border:0;border-radius:6px;padding:4px 10px;cursor:pointer}
          button:hover{background:#3a3d46}
        </style>
        <div class="p"><span class="t"></span><button>Cancel</button></div>`;
      shadow.querySelector('button').addEventListener('click', () => cancelAll('Cancelled'));
      pill = { host, text: shadow.querySelector('.t'), btn: shadow.querySelector('button') };
      document.body.append(host);
    }
    pill.text.textContent = text;
    pill.btn.hidden = !cancellable;
  }
  function hidePill(delay = 0) {
    const p = pill;
    pill = null;
    if (p) setTimeout(() => p.host.remove(), delay);
  }

  // ---------- scanning ----------

  function collectVisible(map, scroller) {
    const sRect = scroller.getBoundingClientRect();
    document.querySelectorAll(TILE_SEL).forEach((tile) => {
      const img = tile.querySelector(IMG_SEL);
      if (!img || !img.src || !img.dataset.mediaId) return;
      const id = img.dataset.mediaId;
      const r = tile.getBoundingClientRect();
      const prev = map.get(id);
      const entry = prev || {
        id,
        order: map.size,
        top: Math.round(r.top - sRect.top + scroller.scrollTop),
        left: Math.round(r.left)
      };
      entry.src = img.src;
      entry.label = tile.getAttribute('aria-label') || entry.label || '';
      if (!entry.thumb && img.complete && img.naturalWidth) entry.thumb = thumbFromImg(img);
      map.set(id, entry);
    });
  }

  function thumbFromImg(img) {
    try {
      const scale = THUMB_PX / Math.max(img.naturalWidth, img.naturalHeight);
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.naturalWidth * scale));
      c.height = Math.max(1, Math.round(img.naturalHeight * scale));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      return c.toDataURL('image/jpeg', 0.7);
    } catch {
      return null; // tainted or not decodable — fetched later
    }
  }

  async function thumbFromUrl(src) {
    try {
      const res = await fetch(src, { credentials: 'include' });
      if (!res.ok) return null;
      const bmp = await createImageBitmap(await res.blob());
      try {
        const scale = THUMB_PX / Math.max(bmp.width, bmp.height);
        const c = new OffscreenCanvas(Math.max(1, Math.round(bmp.width * scale)), Math.max(1, Math.round(bmp.height * scale)));
        c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
        const b = await c.convertToBlob({ type: 'image/jpeg', quality: 0.7 });
        return await new Promise((r) => {
          const fr = new FileReader();
          fr.onload = () => r(fr.result);
          fr.onerror = () => r(null);
          fr.readAsDataURL(b);
        });
      } finally {
        bmp.close?.();
      }
    } catch {
      return null;
    }
  }

  async function mapLimit(items, limit, fn) {
    let i = 0;
    await Promise.all(
      Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (i < items.length) await fn(items[i++]);
      })
    );
  }

  async function scan() {
    if (scanning) throw new Error('A scan is already running.');
    scanning = { cancel: false, found: 0 };
    const scroller = findScroller();
    const map = new Map();
    const original = scroller.scrollTop;
    const path = projectPath();
    const report = () => send({ type: 'scanProgress', found: map.size }).catch(() => {});
    try {
      collectVisible(map, scroller);
      const step = Math.max(200, Math.floor(scroller.clientHeight * 0.6));
      let y = 0;
      for (;;) {
        if (scanning.cancel) throw new Error('Scan cancelled');
        if (projectPath() !== path) throw new Error('You navigated away during the scan');
        scroller.scrollTop = y;
        await sleep(300);
        collectVisible(map, scroller);
        report();
        const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4;
        if (!atBottom) {
          y = Math.min(y + step, scroller.scrollHeight);
          continue;
        }
        // At the bottom: Flow may be loading an older page of media. Wait until
        // both the item count and the list height hold still for ~2s (up to 20s).
        const deadline = Date.now() + 20_000;
        let stable = 0;
        let grew = false;
        let lastH = scroller.scrollHeight;
        let lastN = map.size;
        while (stable < 3 && Date.now() < deadline) {
          await sleep(700);
          if (scanning.cancel) throw new Error('Scan cancelled');
          scroller.scrollTop = scroller.scrollHeight;
          collectVisible(map, scroller);
          if (scroller.scrollHeight !== lastH || map.size !== lastN) {
            grew = true;
            stable = 0;
            lastH = scroller.scrollHeight;
            lastN = map.size;
            report();
          } else stable++;
        }
        if (!grew) break;
        y = scroller.scrollTop; // more content appeared; keep walking down
      }
    } finally {
      scroller.scrollTop = original;
    }

    const items = [...map.values()].sort((a, b) => a.top - b.top || a.left - b.left || a.order - b.order);
    const missing = items.filter((it) => !it.thumb);
    await mapLimit(missing, 4, async (it) => (it.thumb = await thumbFromUrl(it.src)));
    items.forEach((it, i) => (it.index = i + 1));
    lastScan = { project: projectName(), path, items, at: Date.now() };
    scanning = null;
    return lastScan;
  }

  // ---------- Flow menu driving ----------

  const iconOf = (el) => el.querySelector('mat-icon')?.textContent.trim() || '';
  const labelOf = (el) => (el.querySelector('.label')?.textContent || el.innerText || '').trim();

  function findMoreButton(tile) {
    const buttons = [...tile.querySelectorAll('button')];
    return (
      buttons.find((b) => iconOf(b) === 'more_vert') ||
      buttons.find((b) => b.getAttribute('aria-label') === 'More options') ||
      null
    );
  }

  // Menu items of the panel that `trigger` opened (via aria-controls), so a
  // previous tile's half-closed menu is never used.
  function panelItems(trigger) {
    if (trigger.getAttribute('aria-expanded') !== 'true') return null;
    const id = trigger.getAttribute('aria-controls');
    const panel = id && document.getElementById(id);
    return panel ? [...panel.querySelectorAll('[role="menuitem"]')] : null;
  }

  const findDownloadItem = (trigger) => {
    const items = panelItems(trigger);
    return items && (items.find((b) => iconOf(b) === 'download') || items.find((b) => labelOf(b) === 'Download'));
  };

  const findQualityItem = (trigger, menuLabel) => {
    const items = panelItems(trigger);
    return items && items.find((b) => labelOf(b).toUpperCase() === menuLabel);
  };

  function closeMenus() {
    const panels = document.querySelectorAll(MENU_PANEL_SEL);
    panels.forEach((p) =>
      p.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }))
    );
    if (panels.length) {
      // Only the transparent backdrop that belongs to menus; never dialogs.
      setTimeout(() => {
        if (document.querySelector(MENU_PANEL_SEL)) {
          document.querySelectorAll('.cdk-overlay-container .cdk-overlay-transparent-backdrop').forEach((b) => b.click());
        }
      }, 250);
    }
  }

  const visibleDialogs = () => [...document.querySelectorAll(DIALOG_SEL)].filter((d) => d.getClientRects().length);

  class FatalError extends Error {}

  async function revealTile(item) {
    const sel = `${TILE_SEL} img[data-media-id="${CSS.escape(item.id)}"]`;
    let img = document.querySelector(sel);
    const scroller = findScroller();
    if (!img) {
      scroller.scrollTop = Math.max(0, item.top - 100);
      img = await waitFor(() => document.querySelector(sel), 2500);
    }
    if (!img) {
      // Positions shift when new generations appear; sweep the whole grid.
      const step = Math.max(200, Math.floor(scroller.clientHeight * 0.6));
      for (let y = 0; y <= scroller.scrollHeight && !img; y += step) {
        scroller.scrollTop = y;
        img = await waitFor(() => document.querySelector(sel), 400);
      }
    }
    if (!img) throw new Error('Image not found on the page any more (deleted or filtered out?)');
    img.scrollIntoView({ block: 'center' });
    await sleep(120); // let the virtual scroller settle so the tile isn't recycled under us
    const fresh = document.querySelector(sel);
    const tile = fresh?.closest(TILE_SEL);
    if (!tile) throw new Error('Image tile disappeared while scrolling');
    return tile;
  }

  // Opens ⋮ > Download for an item and returns the quality menu item (menus left open).
  async function openQualityMenu(item, quality) {
    for (let attempt = 1; ; attempt++) {
      try {
        closeMenus();
        await waitFor(() => !document.querySelector(MENU_PANEL_SEL), 2000);
        const tile = await revealTile(item);
        const more = findMoreButton(tile);
        if (!more) throw new Error('"More options" button not found on the tile');
        more.click();
        const dl = await waitFor(() => findDownloadItem(more), 3000);
        if (!dl) throw new Error('Flow\'s menu did not show "Download" for this image');
        if (dl.disabled || dl.getAttribute('aria-disabled') === 'true') {
          throw new FatalForItem('Flow does not allow downloading this image');
        }
        dl.click();
        const q = await waitFor(() => findQualityItem(dl, quality.menu), 3000);
        if (!q) throw new FatalForItem(`${quality.menu} is not offered for this image`);
        return q;
      } catch (e) {
        if (e instanceof FatalForItem || attempt >= 3) {
          closeMenus();
          throw e;
        }
        await sleep(400 * attempt);
      }
    }
  }
  class FatalForItem extends Error {}

  const qualityInfo = (q) => {
    const caption = (q.querySelector('.caption')?.textContent || q.innerText || '').trim();
    const m = /(\d+)\s*credit/i.exec(caption);
    return {
      disabled: !!(q.disabled || q.getAttribute('aria-disabled') === 'true'),
      credits: m ? Number(m[1]) : 0,
      caption
    };
  };

  // Reads the quality option for one image without downloading anything.
  async function probe(id, qualityKey) {
    const quality = QUALITIES[qualityKey];
    const item = lastScan?.items.find((it) => it.id === id);
    if (!quality || !item) throw new Error('Nothing to probe — scan first.');
    await ensureNotBusy();
    try {
      const q = await openQualityMenu(item, quality);
      return { ok: true, ...qualityInfo(q) };
    } finally {
      closeMenus();
    }
  }

  async function ensureNotBusy() {
    if (run) throw new Error('A download is in progress.');
    if (scanning) throw new Error('A scan is in progress.');
  }

  async function clickQuality(item, quality) {
    const q = await openQualityMenu(item, quality);
    const info = qualityInfo(q);
    if (info.disabled) {
      closeMenus();
      throw new FatalError(`${quality.menu} is disabled in Flow's menu (it may need a higher Flow plan or more credits)`);
    }
    const dialogsBefore = new Set(visibleDialogs());
    q.click();
    // Flow opens an upgrade/credits dialog instead of downloading when the plan
    // or credit balance doesn't allow it. Detect that and stop the whole run.
    const dlg = await waitFor(() => visibleDialogs().find((d) => !dialogsBefore.has(d)), 1500);
    closeMenus();
    if (dlg) {
      const text = (dlg.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 140);
      throw new FatalError(`Flow opened a dialog instead of downloading${text ? `: "${text}"` : ''}. Run stopped.`);
    }
  }

  let menuLock = Promise.resolve();
  function withMenuLock(fn) {
    const p = menuLock.then(fn, fn);
    menuLock = p.catch(() => {});
    return p;
  }

  // ---------- capture plumbing ----------

  function syncExpect() {
    const ids = [...waiters.values(), ...late.values()].map((w) => w.id8);
    if (ids.length) root.dataset.fbdExpect = [...new Set(ids)].join(',');
    else delete root.dataset.fbdExpect;
    // Accept an un-identified file only when exactly one request is pending,
    // nothing is in the late list, and Flow isn't known to include ids.
    if (idMode !== 'id' && waiters.size === 1 && late.size === 0) root.dataset.fbdAny = '1';
    else delete root.dataset.fbdAny;
  }

  function addWaiter(item, quality) {
    return new Promise((resolve, reject) => {
      const w = { id: item.id, id8: item.id.slice(0, 8).toLowerCase(), key: flowNameKey(item.label), item, resolve, reject, started: Date.now() };
      w.timer = setTimeout(() => failWaiter(w, new Error(`Timed out after ${Math.round(quality.timeout / 1000)}s waiting for Flow`)), quality.timeout);
      waiters.set(item.id, w);
      syncExpect();
    });
  }

  function failWaiter(w, err, { keepLate = true } = {}) {
    if (waiters.get(w.id) !== w) return;
    waiters.delete(w.id);
    clearTimeout(w.timer);
    // Only safe to keep listening for a late file when filenames carry ids.
    if (keepLate && idMode === 'id' && run) {
      const entry = { id8: w.id8, item: w.item, run, expires: Date.now() + LATE_GRACE_MS };
      late.set(w.id, entry);
      setTimeout(() => {
        if (late.get(w.id) === entry) {
          late.delete(w.id);
          syncExpect();
        }
      }, LATE_GRACE_MS);
    }
    syncExpect();
    w.reject(err);
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window || e.origin !== location.origin || e.data?.__fbd !== 'captured') return;
    const { blob, filename = '' } = e.data;
    if (!(blob instanceof Blob)) return;
    // Another copy of this script (e.g. an orphan left by an extension reload)
    // may own this capture; only act if this copy is waiting for something.
    if (!waiters.size && !late.size) return;
    const name = String(filename).toLowerCase();

    // 1) Exact id match against pending requests.
    for (const w of waiters.values()) {
      if (name.includes(w.id8)) {
        if (idMode === 'unknown') idMode = 'id';
        return resolveWaiter(w, blob, filename);
      }
    }
    // 2) Exact id match against requests that already timed out / were cancelled.
    for (const [id, entry] of late) {
      if (name.includes(entry.id8)) {
        late.delete(id);
        syncExpect();
        recoverLate(entry, blob, filename);
        return;
      }
    }
    // 3) No id in the name: only one request can be pending (see syncExpect).
    if (waiters.size === 1) {
      const w = [...waiters.values()][0];
      if (idMode === 'unknown') idMode = 'noid';
      if (!name.startsWith(w.key)) {
        // Doesn't look like this image's file — keep it, don't mislabel it.
        saveStray(blob, filename);
        return;
      }
      return resolveWaiter(w, blob, filename);
    }
    saveStray(blob, filename);
  });

  function resolveWaiter(w, blob, filename) {
    waiters.delete(w.id);
    clearTimeout(w.timer);
    syncExpect();
    w.resolve({ blob, filename });
  }

  // Flow reports failures as toasts. Fail the oldest pending request (with ids,
  // a wrong guess is recovered when that image's file later arrives).
  const toastObserver = new MutationObserver((muts) => {
    if (!waiters.size) return;
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        const bar = n.matches?.(SNACKBAR_SEL) ? n : n.querySelector?.(SNACKBAR_SEL);
        if (!bar) continue;
        const icon = iconOf(bar);
        const label = (bar.querySelector('.label') || bar).cloneNode(true);
        label.querySelectorAll('mat-icon, button, mat-spinner').forEach((x) => x.remove());
        const text = (label.textContent || '').replace(/\s+/g, ' ').trim();
        if (icon === 'check_circle' || !(ERROR_TOAST_RE.test(text) || icon === 'error')) continue;
        const oldest = [...waiters.values()].sort((a, b) => a.started - b.started)[0];
        if (oldest) failWaiter(oldest, new Error(`Flow: ${text || 'download failed'}`));
      }
    }
  });
  toastObserver.observe(document.body, { childList: true, subtree: true });

  async function ensureHook() {
    if (root.dataset.fbdHook === '1') return;
    // page-hook.js normally runs at document_start; tabs opened before the
    // extension was installed need it injected now.
    const resp = await send({ type: 'injectHook' }).catch((e) => ({ ok: false, error: e.message }));
    if (!resp?.ok || root.dataset.fbdHook !== '1') {
      throw new FatalError(`Could not hook Flow's downloads (${resp?.error || 'unknown error'}). Reload the Flow tab and try again.`);
    }
  }

  // ---------- saving ----------

  async function saveBlob(blob, filename, fallbackName) {
    const url = URL.createObjectURL(blob);
    try {
      let resp = await send({ type: 'download', url, filename, fallbackName });
      if (!resp?.ok && /blob|network|failed/i.test(resp?.error || '')) {
        // Fall back to a data URL if the blob: handoff is refused.
        const dataUrl = await new Promise((res, rej) => {
          const fr = new FileReader();
          fr.onload = () => res(fr.result);
          fr.onerror = () => rej(fr.error);
          fr.readAsDataURL(blob);
        });
        resp = await send({ type: 'download', url: dataUrl, filename, fallbackName });
      }
      if (!resp?.ok) throw new Error(resp?.error || 'download failed');
      return resp;
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }
  }

  function targetNames(r, item, ext) {
    const n = String(item.index).padStart(r.pad, '0');
    const parts = [n];
    if (r.opts.includeLabel && item.label) parts.push(sanitize(item.label));
    parts.push(item.id.slice(0, 8) + r.quality.suffix);
    return {
      filename: `${r.dir}/${parts.join(' - ')}.${ext}`,
      fallbackName: `${r.dir}/${n} - ${item.id.slice(0, 8)}${r.quality.suffix}.${ext}`
    };
  }

  async function finishItem(r, item, blob, flowName) {
    const out = r.opts.toJpeg ? await toJpeg(blob, 0.95) : blob;
    const { filename, fallbackName } = targetNames(r, item, extFor(out.type, flowName));
    const resp = await saveBlob(out, filename, fallbackName);
    if (resp.misnamed) {
      r.stats.errors.push(`#${item.index}: saved, but another extension renamed it to ${resp.path}`);
    } else if (resp.path) r.stats.lastPath = resp.path;
  }

  async function recoverLate(entry, blob, filename) {
    const r = entry.run;
    try {
      await finishItem(r, entry.item, blob, filename);
      r.stats.done++;
      r.stats.failed = Math.max(0, r.stats.failed - 1);
      r.stats.errors = r.stats.errors.filter((e) => !e.startsWith(`#${entry.item.index} `));
      r.stats.recovered = (r.stats.recovered || 0) + 1;
      publish(r);
    } catch {
      /* leave it counted as failed */
    }
  }

  async function saveStray(blob, filename) {
    const dir = run?.dir || sanitize(projectName(), 80) || 'Flow project';
    const base = sanitize(String(filename).replace(/\.[a-z0-9]+$/i, ''), 80) || 'image';
    try {
      await saveBlob(blob, `${dir}/unmatched - ${base}.${extFor(blob.type, filename)}`, `${dir}/unmatched.${extFor(blob.type, filename)}`);
    } catch {
      /* nothing more we can do */
    }
  }

  async function alreadySaved(r, item) {
    if (!r.opts.skipExisting) return false;
    const exts = r.opts.toJpeg ? 'jpe?g' : '(?:png|jpe?g|webp)';
    const regex = `[\\\\/]${escapeRe(r.dir)}[\\\\/][^\\\\/]*${escapeRe(item.id.slice(0, 8) + r.quality.suffix)}(?: \\(\\d+\\))?\\.${exts}$`;
    const resp = await send({ type: 'exists', regex }).catch(() => null);
    return !!resp?.exists;
  }

  // ---------- download orchestration ----------

  function publish(r) {
    const s = r.stats;
    const payload = { type: 'progress', ...s, state: r.state, errors: s.errors.slice(-50) };
    send(payload).catch(() => {});
    if (r.state === 'running') {
      showPill(`Flow Bulk Downloader: ${s.done + s.failed + s.skipped}/${s.total} — please don't click in Flow`);
    }
  }

  function cancelAll(reason) {
    if (scanning) scanning.cancel = true;
    if (!run || run.state !== 'running') return;
    run.cancel = true;
    run.abortReason = run.abortReason || reason;
    for (const w of [...waiters.values()]) failWaiter(w, new Error(reason));
  }

  async function download(opts) {
    if (run) throw new Error('Already downloading.');
    const quality = QUALITIES[opts.quality] || null;
    const ids = new Set(opts.ids || []);
    const items = (lastScan?.items || []).filter((it) => ids.has(it.id));
    const r = {
      opts: { includeLabel: true, toJpeg: true, skipExisting: true, ...opts },
      quality: quality || { menu: '', suffix: '_preview', timeout: 60_000 },
      upscale: !!quality,
      dir: sanitize(opts.folder || projectName(), 80) || 'Flow project',
      pad: Math.max(2, String(lastScan?.items.length || items.length).length),
      path: lastScan?.path || projectPath(),
      state: 'running',
      cancel: false,
      abortReason: null,
      stats: { done: 0, failed: 0, skipped: 0, total: items.length, errors: [], lastPath: '' }
    };
    run = r;
    publish(r);

    const fail = (item, e) => {
      r.stats.failed++;
      r.stats.errors.push(`#${item.index} ${item.label || item.id.slice(0, 8)}: ${e.message}`);
    };

    const saveOne = async (item) => {
      try {
        if (projectPath() !== r.path) throw new FatalError('You left the project page. Run stopped.');
        if (await alreadySaved(r, item)) {
          r.stats.skipped++;
          return;
        }
        let blob, flowName;
        if (r.upscale) {
          const captured = addWaiter(item, r.quality);
          try {
            await withMenuLock(() => {
              if (r.cancel) throw new Error(r.abortReason || 'Cancelled');
              return clickQuality(item, r.quality).catch((e) => {
                // Stop queued items before the lock hands over to the next one.
                if (e instanceof FatalError) {
                  r.cancel = true;
                  r.abortReason = r.abortReason || e.message;
                }
                throw e;
              });
            });
          } catch (e) {
            const w = waiters.get(item.id);
            if (w) failWaiter(w, e, { keepLate: false });
            captured.catch(() => {});
            throw e;
          }
          ({ blob, filename: flowName } = await captured);
        } else {
          const live = document.querySelector(`img[data-media-id="${CSS.escape(item.id)}"]`);
          const res = await fetch(live?.src || item.src, { credentials: 'include' });
          if (!res.ok) throw new Error(`HTTP ${res.status} fetching the preview`);
          blob = await res.blob();
          flowName = '';
        }
        await finishItem(r, item, blob, flowName);
        r.stats.done++;
      } catch (e) {
        // Items stopped by an earlier fatal error / cancel aren't failures of their own.
        const stoppedByRun = r.cancel && !(e instanceof FatalError) && e.message === r.abortReason;
        if (!stoppedByRun) fail(item, e);
        if (e instanceof FatalError) cancelAll(e.message);
      } finally {
        publish(r);
      }
    };

    try {
      if (r.upscale) await ensureHook();
      const inflight = new Set();
      let next = 0;
      const limit = () => (!r.upscale ? 4 : idMode === 'id' ? MAX_PARALLEL : 1);
      while (next < items.length || inflight.size) {
        while (!r.cancel && next < items.length && inflight.size < limit()) {
          const p = saveOne(items[next++]).finally(() => inflight.delete(p));
          inflight.add(p);
        }
        if (!inflight.size) break;
        await Promise.race(inflight);
      }
    } catch (e) {
      r.stats.errors.push(e.message);
      r.abortReason = r.abortReason || e.message;
      r.cancel = true;
    } finally {
      closeMenus();
      r.state = r.cancel ? 'cancelled' : 'finished';
      if (r.abortReason && !r.stats.errors.some((e) => e.endsWith(r.abortReason))) r.stats.errors.push(r.abortReason);
      run = null;
      syncExpect();
      publish(r);
      const s = r.stats;
      showPill(
        `Flow Bulk Downloader: ${r.state === 'cancelled' ? 'stopped' : 'done'} — ${s.done} saved` +
          (s.skipped ? `, ${s.skipped} skipped` : '') +
          (s.failed ? `, ${s.failed} failed` : ''),
        { cancellable: false }
      );
      hidePill(6000);
    }
  }

  // ---------- messaging ----------

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    const reply = (p) => {
      p.then((v) => sendResponse({ ok: true, ...v })).catch((e) => sendResponse({ ok: false, error: e.message }));
      return true;
    };
    switch (msg?.type) {
      case 'ping':
        sendResponse({
          ok: true,
          busy: !!run,
          scanning: !!scanning,
          stats: run ? { ...run.stats, state: run.state } : null,
          project: projectName(),
          path: projectPath()
        });
        return;
      case 'getScan':
        sendResponse({
          ok: true,
          scan: lastScan && lastScan.path === projectPath() ? lastScan : null
        });
        return;
      case 'scan':
        return reply(
          (async () => {
            await ensureNotBusy();
            const s = await scan().catch((e) => {
              scanning = null;
              throw e;
            });
            return { project: s.project, items: s.items };
          })()
        );
      case 'probe':
        return reply(probe(msg.id, msg.quality));
      case 'startDownload':
        if (run) return sendResponse({ ok: false, error: 'Already downloading.' });
        if (scanning) return sendResponse({ ok: false, error: 'Wait for the scan to finish.' });
        if (!lastScan || lastScan.path !== projectPath()) return sendResponse({ ok: false, error: 'Scan this project first.' });
        download(msg.options).catch(() => {});
        sendResponse({ ok: true });
        return;
      case 'cancel':
        cancelAll('Cancelled');
        sendResponse({ ok: true });
        return;
    }
  });
})();
