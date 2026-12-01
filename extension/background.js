// Flow Bulk Downloader — service worker.
// Saves files via chrome.downloads (the only way an extension can choose a
// sub-folder inside Downloads), waits for each to finish, keeps per-tab
// progress, and injects the page hook into tabs that predate the extension.

// ---------- filenames ----------

// Other extensions listening to onDeterminingFilename can rename our files
// (e.g. to "download.jpg"). We claim our own downloads here; Chrome gives the
// most recently installed extension's suggestion priority, and we only ever
// touch downloads this extension started.
const wantedNames = new Map(); // url -> filename
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (item.byExtensionId !== chrome.runtime.id) return;
  const name = wantedNames.get(item.url) || wantedNames.get(item.finalUrl);
  if (!name) return;
  suggest({ filename: name, conflictAction: 'uniquify' });
});

const INVALID_NAME = /invalid filename/i;

// Starts a download and resolves once Chrome reports it complete.
function saveOnce(url, filename) {
  wantedNames.set(url, filename);
  return new Promise((resolve, reject) => {
    chrome.downloads.download({ url, filename, conflictAction: 'uniquify', saveAs: false }, (id) => {
      if (chrome.runtime.lastError || id === undefined) {
        wantedNames.delete(url);
        reject(new Error(chrome.runtime.lastError?.message || 'download failed'));
        return;
      }
      let settled = false;
      const finish = (ok, error) => {
        if (settled) return;
        settled = true;
        wantedNames.delete(url);
        chrome.downloads.onChanged.removeListener(onChanged);
        clearTimeout(timer);
        if (!ok) return reject(new Error(error));
        chrome.downloads.search({ id }, (res) => resolve({ ok: true, downloadId: id, path: res?.[0]?.filename || '' }));
      };
      const onChanged = (d) => {
        if (d.id !== id || !d.state) return;
        if (d.state.current === 'complete') finish(true);
        else if (d.state.current === 'interrupted') finish(false, `interrupted (${d.error?.current || 'unknown'})`);
      };
      chrome.downloads.onChanged.addListener(onChanged);
      const timer = setTimeout(() => {
        chrome.downloads.cancel(id, () => void chrome.runtime.lastError);
        finish(false, 'saving did not complete within 3 minutes');
      }, 180_000);
      // It may already have finished before the listener was attached.
      chrome.downloads.search({ id }, (res) => {
        const d = res?.[0];
        if (d?.state === 'complete') finish(true);
        else if (d?.state === 'interrupted') finish(false, `interrupted (${d.error || 'unknown'})`);
      });
    });
  });
}

// Does the saved path end with the relative name we asked for (allowing
// Chrome's " (1)" de-duplication suffix)?
function landedAt(path, wanted) {
  const norm = (s) => s.replace(/\\/g, '/').toLowerCase();
  const p = norm(path);
  const w = norm(wanted);
  const dot = w.lastIndexOf('.');
  const stem = dot > w.lastIndexOf('/') ? w.slice(0, dot) : w;
  const ext = dot > w.lastIndexOf('/') ? w.slice(dot) : '';
  return p.endsWith('/' + w) || new RegExp(`/${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(\\d+\\)${ext.replace('.', '\\.')}$`).test(p);
}

const removeFile = (id) =>
  new Promise((r) => chrome.downloads.removeFile(id, () => chrome.downloads.erase({ id }, () => r(!chrome.runtime.lastError))));

async function saveFile(url, filename, fallbackName) {
  const candidates = [filename, fallbackName, fallbackName && `Flow Bulk Downloader/${fallbackName.split('/').pop()}`].filter(Boolean);
  let lastErr;
  for (const name of [...new Set(candidates)]) {
    try {
      // Another extension's onDeterminingFilename listener can override our
      // name. Check where the file landed; if wrong, remove our misnamed copy
      // and try once more, then accept wherever it went.
      let res = await saveOnce(url, name);
      if (res.path && !landedAt(res.path, name)) {
        await removeFile(res.downloadId);
        res = await saveOnce(url, name);
        if (res.path && !landedAt(res.path, name)) res.misnamed = true;
      }
      return res;
    } catch (e) {
      lastErr = e;
      if (!INVALID_NAME.test(e.message)) break; // only retry naming problems
    }
  }
  throw lastErr;
}

