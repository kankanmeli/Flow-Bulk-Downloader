// Flow Bulk Downloader — popup UI.

const $ = (id) => document.getElementById(id);
let tabId = null;
let items = [];
const selected = new Set();

function send(msg) {
  return chrome.tabs.sendMessage(tabId, msg);
}

async function ensureContentScript() {
  try {
    return await send({ type: 'ping' });
  } catch {
    // Tab was open before the extension was installed/reloaded.
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    return await send({ type: 'ping' });
  }
}

function updateSelection() {
  $('selCount').textContent = `${selected.size} of ${items.length} selected`;
  $('selectAll').checked = selected.size === items.length && items.length > 0;
  $('selectAll').indeterminate = selected.size > 0 && selected.size < items.length;
  $('downloadBtn').disabled = selected.size === 0;
  $('downloadBtn').textContent = selected.size ? `Download ${selected.size} image${selected.size > 1 ? 's' : ''}` : 'Download';
  document.querySelectorAll('.tile').forEach((t) => {
    const on = selected.has(t.dataset.id);
    t.classList.toggle('selected', on);
    t.querySelector('input').checked = on;
  });
}

function renderGrid() {
  const grid = $('grid');
  grid.textContent = '';
  items.forEach((it, i) => {
    const tile = document.createElement('div');
    tile.className = 'tile';
    tile.dataset.id = it.id;
    tile.title = it.label || it.id;
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    const img = document.createElement('img');
    img.alt = it.label || '';
    if (it.thumb) img.src = it.thumb;
    const num = document.createElement('span');
    num.className = 'num';
    num.textContent = i + 1;
    tile.append(img, cb, num);
    tile.addEventListener('click', () => {
      selected.has(it.id) ? selected.delete(it.id) : selected.add(it.id);
      updateSelection();
    });
    grid.append(tile);
  });
}

async function scan() {
  $('scanBtn').disabled = true;
  $('status').textContent = 'Scanning… (the page will scroll)';
  try {
    const res = await send({ type: 'scan', options: { thumbs: true } });
    if (!res?.ok) throw new Error(res?.error || 'Scan failed');
    items = res.items;
    selected.clear();
    items.forEach((it) => selected.add(it.id));
    if (!$('folder').value) $('folder').value = res.project;
    $('status').textContent = items.length ? `Found ${items.length} image${items.length > 1 ? 's' : ''}` : 'No images found';
    $('toolbar').hidden = !items.length;
    $('options').disabled = !items.length;
    renderGrid();
    updateSelection();
  } catch (e) {
    $('status').textContent = `Error: ${e.message}`;
  } finally {
    $('scanBtn').disabled = false;
  }
}

function showProgress(p) {
  if (!p) return;
  $('progressWrap').hidden = false;
  $('progress').max = p.total || 1;
  $('progress').value = p.done + p.failed;
  const running = p.state === 'running';
  $('progressText').textContent = running
    ? `Downloading ${p.done + p.failed}/${p.total}…`
    : `${p.state === 'cancelled' ? 'Cancelled' : 'Done'}: ${p.done} saved${p.failed ? `, ${p.failed} failed` : ''}` +
      (p.lastPath ? ` — in ${p.lastPath.replace(/[\\/][^\\/]*$/, '')}` : '');
  $('errors').textContent = '';
  (p.errors || []).forEach((e) => {
    const li = document.createElement('li');
    li.textContent = e;
    $('errors').append(li);
  });
  $('cancelBtn').hidden = !running;
  $('downloadBtn').disabled = running || selected.size === 0;
  $('scanBtn').disabled = running;
}

async function startDownload() {
  const ids = items.filter((it) => selected.has(it.id)).map((it) => it.id);
  const options = {
    ids,
    quality: $('quality').value,
    toJpeg: $('toJpeg').checked,
    folder: $('folder').value.trim(),
    includeLabel: $('includeLabel').checked
  };
  chrome.storage.local.set({ quality: options.quality, includeLabel: options.includeLabel, toJpeg: options.toJpeg });
  const res = await send({ type: 'startDownload', options });
  if (!res?.ok) {
    $('progressWrap').hidden = false;
    $('progressText').textContent = `Error: ${res?.error || 'could not start'}`;
    return;
  }
  showProgress({ done: 0, failed: 0, total: ids.length, state: 'running' });
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === 'progress' && sender.tab?.id === tabId) showProgress(msg);
});

async function init() {
  // ?tabId=N lets the popup be opened as a normal page for testing.
  const forced = Number(new URLSearchParams(location.search).get('tabId'));
  const [tab] = forced
    ? [await chrome.tabs.get(forced)]
    : await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url || !/^https:\/\/flow\.google\.com\//.test(tab.url)) {
    $('notFlow').hidden = false;
    return;
  }
  tabId = tab.id;
  $('app').hidden = false;

  const prefs = await chrome.storage.local.get(['quality', 'includeLabel', 'toJpeg']);
  if (prefs.quality) $('quality').value = prefs.quality;
  if (typeof prefs.includeLabel === 'boolean') $('includeLabel').checked = prefs.includeLabel;
  if (typeof prefs.toJpeg === 'boolean') $('toJpeg').checked = prefs.toJpeg;

  $('scanBtn').addEventListener('click', scan);
  $('downloadBtn').addEventListener('click', startDownload);
  $('cancelBtn').addEventListener('click', () => send({ type: 'cancel' }));
  $('selectAll').addEventListener('change', (e) => {
    selected.clear();
    if (e.target.checked) items.forEach((it) => selected.add(it.id));
    updateSelection();
  });

  try {
    const ping = await ensureContentScript();
    const last = await chrome.runtime.sendMessage({ type: 'getProgress', tabId });
    if (ping?.busy) {
      $('status').textContent = 'Download in progress…';
      showProgress(last || { done: 0, failed: 0, total: 0, state: 'running' });
    } else {
      if (last && last.state !== 'running') showProgress(last);
      scan();
    }
  } catch (e) {
    $('status').textContent = `Could not reach the page: ${e.message}. Try reloading the tab.`;
  }
}

init();
