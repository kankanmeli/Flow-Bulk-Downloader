# Flow Bulk Downloader

A Chrome extension (Manifest V3) that bulk-downloads every image in a [Google Flow](https://flow.google.com) project, at **1K original**, **2K upscaled** or **4K upscaled** quality. By default it converts them to **JPG at 95% quality**.

## Features

- Scans the whole project, including tiles outside the viewport. Flow's grid is virtual-scrolled, so the extension scrolls it for you.
- Shows a thumbnail picker: select all, or click tiles to include or exclude them.
- Quality options:
  - **1K · Original size**: Flow's original PNG
  - **2K · Upscaled** / **4K · Upscaled**: Flow upscales on its servers. 4K may depend on your Flow plan.
  - **Quick · grid preview**: the WebP shown in the grid. Fastest, and doesn't use Flow's download menu.
- Optional conversion to JPG (95%), on by default.
- Saves into a sub-folder of your Downloads folder, named after the project by default. Files are named `NN - <caption> - <media-id>[_2K].jpg`.
- Shows progress on the toolbar badge. Downloads keep going if you close the popup.

## Install (unpacked)

1. Open `chrome://extensions` (or the same page in BrowserOS or any other Chromium browser).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select the `extension/` folder.

## Use

1. Open a project on `flow.google.com`.
2. Click the extension icon. It scans the project automatically.
3. Choose the images, folder, quality and JPG option, then click **Download**.

## How it works

| File | Role |
| --- | --- |
| `extension/content.js` | Scans the grid (`img[data-media-id]` inside `flow-grid-tile-container`). For each image it opens Flow's **More options → Download → 1K/2K/4K** menu, exactly as you would by hand. |
| `extension/page-hook.js` | Runs in the page's main world. Flow saves files by clicking a hidden `<a download href="blob:…">`. While a bulk download is running, this script intercepts that click and passes the Blob to the content script. |
| `extension/background.js` | Saves files with `chrome.downloads`, so they get the chosen folder and filename, and waits for each one to finish. |
| `extension/popup.*` | The user interface. |

Because the extension uses Flow's own download flow, upscaling and Flow's anti-abuse checks work exactly as they do when you click manually. Up to three upscales run at once.

> **Note:** If another installed extension renames downloads (via `onDeterminingFilename`), this extension claims the names of its own downloads. Chrome gives priority to the most recently installed extension.

## Development

- `tools/make-icons.ps1` regenerates the icons in `extension/icons/`.
- After you edit the code, click **Reload** on the extension card in `chrome://extensions`, then reload the Flow tab.
- Opening `popup.html?tabId=<id>` as a normal tab points the popup at a specific tab, which helps with debugging.