// ---------- progress (survives service-worker restarts) ----------

const progressKey = (tabId) => `progress:${tabId}`;

async function setProgress(tabId, msg) {
  await chrome.storage.session.set({ [progressKey(tabId)]: msg }).catch(() => {});
  const running = msg.state === 'running';
  const text = running ? `${msg.done + msg.failed + (msg.skipped || 0)}/${msg.total}` : msg.failed ? '!' : '';
  chrome.action.setBadgeBackgroundColor({ color: msg.failed && !running ? '#d93025' : '#5b6cff', tabId }).catch(() => {});
  chrome.action.setBadgeText({ text, tabId }).catch(() => {});
}

// ---------- messaging ----------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender.tab?.id;

  switch (msg?.type) {
    case 'download':
      saveFile(msg.url, msg.filename, msg.fallbackName).then(sendResponse, (e) =>
        sendResponse({ ok: false, error: e.message })
      );
      return true;

    case 'exists':
      try {
        // Filter in JS: combining exists/limit in the query proved unreliable.
        chrome.downloads.search({ filenameRegex: msg.regex, state: 'complete' }, (res) =>
          sendResponse({ exists: !chrome.runtime.lastError && !!res?.some((d) => d.exists !== false) })
        );
      } catch {
        sendResponse({ exists: false });
      }
      return true;

    case 'progress':
      if (tabId !== undefined) setProgress(tabId, msg);
      return;

    case 'injectHook':
      if (tabId === undefined) return sendResponse({ ok: false, error: 'no tab' });
      chrome.scripting
        .executeScript({ target: { tabId }, files: ['page-hook.js'], world: 'MAIN', injectImmediately: true })
        .then(() => sendResponse({ ok: true }))
        .catch((e) => sendResponse({ ok: false, error: e.message }));
      return true;

    case 'getProgress':
      chrome.storage.session.get(progressKey(msg.tabId)).then(
        (v) => sendResponse(v[progressKey(msg.tabId)] || null),
        () => sendResponse(null)
      );
      return true;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => chrome.storage.session.remove(progressKey(tabId)).catch(() => {}));

// ---------- update check (GitHub) ----------
// Unpacked extensions can't update themselves, so we compare our version with
// the manifest on GitHub and tell the user when a newer one is available.

const REPO = 'kankanmeli/Flow-Bulk-Downloader';
const BRANCH = 'main';
const REMOTE_MANIFEST = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/extension/manifest.json`;
const CHECK_EVERY_MIN = 12 * 60;

function newer(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

async function checkForUpdate({ force = false } = {}) {
  const { update } = await chrome.storage.local.get('update');
  if (!force && update?.checkedAt && Date.now() - update.checkedAt < 30 * 60 * 1000) return update;
  const current = chrome.runtime.getManifest().version;
  let result;
  try {
    const res = await fetch(`${REMOTE_MANIFEST}?t=${Date.now()}`, { cache: 'no-store', credentials: 'omit' });
    if (!res.ok) throw new Error(res.status === 404 ? 'repository not reachable (is it private?)' : `HTTP ${res.status}`);
    const latest = (await res.json()).version;
    result = {
      checkedAt: Date.now(),
      current,
      latest,
      available: newer(latest, current),
      url: `https://github.com/${REPO}`,
      zip: `https://github.com/${REPO}/archive/refs/heads/${BRANCH}.zip`
    };
  } catch (e) {
    result = { checkedAt: Date.now(), current, error: e.message, available: false };
  }
  await chrome.storage.local.set({ update: result });
  chrome.action.setBadgeText({ text: result.available ? 'NEW' : '' }).catch(() => {});
  if (result.available) chrome.action.setBadgeBackgroundColor({ color: '#1e8e3e' }).catch(() => {});
  return result;
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('update-check', { periodInMinutes: CHECK_EVERY_MIN, delayInMinutes: 1 });
  checkForUpdate({ force: true });
});
chrome.runtime.onStartup.addListener(() => checkForUpdate());
chrome.alarms.onAlarm.addListener((a) => a.name === 'update-check' && checkForUpdate({ force: true }));

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'checkUpdate') return;
  checkForUpdate({ force: !!msg.force }).then(sendResponse, () => sendResponse(null));
  return true;
});
