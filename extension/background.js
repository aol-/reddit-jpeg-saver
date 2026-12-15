importScripts('core.js');

const core = globalThis.RedditJpegCore;
const MENU_ID = 'reddit-jpeg-saver-download';
const OFFSCREEN_PATH = 'offscreen.html';
const DEFAULT_SETTINGS = {
  downloadPrompt: 'default',
  includeSubreddit: false,
  jpegQuality: 0.95,
};

let creatingOffscreenPromise = null;
let pendingOffscreenOps = 0;
let badgeTimer = null;
const activeBlobDownloads = new Map();

function ensureContextMenu() {
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    chrome.contextMenus.create({
      id: MENU_ID,
      title: 'Save image as original JPEG',
      contexts: ['image'],
    });
  });
}

chrome.runtime.onInstalled.addListener(ensureContextMenu);
chrome.runtime.onStartup.addListener(ensureContextMenu);

function setBadge(text, color, autoClearMs = 0) {
  if (badgeTimer) {
    clearTimeout(badgeTimer);
    badgeTimer = null;
  }
  chrome.action.setBadgeText({ text });
  if (color) {
    chrome.action.setBadgeBackgroundColor({ color });
  }
  if (autoClearMs > 0) {
    badgeTimer = setTimeout(() => {
      chrome.action.setBadgeText({ text: '' });
      badgeTimer = null;
    }, autoClearMs);
  }
}

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return {
    downloadPrompt: stored.downloadPrompt || 'default',
    includeSubreddit: Boolean(stored.includeSubreddit),
    jpegQuality: Number(stored.jpegQuality) || 0.95,
  };
}

async function saveLastResult(result) {
  await chrome.storage.local.set({
    lastResult: {
      ...result,
      timestamp: Date.now(),
    },
  });
}

async function hasOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_PATH);
  if (typeof chrome.runtime.getContexts === 'function') {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl],
    });
    return contexts.length > 0;
  }
  const matchedClients = await self.clients.matchAll();
  return matchedClients.some((c) => c.url === offscreenUrl);
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }
  creatingOffscreenPromise = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['BLOBS'],
      justification:
        'Fetch original non-WebP image bytes, convert to JPEG when needed, and create Blob URLs.',
    })
    .catch((err) => {
      const msg = err && err.message ? err.message : '';
      if (!msg.startsWith('Only a single offscreen')) {
        throw err;
      }
    })
    .finally(() => {
      creatingOffscreenPromise = null;
    });

  await creatingOffscreenPromise;
}

async function revokeBlobUrl(blobUrl) {
  if (!blobUrl) return;
  try {
    if (await hasOffscreenDocument()) {
      await chrome.runtime.sendMessage({
        target: 'offscreen',
        type: 'REVOKE_BLOB_URL',
        blobUrl,
      });
    }
  } catch {
    // Offscreen document may already be closed.
  }
}

async function maybeCloseOffscreenDocument() {
  if (pendingOffscreenOps > 0 || activeBlobDownloads.size > 0) return;
  try {
    const sessionData = await chrome.storage.session.get(null);
    const hasSessionBlobs = Object.keys(sessionData).some((k) =>
      k.startsWith('blobDownload_')
    );
    if (hasSessionBlobs) return;
    if (await hasOffscreenDocument()) {
      await chrome.offscreen.closeDocument();
    }
  } catch {
    // Ignore close errors if already closed or racing.
  }
}

async function cleanupFinishedDownload(downloadId, blobUrl) {
  activeBlobDownloads.delete(downloadId);
  try {
    await chrome.storage.session.remove(`blobDownload_${downloadId}`);
  } catch {
    // Ignore session storage errors.
  }
  await revokeBlobUrl(blobUrl);
  await maybeCloseOffscreenDocument();
}

chrome.downloads.onChanged.addListener(async (delta) => {
  if (
    !delta.state ||
    (delta.state.current !== 'complete' && delta.state.current !== 'interrupted')
  ) {
    return;
  }
  let blobUrl = activeBlobDownloads.get(delta.id);
  if (!blobUrl) {
    try {
      const stored = await chrome.storage.session.get(`blobDownload_${delta.id}`);
      blobUrl = stored[`blobDownload_${delta.id}`];
    } catch {
      blobUrl = null;
    }
  }
  if (!blobUrl) return;
  await cleanupFinishedDownload(delta.id, blobUrl);
});

