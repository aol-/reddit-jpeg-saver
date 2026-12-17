(() => {
  'use strict';

  const core = globalThis.RedditJpegCore;
  const FETCH_TIMEOUT_MS = 15000;
  const BLOB_TTL_MS = 10 * 60 * 1000;
  const MAX_NATIVE_BASE64_BYTES = 40 * 1024 * 1024;
  const activeBlobs = new Map();

  function trackBlobUrl(blobUrl) {
    const timer = setTimeout(() => {
      activeBlobs.delete(blobUrl);
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {
        // Ignore already-revoked URLs.
      }
    }, BLOB_TTL_MS);
    activeBlobs.set(blobUrl, timer);
  }

  function revokeTrackedBlobUrl(blobUrl) {
    if (!blobUrl) return;
    const timer = activeBlobs.get(blobUrl);
    if (timer) {
      clearTimeout(timer);
      activeBlobs.delete(blobUrl);
    }
    try {
      URL.revokeObjectURL(blobUrl);
    } catch {
      // Ignore invalid or already-revoked URLs.
    }
  }

  function uint8ToBase64(bytes) {
    if (typeof bytes.toBase64 === 'function') {
      return bytes.toBase64();
    }
    const CHUNK = 0x8000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += CHUNK) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
    }
    return btoa(parts.join(''));
  }

  async function fetchImageBytes(url, { useNoReferrer = true } = {}) {
    if (typeof url === 'string' && url.startsWith('data:image/')) {
      try {
        const res = await fetch(url);
        if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
        const bytes = new Uint8Array(await res.arrayBuffer());
        const format = core.detectImageFormat(bytes);
        if (format === 'unknown') return { ok: false, error: 'Unrecognized data URI image' };
        return { ok: true, bytes, format, finalUrl: 'data:image' };
      } catch (err) {
        return { ok: false, error: err && err.message ? err.message : 'Data URI fetch failed' };
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        credentials: 'include',
        referrerPolicy: useNoReferrer ? 'no-referrer' : 'strict-origin-when-cross-origin',
        cache: 'no-store',
        signal: controller.signal,
        headers: {
          // Request native JPEG without advertising WebP/AVIF or PNG (media.redd.it transcodes JPEGs to PNG when image/png is listed).
          Accept: 'image/jpeg,*/*;q=0.5',
        },
      });
      if (!res.ok) {
        return { ok: false, error: `HTTP ${res.status}` };
      }
      const buffer = await res.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      const format = core.detectImageFormat(bytes);
      if (format === 'unknown') {
        return { ok: false, error: 'Response was not a recognized image' };
      }
      return { ok: true, bytes, format, finalUrl: res.url || url };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : 'Fetch failed' };
    } finally {
      clearTimeout(timer);
    }
  }

  async function transcodeToJpegBlob(bytes, format, quality) {
    const clampedQuality = Math.min(1, Math.max(0.5, Number(quality) || 0.95));
    const srcBlob = new Blob([bytes], { type: core.mimeForFormat(format) });
    const bitmap = await createImageBitmap(srcBlob);
    try {
      const width = bitmap.width;
      const height = bitmap.height;
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Failed to acquire 2D canvas context');
      }
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(bitmap, 0, 0);

      const jpegBlob = await new Promise((resolve, reject) => {
        canvas.toBlob(
          (blob) => {
            if (blob) resolve(blob);
            else reject(new Error('Canvas JPEG encoding failed'));
          },
          'image/jpeg',
          clampedQuality
        );
      });

      return { blob: jpegBlob, width, height };
    } finally {
      if (typeof bitmap.close === 'function') {
        bitmap.close();
      }
    }
  }

  function hasRemainingDirectRedditJpegCandidate(candidates, startIndex) {
    for (let j = startIndex; j < candidates.length; j++) {
      try {
        const parsed = new URL(candidates[j]);
        const host = parsed.hostname.toLowerCase();
        if (
          (host === 'i.redd.it' || host === 'media.redd.it') &&
          /\.(?:jpe?g)$/i.test(parsed.pathname)
        ) {
          return true;
        }
      } catch {
        // Ignore malformed URL.
      }
    }
    return false;
  }

  function buildSuccessPayload(jpegBytes, blob, meta) {
    const blobUrl = URL.createObjectURL(blob);
    trackBlobUrl(blobUrl);
    const base64Data =
      jpegBytes.byteLength <= MAX_NATIVE_BASE64_BYTES ? uint8ToBase64(jpegBytes) : '';
    return {
      ok: true,
      blobUrl,
      base64Data,
      byteLength: jpegBytes.byteLength,
      ...meta,
    };
  }

  async function handleFetchAndPrepare(candidates, jpegQuality) {
    if (!Array.isArray(candidates) || candidates.length === 0) {
      return { ok: false, error: 'No image candidate URLs available' };
    }

    let bestNonJpeg = null;
    let lastError = 'All image candidates failed';

    for (let i = 0; i < candidates.length; i++) {
      const url = candidates[i];
      const fetched = await fetchImageBytes(url, { useNoReferrer: true });
      if (!fetched.ok) {
        lastError = fetched.error;
        continue;
      }

      if (fetched.format === 'jpeg') {
        const blob = new Blob([fetched.bytes], { type: 'image/jpeg' });
        return buildSuccessPayload(fetched.bytes, blob, {
          sourceUrl: fetched.finalUrl,
          wasTranscoded: false,
          originalFormat: 'jpeg',
        });
      }

      if (!bestNonJpeg) {
        bestNonJpeg = {
          bytes: fetched.bytes,
          format: fetched.format,
          url: fetched.finalUrl,
        };
      }

      let isDirectReddit = false;
      try {
        const host = new URL(url).hostname.toLowerCase();
        isDirectReddit = host === 'i.redd.it' || host === 'media.redd.it';
      } catch {
        isDirectReddit = false;
      }
      if (isDirectReddit && !hasRemainingDirectRedditJpegCandidate(candidates, i + 1)) {
        break;
      }
    }

    // Retry the final fallback URL with default referrer policy for hotlink-checked sites.
    if (!bestNonJpeg) {
      const fallbackUrl = candidates[candidates.length - 1];
      const retried = await fetchImageBytes(fallbackUrl, { useNoReferrer: false });
      if (retried.ok) {
        if (retried.format === 'jpeg') {
          const blob = new Blob([retried.bytes], { type: 'image/jpeg' });
          return buildSuccessPayload(retried.bytes, blob, {
            sourceUrl: retried.finalUrl,
            wasTranscoded: false,
            originalFormat: 'jpeg',
          });
        }
        bestNonJpeg = {
          bytes: retried.bytes,
          format: retried.format,
          url: retried.finalUrl,
        };
      } else {
        lastError = retried.error;
      }
    }

    if (bestNonJpeg) {
      const encoded = await transcodeToJpegBlob(
        bestNonJpeg.bytes,
        bestNonJpeg.format,
        jpegQuality
      );
      const jpegBytes = new Uint8Array(await encoded.blob.arrayBuffer());
      return buildSuccessPayload(jpegBytes, encoded.blob, {
        sourceUrl: bestNonJpeg.url,
        wasTranscoded: true,
        originalFormat: bestNonJpeg.format,
        width: encoded.width,
        height: encoded.height,
      });
    }

    return { ok: false, error: lastError };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.target !== 'offscreen') return false;

    if (msg.type === 'REVOKE_BLOB_URL') {
      revokeTrackedBlobUrl(msg.blobUrl);
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'FETCH_AND_PREPARE_JPEG') {
      handleFetchAndPrepare(msg.candidates, msg.jpegQuality)
        .then(sendResponse)
        .catch((err) => {
          sendResponse({
            ok: false,
            error: err && err.message ? err.message : 'Unexpected offscreen error',
          });
        });
      return true;
    }

    return false;
  });
})();
