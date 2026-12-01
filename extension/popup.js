// Flow Bulk Downloader — popup UI.

const $ = (id) => document.getElementById(id);
let tabId = null;
let items = [];
const selected = new Set();

const send = (msg) => chrome.tabs.sendMessage(tabId, msg);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

async function ensureContentScript() {
  try {
    return await send({ type: 'ping' });
  } catch {
    // Tab was open before the extension was installed/reloaded.
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    return await send({ type: 'ping' });
  }
}

// ---------- selection grid ----------

function updateSelection() {
  $('selCount').textContent = `${selected.size} of ${items.length} selected`;
  $('selectAll').checked = selected.size === items.length && items.length > 0;
  $('selectAll').indeterminate = selected.size > 0 && selected.size < items.length;
  const busy = !$('cancelBtn').hidden;
  $('downloadBtn').disabled = busy || selected.size === 0;
  $('downloadBtn').textContent = selected.size ? `Download ${plural(selected.size, 'image')}` : 'Download';
  document.querySelectorAll('.tile').forEach((t) => {
    const on = selected.has(t.dataset.id);
    t.classList.toggle('selected', on);
    t.querySelector('input').checked = on;
  });
}

function renderGrid() {
  const grid = $('grid');
  grid.textContent = '';
  items.forEach((it) => {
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
    num.textContent = it.index;
    tile.append(img, cb, num);
    tile.addEventListener('click', () => {
      selected.has(it.id) ? selected.delete(it.id) : selected.add(it.id);
      updateSelection();
    });
    grid.append(tile);
  });
}

function showScan(scan, note = '') {
  items = scan.items || [];
  selected.clear();
  items.forEach((it) => selected.add(it.id));
  if (!$('folder').value) $('folder').value = scan.project || '';
  $('status').textContent = (items.length ? `Found ${plural(items.length, 'image')}` : 'No images found') + note;
  $('toolbar').hidden = !items.length;
  $('options').disabled = !items.length;
  renderGrid();
  updateSelection();
}

// ---------- scanning ----------

async function scan() {
  $('scanBtn').disabled = true;
  $('cancelScanBtn').hidden = false;
  $('downloadBtn').disabled = true;
  $('status').textContent = 'Scanning… (the page will scroll)';
  try {
    const res = await send({ type: 'scan' });
    if (!res?.ok) throw new Error(res?.error || 'Scan failed');
    showScan(res);
  } catch (e) {
    $('status').textContent = `Scan: ${e.message}`;
  } finally {
    $('scanBtn').disabled = false;
    $('cancelScanBtn').hidden = true;
    updateSelection();
  }
}

// ---------- progress ----------

function showProgress(p) {
  if (!p) return;
  const running = p.state === 'running';
  const handled = p.done + p.failed + (p.skipped || 0);
  $('progressWrap').hidden = false;
  $('progress').max = p.total || 1;
  $('progress').value = handled;
  const parts = [`${p.done} saved`];
  if (p.skipped) parts.push(`${p.skipped} already saved`);
  if (p.failed) parts.push(`${p.failed} failed`);
  if (p.recovered) parts.push(`${p.recovered} recovered late`);
  const notRun = (p.total || 0) - handled;
  if (!running && notRun > 0) parts.push(`${notRun} not downloaded`);
  const where = p.lastPath ? ` — in ${p.lastPath.replace(/[\\/][^\\/]*$/, '')}` : '';
  $('progressText').textContent = running
    ? `Downloading ${handled}/${p.total}… (${parts.join(', ')})`
    : `${p.state === 'cancelled' ? 'Stopped' : 'Done'}: ${parts.join(', ')}${where}`;
  $('errors').textContent = '';
  (p.errors || []).forEach((e) => {
    const li = document.createElement('li');
    li.textContent = e;
    $('errors').append(li);
  });
  $('cancelBtn').hidden = !running;
  $('scanBtn').disabled = running;
  updateSelection();
}

// ---------- download ----------

function options() {
  return {
    ids: items.filter((it) => selected.has(it.id)).map((it) => it.id),
    quality: $('quality').value,
    toJpeg: $('toJpeg').checked,
    folder: $('folder').value.trim(),
    includeLabel: $('includeLabel').checked,
    skipExisting: $('skipExisting').checked
  };
}

function askConfirm(text) {
  return new Promise((resolve) => {
    $('confirmText').textContent = text;
    $('confirmBox').hidden = false;
    $('downloadBtn').disabled = true;
    const done = (v) => {
      $('confirmBox').hidden = true;
      $('confirmYes').onclick = $('confirmNo').onclick = null;
      updateSelection();
      resolve(v);
    };
    $('confirmYes').onclick = () => done(true);
    $('confirmNo').onclick = () => done(false);
  });
}

