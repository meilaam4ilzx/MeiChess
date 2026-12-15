// MeiChess page bridge — runs in the page's MAIN world on Chess.com.
// Mirrors the authoritative game FEN and player color out to DOM attributes
// so the isolated content script can read PixiJS/WebGL canvas boards cleanly.

(() => {
  const ATTR_FEN = 'data-meichess-fen';
  const ATTR_SIDE = 'data-meichess-playing-as';
  let lastUrl = location.href;
  let missingSince = 0;

  function clearAttrs() {
    const root = document.documentElement;
    if (root.hasAttribute(ATTR_FEN)) root.removeAttribute(ATTR_FEN);
    if (root.hasAttribute(ATTR_SIDE)) root.removeAttribute(ATTR_SIDE);
  }

  function findGameObject() {
    if (window.game && typeof window.game.getFEN === 'function') {
      return window.game;
    }
    const boards = document.querySelectorAll('wc-chess-board, chess-board');
    for (const b of boards) {
      if (b?.game && typeof b.game.getFEN === 'function') {
        return b.game;
      }
    }
    return null;
  }

  function normalizeSide(raw) {
    if (raw === 1 || raw === '1' || raw === 'w' || raw === 'white') return 'w';
    if (raw === 2 || raw === '2' || raw === 'b' || raw === 'black') return 'b';
    return '';
  }

  function sync() {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      missingSince = 0;
      clearAttrs();
    }

    const game = findGameObject();
    if (!game) {
      if (!missingSince) missingSince = Date.now();
      if (Date.now() - missingSince > 1500) {
        clearAttrs();
      }
      return;
    }

    missingSince = 0;
    const root = document.documentElement;

    try {
      const fen = game.getFEN();
      if (typeof fen === 'string' && fen.includes('/')) {
        if (root.getAttribute(ATTR_FEN) !== fen) {
          root.setAttribute(ATTR_FEN, fen);
        }
      }
    } catch {}

    try {
      if (typeof game.getPlayingAs === 'function') {
        const side = normalizeSide(game.getPlayingAs());
        if (side && root.getAttribute(ATTR_SIDE) !== side) {
          root.setAttribute(ATTR_SIDE, side);
        }
      }
    } catch {}
  }

  setInterval(sync, 160);
  sync();
})();
