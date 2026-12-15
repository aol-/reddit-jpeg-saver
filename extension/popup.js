(() => {
  'use strict';

  const DEFAULT_SETTINGS = {
    downloadPrompt: 'default',
    includeSubreddit: false,
    jpegQuality: 0.95,
  };

  const downloadPromptEl = document.getElementById('downloadPrompt');
  const includeSubredditEl = document.getElementById('includeSubreddit');
  const jpegQualityEl = document.getElementById('jpegQuality');
  const lastResultBox = document.getElementById('lastResultBox');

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
      lastResultBox.textContent = 'No images saved yet.';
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
    nameEl.textContent = result.filename || 'image.jpg';

    const metaEl = document.createElement('div');
    metaEl.className = 'status-meta';

    const pill = document.createElement('span');
    if (result.wasTranscoded) {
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

  async function loadInitialState() {
    const data = await chrome.storage.local.get({
      ...DEFAULT_SETTINGS,
      lastResult: null,
    });

    downloadPromptEl.value = data.downloadPrompt || 'default';
    includeSubredditEl.checked = Boolean(data.includeSubreddit);
    jpegQualityEl.value = String(Number(data.jpegQuality) || 0.95);
    renderLastResult(data.lastResult);
  }

  function saveSettings() {
    chrome.storage.local.set({
      downloadPrompt: downloadPromptEl.value,
      includeSubreddit: includeSubredditEl.checked,
      jpegQuality: Number(jpegQualityEl.value) || 0.95,
    });
  }

  downloadPromptEl.addEventListener('change', saveSettings);
  includeSubredditEl.addEventListener('change', saveSettings);
  jpegQualityEl.addEventListener('change', saveSettings);

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes.lastResult) {
      renderLastResult(changes.lastResult.newValue);
    }
  });

  loadInitialState();
})();
