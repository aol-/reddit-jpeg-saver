# Reddit JPEG Saver

A lightweight Manifest V3 Google Chrome extension that adds a single top-level **"Save original JPEG / video"** right-click context menu option (plus 1-click toolbar popup buttons) for Reddit, Artsy, and the web—recovering full master-resolution JPEGs (never WebP) directly into `~/Pictures` and short videos (with audio preserved) directly into `~/Videos`.

## Features
- **Hardened Gallery, Short-Video/GIFV & Atomic Collision-Safe Naming (`v1.4.0`):**
  - Handles Reddit `/gallery/<postId>` URLs, optional deterministic gallery slide numbering (`(2 of 5)`), legacy extensionless `v.redd.it/DASH_2_4_M` tracks, CMAF audio probes (`CMAF_AUDIO_128.mp4`), HTML-entity-encoded `packaged-media-json` / `&amp;` video URLs, and `www.imgur.com` + `_d` mobile `.gifv` rewrites inside `<source>` tags.
  - Atomic collision-safe file naming (`os.link` + `O_CREAT|O_EXCL` fallback on EXDEV/EPERM filesystems, UTF-8 byte-safe truncation, Windows reserved-name guard, and high-concurrency numbered suffix resolution).
- **Short Video Downloads to `~/Videos` (`v1.3.0`):**
  - Right-click any short video (including players covered by transparent control overlays or unplayed posters) → **Save original JPEG / video**, or click **Save Video (.mp4)** in the toolbar popup.
  - **Reddit (`reddit.com` & `v.redd.it`):** Extracts pre-muxed high-res MP4s from Shreddit `<shreddit-player>` / `<shreddit-player-2>` `packaged-media-json`, rewrites `preview.redd.it/*.gif?format=mp4`, and losslessly muxes separate `v.redd.it` `DASHPlaylist.mpd` video + audio tracks via `ffmpeg -c copy` so audio is never lost.
  - **Short-Video Platforms & HTML5 `<video>`:** Supports HTML5 `<video>` / `<source>`, Imgur `.gifv` → `.mp4`, HLS `.m3u8` / DASH `.mpd` streams, plus `yt-dlp` extraction for YouTube Shorts, Instagram Reels, TikTok, Redgifs, Streamable, and Vimeo embeds (such as Artsy video artworks).
  - Names clips cleanly after the Reddit post or page title (`Artist - Title`, `[r_sub] Post Title.mp4`, etc.) and writes verified MP4/WebM files atomically into `~/Videos` (`XDG_VIDEOS_DIR`).
- **Works on Protected, Overlay & Deep-Zoom `<canvas>` Gallery Sites (`v1.2.1`):**
  - Registers a single top-level context menu item with `contexts: ['all']` so it stays 1-click (no nested submenu) and appears even inside Chromium `<canvas>` right-click menus (such as Artsy OpenSeadragon DeepZoom and IIIF museum viewers).
  - Unlocks native right-click on sites that call `e.preventDefault()` on artwork `<img>` elements (such as Artsy's `preventRightClick`), while preserving custom right-click menus on workspace apps (Google Docs/Drive, Figma, Canva, Notion, etc.).
  - Geometric hit-testing and `performance.getEntriesByType('resource')` inspection recover images beneath transparent overlays, `pointer-events: none` images, stacked placeholders, CSS `background-image` containers, `<picture>`/`srcset` sources, Artsy `dztiles`, and IIIF tile viewers.
  - Proactively injects into already-open tabs on extension install/reload so open tabs work immediately without refreshing.
- **Master-Resolution Original JPEG Recovery (Zero WebP):**
  - **Artsy (`artsy.net`):** Unwraps `d7hftxdivxxvm.cloudfront.net` resizing proxy URLs to raw `d32dm0rphc51dk.cloudfront.net/<id>/normalized.jpg` master JPEGs (with `larger.jpg` and `large.jpg` fallbacks) and names saved files `Artist - Title (Year).jpg`.
  - **Reddit (`reddit.com`):** Supports `media.redd.it/v1/` (`?v=M` master resolution), `preview.redd.it` -> `i.redd.it` (including `-v0-` slugs), and `/media?url=...` unwrapping.
  - **General Web CDNs:** Unwraps Next.js `/_next/image?url=...` and Cloudflare `/cdn-cgi/image/...` proxies, parses high-res `srcset` (including URLs containing commas), and sends `Accept: image/jpeg,*/*;q=0.5` with `cache: 'no-store'`.
  - Inspects binary **magic bytes** (`FF D8 FF`, PNG, WebP `RIFF....WEBP`, GIF, AVIF), saving original JPEGs **bit-for-bit untouched** and converting genuinely non-JPEG uploads to `.jpg` via an MV3 offscreen `<canvas>`.
- **Direct `~/Pictures` & `~/Videos` Saving + Filename Protection:**
  - Lightweight Chrome Native Messaging helper (`com.yuup.reddit_jpeg_saver`) atomically writes verified JPEG files straight into `~/Pictures` and verified MP4/WebM clips straight into `~/Videos` with instant bottom-right confirmation toasts.
  - Registers its own `chrome.downloads.onDeterminingFilename` guard so sibling extensions cannot override filenames with raw Blob UUIDs in Chrome Downloads fallback mode.

## Install in Google Chrome (Developer Mode)
1. Download and unzip `reddit-jpeg-saver-v1.4.0.zip` (or clone this repository):
   ```bash
   curl -LO https://github.com/aol-/reddit-jpeg-saver/releases/latest/download/reddit-jpeg-saver-v1.4.0.zip
   unzip reddit-jpeg-saver-v1.4.0.zip && cd reddit-jpeg-saver
   ```
2. Open Google Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** (top-right toggle), click **Load unpacked**, and select the `extension/` folder.
4. *(Recommended for direct `~/Pictures` & `~/Videos` saving on Linux/macOS)* Run the native host installer once:
   ```bash
   ./install-native-host.sh
   ```
   It computes your unpacked extension ID automatically and registers `com.yuup.reddit_jpeg_saver` for Chrome, Chromium, and Brave. Optional system tools `ffmpeg` (for lossless `v.redd.it` DASH/HLS audio+video muxing) and `yt-dlp` (for Shorts/Reels/TikTok/Vimeo fallback) are automatically used when installed.

## Run Unit Tests
```bash
deno run --allow-read tests/test_core.mjs
python3 -m unittest discover -s tests -v
```

## Privacy
100% local and private—no telemetry, analytics, or external servers. Network fetches only retrieve media candidates you explicitly right-click or save via the popup (and optionally the Reddit post JSON for title lookup). The local native host strictly validates JPEG (`FF D8 FF`) and MP4/WebM container magic bytes before writing to `~/Pictures` or `~/Videos`.

## License
GNU General Public License v3.0 or later (`LICENSE`).
