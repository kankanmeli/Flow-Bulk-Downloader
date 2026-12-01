# Flow Bulk Downloader

A Chrome extension (Manifest V3) that bulk-downloads the images in a [Google Flow](https://flow.google.com) project at **1K original** size or **2K / 4K / 8K upscaled**. By default it converts them to **JPG at 95% quality**.

## Features

- **Full-project scan.** Flow only renders the tiles near the viewport and loads older media in pages, so the extension scrolls the whole grid and waits until the list stops growing.
- **Thumbnail picker.** Select all, or click tiles to include or exclude them. Scan results are cached, so reopening the popup doesn't scan again. Use **Rescan** to refresh.
- **Qualities:**
  - **1K · Original size**: Flow's original PNG.
  - **2K / 4K / 8K · Upscaled**: upscaled on Flow's servers. What's offered depends on your Flow plan.
  - **Quick · grid preview**: the WebP shown in the grid. Fastest, and doesn't use Flow's download menu.
- **Credit check.** Before an upscale run, the extension reads Flow's menu. If the quality costs credits, it shows the total and asks before starting. If Flow has the quality disabled, it tells you and doesn't start.
- **Optional conversion** to JPG at 95% quality, on by default.
- **Skips images already saved.** Re-running a project only downloads what's missing, so already-saved images don't spend upscale credits again.
- **Organized saving.** Files go to `Downloads/<folder>/NN - <caption> - <media-id>[_2K].jpg`. The default folder name is the project name, made safe for Windows, macOS and Linux.
- **Progress** appears on the toolbar badge and in a small on-page pill with a **Cancel** button. Downloads continue if you close the popup.
- **Update check.** The extension compares its version with this repository and shows a banner when a newer version is available.

## Install (unpacked)

1. Download this repository (**Code → Download ZIP**, then extract it) or `git clone` it.
2. Open `chrome://extensions` (or the same page in BrowserOS or any Chromium browser) and turn on **Developer mode**.
3. Click **Load unpacked** and select the `extension/` folder.

### Updating

When the popup says an update is available:

1. Replace the folder with the new version, or run `git pull` if you cloned it.
2. Click **Reload** on the extension's card in `chrome://extensions`.
3. Reload any open Flow tabs.

## Use

1. Open a project on `flow.google.com`. Clear Flow's search and filters if you want everything.
2. Click the extension icon.
3. Choose the images, folder and quality, then click **Download**.
4. While a run is going, avoid clicking around in Flow, because the extension is using its menus.

## How it works

| File | Role |
| --- | --- |
| `extension/content.js` | Scans the grid. For each image it opens Flow's **⋮ → Download → 1K/2K/4K/8K** menu, exactly as you would by hand, finding menu items by their icons (`more_vert`, `download`) and labels. It matches each file Flow produces to its image, converts it, and sends it for saving. It also watches Flow's error toasts and dialogs so failures stop quickly instead of timing out. |
| `extension/page-hook.js` | Runs in the page's main world. All of Flow's downloads go through one helper that calls `.click()` on an `<a download href="blob:…">`. The hook diverts that click to the extension only when it's an image the extension is waiting for. Your own downloads and Flow's ZIP exports go through untouched. |
| `extension/background.js` | Saves files with `chrome.downloads` and waits for each one to finish. It retries with a safe filename if Chrome rejects one. If another extension renames a download, it removes that copy and tries again. It also skips images that are already saved and checks GitHub for updates. |
| `extension/popup.*` | The user interface. |

### Matching files to images

When Flow includes the media id in its filenames (`caption_<id8>_2K.png`, which Flow controls with a server-side flag), up to 3 upscales run in parallel. Otherwise the extension downloads one image at a time, so every file is matched to the right image. An upscale that finishes after its timeout, or after you cancel, is still saved when it arrives ("recovered late").

> **Note:** Other extensions that rename downloads (via `chrome.downloads.onDeterminingFilename`) can interfere with filenames. The extension detects this and retries. If a file still ends up with the wrong name, the error list shows where it was saved.

## Development

- `tools/make-icons.ps1` regenerates the icons in `extension/icons/`.
- After editing, click **Reload** on the extension's card in `chrome://extensions`, then reload the Flow tab.
- Opening `popup.html?tabId=<id>` as a normal tab points the popup at a specific tab, which helps with debugging.
- Bump `version` in `extension/manifest.json` for every release, because the update check compares it with the copy on GitHub.