async function startDownload() {
  const opts = options();
  if (!opts.ids.length) return;
  chrome.storage.local.set({
    quality: opts.quality,
    includeLabel: opts.includeLabel,
    toJpeg: opts.toJpeg,
    skipExisting: opts.skipExisting
  });
  const setMsg = (t) => {
    $('progressWrap').hidden = false;
    $('progressText').textContent = t;
    $('errors').textContent = '';
  };

  // For Flow-side downloads, check the option on the first image first: is it
  // enabled, and does it cost credits?
  if (opts.quality !== 'preview') {
    $('downloadBtn').disabled = true;
    setMsg('Checking Flow\'s download options…');
    const probe = await send({ type: 'probe', id: opts.ids[0], quality: opts.quality }).catch((e) => ({ ok: false, error: e.message }));
    if (!probe?.ok) {
      setMsg(`Error: ${probe?.error || 'could not read Flow\'s menu'}`);
      updateSelection();
      return;
    }
    if (probe.disabled) {
      setMsg(`${opts.quality.toUpperCase()} is disabled in Flow for your account (it may need a higher plan or more credits).`);
      updateSelection();
      return;
    }
    $('progressWrap').hidden = true;
    if (probe.credits > 0) {
      const total = probe.credits * opts.ids.length;
      const ok = await askConfirm(
        `Flow charges ${plural(probe.credits, 'credit')} per ${opts.quality.toUpperCase()} upscale ` +
          `("${probe.caption}"). Up to ${plural(total, 'credit')} for ${plural(opts.ids.length, 'image')}` +
          (opts.skipExisting ? ' (images already saved are skipped and cost nothing).' : '.')
      );
      if (!ok) return;
    }
  }

  const res = await send({ type: 'startDownload', options: opts }).catch((e) => ({ ok: false, error: e.message }));
  if (!res?.ok) {
    setMsg(`Error: ${res?.error || 'could not start'}`);
    if (/scan/i.test(res?.error || '')) scan();
    return;
  }
  showProgress({ done: 0, failed: 0, skipped: 0, total: opts.ids.length, state: 'running' });
}

// ---------- wiring ----------

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (sender.tab?.id !== tabId) return;
  if (msg?.type === 'progress') showProgress(msg);
  if (msg?.type === 'scanProgress') $('status').textContent = `Scanning… ${plural(msg.found, 'image')} found`;
});

async function showUpdate() {
  const u = await chrome.runtime.sendMessage({ type: 'checkUpdate' }).catch(() => null);
  if (!u?.available) return;
  $('updateText').textContent = `Update available: v${u.latest} (you have v${u.current}).`;
  $('updateZip').href = u.zip;
  $('updateRepo').href = u.url;
  $('updateBox').hidden = false;
}

async function init() {
  showUpdate();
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

  const prefs = await chrome.storage.local.get(['quality', 'includeLabel', 'toJpeg', 'skipExisting']);
  if (prefs.quality && [...$('quality').options].some((o) => o.value === prefs.quality)) $('quality').value = prefs.quality;
  for (const k of ['includeLabel', 'toJpeg', 'skipExisting']) {
    if (typeof prefs[k] === 'boolean') $(k).checked = prefs[k];
  }

  $('scanBtn').addEventListener('click', scan);
  $('cancelScanBtn').addEventListener('click', () => send({ type: 'cancel' }));
  $('downloadBtn').addEventListener('click', startDownload);
  $('cancelBtn').addEventListener('click', () => send({ type: 'cancel' }));
  $('selectAll').addEventListener('change', (e) => {
    selected.clear();
    if (e.target.checked) items.forEach((it) => selected.add(it.id));
    updateSelection();
  });

  try {
    const ping = await ensureContentScript();
    const cached = await send({ type: 'getScan' });
    if (cached?.scan) {
      const mins = Math.round((Date.now() - cached.scan.at) / 60000);
      showScan(cached.scan, mins >= 1 ? ` · scanned ${mins} min ago` : '');
    }
    if (ping?.busy) {
      $('status').textContent = 'Download in progress…';
      showProgress(ping.stats);
    } else if (ping?.scanning) {
      $('status').textContent = 'Scanning…';
      $('cancelScanBtn').hidden = false;
    } else {
      const last = await chrome.runtime.sendMessage({ type: 'getProgress', tabId });
      if (last && last.state !== 'running') showProgress(last);
      if (!cached?.scan) scan();
    }
  } catch (e) {
    $('status').textContent = `Could not reach the page: ${e.message}. Try reloading the Flow tab.`;
  }
}

init();