async function fetchRedditJsonTitle(permalink) {
  if (!permalink) return null;
  const cleanPath = permalink.replace(/\/+$/, '');
  const url = `https://www.reddit.com${cleanPath}.json?raw_json=1`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(url, {
      credentials: 'include',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;
    const data = await res.json();
    const postData = data?.[0]?.data?.children?.[0]?.data;
    if (!postData) return null;
    return {
      title: core.cleanRedditTitle(postData.title || '', 'post'),
      subreddit: postData.subreddit || '',
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function getContextForClick(tab, info) {
  const frameId = typeof info.frameId === 'number' ? info.frameId : 0;
  const pageUrl = info.pageUrl || (tab && tab.url) || '';
  let isRedditPage = false;
  try {
    isRedditPage = core.isRedditHost(new URL(pageUrl).hostname);
  } catch {
    isRedditPage = false;
  }

  if (tab && typeof tab.id === 'number' && tab.id >= 0) {
    try {
      const ctx = await chrome.tabs.sendMessage(
        tab.id,
        { type: 'GET_CONTEXT_FOR_IMAGE', srcUrl: info.srcUrl },
        { frameId }
      );
      if (ctx) return ctx;
    } catch {
      if (isRedditPage) {
        try {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id, frameIds: [frameId] },
            files: ['core.js', 'content.js'],
          });
          const ctx = await chrome.tabs.sendMessage(
            tab.id,
            { type: 'GET_CONTEXT_FOR_IMAGE', srcUrl: info.srcUrl },
            { frameId }
          );
          if (ctx) return ctx;
        } catch {
          // Restricted or unloaded frame; fall back to tab metadata.
        }
      }
    }
  }

  return {
    srcUrl: info.srcUrl || '',
    pageUrl,
    isRedditPage,
    title: isRedditPage ? core.cleanRedditTitle(tab?.title || '', 'document-title') : '',
    subreddit: '',
    domOriginalUrl: '',
    referrerPermalink: '',
    referrerUrl: '',
  };
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== MENU_ID || !info.srcUrl) return;

  setBadge('...', '#00b0ff');
  pendingOffscreenOps += 1;
  let preparedBlobUrl = '';

  try {
    const settings = await getSettings();
    const ctx = await getContextForClick(tab, info);
    const pageUrl = ctx.pageUrl || info.pageUrl || (tab && tab.url) || '';
    const srcUrl = info.srcUrl || ctx.srcUrl || '';

    let title = ctx.title || '';
    let subreddit = ctx.subreddit || '';

    if (!title && ctx.referrerPermalink) {
      const jsonInfo = await fetchRedditJsonTitle(ctx.referrerPermalink);
      if (jsonInfo) {
        title = jsonInfo.title || title;
        subreddit = jsonInfo.subreddit || subreddit;
      }
    }

    const candidates = core.buildCandidateUrls({
      srcUrl,
      pageUrl,
      domOriginalUrl: ctx.domOriginalUrl || '',
    });

    await ensureOffscreenDocument();
    const prep = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'FETCH_AND_PREPARE_JPEG',
      candidates,
      jpegQuality: settings.jpegQuality,
    });

    if (!prep || !prep.ok || !prep.blobUrl) {
      throw new Error(prep?.error || 'Could not retrieve image bytes');
    }

    preparedBlobUrl = prep.blobUrl;

    const filename = core.buildDownloadFilename({
      title,
      subreddit,
      includeSubreddit: settings.includeSubreddit,
      srcUrl,
      pageUrl: ctx.referrerUrl || pageUrl,
      isRedditPage: ctx.isRedditPage,
    });

    const downloadOpts = {
      url: prep.blobUrl,
      filename,
      conflictAction: 'uniquify',
    };
    if (settings.downloadPrompt === 'ask') {
      downloadOpts.saveAs = true;
    } else if (settings.downloadPrompt === 'direct') {
      downloadOpts.saveAs = false;
    }

    const downloadId = await chrome.downloads.download(downloadOpts);
    activeBlobDownloads.set(downloadId, prep.blobUrl);
    await chrome.storage.session.set({ [`blobDownload_${downloadId}`]: prep.blobUrl });
    preparedBlobUrl = '';

    await saveLastResult({
      ok: true,
      filename,
      wasTranscoded: Boolean(prep.wasTranscoded),
      originalFormat: prep.originalFormat || 'jpeg',
      byteLength: prep.byteLength || 0,
      width: prep.width || null,
      height: prep.height || null,
      sourceUrl: prep.sourceUrl || srcUrl,
      title,
    });

    if (prep.wasTranscoded) {
      setBadge('CVT', '#ffb300', 3500);
    } else {
      setBadge('JPG', '#00c853', 3500);
    }

    // Handle downloads that complete synchronously before onChanged listener fires.
    try {
      const [item] = await chrome.downloads.search({ id: downloadId });
      if (item && (item.state === 'complete' || item.state === 'interrupted')) {
        await cleanupFinishedDownload(downloadId, prep.blobUrl);
      }
    } catch {
      // Ignore search failure; onChanged or TTL fallback handles cleanup.
    }
  } catch (err) {
    if (preparedBlobUrl) {
      await revokeBlobUrl(preparedBlobUrl);
    }
    await saveLastResult({
      ok: false,
      error: err && err.message ? err.message : 'Download failed',
      sourceUrl: info.srcUrl || '',
    });
    setBadge('!', '#ff1744', 4500);
  } finally {
    pendingOffscreenOps = Math.max(0, pendingOffscreenOps - 1);
    await maybeCloseOffscreenDocument();
  }
});
