# Reddit JPEG Saver

A lightweight Manifest V3 Google Chrome extension that adds a **"Save image as original JPEG"** right-click context menu option to download the original full-resolution JPEG—never WebP—automatically named after the Reddit post title and saved directly into `~/Pictures`.

## Features
- **Direct `~/Pictures` Saving (`v1.1.0`):** Lightweight Chrome Native Messaging helper (`com.yuup.reddit_jpeg_saver`) atomically writes verified JPEG files straight into your XDG Pictures folder (`~/Pictures/<Reddit Post Title>.jpg`) without altering Chrome's global Downloads folder or colliding with other download extensions. Includes instant bottom-right on-page confirmation toasts and seamless fallback to Chrome Downloads.
- **Defeats Extension Filename Overrides (`onDeterminingFilename`):** Registers its own `chrome.downloads.onDeterminingFilename` guard so sibling extensions (e.g., Imageye) cannot cause Chromium to revert saved filenames to raw Blob UUIDs when using Chrome Downloads fallback mode.
- **Full-Resolution Original JPEG Recovery (Zero WebP):**
  - Supports Reddit's `media.redd.it/v1/` CDN (`?v=M` master unscaled resolution) alongside `preview.redd.it` -> `i.redd.it` (including `-v0-` slugs) and `/media?url=...` unwrapping.
  - Sends `Accept: image/jpeg,*/*;q=0.5` with `cache: 'no-store'` so `media.redd.it` and CDNs deliver native `image/jpeg` bytes directly instead of WebP or PNG transcodes.
  - Inspects binary **magic bytes** (`FF D8 FF`, PNG, WebP `RIFF....WEBP`, GIF, AVIF), saving original JPEGs **bit-for-bit untouched** and converting genuinely non-JPEG uploads to `.jpg` via an MV3 offscreen `<canvas>`.
- **Automatic Reddit Post Title Naming:**
  - Resolves post titles across Shreddit `<shreddit-post>` cards, Shadow DOM galleries/lightboxes, Old Reddit `.thing`, legacy New Reddit, comment images, and `/media?url=...` pages (with same-origin `.json` referrer fallback).
  - Sanitizes illegal characters, path separators (`/` and `\`), Windows reserved names, and multi-byte UTF-8 lengths cleanly into single-segment `.jpg` filenames.

## Install in Google Chrome (Developer Mode)
1. Download and unzip `reddit-jpeg-saver-v1.1.0.zip` (or clone this repository):
   ```bash
   curl -LO https://github.com/aol-/reddit-jpeg-saver/releases/latest/download/reddit-jpeg-saver-v1.1.0.zip
   unzip reddit-jpeg-saver-v1.1.0.zip && cd reddit-jpeg-saver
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
