importScripts('core.js');

const core = globalThis.RedditJpegCore;
const MENU_ID = 'reddit-jpeg-saver-download';
const OFFSCREEN_PATH = 'offscreen.html';
const NATIVE_HOST_NAME = 'com.yuup.reddit_jpeg_saver';
const DEFAULT_SETTINGS = {
  saveLocation: 'pictures',
  downloadPrompt: 'default',
  includeSubreddit: false,
  unlockRightClick: true,
  jpegQuality: 0.95,
};

let creatingOffscreenPromise = null;
let menuSyncPromise = Promise.resolve();
let pendingOffscreenOps = 0;
let badgeTimer = null;
const activeBlobDownloads = new Map();
const pendingFilenamesByBlobUrl = new Map();
const pendingFilenamesById = new Map();

function ensureContextMenu() {
  menuSyncPromise = menuSyncPromise
    .then(
      () =>
        new Promise((resolve) => {
          chrome.contextMenus.removeAll(() => {
            void chrome.runtime.lastError;
            chrome.contextMenus.create(
              {
                id: MENU_ID,
                title: 'Save image as original JPEG',
                // Chromium requires 'all' for <canvas> elements (e.g. Artsy OpenSeadragon DeepZoom),
                // because media_type == kCanvas does not match 'image', 'page', or 'link'.
                contexts: ['all'],
              },
              () => {
                void chrome.runtime.lastError;
                resolve();
              }
            );
          });
        })
    )
    .catch(() => {});
  return menuSyncPromise;
}

async function injectIntoExistingTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: ['https://*/*', 'http://*/*'] });
    await Promise.all(
      tabs.map((tab) => {
        if (!tab || typeof tab.id !== 'number' || tab.id < 0) return Promise.resolve();
        return chrome.scripting
          .executeScript({
            target: { tabId: tab.id, allFrames: true },
            files: ['core.js', 'content.js'],
          })
          .catch(() => {});
      })
    );
  } catch {
    // Ignore restricted tab query errors.
  }
}

chrome.runtime.onInstalled.addListener(() => {
  ensureContextMenu();
  void injectIntoExistingTabs();
});
chrome.runtime.onStartup.addListener(ensureContextMenu);

// Defend our download filename against other extensions (e.g. Imageye) that listen
// to onDeterminingFilename and call suggest() with no arguments, which otherwise
// causes Chromium to drop chrome.downloads.download's `filename` parameter.
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (item.byExtensionId !== chrome.runtime.id) {
    suggest();
    return;
  }
  const desired =
    pendingFilenamesByBlobUrl.get(item.finalUrl) ||
    pendingFilenamesByBlobUrl.get(item.url) ||
    pendingFilenamesById.get(item.id);
  if (desired) {
    suggest({ filename: desired, conflictAction: 'uniquify' });
  } else {
    suggest();
  }
});

function setBadge(text, color, autoClearMs = 0) {
  if (badgeTimer) {
    clearTimeout(badgeTimer);
    badgeTimer = null;
  }
  chrome.action.setBadgeText({ text }).catch(() => {});
  if (color) {
    chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
  }
  if (autoClearMs > 0) {
    badgeTimer = setTimeout(() => {
      chrome.action.setBadgeText({ text: '' }).catch(() => {});
      badgeTimer = null;
    }, autoClearMs);
  }
}

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return {
    saveLocation: stored.saveLocation || 'pictures',
    downloadPrompt: stored.downloadPrompt || 'default',
    includeSubreddit: Boolean(stored.includeSubreddit),
    unlockRightClick: stored.unlockRightClick !== false,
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

async function notifyTabToast(tab, payload) {
  if (!tab || typeof tab.id !== 'number' || tab.id < 0) return;
  try {
    await chrome.tabs.sendMessage(tab.id, {
      type: 'SHOW_SAVE_TOAST',
      ...payload,
    });
  } catch {
    // Restricted tab without content script; toolbar badge still shows status.
  }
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
        'Fetch original non-WebP image bytes, convert to JPEG when needed, and prepare downloadable blobs.',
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
  pendingFilenamesById.delete(downloadId);
  if (blobUrl) {
    pendingFilenamesByBlobUrl.delete(blobUrl);
  }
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

async function saveViaNativeHost({ filename, base64Data, directory }) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendNativeMessage(
        NATIVE_HOST_NAME,
        {
          action: 'save_jpeg',
          directory,
          filename,
          base64Data,
        },
        (resp) => {
          const err = chrome.runtime.lastError;
          if (err) {
            resolve({ ok: false, unavailable: true, error: err.message });
            return;
          }
          if (!resp || !resp.ok) {
            resolve({
              ok: false,
              unavailable: false,
              error: resp?.error || 'Native host returned an error',
            });
            return;
          }
          resolve(resp);
        }
      );
    } catch (err) {
      resolve({
        ok: false,
        unavailable: true,
        error: err && err.message ? err.message : 'Native messaging error',
      });
    }
  });
}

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

