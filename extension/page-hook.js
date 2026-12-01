// Flow Bulk Downloader — runs in the page's MAIN world.
//
// Every Flow download goes through one helper: it makes a blob: URL, sets it on
// a detached <a download="…">, calls .click(), then revokes the URL ~100 ms
// later. We wrap createObjectURL (to keep a reference to image blobs) and
// HTMLAnchorElement.prototype.click (to divert matching downloads to the
// extension instead of the browser).
//
// What gets diverted is decided by attributes the content script sets on <html>:
//   data-fbd-expect  comma-separated 8-char media-id prefixes we are waiting for
//   data-fbd-any     "1" when exactly one download is pending and Flow's
//                    filenames don't carry media ids, so any image counts
// Anything else (the user's own downloads, ZIP exports, non-images) passes
// through to the browser untouched.

(() => {
  if (window.__fbdHookInstalled) return;
  window.__fbdHookInstalled = true;
  document.documentElement.dataset.fbdHook = '1';

  const KEEP_MS = 2 * 60 * 1000;
  const blobs = new Map(); // blob: URL -> Blob (images only)
  const origCreate = URL.createObjectURL;
  const origClick = HTMLAnchorElement.prototype.click;

  URL.createObjectURL = function (obj) {
    const url = origCreate.apply(this, arguments);
    try {
      if (obj instanceof Blob && /^image\//i.test(obj.type)) {
        blobs.set(url, obj);
        setTimeout(() => blobs.delete(url), KEEP_MS);
      }
    } catch {
      /* never break the page */
    }
    return url;
  };

  function wanted(filename) {
    const root = document.documentElement;
    const expect = (root.dataset.fbdExpect || '').split(',').filter(Boolean);
    if (!expect.length) return false;
    const name = filename.toLowerCase();
    if (expect.some((id8) => name.includes(id8.toLowerCase()))) return true;
    return root.dataset.fbdAny === '1';
  }

  HTMLAnchorElement.prototype.click = function () {
    try {
      const href = this.href || '';
      if (href.startsWith('blob:') && this.hasAttribute('download')) {
        const blob = blobs.get(href);
        const filename = this.download || '';
        if (blob && wanted(filename)) {
          blobs.delete(href);
          window.postMessage({ __fbd: 'captured', filename, blob }, location.origin);
          return;
        }
      }
    } catch {
      /* fall through to the real click */
    }
    return origClick.apply(this, arguments);
  };
})();
