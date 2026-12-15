# Reddit JPEG Saver

A lightweight Manifest V3 Google Chrome extension that adds a **"Save image as original JPEG"** right-click context menu option to download the original full-resolution JPEG—never WebP—and automatically names Reddit images after their post title.

## Features
- **Right-click context menu (`Save image as original JPEG`)** on all images across Reddit and the wider web.
- **Original JPEG recovery (zero WebP):**
  - Unwraps `reddit.com/media?url=...` interstitials and rewrites `preview.redd.it` URLs (both `<id>.<ext>` and `<title-slug>-v0-<id>.<ext>`) to raw `i.redd.it` source candidates.
  - Sends `Accept: image/jpeg,image/png,image/*;q=0.8,*/*;q=0.5` with `cache: 'no-store'` to prevent CDN WebP negotiation and stale cached WebP responses.
  - Inspects binary **magic bytes** (`FF D8 FF`, PNG, WebP `RIFF....WEBP`, GIF, AVIF) so HTML wrappers or 404 pages are rejected.
  - Saves raw original JPEG bytes **untouched** with zero re-encoding; cleanly converts PNG/WebP/AVIF/GIF sources to `.jpg` via an MV3 offscreen `<canvas>` when the original upload itself was non-JPEG.
- **Automatic Reddit post title naming:**
  - Works across modern Shreddit (`<shreddit-post>` + Shadow DOM galleries/lightboxes), Old Reddit (`.thing`), legacy New Reddit, comment images, and `/media?url=...` pages (with same-origin `.json` title lookup via referrer permalink when needed).
  - Sanitizes illegal characters, path separators (`/` and `\`), reserved filenames, and long UTF-8 titles cleanly to single-segment `.jpg` filenames.
- **Popup status & settings:**
  - Displays last saved filename, format status (`ORIGINAL JPEG — UNTOUCHED` vs `CONVERTED -> JPEG`), file size, and options for Save As dialog behavior, optional `[r_subreddit]` filename prefix, and fallback JPEG encoding quality.

## Install in Google Chrome (Developer Mode)
1. Download and unzip `reddit-jpeg-saver-v1.0.0.zip` (or clone this repository).
2. Open Google Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the `extension/` folder inside `reddit-jpeg-saver`.

## Run Unit Tests
```bash
deno run --allow-read tests/test_core.mjs
```

## Privacy
100% local and private—no telemetry, analytics, or third-party servers. Network requests only fetch the image candidates you explicitly right-click (and optionally the Reddit post JSON for `/media?url=...` title lookup).

## License
GNU General Public License v3.0 or later (`LICENSE`).