async function getContextForClick(tab, { srcUrl = '', frameId = 0, pageUrl = '', usePrimaryPageImage = false }) {
  const effectivePageUrl = pageUrl || (tab && tab.url) || '';
  let isRedditPage = false;
  let isHttpPage = false;
  try {
    const parsed = new URL(effectivePageUrl);
    isRedditPage = core.isRedditHost(parsed.hostname);
    isHttpPage = parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    isRedditPage = false;
  }

  const msgPayload = usePrimaryPageImage
    ? { type: 'GET_PRIMARY_PAGE_IMAGE' }
    : { type: 'GET_CONTEXT_FOR_IMAGE', srcUrl };

  if (tab && typeof tab.id === 'number' && tab.id >= 0) {
    try {
      const ctx = await chrome.tabs.sendMessage(tab.id, msgPayload, { frameId });
      if (ctx) return ctx;
    } catch {
      if (isHttpPage) {
        try {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id, frameIds: [frameId] },
            files: ['core.js', 'content.js'],
          });
          const ctx = await chrome.tabs.sendMessage(tab.id, msgPayload, { frameId });
          if (ctx) return ctx;
        } catch {
          // Restricted or unloaded frame; fall back to tab metadata.
        }
      }
    }
  }

  return {
    srcUrl,
    bestSrcsetUrl: '',
    pageUrl: effectivePageUrl,
    isRedditPage,
    preferTitle: false,
    title: isRedditPage ? core.cleanRedditTitle(tab?.title || '', 'document-title') : tab?.title || '',
    subreddit: '',
    domOriginalUrl: '',
    referrerPermalink: '',
    referrerUrl: '',
  };
}

