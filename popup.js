// Controls the toolbar popup UI and pushes updates immediately to the active chess tab.

const defaults = {
  enabled: true,
  showHud: true,
  side: 'auto',
  multiPv: 1,
  style: 'gm',
  depth: 16,
  whiteOpening: 'auto',
  blackOpening: 'auto',
};

let state = { ...defaults };

const enabledEl = document.getElementById('enabled');
const showHudEl = document.getElementById('showHud');
const whiteOpeningEl = document.getElementById('whiteOpening');
const blackOpeningEl = document.getElementById('blackOpening');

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

function save() {
  chrome.storage.local.set({ sfSettings: state });

  // Also notify the active tab directly so changes apply without waiting for storage events.
  try {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (chrome.runtime.lastError || !tabs?.length) return;
      chrome.tabs.sendMessage(tabs[0].id, { type: 'SETTINGS_SYNC', sfSettings: state }).catch(() => {});
    });
  } catch {}
}

populateOpenings();

chrome.storage.local.get(['sfSettings'], (res) => {
  state = { ...defaults, ...(res.sfSettings || {}) };
  enabledEl.checked = state.enabled;
  showHudEl.checked = state.showHud;
  whiteOpeningEl.value = state.whiteOpening || 'auto';
  blackOpeningEl.value = state.blackOpening || 'auto';
  setActiveGroup('sideGroup', state.side);
  setActiveGroup('styleGroup', state.style);
  setActiveGroup('multiPvGroup', state.multiPv);
  setActiveGroup('depthGroup', state.depth);
});

enabledEl.addEventListener('change', () => {
  state.enabled = enabledEl.checked;
  save();
});

showHudEl.addEventListener('change', () => {
  state.showHud = showHudEl.checked;
  save();
});

whiteOpeningEl.addEventListener('change', () => {
  state.whiteOpening = whiteOpeningEl.value;
  save();
});

blackOpeningEl.addEventListener('change', () => {
  state.blackOpening = blackOpeningEl.value;
  save();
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
