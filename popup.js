// Controls the toolbar popup UI and pushes updates immediately to the active chess tab.

const defaults = {
  enabled: true,
  showHud: true,
  threatArrow: true,
  moveClassify: true,
  turbo: false,
  soundAlert: true,
  suggestPremove: true,
  syzygy: true,
  tacticalScan: true,
  timeTrouble: true,
  arrowEffect: 'smooth',
  elo: 3200,
  side: 'auto',
  multiPv: 1,
  style: 'gm',
  depth: 16,
  whiteOpening: 'auto',
  blackOpening: 'auto',
};

const defaultBookConfig = {
  activeBookId: null,
  polyglotMode: 'best',
  cloudBook: 'off',
};

let state = { ...defaults };
let bookConfig = { ...defaultBookConfig };

const checkboxKeys = ['enabled', 'showHud', 'threatArrow', 'moveClassify', 'turbo', 'soundAlert', 'suggestPremove', 'syzygy', 'tacticalScan', 'timeTrouble'];
const whiteOpeningEl = document.getElementById('whiteOpening');
const blackOpeningEl = document.getElementById('blackOpening');
const cloudBookEl = document.getElementById('cloudBook');
const manageBooksBtn = document.getElementById('manageBooksBtn');
const binStatusEl = document.getElementById('binStatus');
const eloSlider = document.getElementById('eloSlider');
const eloValEl = document.getElementById('eloVal');
const eloLegendEl = document.getElementById('eloLegend');

function renderEloLabel(elo) {
  const val = Number(elo) || 3200;
  if (val >= 3200) {
    eloValEl.textContent = 'Max (Stockfish 19)';
    eloValEl.classList.remove('limited');
    eloLegendEl.innerHTML =
      '<span class="elo-leg-item"><span class="leg-dot green"></span><span>Stockfish Max (1 arrow)</span></span>';
  } else {
    eloValEl.textContent = `Elo ${val}`;
    eloValEl.classList.add('limited');
    eloLegendEl.innerHTML =
      `<span class="elo-leg-item"><span class="leg-dot purple"></span><span>Elo ${val}</span></span>` +
      '<span class="elo-leg-item"><span class="leg-dot green"></span><span>Stockfish (1 if same)</span></span>';
  }
}

function populateOpenings() {
  const metas = window.SF_OPENINGS_META || [];
  for (const item of metas) {
    const opt = document.createElement('option');
    opt.value = item.id;
    opt.textContent = item.name;
    if (item.side === 'w') {
      whiteOpeningEl.appendChild(opt);
    } else {
      blackOpeningEl.appendChild(opt);
    }
  }
}

function setActiveGroup(groupId, value) {
  const group = document.getElementById(groupId);
  if (!group) return;
  group.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.val === String(value));
  });
}

function pushSettingsToActiveTab() {
  try {
    chrome.tabs.query({ url: ['*://*.chess.com/*', '*://*.lichess.org/*'] }, (tabs) => {
      if (chrome.runtime.lastError || !tabs?.length) return;
      for (const tab of tabs) {
        chrome.tabs.sendMessage(tab.id, {
          type: 'SETTINGS_SYNC',
          sfSettings: state,
          sfBookConfig: bookConfig,
        }).catch(() => {});
      }
    });
  } catch {}
}

function save() {
  chrome.storage.local.set({ sfSettings: state });
  pushSettingsToActiveTab();
}

function saveBookConfig() {
  chrome.storage.local.set({ sfBookConfig: bookConfig });
  pushSettingsToActiveTab();
}

async function refreshBinStatus() {
  if (!globalThis.SF_BOOK_STORE) return;
  try {
    const books = await globalThis.SF_BOOK_STORE.listBooks();
    const active = books.find((b) => b.id === bookConfig.activeBookId);
    if (active) {
      binStatusEl.textContent = active.name;
      binStatusEl.title = `${active.name} (${active.entriesCount.toLocaleString()} entries)`;
      binStatusEl.classList.add('has-book');
    } else {
      binStatusEl.textContent = books.length ? `${books.length} saved` : 'None';
      binStatusEl.title = books.length ? 'No active book selected' : 'Click to upload .bin or .pgn book';
      binStatusEl.classList.remove('has-book');
    }
  } catch {
    binStatusEl.textContent = 'None';
  }
}

populateOpenings();

function syncUiFromState() {
  for (const key of checkboxKeys) {
    const el = document.getElementById(key);
    if (el) el.checked = Boolean(state[key]);
  }
  whiteOpeningEl.value = state.whiteOpening || 'auto';
  blackOpeningEl.value = state.blackOpening || 'auto';
  cloudBookEl.value = bookConfig.cloudBook || 'off';
  eloSlider.value = String(state.elo || 3200);
  renderEloLabel(state.elo || 3200);

  setActiveGroup('sideGroup', state.side);
  setActiveGroup('styleGroup', state.style);
  setActiveGroup('multiPvGroup', state.multiPv);
  setActiveGroup('depthGroup', state.depth);
  setActiveGroup('effectGroup', state.arrowEffect || 'smooth');
  refreshBinStatus();
}

chrome.storage.local.get(['sfSettings', 'sfBookConfig'], (res) => {
  state = { ...defaults, ...(res.sfSettings || {}) };
  bookConfig = { ...defaultBookConfig, ...(res.sfBookConfig || {}) };
  syncUiFromState();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  let dirty = false;
  if (changes.sfSettings?.newValue) {
    state = { ...defaults, ...changes.sfSettings.newValue };
    dirty = true;
  }
  if (changes.sfBookConfig?.newValue) {
    bookConfig = { ...defaultBookConfig, ...changes.sfBookConfig.newValue };
    dirty = true;
  }
  if (dirty) syncUiFromState();
});

for (const key of checkboxKeys) {
  const el = document.getElementById(key);
  if (el) {
    el.addEventListener('change', () => {
      state[key] = el.checked;
      save();
    });
  }
}

whiteOpeningEl.addEventListener('change', () => {
  state.whiteOpening = whiteOpeningEl.value;
  save();
});

blackOpeningEl.addEventListener('change', () => {
  state.blackOpening = blackOpeningEl.value;
  save();
});

let eloSaveTimer = null;
eloSlider.addEventListener('input', () => {
  const val = Number(eloSlider.value) || 3200;
  state.elo = val;
  renderEloLabel(val);
  clearTimeout(eloSaveTimer);
  eloSaveTimer = setTimeout(() => save(), 50);
});
eloSlider.addEventListener('change', () => {
  clearTimeout(eloSaveTimer);
  state.elo = Number(eloSlider.value) || 3200;
  renderEloLabel(state.elo);
  save();
});

cloudBookEl.addEventListener('change', () => {
  bookConfig.cloudBook = cloudBookEl.value;
  saveBookConfig();
});

manageBooksBtn.addEventListener('click', () => {
  const url = chrome.runtime.getURL('books.html');
  chrome.tabs.create({ url });
});

function bindGroup(groupId, key, isNumber = false) {
  const group = document.getElementById(groupId);
  group.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state[key] = isNumber ? Number(btn.dataset.val) : btn.dataset.val;
      setActiveGroup(groupId, state[key]);
      save();
    });
  });
}

bindGroup('sideGroup', 'side', false);
bindGroup('styleGroup', 'style', false);
bindGroup('multiPvGroup', 'multiPv', true);
bindGroup('depthGroup', 'depth', true);
bindGroup('effectGroup', 'arrowEffect', false);
