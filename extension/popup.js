(() => {
  'use strict';

  const NATIVE_HOST_NAME = 'com.yuup.reddit_jpeg_saver';
  const DEFAULT_SETTINGS = {
    saveLocation: 'pictures',
    downloadPrompt: 'default',
    includeSubreddit: false,
    unlockRightClick: true,
    jpegQuality: 0.95,
  };

  const saveLocationEl = document.getElementById('saveLocation');
  const downloadPromptEl = document.getElementById('downloadPrompt');
  const includeSubredditEl = document.getElementById('includeSubreddit');
  const unlockRightClickEl = document.getElementById('unlockRightClick');
  const jpegQualityEl = document.getElementById('jpegQuality');
  const lastResultBox = document.getElementById('lastResultBox');
  const nativeHostRow = document.getElementById('nativeHostRow');
  const savePageBtn = document.getElementById('savePageBtn');
  const saveVideoBtn = document.getElementById('saveVideoBtn');

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function renderLastResult(result) {
    lastResultBox.innerHTML = '';
    if (!result) {
      lastResultBox.className = 'status-empty';
      lastResultBox.textContent = 'No images or videos saved yet.';
      return;
    }

    lastResultBox.className = '';

    if (!result.ok) {
      const errPill = document.createElement('span');
      errPill.className = 'pill pill-red';
      errPill.textContent = 'ERROR';

      const msg = document.createElement('div');
      msg.className = 'status-filename';
      msg.style.marginTop = '6px';
      msg.textContent = result.error || 'Download failed';

      lastResultBox.appendChild(errPill);
      lastResultBox.appendChild(msg);
      return;
    }

    const nameEl = document.createElement('div');
    nameEl.className = 'status-filename';
    const dirPrefix = result.displayDir ? `${result.displayDir}/` : '';
    const defaultName = result.mediaKind === 'video' ? 'video.mp4' : 'image.jpg';
    nameEl.textContent = `${dirPrefix}${result.filename || defaultName}`;

    const metaEl = document.createElement('div');
    metaEl.className = 'status-meta';

    const pill = document.createElement('span');
    if (result.mediaKind === 'video') {
      pill.className = 'pill pill-cyan';
      const fmt = String(result.videoFormat || 'mp4').toUpperCase();
      pill.textContent = `SHORT VIDEO \u2014 ${fmt}`;
    } else if (result.wasTranscoded) {
      pill.className = 'pill pill-amber';
      const orig = String(result.originalFormat || 'image').toUpperCase();
      pill.textContent = `CONVERTED ${orig} \u2192 JPEG`;
    } else {
      pill.className = 'pill pill-green';
      pill.textContent = 'ORIGINAL JPEG \u2014 UNTOUCHED';
    }
    metaEl.appendChild(pill);

    const sizeText = formatBytes(result.byteLength);
    if (sizeText) {
      const sizeEl = document.createElement('span');
      sizeEl.textContent = sizeText;
      metaEl.appendChild(sizeEl);
    }

    if (result.width && result.height) {
      const dimEl = document.createElement('span');
      dimEl.textContent = `${result.width}\u00d7${result.height}`;
      metaEl.appendChild(dimEl);
    }

    lastResultBox.appendChild(nameEl);
    lastResultBox.appendChild(metaEl);
  }

  function checkNativeHostStatus() {
    chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action: 'ping' }, (resp) => {
      const err = chrome.runtime.lastError;
      nativeHostRow.innerHTML = '';
      if (!err && resp && resp.ok) {
        const label = document.createElement('span');
        const picDir = resp.picturesDisplayDir || '~/Pictures';
        const vidDir = resp.videosDisplayDir || '~/Videos';
        label.textContent = `${picDir} \u2022 ${vidDir}`;
        const pill = document.createElement('span');
        pill.className = 'pill pill-green';
        pill.textContent = 'DIRECT SAVE ACTIVE';
        nativeHostRow.appendChild(label);
        nativeHostRow.appendChild(pill);
      } else {
        const label = document.createElement('span');
        label.className = 'status-empty';
        label.textContent = 'Run ./install-native-host.sh for direct save';
        const pill = document.createElement('span');
        pill.className = 'pill pill-muted';
        pill.textContent = 'DOWNLOADS FALLBACK';
        nativeHostRow.appendChild(label);
        nativeHostRow.appendChild(pill);
      }
    });
  }

  async function loadInitialState() {
    const data = await chrome.storage.local.get({
      ...DEFAULT_SETTINGS,
      lastResult: null,
    });

    saveLocationEl.value = data.saveLocation || 'pictures';
    downloadPromptEl.value = data.downloadPrompt || 'default';
    includeSubredditEl.checked = Boolean(data.includeSubreddit);
    unlockRightClickEl.checked = data.unlockRightClick !== false;
    jpegQualityEl.value = String(Number(data.jpegQuality) || 0.95);
    renderLastResult(data.lastResult);
    checkNativeHostStatus();
  }

  function saveSettings() {
    chrome.storage.local.set({
      saveLocation: saveLocationEl.value,
      downloadPrompt: downloadPromptEl.value,
      includeSubreddit: includeSubredditEl.checked,
      unlockRightClick: unlockRightClickEl.checked,
      jpegQuality: Number(jpegQualityEl.value) || 0.95,
    });
  }

  saveLocationEl.addEventListener('change', saveSettings);
  downloadPromptEl.addEventListener('change', saveSettings);
  includeSubredditEl.addEventListener('change', saveSettings);
  unlockRightClickEl.addEventListener('change', saveSettings);
  jpegQualityEl.addEventListener('change', saveSettings);

  if (savePageBtn) {
    savePageBtn.addEventListener('click', () => {
      savePageBtn.disabled = true;
      savePageBtn.textContent = 'Saving JPEG...';
      chrome.runtime.sendMessage({ type: 'SAVE_ACTIVE_TAB_IMAGE' }, (resp) => {
        void chrome.runtime.lastError;
        savePageBtn.disabled = false;
        savePageBtn.textContent = resp && resp.ok ? 'Saved JPEG!' : 'Save Image (.jpg)';
      });
    });
  }

  if (saveVideoBtn) {
    saveVideoBtn.addEventListener('click', () => {
      saveVideoBtn.disabled = true;
      saveVideoBtn.textContent = 'Saving Video...';
      chrome.runtime.sendMessage({ type: 'SAVE_ACTIVE_TAB_VIDEO' }, (resp) => {
        void chrome.runtime.lastError;
        saveVideoBtn.disabled = false;
        saveVideoBtn.textContent = resp && resp.ok ? 'Saved Video!' : 'Save Video (.mp4)';
      });
    });
  }

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes.lastResult) {
      renderLastResult(changes.lastResult.newValue);
    }
  });

  loadInitialState();
})();
