// Flow Bulk Downloader — service worker.
// Receives image data from the content script and saves it via chrome.downloads,
// which is the only way an extension can choose a sub-folder inside Downloads.

const lastProgress = new Map(); // tabId -> progress payload

// Starts a download and resolves once Chrome reports it complete, so failures
// (interrupted, blocked by policy, disk errors) surface in the UI.
// Filenames we want, keyed by download URL. Other extensions that listen to
// onDeterminingFilename can otherwise rename our files (e.g. "download.jpg"),
// so we claim our own downloads here; the most recently installed extension's
// suggestion wins, and we only ever touch downloads this extension started.
const wantedNames = new Map();
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (item.byExtensionId !== chrome.runtime.id) return;
  const name = wantedNames.get(item.url) || wantedNames.get(item.finalUrl);
  if (!name) return;
  suggest({ filename: name, conflictAction: 'uniquify' });
});

function saveFile(url, filename) {
  wantedNames.set(url, filename);
  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      { url, filename, conflictAction: 'uniquify', saveAs: false },
      (id) => {
        if (chrome.runtime.lastError || id === undefined) {
          wantedNames.delete(url);
          reject(new Error(chrome.runtime.lastError?.message || 'download failed'));
          return;
        }
        const finish = (ok, error) => {
          wantedNames.delete(url);
          chrome.downloads.onChanged.removeListener(onChanged);
          clearTimeout(timer);
          if (!ok) return reject(new Error(error));
          chrome.downloads.search({ id }, ([d]) =>
            resolve({ ok: true, downloadId: id, path: d?.filename || '' })
          );
        };
        const onChanged = (d) => {
          if (d.id !== id || !d.state) return;
          if (d.state.current === 'complete') finish(true);
          else if (d.state.current === 'interrupted') finish(false, `interrupted (${d.error?.current || 'unknown'})`);
        };
        chrome.downloads.onChanged.addListener(onChanged);
        const timer = setTimeout(() => finish(false, 'download did not complete within 2 minutes'), 120_000);
        // It may already have finished before the listener was attached.
        chrome.downloads.search({ id }, ([d]) => {
          if (d?.state === 'complete') finish(true);
          else if (d?.state === 'interrupted') finish(false, `interrupted (${d.error || 'unknown'})`);
        });
      }
    );
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'download') {
    saveFile(msg.url, msg.filename).then(sendResponse, (e) =>
      sendResponse({ ok: false, error: e.message })
    );
    return true;
  }

  if (msg?.type === 'progress' && sender.tab?.id !== undefined) {
    lastProgress.set(sender.tab.id, msg);
    const text = msg.state === 'running' ? `${msg.done}/${msg.total}` : '';
    chrome.action.setBadgeBackgroundColor({ color: '#5b6cff', tabId: sender.tab.id });
    chrome.action.setBadgeText({ text, tabId: sender.tab.id });
    return;
  }

  if (msg?.type === 'injectHook' && sender.tab?.id !== undefined) {
    chrome.scripting
      .executeScript({ target: { tabId: sender.tab.id }, files: ['page-hook.js'], world: 'MAIN' })
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }

  if (msg?.type === 'getProgress') {
    sendResponse(lastProgress.get(msg.tabId) || null);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => lastProgress.delete(tabId));
