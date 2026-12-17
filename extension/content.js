(() => {
  'use strict';

  // Clean up any previous injection cleanly so extension reloads take effect immediately
  // on already-open tabs without requiring a page refresh.
  if (window.__redditJpegSaverAbort) {
    try {
      window.__redditJpegSaverAbort.abort();
    } catch {
      // Ignore stale abort controller errors.
    }
  }
  if (window.__redditJpegSaverMsgListener) {
    try {
      chrome.runtime.onMessage.removeListener(window.__redditJpegSaverMsgListener);
    } catch {
      // Ignore invalidated runtime context errors.
    }
  }

  const lifecycle = new AbortController();
  window.__redditJpegSaverAbort = lifecycle;

  const core = globalThis.RedditJpegCore;
  if (!core) return;

  const CONTEXT_TTL_MS = 30000;
  const WORKSPACE_HOST_SUFFIXES = [
    'docs.google.com',
    'drive.google.com',
    'photos.google.com',
    'mail.google.com',
    'calendar.google.com',
    'figma.com',
    'canva.com',
    'notion.so',
    'miro.com',
    'photopea.com',
    'excalidraw.com',
    'discord.com',
    'app.slack.com',
  ];

  let unlockRightClick = true;
  let lastContext = null;
  let toastHideTimer = null;

  try {
    chrome.storage.local.get({ unlockRightClick: true }, (res) => {
      if (chrome.runtime.lastError) return;
      unlockRightClick = res.unlockRightClick !== false;
    });
    const onStorageChange = (changes, area) => {
      if (area === 'local' && changes.unlockRightClick) {
        unlockRightClick = changes.unlockRightClick.newValue !== false;
      }
    };
    chrome.storage.onChanged.addListener(onStorageChange);
    lifecycle.signal.addEventListener('abort', () => {
      try {
        chrome.storage.onChanged.removeListener(onStorageChange);
      } catch {
        // Ignore invalidated context.
      }
    });
  } catch {
    // Default unlockRightClick = true.
  }

  function isWorkspaceAppHost(hostname) {
    const h = String(hostname || '').toLowerCase();
    return WORKSPACE_HOST_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`));
  }

  function isArtsyHost(hostname) {
    const h = String(hostname || '').toLowerCase();
    return h === 'artsy.net' || h.endsWith('.artsy.net');
  }

  function isEditableOrWorkspaceTarget(target, path) {
    if (isWorkspaceAppHost(window.location.hostname)) return true;
    const nodes = Array.isArray(path) && path.length > 0 ? path : [target];
    for (const node of nodes) {
      if (!node || node.nodeType !== Node.ELEMENT_NODE) continue;
      const tag = node.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if (node.isContentEditable) return true;
      if (node.getAttribute && node.getAttribute('role') === 'application') return true;
    }
    return false;
  }

  function closestComposed(startNode, selector) {
    let node = startNode;
    while (node) {
      if (
        node.nodeType === Node.ELEMENT_NODE &&
        typeof node.matches === 'function' &&
        node.matches(selector)
      ) {
        return node;
      }
      if (node.parentNode) {
        node = node.parentNode;
      } else {
        const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
        node = root && root.host ? root.host : null;
      }
    }
    return null;
  }

  function querySelectorDeep(root, selector) {
    if (!root || typeof root.querySelector !== 'function') return null;
    const direct = root.querySelector(selector);
    if (direct) return direct;
    const all = root.querySelectorAll('*');
    for (const el of all) {
      if (el.shadowRoot) {
        const found = querySelectorDeep(el.shadowRoot, selector);
        if (found) return found;
      }
    }
    return null;
  }

  function findImagesDeep(root, results = []) {
    if (!root || typeof root.querySelectorAll !== 'function') return results;
    for (const img of root.querySelectorAll('img')) {
      results.push(img);
    }
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) {
        findImagesDeep(el.shadowRoot, results);
      }
    }
    return results;
  }

  function getImgSrc(img) {
    if (!img) return '';
    return img.currentSrc || img.getAttribute('src') || img.src || '';
  }

  function extractBestSrcsetUrl(img) {
    if (!img) return '';
    const jpegParts = [];
    const otherParts = [];

    const picture = closestComposed(img, 'picture');
    if (picture) {
      for (const source of picture.querySelectorAll('source[srcset]')) {
        const ss = source.getAttribute('srcset') || '';
        const type = (source.getAttribute('type') || '').toLowerCase();
        if (!ss || type.includes('svg')) continue;
        if (type.includes('jpeg') || type.includes('jpg')) {
          jpegParts.push(ss);
        } else {
          otherParts.push(ss);
        }
      }
    }

    const imgSrcset = img.getAttribute('srcset') || '';
    if (imgSrcset) {
      jpegParts.push(imgSrcset);
    }

    const combined = [...jpegParts, ...otherParts].filter(Boolean).join(', ');
    return combined ? core.pickBestSrcsetUrl(combined, document.baseURI) : '';
  }

  function extractBackgroundImageUrl(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return '';
    let bg = '';
    try {
      bg = window.getComputedStyle(el).backgroundImage || '';
    } catch {
      return '';
    }
    if (!bg || bg === 'none') return '';
    const matches = bg.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi);
    for (const m of matches) {
      const raw = (m[1] || '').trim();
      if (!raw || raw.startsWith('data:image/svg')) continue;
      if (raw.startsWith('data:image/')) return raw;
      try {
        const resolved = new URL(raw, document.baseURI);
        if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
          return resolved.toString();
        }
      } catch {
        // Ignore invalid URL.
      }
    }
    return '';
  }

  function isElementVisible(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    try {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      if (parseFloat(style.opacity) === 0) return false;
    } catch {
      return true;
    }
    return true;
  }

  function collectElementsAtPoint(x, y) {
    const out = [];
    const seen = new Set();
    if (typeof document.elementsFromPoint !== 'function') return out;

    const stack = document.elementsFromPoint(x, y);
    for (const el of stack) {
      if (!seen.has(el)) {
        seen.add(el);
        out.push(el);
      }
      if (el.shadowRoot && typeof el.shadowRoot.elementsFromPoint === 'function') {
        for (const inner of el.shadowRoot.elementsFromPoint(x, y)) {
          if (!seen.has(inner)) {
            seen.add(inner);
            out.push(inner);
          }
        }
      }
    }
    return out;
  }

  function findBestOverlappingImg(x, y) {
    const imgs = findImagesDeep(document);
    const hits = [];

    for (let idx = 0; idx < imgs.length; idx++) {
      const img = imgs[idx];
      const src = getImgSrc(img) || img.getAttribute('srcset') || '';
      if (!src) continue;
      const rect = img.getBoundingClientRect();
      if (rect.width < 32 || rect.height < 32) continue;
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue;
      if (!isElementVisible(img)) continue;

      const isArtsyMain = img.getAttribute('data-testid') === 'artwork-lightbox-image';
      const pixels = (img.naturalWidth || rect.width) * (img.naturalHeight || rect.height);
      hits.push({ img, isArtsyMain, pixels, idx });
    }

    if (hits.length === 0) return null;
    hits.sort((a, b) => {
      if (a.isArtsyMain !== b.isArtsyMain) return a.isArtsyMain ? -1 : 1;
      if (a.pixels !== b.pixels) return b.pixels - a.pixels;
      return b.idx - a.idx;
    });
    return hits[0].img;
  }

  function findDeepZoomTileUrlFromPerformance() {
    if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') {
      return '';
    }
    try {
      const entries = performance.getEntriesByType('resource');
      for (let i = entries.length - 1; i >= 0; i--) {
        const name = entries[i] && entries[i].name;
        if (!name || typeof name !== 'string') continue;
        if (/d32dm0rphc51dk\.cloudfront\.net\/[^/]+\/dztiles\//i.test(name)) {
          return name;
        }
        if (core.extractIiifMasterUrls(name).length > 0) {
          return name;
        }
      }
    } catch {
      return '';
    }
    return '';
  }

  function findPrimaryPageVisual() {
    const deepZoomTileUrl = findDeepZoomTileUrlFromPerformance();
    const artsyLightboxImg = document.querySelector('[data-testid="artwork-lightbox-image"]');
    if (artsyLightboxImg && (getImgSrc(artsyLightboxImg) || artsyLightboxImg.getAttribute('srcset'))) {
      return { imgEl: artsyLightboxImg, deepZoomTileUrl, hasVisualTarget: true };
    }

    if (deepZoomTileUrl) {
      return { imgEl: null, deepZoomTileUrl, fallbackUrl: deepZoomTileUrl, hasVisualTarget: true };
    }

    if (core.isRedditHost(window.location.hostname)) {
      const post = document.querySelector('shreddit-post');
      if (post) {
        const postImgs = findImagesDeep(post).filter((im) => {
          const r = im.getBoundingClientRect();
          return r.width >= 150 && r.height >= 150 && isElementVisible(im);
        });
        if (postImgs.length > 0) {
          postImgs.sort(
            (a, b) =>
              (b.naturalWidth || 0) * (b.naturalHeight || 0) -
              (a.naturalWidth || 0) * (a.naturalHeight || 0)
          );
          return { imgEl: postImgs[0], deepZoomTileUrl: '', hasVisualTarget: true };
        }
      }
    }

    const allImgs = findImagesDeep(document).filter((im) => {
      const src = getImgSrc(im) || im.getAttribute('srcset') || '';
      if (!src) return false;
      const r = im.getBoundingClientRect();
      return r.width >= 200 && r.height >= 200 && isElementVisible(im);
    });
    if (allImgs.length > 0) {
      allImgs.sort(
        (a, b) =>
          (b.naturalWidth || b.getBoundingClientRect().width) *
            (b.naturalHeight || b.getBoundingClientRect().height) -
          (a.naturalWidth || a.getBoundingClientRect().width) *
            (a.naturalHeight || a.getBoundingClientRect().height)
      );
      return { imgEl: allImgs[0], deepZoomTileUrl: '', hasVisualTarget: true };
    }

    const ogImg = document
      .querySelector('meta[property="og:image"]')
      ?.getAttribute('content')
      ?.trim();
    if (ogImg) {
      return { imgEl: null, deepZoomTileUrl: '', fallbackUrl: ogImg, hasVisualTarget: true };
    }

    return { imgEl: null, deepZoomTileUrl: '', fallbackUrl: '', hasVisualTarget: false };
  }

  function findVisualTargetAtPoint(clientX, clientY, path) {
    let imgEl = null;
    let canvasEl = null;
    let bgUrl = '';
    let inMediaViewer = false;

    const viewerSelector =
      '[data-testid="artwork-lightbox-box"], .openseadragon-container, .openseadragon-canvas, [role="dialog"]';

    const hitStack = collectElementsAtPoint(clientX, clientY);
    const combinedNodes = [...path, ...hitStack];

    for (const node of combinedNodes) {
      if (!node || node.nodeType !== Node.ELEMENT_NODE) continue;
      if (!inMediaViewer && typeof node.matches === 'function' && node.matches(viewerSelector)) {
        inMediaViewer = true;
      }
      if (!imgEl && node.tagName === 'IMG') {
        const rect = node.getBoundingClientRect();
        if (rect.width >= 24 || rect.height >= 24 || node.naturalWidth >= 24) {
          imgEl = node;
        }
      }
      if (!canvasEl && node.tagName === 'CANVAS') {
        const rect = node.getBoundingClientRect();
        if (rect.width >= 80 && rect.height >= 80) {
          canvasEl = node;
        }
      }
    }

    // Geometric hit-test defeats transparent overlays, pointer-events:none on <img>,
    // and stacked low-res placeholders (like Artsy's BlurredImagePlaceholder).
    const geometricImg = findBestOverlappingImg(clientX, clientY);
    if (geometricImg) {
      if (!imgEl) {
        imgEl = geometricImg;
      } else {
        const curPixels = (imgEl.naturalWidth || 0) * (imgEl.naturalHeight || 0);
        const geoPixels = (geometricImg.naturalWidth || 0) * (geometricImg.naturalHeight || 0);
        if (
          geometricImg.getAttribute('data-testid') === 'artwork-lightbox-image' ||
          geoPixels > curPixels * 1.5
        ) {
          imgEl = geometricImg;
        }
      }
    }

    // DeepZoom <canvas> / Lightbox / Modal fallback (e.g. Artsy OpenSeadragon modal, IIIF viewers)
    let fallbackUrl = '';
    let deepZoomTileUrl = '';
    if (canvasEl || inMediaViewer) {
      deepZoomTileUrl = findDeepZoomTileUrlFromPerformance();
      if (!imgEl) {
        const artsyLightboxImg = document.querySelector('[data-testid="artwork-lightbox-image"]');
        if (
          artsyLightboxImg &&
          (getImgSrc(artsyLightboxImg) || artsyLightboxImg.getAttribute('srcset'))
        ) {
          imgEl = artsyLightboxImg;
        }
      }
    }

    if (!imgEl && inMediaViewer) {
      const dialog = combinedNodes.find(
        (n) => n && n.nodeType === Node.ELEMENT_NODE && n.matches && n.matches('[role="dialog"]')
      );
      if (dialog) {
        const dialogImgs = findImagesDeep(dialog).filter((im) => {
          const r = im.getBoundingClientRect();
          return r.width >= 150 && r.height >= 150 && isElementVisible(im);
        });
        if (dialogImgs.length > 0) {
          dialogImgs.sort(
            (a, b) =>
              (b.naturalWidth || 0) * (b.naturalHeight || 0) -
              (a.naturalWidth || 0) * (a.naturalHeight || 0)
          );
          imgEl = dialogImgs[0];
        }
      }
    }

    // Untainted standalone HTML5 <canvas> fallback
    if (!imgEl && canvasEl) {
      try {
        const dataUrl = canvasEl.toDataURL('image/jpeg', 0.95);
        if (dataUrl && dataUrl.startsWith('data:image/')) {
          fallbackUrl = dataUrl;
        }
      } catch {
        // Cross-origin tainted canvas (e.g. OpenSeadragon tiles); try og:image if inside media viewer.
      }
    }

    // CSS background-image fallback
    if (!imgEl && !fallbackUrl) {
      for (const el of hitStack) {
        if (!el || el.nodeType !== Node.ELEMENT_NODE) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 48 || rect.height < 48) continue;
        const candidateBg = extractBackgroundImageUrl(el);
        if (candidateBg) {
          bgUrl = candidateBg;
          break;
        }
      }
    }

    // Last-resort og:image inside explicit artwork/media viewer
    if (!imgEl && !fallbackUrl && !bgUrl && (canvasEl || inMediaViewer)) {
      const ogImg = document
        .querySelector('meta[property="og:image"]')
        ?.getAttribute('content')
        ?.trim();
      if (ogImg) {
        fallbackUrl = ogImg;
      }
    }

    const hasVisualTarget = Boolean(imgEl || bgUrl || fallbackUrl || deepZoomTileUrl || canvasEl);
    return {
      imgEl,
      canvasEl,
      bgUrl,
      fallbackUrl,
      deepZoomTileUrl,
      inMediaViewer,
      hasVisualTarget,
    };
  }

  function isSameMediaUrl(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    const infoA = core.extractRedditMediaInfo(a);
    const infoB = core.extractRedditMediaInfo(b);
    if (infoA.mediaId && infoB.mediaId) {
      return infoA.mediaId.toLowerCase() === infoB.mediaId.toLowerCase();
    }
    const artsyA = core.extractArtsyImageInfo(a);
    const artsyB = core.extractArtsyImageInfo(b);
    if (artsyA && artsyB && artsyA.imageId === artsyB.imageId) {
      return true;
    }
    if (infoA.cleanUrl && infoB.cleanUrl && infoA.cleanUrl === infoB.cleanUrl) {
      return true;
    }
    return false;
  }

  function findImgBySrcUrl(srcUrl) {
    if (!srcUrl) return null;
    const imgs = findImagesDeep(document);
    for (const img of imgs) {
      const candidate = getImgSrc(img);
      if (candidate === srcUrl) return img;
    }
    for (const img of imgs) {
      const candidate = getImgSrc(img);
      if (isSameMediaUrl(candidate, srcUrl)) return img;
    }
    return null;
  }

  function extractArtsyTitle(imgEl) {
    const cardLink = imgEl ? closestComposed(imgEl, 'a[href*="/artwork/"]') : null;

    // On an individual /artwork/<slug> page (lightbox or DeepZoom), read artist + title + year from sidebar h1.
    if (!cardLink && window.location.pathname.startsWith('/artwork/')) {
      const h1 =
        document.querySelector('[data-test="artworkSidebar"] h1') ||
        document.querySelector('main h1') ||
        document.querySelector('h1');

      if (h1) {
        const artistLinks = Array.from(h1.querySelectorAll('a[href*="/artist/"]'))
          .map((a) => (a.textContent || '').replace(/,\s*$/, '').trim())
          .filter(Boolean);
        const artistText = artistLinks.join(', ');
        const italicEl = h1.querySelector('i');
        const workTitle = italicEl ? (italicEl.textContent || '').trim() : '';

        let year = '';
        if (italicEl && italicEl.parentElement) {
          const parentText = (italicEl.parentElement.textContent || '').trim();
          const titleIdx = workTitle ? parentText.indexOf(workTitle) : -1;
          if (titleIdx >= 0) {
            const afterTitle = parentText.slice(titleIdx + workTitle.length).trim();
            const cleanedYear = afterTitle.replace(/^,\s*/, '').trim();
            if (cleanedYear && cleanedYear.length <= 32) {
              year = cleanedYear;
            }
          }
        }

        if (artistText && workTitle) {
          return year ? `${artistText} - ${workTitle} (${year})` : `${artistText} - ${workTitle}`;
        }
        if (workTitle) {
          return year ? `${workTitle} (${year})` : workTitle;
        }
      }

      const cleanedDocTitle = core.cleanArtsyTitle(document.title);
      if (cleanedDocTitle) return cleanedDocTitle;
    }

    // Grid cards or fallback on Artsy
    const imgAlt = imgEl ? (imgEl.getAttribute('alt') || '').trim() : '';
    if (imgAlt) return core.cleanArtsyTitle(imgAlt);
    if (cardLink) {
      const label = (cardLink.getAttribute('aria-label') || cardLink.textContent || '').trim();
      if (label) return core.cleanArtsyTitle(label);
    }
    return core.cleanArtsyTitle(document.title);
  }

  function getPostFromShredditElement(post, imgEl, srcUrl) {
    if (!post) return null;

    const rawCandidates = [
      { text: post.getAttribute('post-title'), source: 'post' },
      {
        text: post.querySelector('h1[slot="title"], a[slot="title"], [slot="title"]')?.textContent,
        source: 'post',
      },
      {
        text: post.shadowRoot?.querySelector('h1[slot="title"], a[slot="title"], [slot="title"], h1')
          ?.textContent,
        source: 'post',
      },
      { text: post.getAttribute('title'), source: 'post' },
      { text: closestComposed(post, 'article')?.getAttribute('aria-label'), source: 'post' },
    ];

    let title = '';
    for (const item of rawCandidates) {
      const cleaned = core.cleanRedditTitle(item.text, item.source);
      if (cleaned) {
        title = cleaned;
        break;
      }
    }

    const permalink = post.getAttribute('permalink') || '';
    const parsedPerm = permalink ? core.parseRedditPermalink(`https://www.reddit.com${permalink}`) : null;
    const subreddit =
      post.getAttribute('subreddit-name') ||
      post.getAttribute('subreddit-prefixed-name') ||
      (parsedPerm ? parsedPerm.subreddit : '');

    let domOriginalUrl = '';
    const linkEl = imgEl ? closestComposed(imgEl, 'a[href]') : null;
    if (linkEl && linkEl.href) {
      const linkInfo = core.extractRedditMediaInfo(linkEl.href);
      if (linkInfo.isIReddit || linkInfo.isMediaReddit) {
        domOriginalUrl = linkInfo.cleanUrl;
      }
    }

    const isGallery =
      Boolean(
        imgEl &&
          closestComposed(
            imgEl,
            'gallery-carousel, shreddit-gallery-carousel, [slot="gallery"]'
          )
      ) ||
      post.getAttribute('post-type') === 'gallery' ||
      Boolean(post.querySelector('gallery-carousel, shreddit-gallery-carousel'));

    if (!domOriginalUrl && !isGallery) {
      const contentUrl = post.getAttribute('content-url') || '';
      const contentInfo = core.extractRedditMediaInfo(contentUrl);
      const srcInfo = core.extractRedditMediaInfo(srcUrl);
      if (
        (contentInfo.isIReddit || contentInfo.isMediaReddit) &&
        (!srcInfo.mediaId ||
          !contentInfo.mediaId ||
          srcInfo.mediaId.toLowerCase() === contentInfo.mediaId.toLowerCase())
      ) {
        domOriginalUrl = contentInfo.cleanUrl;
      }
    }

    return {
      title,
      subreddit,
      permalink,
      domOriginalUrl,
    };
  }

  function findMatchingPostByMediaId(mediaId) {
    if (!mediaId) return null;
    const lowerId = mediaId.toLowerCase();

    const shredditPosts = document.querySelectorAll('shreddit-post');
    for (const post of shredditPosts) {
      const contentUrl = post.getAttribute('content-url') || '';
      if (contentUrl.toLowerCase().includes(lowerId)) return { type: 'shreddit', el: post };
      const imgs = findImagesDeep(post);
      for (const img of imgs) {
        if (getImgSrc(img).toLowerCase().includes(lowerId)) {
          return { type: 'shreddit', el: post };
        }
      }
      if (post.shadowRoot) {
        const shadowImgs = findImagesDeep(post.shadowRoot);
        for (const img of shadowImgs) {
          if (getImgSrc(img).toLowerCase().includes(lowerId)) {
            return { type: 'shreddit', el: post };
          }
        }
      }
    }

    const oldThings = document.querySelectorAll('.thing');
    for (const thing of oldThings) {
      const dataUrl = thing.getAttribute('data-url') || '';
      if (dataUrl.toLowerCase().includes(lowerId)) return { type: 'old', el: thing };
      for (const img of thing.querySelectorAll('img')) {
        if (getImgSrc(img).toLowerCase().includes(lowerId)) {
          return { type: 'old', el: thing };
        }
      }
    }

    return null;
  }

  function extractContext(visual, path = [], fallbackSrcUrl = '') {
    const imgEl = visual ? visual.imgEl : null;
    const pageUrl = window.location.href;
    const isReddit = core.isRedditHost(window.location.hostname);
    const isArtsy = isArtsyHost(window.location.hostname);

    const bestSrcsetUrl = imgEl ? extractBestSrcsetUrl(imgEl) : '';
    const srcUrl =
      (imgEl ? getImgSrc(imgEl) : '') ||
      (visual && visual.deepZoomTileUrl) ||
      (visual && visual.bgUrl) ||
      (visual && visual.fallbackUrl) ||
      fallbackSrcUrl ||
      '';

    const srcInfo = core.extractRedditMediaInfo(srcUrl);
    const permalinkInfo = core.parseRedditPermalink(pageUrl);
    const referrerPermalinkInfo = core.parseRedditPermalink(document.referrer || '');

    let title = '';
    let subreddit = permalinkInfo ? permalinkInfo.subreddit : '';
    let domOriginalUrl = (visual && visual.deepZoomTileUrl) || '';
    let preferTitle = false;

    if (isReddit) {
      // 1. Modern Shreddit <shreddit-post>
      let shredditPost = null;
      for (const node of path) {
        if (node && node.nodeType === Node.ELEMENT_NODE && node.tagName === 'SHREDDIT-POST') {
          shredditPost = node;
          break;
        }
      }
      if (!shredditPost && imgEl) {
        shredditPost = closestComposed(imgEl, 'shreddit-post');
      }
      if (shredditPost) {
        const info = getPostFromShredditElement(shredditPost, imgEl, srcUrl);
        if (info) {
          title = info.title || title;
          subreddit = info.subreddit || subreddit;
          domOriginalUrl = info.domOriginalUrl || domOriginalUrl;
        }
      }

      // 2. Old Reddit .thing
      if (!title && imgEl) {
        const thing = closestComposed(imgEl, '.thing');
        if (thing) {
          title = core.cleanRedditTitle(
            thing.querySelector('a.title, p.title a')?.textContent,
            'post'
          );
          subreddit = thing.getAttribute('data-subreddit') || subreddit;
          const dataUrl = thing.getAttribute('data-url') || '';
          const dataInfo = core.extractRedditMediaInfo(dataUrl);
          const isGallery = Boolean(closestComposed(imgEl, '.gallery-item, .media-gallery'));
          if ((dataInfo.isIReddit || dataInfo.isMediaReddit) && !isGallery) {
            domOriginalUrl = dataInfo.cleanUrl;
          }
        }
      }

      // 3. Legacy New Reddit [data-testid="post-container"]
      if (!title && imgEl) {
        const container = closestComposed(imgEl, '[data-testid="post-container"]');
        if (container) {
          title = core.cleanRedditTitle(
            container.querySelector(
              'h1, [data-adclicklocation="title"] h3, [data-adclicklocation="title"] a, h3'
            )?.textContent,
            'post'
          );
          const linkEl = closestComposed(imgEl, 'a[href]');
          if (linkEl && linkEl.href) {
            const linkInfo = core.extractRedditMediaInfo(linkEl.href);
            if (linkInfo.isIReddit || linkInfo.isMediaReddit) domOriginalUrl = linkInfo.cleanUrl;
          }
        }
      }

      // 4. Fullscreen lightbox or comment image outside <shreddit-post>
      if (!title) {
        if (srcInfo.mediaId) {
          const matched = findMatchingPostByMediaId(srcInfo.mediaId);
          if (matched && matched.type === 'shreddit') {
            const info = getPostFromShredditElement(matched.el, imgEl, srcUrl);
            if (info) {
              title = info.title || title;
              subreddit = info.subreddit || subreddit;
              domOriginalUrl = info.domOriginalUrl || domOriginalUrl;
            }
          } else if (matched && matched.type === 'old') {
            title = core.cleanRedditTitle(
              matched.el.querySelector('a.title, p.title a')?.textContent,
              'post'
            );
            subreddit = matched.el.getAttribute('data-subreddit') || subreddit;
          }
        }

        if (!title && imgEl) {
          const dialog = closestComposed(
            imgEl,
            'shreddit-media-lightbox, shreddit-media-lightbox-listener, [role="dialog"]'
          );
          if (dialog) {
            const dialogTitle = querySelectorDeep(dialog, 'h1, h2, [slot="title"]');
            title = core.cleanRedditTitle(dialogTitle?.textContent, 'post');
          }
        }

        if (!title && permalinkInfo) {
          const primaryPost = document.querySelector('shreddit-post');
          if (primaryPost) {
            const info = getPostFromShredditElement(primaryPost, imgEl, srcUrl);
            if (info) {
              title = info.title || title;
              subreddit = info.subreddit || subreddit;
            }
          }
          if (!title) {
            const heading = document.querySelector(
              'h1[slot="title"], shreddit-title, [data-testid="post-container"] h1, a.title'
            );
            title = core.cleanRedditTitle(heading?.textContent, 'post');
          }
        }
      }

      // 5. Image alt / document title fallbacks on Reddit
      if (!title && imgEl) {
        const rawAlt = imgEl.getAttribute('alt') || '';
        if (!subreddit) {
          const altSubMatch = rawAlt.match(/^r\/([A-Za-z0-9_]+)\s*[-–—:]/i);
          if (altSubMatch) subreddit = altSubMatch[1];
        }
        title = core.cleanRedditTitle(rawAlt, 'img-alt');
      }
      if (!title) {
        title = core.cleanRedditTitle(document.title, 'document-title');
      }
    } else if (isArtsy) {
      preferTitle = true;
      title = extractArtsyTitle(imgEl);
    } else {
      const rawAlt = imgEl ? (imgEl.getAttribute('alt') || '').trim() : '';
      const figCaption = imgEl
        ? (closestComposed(imgEl, 'figure')?.querySelector('figcaption')?.textContent || '').trim()
        : '';
      title = rawAlt || figCaption || (document.title || '').trim();
    }

    return {
      srcUrl,
      bestSrcsetUrl,
      pageUrl,
      isRedditPage: isReddit,
      preferTitle,
      title,
      subreddit,
      domOriginalUrl,
      referrerPermalink: referrerPermalinkInfo ? referrerPermalinkInfo.permalink : '',
      referrerUrl: document.referrer || '',
      capturedAt: Date.now(),
    };
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function showSaveToast(payload) {
    if (window !== window.top || !document.documentElement) return;
    const hostId = 'reddit-jpeg-saver-toast-host';
    let host = document.getElementById(hostId);
    if (!host) {
      host = document.createElement('div');
      host.id = hostId;
      host.style.cssText =
        'position:fixed;right:18px;bottom:18px;z-index:2147483647;pointer-events:none;';
      document.documentElement.appendChild(host);
    }
    const shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '';

    const style = document.createElement('style');
    style.textContent = `
      .toast {
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        background: rgba(13, 18, 26, 0.96);
        color: #eef4fc;
        border: 1px solid ${payload.ok ? 'rgba(0, 210, 106, 0.55)' : 'rgba(255, 77, 79, 0.65)'};
        border-radius: 10px;
        padding: 11px 14px;
        max-width: 390px;
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.55);
        font-size: 12.5px;
        line-height: 1.4;
        opacity: 0;
        transform: translateY(8px);
        transition: opacity 0.18s ease, transform 0.18s ease;
      }
      .toast.visible {
        opacity: 1;
        transform: translateY(0);
      }
      .hdr {
        display: flex;
        align-items: center;
        gap: 7px;
        font-weight: 700;
        margin-bottom: 4px;
        font-size: 11px;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        color: ${payload.ok ? (payload.wasTranscoded ? '#ffb300' : '#00d26a') : '#ff4d4f'};
      }
      .file {
        color: #ffffff;
        font-weight: 600;
        word-break: break-word;
      }
      .meta {
        color: #8ea0b8;
        font-size: 11px;
        margin-top: 3px;
      }
    `;

    const card = document.createElement('div');
    card.className = 'toast';

    const hdr = document.createElement('div');
    hdr.className = 'hdr';
    if (!payload.ok) {
      hdr.textContent = 'Reddit JPEG Saver — Error';
    } else if (payload.wasTranscoded) {
      const orig = String(payload.originalFormat || 'image').toUpperCase();
      hdr.textContent = `Converted ${orig} \u2192 JPEG`;
    } else {
      hdr.textContent = 'Saved Original JPEG';
    }

    const fileEl = document.createElement('div');
    fileEl.className = 'file';
    fileEl.textContent = payload.ok
      ? `${payload.displayDir || '~/Pictures'}/${payload.filename || 'image.jpg'}`
      : payload.error || 'Save failed';

    card.appendChild(hdr);
    card.appendChild(fileEl);

    if (payload.ok && payload.byteLength) {
      const meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = formatBytes(payload.byteLength);
      card.appendChild(meta);
    }

    shadow.appendChild(style);
    shadow.appendChild(card);

    requestAnimationFrame(() => card.classList.add('visible'));

    if (toastHideTimer) clearTimeout(toastHideTimer);
    toastHideTimer = setTimeout(() => {
      card.classList.remove('visible');
      setTimeout(() => {
        if (host && host.parentNode && !card.classList.contains('visible')) {
          host.remove();
        }
      }, 220);
    }, 3800);
  }

  window.addEventListener(
    'contextmenu',
    (event) => {
      const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
      const visual = findVisualTargetAtPoint(event.clientX, event.clientY, path);

      if (
        visual.hasVisualTarget ||
        core.isRedditHost(window.location.hostname) ||
        isArtsyHost(window.location.hostname)
      ) {
        lastContext = extractContext(visual, path);
      } else {
        lastContext = null;
      }

      // Prevent site-level right-click blockers (like Artsy's preventRightClick) from
      // calling preventDefault() when right-clicking a visual image, while leaving
      // workspace apps (Google Docs/Drive, Figma, Canva, etc.) untouched.
      if (
        visual.hasVisualTarget &&
        unlockRightClick &&
        !isEditableOrWorkspaceTarget(event.target, path)
      ) {
        event.stopImmediatePropagation();
      }
    },
    { capture: true, signal: lifecycle.signal }
  );

  function onRuntimeMessage(msg, _sender, sendResponse) {
    if (!msg) return false;

    if (msg.type === 'SHOW_SAVE_TOAST') {
      showSaveToast(msg);
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'GET_PRIMARY_PAGE_IMAGE') {
      const primary = findPrimaryPageVisual();
      const ctx = extractContext(primary, [], '');
      sendResponse(ctx);
      return false;
    }

    if (msg.type === 'GET_CONTEXT_FOR_IMAGE') {
      const reqSrc = msg.srcUrl || '';
      const now = Date.now();
      if (
        lastContext &&
        now - lastContext.capturedAt <= CONTEXT_TTL_MS &&
        (!reqSrc || !lastContext.srcUrl || isSameMediaUrl(lastContext.srcUrl, reqSrc))
      ) {
        sendResponse(lastContext);
        return false;
      }

      let matchedImg = reqSrc ? findImgBySrcUrl(reqSrc) : null;
      const deepZoomTileUrl = !matchedImg ? findDeepZoomTileUrlFromPerformance() : '';
      if (!matchedImg && isArtsyHost(window.location.hostname)) {
        matchedImg = document.querySelector('[data-testid="artwork-lightbox-image"]');
      }
      const fresh = extractContext(
        matchedImg || deepZoomTileUrl
          ? { imgEl: matchedImg, deepZoomTileUrl }
          : null,
        [],
        reqSrc
      );
      sendResponse(fresh);
      return false;
    }

    return false;
  }

  window.__redditJpegSaverMsgListener = onRuntimeMessage;
  chrome.runtime.onMessage.addListener(onRuntimeMessage);
})();
