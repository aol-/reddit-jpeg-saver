# Reddit JPEG Saver

A lightweight Manifest V3 Google Chrome extension that adds a **"Save image as original JPEG"** right-click context menu option for Reddit, Artsy, and protected gallery/overlay image sites—recovering full master-resolution JPEGs (never WebP) and saving them cleanly into `~/Pictures`.

## Features
- **Works on Protected, Overlay & Deep-Zoom `<canvas>` Gallery Sites (`v1.2.1`):**
  - Registers `contexts: ['all']` so **Save image as original JPEG** appears even inside Chromium `<canvas>` right-click menus (such as Artsy OpenSeadragon DeepZoom and IIIF museum viewers), plus a 1-click **Save Page Artwork / Image as JPEG** button in the toolbar popup.
  - Unlocks native right-click on sites that call `e.preventDefault()` on artwork `<img>` elements (such as Artsy's `preventRightClick`), while preserving custom right-click menus on workspace apps (Google Docs/Drive, Figma, Canva, Notion, etc.).
  - Geometric hit-testing and `performance.getEntriesByType('resource')` inspection recover images beneath transparent overlays, `pointer-events: none` images, stacked placeholders, CSS `background-image` containers, `<picture>`/`srcset` sources, Artsy `dztiles`, and IIIF tile viewers.
  - Proactively injects into already-open tabs on extension install/reload so open artwork tabs work immediately without refreshing.
- **Master-Resolution Original JPEG Recovery (Zero WebP):**
  - **Artsy (`artsy.net`):** Unwraps `d7hftxdivxxvm.cloudfront.net` resizing proxy URLs to raw `d32dm0rphc51dk.cloudfront.net/<id>/normalized.jpg` master JPEGs (with `larger.jpg` and `large.jpg` fallbacks) and names saved files `Artist - Title (Year).jpg`.
  - **Reddit (`reddit.com`):** Supports `media.redd.it/v1/` (`?v=M` master resolution), `preview.redd.it` -> `i.redd.it` (including `-v0-` slugs), and `/media?url=...` unwrapping.
  - **General Web CDNs:** Unwraps Next.js `/_next/image?url=...` and Cloudflare `/cdn-cgi/image/...` proxies, parses high-res `srcset` (including URLs containing commas), and sends `Accept: image/jpeg,*/*;q=0.5` with `cache: 'no-store'`.
  - Inspects binary **magic bytes** (`FF D8 FF`, PNG, WebP `RIFF....WEBP`, GIF, AVIF), saving original JPEGs **bit-for-bit untouched** and converting genuinely non-JPEG uploads to `.jpg` via an MV3 offscreen `<canvas>`.
- **Direct `~/Pictures` Saving & Filename Protection:**
  - Lightweight Chrome Native Messaging helper (`com.yuup.reddit_jpeg_saver`) atomically writes verified JPEG files straight into `~/Pictures` with instant bottom-right confirmation toasts.
  - Registers its own `chrome.downloads.onDeterminingFilename` guard so sibling extensions (e.g., Imageye) cannot override filenames with raw Blob UUIDs in Chrome Downloads fallback mode.

## Install in Google Chrome (Developer Mode)
1. Download and unzip `reddit-jpeg-saver-v1.2.1.zip` (or clone this repository):
   ```bash
   curl -LO https://github.com/aol-/reddit-jpeg-saver/releases/latest/download/reddit-jpeg-saver-v1.2.1.zip
   unzip reddit-jpeg-saver-v1.2.1.zip && cd reddit-jpeg-saver
   ```
2. Open Google Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** (top-right toggle), click **Load unpacked**, and select the `extension/` folder.
4. *(Recommended for direct `~/Pictures` saving on Linux/macOS)* Run the native host installer once:
   ```bash
   ./install-native-host.sh
   ```
   It computes your unpacked extension ID automatically and registers `com.yuup.reddit_jpeg_saver` for Chrome, Chromium, and Brave.

## Run Unit Tests
```bash
deno run --allow-read tests/test_core.mjs
```

## Privacy
100% local and private—no telemetry, analytics, or external servers. Network fetches only retrieve image candidates you explicitly right-click (and optionally the Reddit post JSON for `/media?url=...` title lookup). The local native host strictly validates JPEG magic bytes (`FF D8 FF`) before writing to `~/Pictures`.

## License
GNU General Public License v3.0 or later (`LICENSE`).