async function executeImageSave({
  tab,
  infoSrcUrl = '',
  frameId = 0,
  infoPageUrl = '',
  usePrimaryPageImage = false,
}) {
  setBadge('...', '#00b0ff');
  pendingOffscreenOps += 1;
  let preparedBlobUrl = '';

  try {
    const settings = await getSettings();
    const ctx = await getContextForClick(tab, {
      srcUrl: infoSrcUrl,
      frameId,
      pageUrl: infoPageUrl,
      usePrimaryPageImage,
    });
    const pageUrl = ctx.pageUrl || infoPageUrl || (tab && tab.url) || '';
    const srcUrl = infoSrcUrl || ctx.srcUrl || '';
    const bestSrcsetUrl = ctx.bestSrcsetUrl || '';
    const domOriginalUrl = ctx.domOriginalUrl || '';

    if (!srcUrl && !bestSrcsetUrl && !domOriginalUrl) {
      const errMsg = usePrimaryPageImage
        ? 'No artwork or large image found on this page'
        : 'No image found at right-click position';
      await saveLastResult({ ok: false, error: errMsg, sourceUrl: '' });
      await notifyTabToast(tab, { ok: false, error: errMsg });
      setBadge('!', '#ff1744', 3500);
      return { ok: false, error: errMsg };
    }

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
      domOriginalUrl,
      bestSrcsetUrl,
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
      srcUrl: srcUrl || bestSrcsetUrl || domOriginalUrl,
      pageUrl: ctx.referrerUrl || pageUrl,
      isRedditPage: ctx.isRedditPage,
      preferTitle: Boolean(ctx.preferTitle),
    });

    // Primary path: write directly into ~/Pictures via native messaging host.
    if (settings.saveLocation === 'pictures' && prep.base64Data) {
      const nativeResp = await saveViaNativeHost({
        filename,
        base64Data: prep.base64Data,
        directory: 'pictures',
      });

      if (nativeResp && nativeResp.ok) {
        await revokeBlobUrl(prep.blobUrl);
        preparedBlobUrl = '';

        const finalName = nativeResp.filename || filename;
        const displayDir = nativeResp.displayDir || '~/Pictures';

        await saveLastResult({
          ok: true,
          filename: finalName,
          savedPath: nativeResp.savedPath || '',
          displayDir,
          savedVia: 'native-pictures',
          wasTranscoded: Boolean(prep.wasTranscoded),
          originalFormat: prep.originalFormat || 'jpeg',
          byteLength: prep.byteLength || nativeResp.byteLength || 0,
          width: prep.width || null,
          height: prep.height || null,
          sourceUrl: prep.sourceUrl || srcUrl,
          title,
        });

        await notifyTabToast(tab, {
          ok: true,
          filename: finalName,
          displayDir,
          wasTranscoded: Boolean(prep.wasTranscoded),
          originalFormat: prep.originalFormat || 'jpeg',
          byteLength: prep.byteLength || 0,
        });

        if (prep.wasTranscoded) {
          setBadge('CVT', '#ffb300', 3500);
        } else {
          setBadge('JPG', '#00c853', 3500);
        }
        return { ok: true, filename: finalName, displayDir };
      }
    }

    // Fallback / Chrome Downloads path (protected by onDeterminingFilename listener).
    pendingFilenamesByBlobUrl.set(prep.blobUrl, filename);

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
    pendingFilenamesById.set(downloadId, filename);
    activeBlobDownloads.set(downloadId, prep.blobUrl);
    await chrome.storage.session.set({ [`blobDownload_${downloadId}`]: prep.blobUrl });
    preparedBlobUrl = '';

    await saveLastResult({
      ok: true,
      filename,
      displayDir: 'Downloads',
      savedVia: 'chrome-downloads',
      wasTranscoded: Boolean(prep.wasTranscoded),
      originalFormat: prep.originalFormat || 'jpeg',
      byteLength: prep.byteLength || 0,
      width: prep.width || null,
      height: prep.height || null,
      sourceUrl: prep.sourceUrl || srcUrl,
      title,
    });

    await notifyTabToast(tab, {
      ok: true,
      filename,
      displayDir: 'Downloads',
      wasTranscoded: Boolean(prep.wasTranscoded),
      originalFormat: prep.originalFormat || 'jpeg',
      byteLength: prep.byteLength || 0,
    });

    if (prep.wasTranscoded) {
      setBadge('CVT', '#ffb300', 3500);
    } else {
      setBadge('JPG', '#00c853', 3500);
    }

    try {
      const [item] = await chrome.downloads.search({ id: downloadId });
      if (item && (item.state === 'complete' || item.state === 'interrupted')) {
        await cleanupFinishedDownload(downloadId, prep.blobUrl);
      }
    } catch {
      // Ignore search failure; onChanged or TTL fallback handles cleanup.
    }
    return { ok: true, filename, displayDir: 'Downloads' };
  } catch (err) {
    if (preparedBlobUrl) {
      pendingFilenamesByBlobUrl.delete(preparedBlobUrl);
      await revokeBlobUrl(preparedBlobUrl);
    }
    const errMsg = err && err.message ? err.message : 'Download failed';
    await saveLastResult({
      ok: false,
      error: errMsg,
      sourceUrl: infoSrcUrl || '',
    });
    await notifyTabToast(tab, {
      ok: false,
      error: errMsg,
    });
    setBadge('!', '#ff1744', 4500);
    return { ok: false, error: errMsg };
  } finally {
    pendingOffscreenOps = Math.max(0, pendingOffscreenOps - 1);
    await maybeCloseOffscreenDocument();
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID) return;
  void executeImageSave({
    tab,
    infoSrcUrl: info.srcUrl || '',
    frameId: typeof info.frameId === 'number' ? info.frameId : 0,
    infoPageUrl: info.pageUrl || '',
    usePrimaryPageImage: false,
  });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.type !== 'SAVE_ACTIVE_TAB_IMAGE') return false;
  chrome.tabs
    .query({ active: true, currentWindow: true })
    .then(([tab]) =>
      executeImageSave({
        tab,
        infoSrcUrl: '',
        frameId: 0,
        infoPageUrl: tab?.url || '',
        usePrimaryPageImage: true,
      })
    )
    .then(sendResponse)
    .catch((err) => {
      sendResponse({ ok: false, error: err && err.message ? err.message : 'Save failed' });
    });
  return true;
});
