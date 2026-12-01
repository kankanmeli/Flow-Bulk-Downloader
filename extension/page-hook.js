// Flow Bulk Downloader — runs in the page's MAIN world.
// Flow saves downloads (1K original / 2K / 4K upscales) by creating a blob URL
// and clicking a hidden <a download>. While the extension is capturing
// (<html data-fbd-capture="1">), that click is swallowed and the blob is handed
// to the extension's content script instead, so it can be saved under the
// chosen folder and filename.

(() => {
  if (window.__fbdHookInstalled) return;
  window.__fbdHookInstalled = true;
  document.documentElement.dataset.fbdHook = '1';

  const blobs = new Map(); // blob: URL -> Blob
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  const origClick = HTMLAnchorElement.prototype.click;

  URL.createObjectURL = function (obj) {
    const url = origCreate.apply(this, arguments);
    if (obj instanceof Blob) {
      blobs.set(url, obj);
      // Avoid holding big blobs forever if nobody claims them.
      setTimeout(() => blobs.delete(url), 5 * 60 * 1000);
    }
    return url;
  };

  URL.revokeObjectURL = function (url) {
    // Keep our copy; Flow may revoke right after click().
    return origRevoke.apply(this, arguments);
  };

  HTMLAnchorElement.prototype.click = function () {
    const capturing = document.documentElement.dataset.fbdCapture === '1';
    if (capturing && this.hasAttribute('download') && this.href.startsWith('blob:')) {
      const blob = blobs.get(this.href);
      if (blob) {
        blobs.delete(this.href);
        window.postMessage({ __fbd: 'captured', filename: this.download || '', blob }, location.origin);
        return;
      }
    }
    return origClick.apply(this, arguments);
  };
})();
