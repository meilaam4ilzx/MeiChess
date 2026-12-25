// Service worker bridge between the chess tab (content.js) and the Stockfish offscreen worker.
// Keeps tabId in session storage because MV3 suspends idle service workers after ~30s.

let creatingOffscreen = null;
let lastTabId = null;
let latestAnalyze = null;

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL('offscreen.html')],
  });
  if (contexts.length > 0) {
    return;
  }

  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }

  creatingOffscreen = chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['WORKERS'],
    justification: 'Run Stockfish 19 WASM Web Worker outside page CSP.',
  });

  try {
    await creatingOffscreen;
  } finally {
    creatingOffscreen = null;
  }
}

function dispatchToOffscreen(payload) {
  // Ignore errors here when offscreen.js is still booting; OFFSCREEN_READY will flush latestAnalyze.
  return chrome.runtime.sendMessage(payload).catch(() => {});
}

async function resolveTabId() {
  if (lastTabId !== null) return lastTabId;
  try {
    const res = await chrome.storage.session.get(['lastTabId']);
    if (res?.lastTabId) {
      lastTabId = res.lastTabId;
      return lastTabId;
    }
  } catch {
    // Session storage might be unavailable in older Chromium builds.
  }
  return null;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'ANALYZE') {
    if (sender.tab?.id) {
      lastTabId = sender.tab.id;
      chrome.storage.session?.set({ lastTabId }).catch(() => {});
    }

    latestAnalyze = {
      target: 'offscreen',
      type: 'ANALYZE',
      fen: msg.fen,
      reqId: msg.reqId || 0,
      premove: Boolean(msg.premove),
      maxMoveTimeMs: Number(msg.maxMoveTimeMs) || 0,
      multiPv: msg.multiPv,
      depth: msg.depth,
      style: msg.style || 'gm',
      turbo: Boolean(msg.turbo),
      threatArrow: msg.threatArrow !== false,
      elo: Number(msg.elo) || 3200,
      cloudBook: msg.cloudBook || 'off',
      polyglotMode: msg.polyglotMode || 'best',
      activeBookId: msg.activeBookId || null,
    };

    ensureOffscreen()
      .then(() => dispatchToOffscreen(latestAnalyze))
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === 'STOP') {
    latestAnalyze = null;
    chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL('offscreen.html')],
    }).then((contexts) => {
      if (contexts.length > 0) {
        dispatchToOffscreen({ target: 'offscreen', type: 'STOP' });
      }
    }).catch(() => {});
    return false;
  }

  if (msg.target === 'background' && msg.type === 'OFFSCREEN_READY') {
    if (latestAnalyze) {
      dispatchToOffscreen(latestAnalyze);
    }
    return false;
  }

  if (msg.type === 'CLASSIFY_MOVE') {
    if (sender.tab?.id) {
      lastTabId = sender.tab.id;
      chrome.storage.session?.set({ lastTabId }).catch(() => {});
    }
    ensureOffscreen()
      .then(() => dispatchToOffscreen({ ...msg, target: 'offscreen' }))
      .catch(() => {});
    return false;
  }

  if (msg.type === 'BOOKS_UPDATED') {
    chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL('offscreen.html')],
    }).then((contexts) => {
      if (contexts.length > 0) {
        dispatchToOffscreen({ target: 'offscreen', type: 'BOOKS_UPDATED' });
      }
    }).catch(() => {});

    chrome.tabs.query({ url: ['*://*.chess.com/*', '*://*.lichess.org/*'] }, (tabs) => {
      for (const tab of tabs || []) {
        chrome.tabs.sendMessage(tab.id, { type: 'BOOKS_UPDATED' }).catch(() => {});
      }
    });
    return false;
  }

  if (msg.target === 'background' && (
    msg.type === 'COACH_UPDATE' ||
    msg.type === 'ENGINE_STATUS' ||
    msg.type === 'BOOK_RESULT' ||
    msg.type === 'THREAT_UPDATE' ||
    msg.type === 'MOVE_CLASSIFIED' ||
    msg.type === 'SF_BEST_UPDATE' ||
    msg.type === 'PREMOVE_UPDATE' ||
    msg.type === 'SYZYGY_RESULT'
  )) {
    resolveTabId().then((tabId) => {
      if (tabId !== null) {
        chrome.tabs.sendMessage(tabId, msg).catch(() => {});
      }
    });
    return false;
  }
});
