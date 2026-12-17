(function initRedditJpegCore(globalScope) {
  'use strict';

  const GENERIC_TITLES = new Set([
    'reddit',
    'reddit - dive into anything',
    'reddit - the heart of the internet',
    'reddit: the front page of the internet',
    'post image',
    'posted image',
    'image',
    'gallery image',
    'preview',
    'media',
    'photo',
    'reddit post',
  ]);

  const IMAGE_EXT_RE = /\.(?:jpe?g|png|webp|gif|avif|bmp)$/i;
  const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
  const textEncoder = new TextEncoder();

  /**
   * Check whether a hostname belongs to Reddit or Reddit media hosts.
   * @param {string} hostname
   * @returns {boolean}
   */
  function isRedditHost(hostname) {
    if (!hostname) return false;
    const host = String(hostname).toLowerCase();
    return (
      host === 'reddit.com' ||
      host.endsWith('.reddit.com') ||
      host === 'redd.it' ||
      host.endsWith('.redd.it')
    );
  }

  /**
   * Unwrap Reddit's `/media?url=...` interstitial wrapper URLs.
   * @param {string} rawUrl
   * @param {number} maxDepth
   * @returns {string}
   */
  function unwrapRedditMediaUrl(rawUrl, maxDepth = 2) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    let current = rawUrl.trim();
    for (let depth = 0; depth < maxDepth; depth++) {
      let parsed;
      try {
        parsed = new URL(current);
      } catch {
        break;
      }
      const host = parsed.hostname.toLowerCase();
      const isRedditWeb = host === 'reddit.com' || host.endsWith('.reddit.com');
      const isMediaPath = parsed.pathname === '/media' || parsed.pathname === '/media/';
      if (!isRedditWeb || !isMediaPath) break;

      const inner = parsed.searchParams.get('url');
      if (!inner) break;
      try {
        const innerUrl = new URL(inner);
        if (innerUrl.protocol !== 'http:' && innerUrl.protocol !== 'https:') break;
        current = innerUrl.toString();
      } catch {
        break;
      }
    }
    return current;
  }

  /**
   * Parse Reddit media metadata from an image URL (unwrapping `/media?url=` first).
   * @param {string} rawUrl
   */
  function extractRedditMediaInfo(rawUrl) {
    const empty = {
      cleanUrl: '',
      host: '',
      pathname: '',
      basename: '',
      stem: '',
      ext: '',
      mediaId: '',
      titleSlug: '',
      hasV0: false,
      isPreview: false,
      isIReddit: false,
      isMediaReddit: false,
      isExternalPreview: false,
    };
    if (!rawUrl || typeof rawUrl !== 'string') return empty;

    const cleanUrl = unwrapRedditMediaUrl(rawUrl);
    let parsed;
    try {
      parsed = new URL(cleanUrl);
    } catch {
      return empty;
    }

    const host = parsed.hostname.toLowerCase();
    const isPreview = host === 'preview.redd.it';
    const isIReddit = host === 'i.redd.it';
    const isMediaReddit = host === 'media.redd.it';
    const isExternalPreview = host === 'external-preview.redd.it';

    const segments = parsed.pathname.split('/').filter(Boolean);
    const basename = segments.length > 0 ? segments[segments.length - 1] : '';
    const extMatch = basename.match(/^(.+)\.([a-zA-Z0-9]{2,5})$/);
    const stem = extMatch ? extMatch[1] : basename;
    const ext = extMatch ? extMatch[2].toLowerCase() : '';

    let titleSlug = '';
    let mediaId = '';
    let hasV0 = false;

    if (isPreview || isIReddit) {
      const vMatch = stem.match(/^(.+)-v(\d+)-([a-zA-Z0-9]+)$/);
      if (vMatch) {
        hasV0 = true;
        titleSlug = vMatch[1];
        mediaId = vMatch[3];
      } else {
        mediaId = stem;
      }
    } else if (isMediaReddit) {
      const mediaMatch = stem.match(/^(.+)_([a-zA-Z0-9]{16,32})$/);
      if (mediaMatch) {
        titleSlug = mediaMatch[1];
        mediaId = mediaMatch[2];
      } else {
        mediaId = stem;
      }
    }

    return {
      cleanUrl,
      host,
      pathname: parsed.pathname,
      basename,
      stem,
      ext,
      mediaId,
      titleSlug,
      hasV0,
      isPreview,
      isIReddit,
      isMediaReddit,
      isExternalPreview,
    };
  }

  /**
   * Parse an HTML srcset attribute (preserving commas inside proxy URLs)
   * and return the highest-resolution candidate URL.
   * @param {string} srcset
   * @param {string} baseUrl
   * @returns {string}
   */
  function pickBestSrcsetUrl(srcset, baseUrl = '') {
    if (!srcset || typeof srcset !== 'string') return '';
    const input = srcset.trim();
    if (!input) return '';

    const entries = [];
    let i = 0;
    const len = input.length;

    while (i < len) {
      while (i < len && /[\s,]/.test(input[i])) i++;
      if (i >= len) break;

      const urlStart = i;
      while (i < len && !/\s/.test(input[i])) i++;
      let rawUrl = input.slice(urlStart, i);

      let score = 1000;
      if (rawUrl.endsWith(',')) {
        rawUrl = rawUrl.replace(/,+$/, '');
      } else {
        while (i < len && /\s/.test(input[i])) i++;
        const descStart = i;
        while (i < len && input[i] !== ',') i++;
        const desc = input.slice(descStart, i).trim();
        if (i < len && input[i] === ',') i++;
        const m = desc.match(/^(\d+(?:\.\d+)?)([wx])$/i);
        if (m) {
          const val = parseFloat(m[1]);
          if (Number.isFinite(val) && val > 0) {
            score = m[2].toLowerCase() === 'w' ? val : val * 1000;
          }
        }
      }

      if (!rawUrl) continue;
      let resolved = rawUrl;
      if (baseUrl) {
        try {
          resolved = new URL(rawUrl, baseUrl).toString();
        } catch {
          resolved = rawUrl;
        }
      }
      entries.push({ url: resolved, score });
    }

    if (entries.length === 0) return '';
    entries.sort((a, b) => b.score - a.score);
    return entries[0].url;
  }

  /**
   * Extract Artsy CloudFront master image metadata from direct or Gemini-proxied URLs.
   * @param {string} rawUrl
   */
  function extractArtsyImageInfo(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    let parsed;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      return null;
    }

    let target = parsed;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'd32dm0rphc51dk.cloudfront.net') {
      const candidateParam = parsed.searchParams.get('src') || parsed.searchParams.get('url');
      if (
        candidateParam &&
        (host.endsWith('.cloudfront.net') || host === 'artsy.net' || host.endsWith('.artsy.net'))
      ) {
        try {
          const inner = new URL(candidateParam);
          if (inner.hostname.toLowerCase() === 'd32dm0rphc51dk.cloudfront.net') {
            target = inner;
          } else {
            return null;
          }
        } catch {
          return null;
        }
      } else {
        return null;
      }
    }

    const dzMatch = target.pathname.match(/^\/([^/]+)\/dztiles(?:\/|$)/i);
    if (dzMatch) {
      return {
        isArtsy: true,
        imageId: dzMatch[1],
        version: 'dztiles',
        ext: 'jpg',
        innerUrl: '',
      };
    }

    const m = target.pathname.match(/^\/([^/]+)\/([^/]+)\.(jpe?g|png|webp)$/i);
    if (!m) return null;

    return {
      isArtsy: true,
      imageId: m[1],
      version: m[2],
      ext: m[3].toLowerCase(),
      innerUrl: target.toString(),
    };
  }

  /**
   * Extract full-resolution IIIF Image API master URLs from IIIF tiles or info.json URLs.
   * @param {string} rawUrl
   * @returns {string[]}
   */
  function extractIiifMasterUrls(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return [];
    const trimmed = rawUrl.trim().split('?')[0].split('#')[0];
    const m = trimmed.match(
      /^(https?:\/\/.+\/[^/]+)\/(?:info\.json|(?:full|square|pct:[^/]+|\d+,\d+,\d+,\d+)\/(?:max|full|\^?!?\d*,\d*|pct:[^/]+)\/!?\d+(?:\.\d+)?\/(?:default|color|gray|bitonal)\.(?:jpe?g|png|webp))$/i
    );
    if (!m) return [];
    const base = m[1];
    return [`${base}/full/max/0/default.jpg`, `${base}/full/full/0/default.jpg`];
  }

  /**
   * Unwrap common CDN resizing proxies (Next.js `/_next/image` and Cloudflare `/cdn-cgi/image/`).
   * @param {string} rawUrl
   * @param {string} pageUrl
   * @returns {string}
   */
  function unwrapImageProxyUrl(rawUrl, pageUrl = '') {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    let parsed;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      return '';
    }

    if (parsed.pathname === '/_next/image') {
      const inner = parsed.searchParams.get('url');
      if (inner) {
        try {
          const resolved = new URL(inner, pageUrl || parsed.origin);
          if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
            return resolved.toString();
          }
        } catch {
          return '';
        }
      }
    }

    const cfMatch = parsed.pathname.match(/^\/cdn-cgi\/image\/[^/]+\/(.+)$/);
    if (cfMatch) {
      const tail = cfMatch[1];
      if (/^https?:\/\//i.test(tail)) {
        try {
          return new URL(tail).toString();
        } catch {
          return '';
        }
      }
      try {
        return new URL('/' + tail.replace(/^\/+/, ''), parsed.origin).toString();
      } catch {
        return '';
      }
    }

    return '';
  }

  /**
   * Clean Artsy page/meta title strings into concise `Artist - Title (Year)` text.
   * @param {string} rawTitle
   * @returns {string}
   */
  function cleanArtsyTitle(rawTitle) {
    if (!rawTitle || typeof rawTitle !== 'string') return '';
    let t = decodeHtmlEntities(rawTitle).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
    t = t.replace(/\s*\|\s*Available for Sale\s*\|\s*Artsy\s*$/i, '');
    t = t.replace(/\s*\|\s*Artsy\s*$/i, '');
    t = t.replace(/\s*[-–—]\s*Artsy\s*$/i, '');
    t = t.replace(/\s*\|\s*/g, ' - ').trim();
    return t;
  }

  /**
   * Build ordered candidate URLs to recover the original non-WebP image.
   * @param {{ srcUrl: string, pageUrl?: string, domOriginalUrl?: string, bestSrcsetUrl?: string }} opts
   * @returns {string[]}
   */
  function buildCandidateUrls({ srcUrl = '', pageUrl = '', domOriginalUrl = '', bestSrcsetUrl = '' }) {
    const candidates = [];
    const seen = new Set();

    function pushCandidate(url) {
      if (!url || typeof url !== 'string') return;
      const trimmed = url.trim();
      if (!trimmed || seen.has(trimmed)) return;
      if (trimmed.startsWith('data:image/')) {
        seen.add(trimmed);
        candidates.push(trimmed);
        return;
      }
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
      } catch {
        return;
      }
      seen.add(trimmed);
      candidates.push(trimmed);
    }

    function pushIReddItVariants(id, ext) {
      if (!id) return;
      const extLower = (ext || 'jpg').toLowerCase();
      if (extLower === 'jpg' || extLower === 'jpeg') {
        pushCandidate(`https://i.redd.it/${id}.${extLower}`);
        pushCandidate(`https://i.redd.it/${id}.${extLower === 'jpg' ? 'jpeg' : 'jpg'}`);
      } else if (extLower === 'webp') {
        pushCandidate(`https://i.redd.it/${id}.jpg`);
        pushCandidate(`https://i.redd.it/${id}.jpeg`);
        pushCandidate(`https://i.redd.it/${id}.png`);
        pushCandidate(`https://i.redd.it/${id}.webp`);
      } else {
        pushCandidate(`https://i.redd.it/${id}.${extLower}`);
      }
    }

    const artsyInfo =
      extractArtsyImageInfo(srcUrl) ||
      extractArtsyImageInfo(bestSrcsetUrl) ||
      extractArtsyImageInfo(domOriginalUrl);

    if (artsyInfo && artsyInfo.isArtsy) {
      pushCandidate(`https://d32dm0rphc51dk.cloudfront.net/${artsyInfo.imageId}/normalized.jpg`);
      pushCandidate(`https://d32dm0rphc51dk.cloudfront.net/${artsyInfo.imageId}/larger.jpg`);
      pushCandidate(`https://d32dm0rphc51dk.cloudfront.net/${artsyInfo.imageId}/large.jpg`);
      pushCandidate(artsyInfo.innerUrl);
      pushCandidate(bestSrcsetUrl);
      pushCandidate(domOriginalUrl);
      pushCandidate(srcUrl);
      return candidates;
    }

    const iiifMasters =
      extractIiifMasterUrls(domOriginalUrl).length > 0
        ? extractIiifMasterUrls(domOriginalUrl)
        : extractIiifMasterUrls(srcUrl);
    if (iiifMasters.length > 0) {
      for (const masterUrl of iiifMasters) {
        pushCandidate(masterUrl);
      }
      pushCandidate(bestSrcsetUrl);
      pushCandidate(srcUrl);
      return candidates;
    }

    const srcInfo = extractRedditMediaInfo(srcUrl);
    const domInfo = domOriginalUrl ? extractRedditMediaInfo(domOriginalUrl) : null;

    if (domInfo && domInfo.isIReddit && !srcInfo.isExternalPreview) {
      const sameMediaId =
        !srcInfo.mediaId ||
        !domInfo.mediaId ||
        srcInfo.mediaId.toLowerCase() === domInfo.mediaId.toLowerCase();
      if (sameMediaId) {
        pushCandidate(`https://i.redd.it/${domInfo.basename}`);
        pushCandidate(domInfo.cleanUrl);
      }
    }

    const unwrappedPage = unwrapRedditMediaUrl(pageUrl);
    if (unwrappedPage && unwrappedPage !== pageUrl.trim()) {
      const pageInfo = extractRedditMediaInfo(unwrappedPage);
      const sameMediaId =
        !srcInfo.mediaId ||
        !pageInfo.mediaId ||
        srcInfo.mediaId.toLowerCase() === pageInfo.mediaId.toLowerCase();
      if (sameMediaId) {
        if (pageInfo.isIReddit && pageInfo.basename) {
          pushCandidate(`https://i.redd.it/${pageInfo.basename}`);
        }
        pushCandidate(unwrappedPage);
      }
    }

    if (srcInfo.isPreview) {
      if (srcInfo.hasV0) {
        pushIReddItVariants(srcInfo.mediaId, srcInfo.ext);
        if (srcInfo.basename) {
          pushCandidate(`https://i.redd.it/${srcInfo.basename}`);
        }
        if (/^[a-zA-Z0-9]{8,20}$/.test(srcInfo.titleSlug)) {
          pushIReddItVariants(srcInfo.titleSlug, srcInfo.ext);
        }
      } else if (srcInfo.mediaId) {
        pushIReddItVariants(srcInfo.mediaId, srcInfo.ext);
      }
      // Keep the signed preview URL intact as fallback because preview.redd.it rejects stripped ?s= signatures.
      pushCandidate(srcInfo.cleanUrl || srcUrl);
    } else if (srcInfo.isMediaReddit) {
      const pathStr = srcInfo.pathname || '';
      if (/\.webp$/i.test(pathStr)) {
        pushCandidate(`https://media.redd.it${pathStr.replace(/\.webp$/i, '.jpg')}?v=M`);
      }
      if (pathStr) {
        pushCandidate(`https://media.redd.it${pathStr}?v=M`);
      }
      if (srcInfo.mediaId) {
        pushCandidate(`https://media.redd.it/v1/${srcInfo.mediaId}.jpg?v=M`);
      }
      pushCandidate(srcInfo.cleanUrl || srcUrl);
    } else if (srcInfo.isIReddit) {
      if (srcInfo.basename) {
        pushCandidate(`https://i.redd.it/${srcInfo.basename}`);
      }
      pushCandidate(srcInfo.cleanUrl || srcUrl);
    } else if (srcInfo.isExternalPreview) {
      pushCandidate(srcUrl);
    } else {
      const unwrappedBest = unwrapImageProxyUrl(bestSrcsetUrl, pageUrl);
      const unwrappedSrc = unwrapImageProxyUrl(srcInfo.cleanUrl || srcUrl, pageUrl);
      if (unwrappedBest) pushCandidate(unwrappedBest);
      if (unwrappedSrc) pushCandidate(unwrappedSrc);
      if (domOriginalUrl) pushCandidate(domOriginalUrl);

      const primaryForUpgrade = bestSrcsetUrl || srcInfo.cleanUrl || srcUrl;
      let parsedSrc = null;
      try {
        parsedSrc = new URL(primaryForUpgrade);
      } catch {
        parsedSrc = null;
      }

      if (parsedSrc) {
        const host = parsedSrc.hostname.toLowerCase();
        if (host === 'pbs.twimg.com') {
          const orig = new URL(parsedSrc.toString());
          orig.searchParams.set('format', 'jpg');
          orig.searchParams.set('name', 'orig');
          pushCandidate(orig.toString());
        } else if (host === 'i.imgur.com' && /\.webp$/i.test(parsedSrc.pathname)) {
          const jpgUrl = new URL(parsedSrc.toString());
          jpgUrl.pathname = parsedSrc.pathname.replace(/\.webp$/i, '.jpg');
          pushCandidate(jpgUrl.toString());
        }
      }

      if (bestSrcsetUrl) pushCandidate(bestSrcsetUrl);
      if (srcInfo.cleanUrl) pushCandidate(srcInfo.cleanUrl);
      pushCandidate(srcUrl);
    }

    return candidates;
  }

  /**
   * Sniff image format using binary magic bytes rather than HTTP Content-Type headers.
   * @param {Uint8Array|ArrayBuffer} input
   * @returns {'jpeg'|'png'|'webp'|'gif'|'bmp'|'avif'|'unknown'}
   */
  function detectImageFormat(input) {
    if (!input) return 'unknown';
    const b = input instanceof Uint8Array ? input : new Uint8Array(input);
    const len = b.byteLength;
    if (len < 3) return 'unknown';

    // JPEG: FF D8 FF
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
      return 'jpeg';
    }

    // BMP: 42 4D
    if (b[0] === 0x42 && b[1] === 0x4d) {
      return 'bmp';
    }

    // GIF87a / GIF89a
    if (
      len >= 6 &&
      b[0] === 0x47 &&
      b[1] === 0x49 &&
      b[2] === 0x46 &&
      b[3] === 0x38 &&
      (b[4] === 0x37 || b[4] === 0x39) &&
      b[5] === 0x61
    ) {
      return 'gif';
    }

    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      len >= 8 &&
      b[0] === 0x89 &&
      b[1] === 0x50 &&
      b[2] === 0x4e &&
      b[3] === 0x47 &&
      b[4] === 0x0d &&
      b[5] === 0x0a &&
      b[6] === 0x1a &&
      b[7] === 0x0a
    ) {
      return 'png';
    }

    // WebP: RIFF....WEBP
    if (
      len >= 12 &&
      b[0] === 0x52 &&
      b[1] === 0x49 &&
      b[2] === 0x46 &&
      b[3] === 0x46 &&
      b[8] === 0x57 &&
      b[9] === 0x45 &&
      b[10] === 0x42 &&
      b[11] === 0x50
    ) {
      return 'webp';
    }

    // AVIF: ....ftypavif / ....ftypavis
    if (
      len >= 12 &&
      b[4] === 0x66 &&
      b[5] === 0x74 &&
      b[6] === 0x79 &&
      b[7] === 0x70 &&
      b[8] === 0x61 &&
      b[9] === 0x76 &&
      b[10] === 0x69 &&
      (b[11] === 0x66 || b[11] === 0x73)
    ) {
      return 'avif';
    }

    return 'unknown';
  }

  /**
   * Map detected format name to MIME type.
   * @param {string} fmt
   * @returns {string}
   */
  function mimeForFormat(fmt) {
    switch (fmt) {
      case 'jpeg':
        return 'image/jpeg';
      case 'png':
        return 'image/png';
      case 'webp':
        return 'image/webp';
      case 'gif':
        return 'image/gif';
      case 'bmp':
        return 'image/bmp';
      case 'avif':
        return 'image/avif';
      default:
        return 'application/octet-stream';
    }
  }

  /**
   * Parse subreddit, post ID, slug, and canonical permalink path from a Reddit URL.
   * @param {string} rawUrl
   */
  function parseRedditPermalink(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return null;
    }
    if (!isRedditHost(parsed.hostname)) return null;

    const subMatch = parsed.pathname.match(
      /^\/r\/([^/]+)\/comments\/([a-zA-Z0-9]+)(?:\/([^/]+))?/
    );
    if (subMatch) {
      const subreddit = subMatch[1];
      const postId = subMatch[2];
      const slug = subMatch[3] || '';
      const permalink = `/r/${subreddit}/comments/${postId}${slug ? `/${slug}` : ''}/`;
      return { subreddit, postId, slug, permalink };
    }

    const userMatch = parsed.pathname.match(
      /^\/(?:u|user)\/([^/]+)\/comments\/([a-zA-Z0-9]+)(?:\/([^/]+))?/
    );
    if (userMatch) {
      const username = userMatch[1];
      const postId = userMatch[2];
      const slug = userMatch[3] || '';
      const permalink = `/user/${username}/comments/${postId}${slug ? `/${slug}` : ''}/`;
      return { subreddit: `u_${username}`, postId, slug, permalink };
    }

    return null;
  }

  /**
   * Convert a URL slug into readable text.
   * @param {string} slug
   * @returns {string}
   */
  function humanizeSlug(slug) {
    if (!slug || typeof slug !== 'string') return '';
    let decoded = slug;
    try {
      decoded = decodeURIComponent(slug);
    } catch {
      decoded = slug;
    }
    return decoded.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function decodeHtmlEntities(text) {
    return text
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&#x27;|&apos;/gi, "'")
      .replace(/&nbsp;/gi, ' ')
      .replace(/&#(\d+);/g, (_, dec) => {
        const code = Number(dec);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : _;
      })
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
        const code = parseInt(hex, 16);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : _;
      });
  }

  /**
   * Clean extracted Reddit title text and discard generic non-titles.
   * @param {string} rawTitle
   * @param {'post'|'img-alt'|'document-title'|'slug'} source
   * @returns {string}
   */
  function cleanRedditTitle(rawTitle, source = 'post') {
    if (!rawTitle || typeof rawTitle !== 'string') return '';
    let title = decodeHtmlEntities(rawTitle).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();

    if (source === 'img-alt') {
      title = title.replace(/^r\/[A-Za-z0-9_]+\s*[-–—:]\s*/i, '').trim();
    } else if (source === 'document-title') {
      title = title.replace(/\s*[-–—|:]\s*Reddit\s*$/i, '').trim();
      title = title.replace(/\s*:\s*(?:r\/)?[A-Za-z0-9_]{2,25}\s*$/i, '').trim();
    }

    if (!title) return '';
    const lower = title.toLowerCase();
    if (GENERIC_TITLES.has(lower)) return '';
    if (/^image\s*\d+$/i.test(title)) return '';
    if (/^r\/[A-Za-z0-9_]+$/i.test(title)) return '';
    if (
      (source === 'img-alt' || source === 'document-title') &&
      /^(?:https?:\/\/)?(?:i|preview|external-preview|media)\.redd\.it\b/i.test(title)
    ) {
      return '';
    }
    return title;
  }

  /**
   * Truncate string to at most `maxBytes` UTF-8 bytes without splitting code points.
   * @param {string} str
   * @param {number} maxBytes
   * @returns {string}
   */
  function truncateUtf8Bytes(str, maxBytes) {
    if (textEncoder.encode(str).length <= maxBytes) return str;
    let out = '';
    let used = 0;
    for (const ch of Array.from(str)) {
      const chBytes = textEncoder.encode(ch).length;
      if (used + chBytes > maxBytes) break;
      out += ch;
      used += chBytes;
    }
    return out;
  }

  /**
   * Produce a safe cross-platform single-segment filename ending with `.jpg`.
   * Never preserves `/` or `\` so Chrome never treats parts of a title as subdirectories.
   * @param {string} rawName
   * @param {{ extension?: string, maxBytes?: number, fallback?: string }} opts
   * @returns {string}
   */
  function sanitizeFilename(
    rawName,
    { extension = '.jpg', maxBytes = 200, fallback = 'reddit-image' } = {}
  ) {
    const ext = extension.startsWith('.') ? extension : `.${extension}`;
    let name = typeof rawName === 'string' ? rawName : '';
    if (typeof name.normalize === 'function') {
      name = name.normalize('NFC');
    }

    name = name
      .replace(/[\x00-\x1f\x7f]/g, ' ')
      .replace(/:/g, ' - ')
      .replace(/[/\\|]/g, ' - ')
      .replace(/[*?<>]/g, '')
      .replace(/"/g, "'")
      .replace(/\s+/g, ' ')
      .replace(/\s+(?:-\s+){2,}/g, ' - ')
      .replace(/^[.\-\s]+/, '')
      .replace(/[.\-\s]+$/, '');

    while (IMAGE_EXT_RE.test(name)) {
      name = name.replace(IMAGE_EXT_RE, '').replace(/[.\-\s]+$/, '');
    }

    if (!name) {
      name = fallback;
    }

    if (WINDOWS_RESERVED_RE.test(name)) {
      name = `${name}_`;
    }

    name = truncateUtf8Bytes(name, maxBytes).replace(/[.\-\s]+$/, '');
    if (!name) {
      name = fallback;
    }

    if (WINDOWS_RESERVED_RE.test(name)) {
      name = `${name}_`;
    }

    return `${name}${ext}`;
  }

  const GENERIC_URL_STEMS = new Set([
    'image',
    'img',
    'photo',
    'picture',
    'download',
    'media',
    'file',
    'normalized',
    'larger',
    'large',
    'medium',
    'small',
    'tall',
    'square',
    'original',
    'orig',
    'master',
    'full',
    'default',
    'maxresdefault',
    'hqdefault',
    'unnamed',
    'thumb',
    'thumbnail',
    'preview',
    'main',
  ]);

  const OPAQUE_HASH_RE =
    /^(?:[0-9a-f]{24,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

  /**
   * Extract a human-usable filename stem from a non-Reddit image URL.
   * @param {string} srcUrl
   * @returns {string}
   */
  function extractUrlFilenameStem(srcUrl) {
    if (!srcUrl || typeof srcUrl !== 'string') return '';
    if (srcUrl.startsWith('data:')) return '';
    try {
      const parsed = new URL(srcUrl);
      const segments = parsed.pathname.split('/').filter(Boolean);
      if (segments.length === 0) return '';
      let last = segments[segments.length - 1];
      try {
        last = decodeURIComponent(last);
      } catch {
        // Keep undecoded segment if malformed percent encoding.
      }
      last = last.replace(/\.[a-zA-Z0-9]{2,5}$/, '').trim();
      const lower = last.toLowerCase();
      if (!last || GENERIC_URL_STEMS.has(lower) || OPAQUE_HASH_RE.test(last)) {
        return '';
      }
      return last;
    } catch {
      return '';
    }
  }

  /**
   * Build the final sanitized `.jpg` filename for Chrome downloads.
   * @param {{ title?: string, subreddit?: string, includeSubreddit?: boolean, srcUrl?: string, pageUrl?: string, isRedditPage?: boolean, preferTitle?: boolean }} opts
   * @returns {string}
   */
  function buildDownloadFilename({
    title = '',
    subreddit = '',
    includeSubreddit = false,
    srcUrl = '',
    pageUrl = '',
    isRedditPage = false,
    preferTitle = false,
  }) {
    const cleanedTitle = cleanRedditTitle(title, 'post');
    const srcInfo = extractRedditMediaInfo(srcUrl);
    const pageInfo = parseRedditPermalink(pageUrl);
    const redditContext = Boolean(
      isRedditPage || srcInfo.isPreview || srcInfo.isIReddit || srcInfo.isMediaReddit
    );

    let baseName = '';
    if (redditContext) {
      baseName = cleanedTitle;
      if (!baseName && pageInfo && pageInfo.slug) {
        baseName = humanizeSlug(pageInfo.slug);
      }
      if (!baseName && srcInfo.titleSlug) {
        baseName = humanizeSlug(srcInfo.titleSlug);
      }
      if (!baseName && srcInfo.mediaId) {
        baseName = `reddit-${srcInfo.mediaId}`;
      }
      if (!baseName) {
        baseName = 'reddit-image';
      }

      const rawSub = subreddit || (pageInfo ? pageInfo.subreddit : '');
      if (includeSubreddit && rawSub) {
        const cleanSub = String(rawSub)
          .replace(/^r\//i, '')
          .replace(/[^A-Za-z0-9_.-]/g, '');
        if (cleanSub) {
          baseName = `[r_${cleanSub}] ${baseName}`;
        }
      }
    } else if (preferTitle) {
      baseName = cleanedTitle || extractUrlFilenameStem(srcUrl) || 'image';
    } else {
      baseName = extractUrlFilenameStem(srcUrl) || cleanedTitle || 'image';
    }

    return sanitizeFilename(baseName, {
      extension: '.jpg',
      maxBytes: 200,
      fallback: redditContext ? 'reddit-image' : 'image',
    });
  }

  const api = {
    isRedditHost,
    unwrapRedditMediaUrl,
    extractRedditMediaInfo,
    pickBestSrcsetUrl,
    extractArtsyImageInfo,
    extractIiifMasterUrls,
    unwrapImageProxyUrl,
    cleanArtsyTitle,
    buildCandidateUrls,
    detectImageFormat,
    mimeForFormat,
    parseRedditPermalink,
    humanizeSlug,
    cleanRedditTitle,
    sanitizeFilename,
    extractUrlFilenameStem,
    buildDownloadFilename,
  };

  globalScope.RedditJpegCore = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
