(() => {
  'use strict';

  // Clean up any previous injection cleanly (also supersedes legacy v1.0.0 boolean guard
  // so reloading the extension works immediately on already-open Reddit tabs).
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
  let lastContext = null;
  let toastHideTimer = null;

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

  function isSameMediaUrl(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    const infoA = core.extractRedditMediaInfo(a);
    const infoB = core.extractRedditMediaInfo(b);
    if (infoA.mediaId && infoB.mediaId) {
      return infoA.mediaId.toLowerCase() === infoB.mediaId.toLowerCase();
    }
    if (infoA.cleanUrl && infoB.cleanUrl && infoA.cleanUrl === infoB.cleanUrl) {
      return true;
    }
    return false;
  }

  function findImgFromEvent(event) {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    for (const node of path) {
      if (node && node.nodeType === Node.ELEMENT_NODE && node.tagName === 'IMG') {
        return node;
      }
    }
    if (typeof document.elementsFromPoint === 'function') {
      const stack = document.elementsFromPoint(event.clientX, event.clientY);
      for (const el of stack) {
        if (el.tagName === 'IMG') return el;
        if (el.shadowRoot && typeof el.shadowRoot.elementsFromPoint === 'function') {
          const inner = el.shadowRoot.elementsFromPoint(event.clientX, event.clientY);
          const match = inner.find((x) => x.tagName === 'IMG');
          if (match) return match;
        }
      }
    }
    return null;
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

  function extractContext(imgEl, path = [], fallbackSrcUrl = '') {
    const pageUrl = window.location.href;
    const isReddit = core.isRedditHost(window.location.hostname);
    const srcUrl = (imgEl ? getImgSrc(imgEl) : '') || fallbackSrcUrl || '';
    const srcInfo = core.extractRedditMediaInfo(srcUrl);
    const permalinkInfo = core.parseRedditPermalink(pageUrl);
    const referrerPermalinkInfo = core.parseRedditPermalink(document.referrer || '');

    let title = '';
    let subreddit = permalinkInfo ? permalinkInfo.subreddit : '';
    let domOriginalUrl = '';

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
    if (!title && isReddit) {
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

    // 5. Image alt / document title fallbacks
    if (!title && imgEl) {
      const rawAlt = imgEl.getAttribute('alt') || '';
      if (!subreddit) {
        const altSubMatch = rawAlt.match(/^r\/([A-Za-z0-9_]+)\s*[-–—:]/i);
        if (altSubMatch) subreddit = altSubMatch[1];
      }
      title = core.cleanRedditTitle(rawAlt, 'img-alt');
    }
    if (!title && isReddit) {
      title = core.cleanRedditTitle(document.title, 'document-title');
    }

    return {
      srcUrl,
      pageUrl,
      isRedditPage: isReddit,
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

  document.addEventListener(
    'contextmenu',
    (event) => {
      const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
      const imgEl = findImgFromEvent(event);
      if (!imgEl && !core.isRedditHost(window.location.hostname)) return;
      lastContext = extractContext(imgEl, path);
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

      const matchedImg = findImgBySrcUrl(reqSrc);
      const fresh = extractContext(matchedImg, [], reqSrc);
      sendResponse(fresh);
      return false;
    }

    return false;
  }

  window.__redditJpegSaverMsgListener = onRuntimeMessage;
  chrome.runtime.onMessage.addListener(onRuntimeMessage);
})();
