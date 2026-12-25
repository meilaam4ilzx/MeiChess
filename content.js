// MeiChess content script — by meilaa_ck
// Reads live board state from Chess.com / Lichess, matches opening book lines,
// and draws SVG move arrows + a floating Shadow DOM HUD directly over the board.

(() => {
  const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const RANKS = ['8', '7', '6', '5', '4', '3', '2', '1'];

  let settings = {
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
    depth: 16,
    style: 'gm',
    whiteOpening: 'auto',
    blackOpening: 'auto',
  };

  const AUTO_PRIORITY = {
    w: [
      'fried_liver',
      'alien_gambit',
      'vienna_gambit',
      'kings_gambit',
      'danish_gambit',
      'halloween_gambit',
      'blackmar_diemer',
      'jerome_gambit',
      'london',
      'queens_gambit',
    ],
    b: [
      'caro_kann',
      'kings_indian',
      'sicilian_najdorf',
      'french_defense',
      'stafford_gambit',
      'englund_gambit',
      'rousseau_gambit',
      'albin_countergambit',
    ],
  };

  let bookConfig = {
    activeBookId: null,
    polyglotMode: 'best',
    cloudBook: 'off',
  };

  let lastBoardKey = '';
  let prevGrid = null;
  let lastEpSquare = '-';
  let lastTurn = 'w';
  let lastSentFen = '';
  let analyzeSeq = 0;
  let currentReqId = 0;
  let lastBridgeState = null;
  let lastAnalyzeSentAt = 0;
  let currentLines = [];
  let currentSfLine = null;
  let currentBookMove = null;
  let polyglotBookResult = null;
  let cloudBookResult = null;
  let currentThreatUci = '';
  let currentPremove = null; // { uci, oppBestUci, confidencePct, depth, scoreType, scoreVal }
  let currentPremoves = [];
  let premoveFinalReceived = false;
  let currentSyzygy = null; // { category, dtz, dtm, moves }
  let currentHangingSquares = []; // [{ sq, kind: 'target' | 'danger' }]
  let currentTimeModeTag = '';
  let gameMoves = [];
  let gameAccuracySamples = [];
  let ratedFensSet = new Set();
  let currentTrapTip = '';
  let prevPlayerSnapshot = null; // { placement, fen, bookUci, bestUci, bestCp, secondCp }
  let lastClassifiedMove = null; // { afterFen, toSq, code, symbol, label, color, cpLoss }
  let lastPlayedAudioFen = '';
  let lastAutoOpeningId = null;
  let lastDetectedOpeningName = '';
  let lastActiveBookLabel = '';
  let wasInBookThisGame = false;
  let bookStatus = 'none'; // 'none' | 'waiting' | 'active' | 'trouble' | 'ended'
  let engineStateText = 'Ready';
  let currentPlayerSide = 'w';

  // Render memoization to completely prevent DOM flicker
  let lastArrowRenderKey = '';
  let lastHudRenderKey = '';
  let lastRectKey = '';
  let animatedArrowsFen = '';
  let animatedArrowKeys = new Set();

  let svgOverlay = null;
  let hudHost = null;
  let hudShadow = null;
  let hudCollapsed = false;
  let boardRef = null;

  function hasExtensionContext() {
    try {
      return Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  }

  function safeSend(msg) {
    if (!hasExtensionContext()) {
      engineStateText = 'Reloaded — F5';
      return;
    }
    try {
      chrome.runtime.sendMessage(msg).catch(() => {});
    } catch {
      engineStateText = 'Reloaded — F5';
    }
  }

  function applySettingsUpdate(rawNext) {
    const prev = settings;
    const next = { ...settings, ...rawNext };
    const engineNeedsRerun =
      prev.enabled !== next.enabled ||
      prev.depth !== next.depth ||
      prev.style !== next.style ||
      prev.multiPv !== next.multiPv ||
      prev.side !== next.side ||
      prev.turbo !== next.turbo ||
      prev.threatArrow !== next.threatArrow ||
      prev.suggestPremove !== next.suggestPremove ||
      prev.syzygy !== next.syzygy ||
      prev.timeTrouble !== next.timeTrouble ||
      prev.elo !== next.elo;
    const openingChanged =
      prev.whiteOpening !== next.whiteOpening ||
      prev.blackOpening !== next.blackOpening;

    settings = next;
    if (!next.enabled) {
      currentThreatUci = '';
      currentPremove = null;
      currentPremoves = [];
    } else if (!next.suggestPremove) {
      currentPremove = null;
      currentPremoves = [];
    }
    if (openingChanged) {
      lastAutoOpeningId = null;
      lastDetectedOpeningName = '';
      lastActiveBookLabel = '';
      wasInBookThisGame = false;
    }
    if (engineNeedsRerun || (openingChanged && lastTurn !== currentPlayerSide)) {
      const hadSentFen = Boolean(lastSentFen);
      lastSentFen = '';
      if (hadSentFen && (!next.enabled || (lastTurn !== currentPlayerSide && !next.suggestPremove))) {
        safeSend({ type: 'STOP' });
      }
    }
    lastArrowRenderKey = '';
    lastHudRenderKey = '';
    tick();
  }

  function applyBookConfigUpdate(rawBook) {
    if (!rawBook) return;
    const prev = bookConfig;
    bookConfig = { ...bookConfig, ...rawBook };
    if (
      prev.activeBookId !== bookConfig.activeBookId ||
      prev.polyglotMode !== bookConfig.polyglotMode ||
      prev.cloudBook !== bookConfig.cloudBook
    ) {
      polyglotBookResult = null;
      cloudBookResult = null;
      lastSentFen = '';
      lastArrowRenderKey = '';
      lastHudRenderKey = '';
      tick();
    }
  }

  chrome.storage.local.get(['sfSettings', 'sfBookConfig'], (res) => {
    if (res.sfBookConfig) {
      bookConfig = { ...bookConfig, ...res.sfBookConfig };
    }
    if (res.sfSettings) {
      applySettingsUpdate(res.sfSettings);
    }
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName && areaName !== 'local') return;
    if (changes.sfBookConfig?.newValue) {
      applyBookConfigUpdate(changes.sfBookConfig.newValue);
    }
    if (changes.sfSettings?.newValue) {
      applySettingsUpdate(changes.sfSettings.newValue);
    }
  });

  function isLichess() {
    return location.hostname.includes('lichess.org');
  }

  function getBoardRect(board) {
    if (!board) return { left: 0, top: 0, width: 0, height: 0 };
    if (!isLichess()) {
      const sqCand = board.querySelector?.('.board-layout-pieces, canvas, .board');
      if (sqCand) {
        const cr = sqCand.getBoundingClientRect();
        if (cr.width >= 120 && cr.height >= 120 && Math.abs(cr.width - cr.height) <= 28) {
          return cr;
        }
      }
    }
    return board.getBoundingClientRect();
  }

  function findBoard() {
    const primarySel = isLichess() ? 'cg-board' : 'wc-chess-board, chess-board, #board-layout-chessboard';
    const primary = Array.from(document.querySelectorAll(primarySel));
    const candidates = primary.length
      ? primary
      : Array.from(document.querySelectorAll('.board-layout-chessboard, .board-layout-pieces, [class*="chessboard"], [class*="chess-board"], [role="grid"]'));

    let best = null;
    let bestArea = 0;
    for (const b of candidates) {
      const r = getBoardRect(b);
      if (r.width < 120 || r.height < 120) continue;
      // Fallback boards must be roughly square and contain pieces/tiles/canvas
      if (!primary.length) {
        if (Math.abs(r.width - r.height) > 28) continue;
        const innerCount = b.querySelectorAll('.piece, piece, [data-square], [class*="piece"], canvas').length;
        if (innerCount === 0 && b.tagName !== 'CANVAS') continue;
      }
      const area = r.width * r.height;
      if (area > bestArea) {
        bestArea = area;
        best = b;
      }
    }
    return best;
  }

  function getOrientation(board) {
    if (isLichess()) {
      const wrap = board.closest('.cg-wrap');
      return wrap && wrap.classList.contains('orientation-black') ? 'b' : 'w';
    }
    if (board.classList.contains('flipped') || board.hasAttribute('flipped') || board.flipped === true) {
      return 'b';
    }
    const bridgeSide = document.documentElement.getAttribute('data-meichess-playing-as');
    if (bridgeSide === 'b' || bridgeSide === 'w') return bridgeSide;
    return 'w';
  }

  function hasValidBoard(grid) {
    let wK = 0;
    let bK = 0;
    let wCount = 0;
    let bCount = 0;
    for (let r = 0; r < 8; r++) {
      for (let f = 0; f < 8; f++) {
        const ch = grid[r][f];
        if (!ch) continue;
        // Pawns cannot legally exist on rank 1 or rank 8 (transient promotion frames).
        if ((ch === 'P' || ch === 'p') && (r === 0 || r === 7)) return false;
        if (ch >= 'A' && ch <= 'Z') {
          wCount++;
          if (ch === 'K') wK++;
        } else {
          bCount++;
          if (ch === 'k') bK++;
        }
      }
    }
    return wK === 1 && bK === 1 && wCount <= 16 && bCount <= 16;
  }

  function readLichessBoard(board) {
    // Skip transient animation/dragging frames so board never flickers mid-move
    if (board.querySelector('piece.anim, piece.dragging')) return null;

    const rect = board.getBoundingClientRect();
    if (rect.width < 80 || rect.height < 80) return null;

    const grid = Array.from({ length: 8 }, () => Array(8).fill(null));
    const sqW = rect.width / 8;
    const sqH = rect.height / 8;
    const orientation = getOrientation(board);
    const roleMap = { king: 'k', queen: 'q', rook: 'r', bishop: 'b', knight: 'n', pawn: 'p' };

    const pieces = board.querySelectorAll('piece');
    if (!pieces.length) return null;

    for (const p of pieces) {
      if (p.classList.contains('ghost') || p.classList.contains('fading')) continue;
      const color = p.classList.contains('white') ? 'w' : p.classList.contains('black') ? 'b' : null;
      if (!color) continue;

      let type = null;
      for (const [cls, ch] of Object.entries(roleMap)) {
        if (p.classList.contains(cls)) {
          type = ch;
          break;
        }
      }
      if (!type) continue;

      const tf = getComputedStyle(p).transform;
      let x = 0;
      let y = 0;
      if (tf && tf !== 'none') {
        const matrix = new DOMMatrixReadOnly(tf);
        x = matrix.m41;
        y = matrix.m42;
      }

      const col = Math.round(x / sqW);
      const row = Math.round(y / sqH);
      if (col < 0 || col > 7 || row < 0 || row > 7) continue;

      const fileIdx = orientation === 'w' ? col : 7 - col;
      const rankIdx = orientation === 'w' ? row : 7 - row;
      grid[rankIdx][fileIdx] = color === 'w' ? type.toUpperCase() : type;
    }

    return hasValidBoard(grid) ? grid : null;
  }

  function inferPieceCodeFromElement(el) {
    for (const cls of el.classList) {
      if (/^[wb][pnbrqk]$/.test(cls)) return cls;
    }
    const dsPiece = el.dataset?.piece;
    if (dsPiece && /^[wb][pnbrqk]$/i.test(dsPiece)) return dsPiece.toLowerCase();

    const bg = el.style?.backgroundImage || el.getAttribute?.('src') || el.querySelector?.('img')?.getAttribute('src') || '';
    const shortMatch = bg.match(/\/([wb][pnbrqk])\.(?:png|svg|webp)/i);
    if (shortMatch) return shortMatch[1].toLowerCase();

    const fullMatch = bg.match(/([wb])[-_]?(pawn|knight|bishop|rook|queen|king)/i);
    if (fullMatch) {
      const pMap = { pawn: 'p', knight: 'n', bishop: 'b', rook: 'r', queen: 'q', king: 'k' };
      return `${fullMatch[1].toLowerCase()}${pMap[fullMatch[2].toLowerCase()]}`;
    }
    return null;
  }

  function inferSquareFromElement(el, boardRect, sqW, sqH, orientation) {
    for (const cls of el.classList) {
      if (/^square-[1-8][1-8]$/.test(cls)) {
        return { fileIdx: Number(cls[7]) - 1, rankIdx: 8 - Number(cls[8]) };
      }
    }
    const dsSq = el.dataset?.square;
    if (dsSq && /^[a-h][1-8]$/.test(dsSq)) {
      return { fileIdx: FILES.indexOf(dsSq[0]), rankIdx: RANKS.indexOf(dsSq[1]) };
    }
    if (boardRect && sqW > 0 && sqH > 0) {
      const pr = el.getBoundingClientRect();
      if (pr.width > 5 && pr.height > 5) {
        const cx = pr.left + pr.width / 2;
        const cy = pr.top + pr.height / 2;
        const col = Math.floor((cx - boardRect.left) / sqW);
        const row = Math.floor((cy - boardRect.top) / sqH);
        if (col >= 0 && col <= 7 && row >= 0 && row <= 7) {
          return {
            fileIdx: orientation === 'w' ? col : 7 - col,
            rankIdx: orientation === 'w' ? row : 7 - row,
          };
        }
      }
    }
    return null;
  }

  function fenToGrid(fen) {
    if (!fen || typeof fen !== 'string') return null;
    const placement = fen.trim().split(/\s+/)[0];
    if (!placement) return null;
    const ranks = placement.split('/');
    if (ranks.length !== 8) return null;
    const grid = Array.from({ length: 8 }, () => Array(8).fill(null));
    for (let r = 0; r < 8; r++) {
      let f = 0;
      for (const ch of ranks[r]) {
        if (ch >= '1' && ch <= '8') {
          f += Number(ch);
        } else if ('pnbrqkPNBRQK'.includes(ch)) {
          if (f > 7) return null;
          grid[r][f] = ch;
          f++;
        } else {
          return null;
        }
      }
      if (f !== 8) return null;
    }
    return hasValidBoard(grid) ? grid : null;
  }

  function readChessComMoveListFen() {
    if (!globalThis.Chess) return null;
    const listRoot = document.querySelector('wc-simple-move-list, wc-vertical-move-list, wc-horizontal-move-list, .move-list');
    if (!listRoot) return null;
    const nodes = listRoot.querySelectorAll('.node.main-line-ply[data-node], [data-ply], .node-highlight-content');
    if (!nodes.length) return null;
    try {
      const chess = new globalThis.Chess();
      let applied = 0;
      for (const n of nodes) {
        const raw = (n.textContent || '').trim().replace(/^\d+\.+\s*/, '').replace(/[!?+#]+$/g, '');
        if (!raw || /^\d+$/.test(raw) || raw === '1-0' || raw === '0-1' || raw === '1/2-1/2') continue;
        // Re-append +/# if stripped? chess.js accepts SAN with or without +/#, or try raw without stripping +/# first
        const san = (n.textContent || '').trim().replace(/^\d+\.+\s*/, '').replace(/[!?]+$/g, '');
        if (!san) continue;
        if (!chess.move(san)) return null;
        applied++;
      }
      if (!applied) return null;
      const fen = chess.fen();
      const grid = fenToGrid(fen);
      return grid ? { fen, grid } : null;
    } catch {
      return null;
    }
  }

  function readChessComBoard(board) {
    const root = board.shadowRoot || board;
    if (root.querySelector('.piece.dragging, [class*="dragging"]')) return null;

    let pieces = board.querySelectorAll('.piece, [data-piece]');
    if (!pieces.length && board.shadowRoot) {
      pieces = board.shadowRoot.querySelectorAll('.piece, [data-piece]');
    }

    if (pieces.length) {
      const boardRect = getBoardRect(board);
      const sqW = boardRect.width / 8;
      const sqH = boardRect.height / 8;
      const orientation = getOrientation(board);
      const grid = Array.from({ length: 8 }, () => Array(8).fill(null));

      for (const p of pieces) {
        if (p.style.display === 'none' || p.style.visibility === 'hidden') continue;
        const pieceCode = inferPieceCodeFromElement(p);
        if (!pieceCode) continue;

        const coords = inferSquareFromElement(p, boardRect, sqW, sqH, orientation);
        if (!coords) continue;
        const { fileIdx, rankIdx } = coords;
        if (fileIdx < 0 || fileIdx > 7 || rankIdx < 0 || rankIdx > 7) continue;

        const ch = pieceCode[0] === 'w' ? pieceCode[1].toUpperCase() : pieceCode[1];
        grid[rankIdx][fileIdx] = ch;
      }

      if (hasValidBoard(grid)) {
        lastBridgeState = null;
        return grid;
      }
    }

    // Tier 2: PixiJS / WebGL canvas renderer mirrored from page-bridge.js
    const bridgeFen = document.documentElement.getAttribute('data-meichess-fen');
    if (bridgeFen) {
      const grid = fenToGrid(bridgeFen);
      if (grid) {
        lastBridgeState = { placement: gridToPlacement(grid), fen: bridgeFen };
        return grid;
      }
    }

    // Tier 3: Replay Chess.com move list SAN tokens via chess.js
    const replayed = readChessComMoveListFen();
    if (replayed) {
      lastBridgeState = { placement: gridToPlacement(replayed.grid), fen: replayed.fen };
      return replayed.grid;
    }

    return null;
  }

  function gridToPlacement(grid) {
    return grid
      .map((row) => {
        let out = '';
        let empty = 0;
        for (const cell of row) {
          if (!cell) {
            empty++;
          } else {
            if (empty > 0) {
              out += empty;
              empty = 0;
            }
            out += cell;
          }
        }
        if (empty > 0) out += empty;
        return out;
      })
      .join('/');
  }

  function computeCastling(grid) {
    let castling = '';
    if (grid[7][4] === 'K') {
      if (grid[7][7] === 'R') castling += 'K';
      if (grid[7][0] === 'R') castling += 'Q';
    }
    if (grid[0][4] === 'k') {
      if (grid[0][7] === 'r') castling += 'k';
      if (grid[0][0] === 'r') castling += 'q';
    }
    return castling || '-';
  }

  function inferMoverColor(oldGrid, newGrid) {
    if (!oldGrid) return null;
    let whiteChanged = false;
    let blackChanged = false;
    for (let r = 0; r < 8; r++) {
      for (let f = 0; f < 8; f++) {
        const a = oldGrid[r][f];
        const b = newGrid[r][f];
        if (a === b) continue;
        // A square gained a piece -> that color moved!
        if (b && b !== a) {
          if (b === b.toUpperCase()) whiteChanged = true;
          else blackChanged = true;
        }
      }
    }
    if (whiteChanged && !blackChanged) return 'w';
    if (blackChanged && !whiteChanged) return 'b';
    return null;
  }

  function inferTurnFromHighlight(board, grid) {
    if (!grid) return null;
    let seenWhite = false;
    let seenBlack = false;
    if (isLichess()) {
      const rect = board.getBoundingClientRect();
      if (rect.width < 80 || rect.height < 80) return null;
      const sqW = rect.width / 8;
      const sqH = rect.height / 8;
      const orientation = getOrientation(board);
      const hls = board.querySelectorAll('square.last-move');
      for (const h of hls) {
        const tf = getComputedStyle(h).transform;
        let x = 0, y = 0;
        if (tf && tf !== 'none') {
          const m = new DOMMatrixReadOnly(tf);
          x = m.m41;
          y = m.m42;
        }
        const col = Math.round(x / sqW);
        const row = Math.round(y / sqH);
        if (col < 0 || col > 7 || row < 0 || row > 7) continue;
        const fileIdx = orientation === 'w' ? col : 7 - col;
        const rankIdx = orientation === 'w' ? row : 7 - row;
        const piece = grid[rankIdx][fileIdx];
        if (piece) {
          if (piece === piece.toUpperCase()) seenWhite = true;
          else seenBlack = true;
        }
      }
    } else {
      const root = board.shadowRoot || board;
      const hls = root.querySelectorAll('.highlight');
      // Only trust last-move highlight when exactly 1-2 squares are highlighted (avoid click/check highlights)
      if (hls.length > 0 && hls.length <= 2) {
        for (const h of hls) {
          for (const cls of h.classList) {
            if (/^square-[1-8][1-8]$/.test(cls)) {
              const fileIdx = Number(cls[7]) - 1;
              const rankIdx = 8 - Number(cls[8]);
              const piece = grid[rankIdx]?.[fileIdx];
              if (piece) {
                if (piece === piece.toUpperCase()) seenWhite = true;
                else seenBlack = true;
              }
            }
          }
        }
      }
    }
    if (seenWhite && !seenBlack) return 'b';
    if (seenBlack && !seenWhite) return 'w';
    return null;
  }

  function countChessComPlies() {
    let plies = document.querySelectorAll('.move-list .node, wc-simple-move-list .node').length;
    if (plies > 0) return plies;
    const sml = document.querySelector('wc-simple-move-list');
    if (sml?.shadowRoot) {
      plies = sml.shadowRoot.querySelectorAll('.node, [data-ply]').length;
    }
    return plies;
  }

  function detectTurn(board, placement, oldGrid, newGrid) {
    if (placement === 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR') {
      return 'w';
    }

    const mover = inferMoverColor(oldGrid, newGrid);
    if (mover) {
      return mover === 'w' ? 'b' : 'w';
    }

    const hlTurn = inferTurnFromHighlight(board, newGrid);
    if (hlTurn) {
      return hlTurn;
    }

    const orientation = getOrientation(board);
    if (isLichess()) {
      const bottomClock = document.querySelector('.rclock-bottom');
      const topClock = document.querySelector('.rclock-top');
      if (bottomClock?.classList.contains('running')) return orientation;
      if (topClock?.classList.contains('running')) return orientation === 'w' ? 'b' : 'w';

      const plies = document.querySelectorAll('l4x kwdb, rmoves move').length;
      if (plies > 0) return plies % 2 === 0 ? 'w' : 'b';
    } else {
      const bottomClock = document.querySelector('.clock-bottom');
      const topClock = document.querySelector('.clock-top');
      if (bottomClock?.classList.contains('clock-player-turn')) return orientation;
      if (topClock?.classList.contains('clock-player-turn')) return orientation === 'w' ? 'b' : 'w';

      const plies = countChessComPlies();
      if (plies > 0) return plies % 2 === 0 ? 'w' : 'b';
    }

    return lastTurn;
  }

  function detectEnPassant(oldGrid, newGrid) {
    if (!oldGrid) return '-';
    for (let f = 0; f < 8; f++) {
      if (oldGrid[6][f] === 'P' && !newGrid[6][f] && newGrid[4][f] === 'P' && !oldGrid[4][f]) {
        return `${FILES[f]}3`;
      }
      if (oldGrid[1][f] === 'p' && !newGrid[1][f] && newGrid[3][f] === 'p' && !oldGrid[3][f]) {
        return `${FILES[f]}6`;
      }
    }
    return '-';
  }

  function parseClockText(text) {
    if (!text || typeof text !== 'string') return null;
    const clean = text.trim();
    const parts = clean.split(':').map((s) => Number(s.replace(/[^\d.]/g, '')));
    if (parts.some((n) => !Number.isFinite(n))) return null;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 1 && parts[0] >= 0) return parts[0];
    return null;
  }

  function readPlayerClockSeconds(orientation, playerSide) {
    const isBottom = orientation === playerSide;
    const sel = isLichess()
      ? (isBottom ? '.rclock-bottom .time' : '.rclock-top .time')
      : (isBottom ? '.clock-bottom' : '.clock-top');
    const el = document.querySelector(sel);
    return el ? parseClockText(el.textContent) : null;
  }

  function getAdaptiveTiming(baseDepth, clockSec) {
    if (!settings.timeTrouble || clockSec === null) {
      return { depth: baseDepth, maxMoveTimeMs: 0, tag: '' };
    }
    if (clockSec <= 15) {
      return { depth: Math.min(baseDepth, 10), maxMoveTimeMs: 280, tag: '⚡' };
    }
    if (clockSec <= 35) {
      return { depth: Math.min(baseDepth, 12), maxMoveTimeMs: 550, tag: '⚡' };
    }
    return { depth: baseDepth, maxMoveTimeMs: 0, tag: '' };
  }

  function scanHangingPieces(fen, playerSide) {
    if (!settings.tacticalScan || !globalThis.Chess || !fen) return [];
    try {
      const c = new globalThis.Chess(fen);
      const val = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 99 };
      const oppSide = playerSide === 'w' ? 'b' : 'w';
      const out = [];
      for (const f of FILES) {
        for (const r of RANKS) {
          const sq = f + r;
          const p = c.get(sq);
          if (!p || p.type === 'k') continue;
          const enemyColor = p.color === 'w' ? 'b' : 'w';
          const atk = c.attackers(sq, enemyColor);
          if (!atk.length) continue;
          const def = c.attackers(sq, p.color);
          let minAtkVal = 99;
          for (const asq of atk) {
            const ap = c.get(asq);
            if (ap) minAtkVal = Math.min(minAtkVal, val[ap.type] || 99);
          }
          const isHanging = def.length === 0 || minAtkVal < (val[p.type] || 0);
          if (isHanging) {
            out.push({ sq, kind: p.color === playerSide ? 'danger' : 'target' });
          }
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  function recordGameMove(oldGrid, newGrid, movedSide, afterFen) {
    if (!oldGrid || !newGrid || !globalThis.Chess) return;
    const uci = detectPlayedMoveUci(oldGrid, newGrid, movedSide);
    if (!uci) return;
    if (gameMoves.length > 0 && gameMoves[gameMoves.length - 1].afterFen === afterFen) return;
    gameMoves.push({ uci, afterFen });
  }

  function buildPgnText() {
    if (!globalThis.Chess) return '';
    try {
      const c = new globalThis.Chess();
      for (const m of gameMoves) {
        c.move({ from: m.uci.slice(0, 2), to: m.uci.slice(2, 4), promotion: m.uci[4] || undefined });
      }
      return c.pgn() || gameMoves.map((m) => m.uci).join(' ');
    } catch {
      return gameMoves.map((m) => m.uci).join(' ');
    }
  }

  function computeLiveAccuracyText() {
    if (!gameAccuracySamples.length) return 'meilaa_ck';
    let sum = 0;
    let blunders = 0;
    for (const s of gameAccuracySamples) {
      const cp = Math.max(0, Number(s.cpLoss) || 0);
      const acc = Math.max(5, Math.min(100, 103.1668 * Math.exp(-0.04354 * cp / 10) - 3.1669));
      sum += acc;
      if (s.code === 'blunder') blunders++;
    }
    const avg = Math.round(sum / gameAccuracySamples.length);
    return blunders > 0 ? `Acc ${avg}% · ${blunders}??` : `Acc ${avg}%`;
  }

  function getOpeningName(id) {
    const meta = (window.SF_OPENINGS_META || []).find((m) => m.id === id);
    return meta ? meta.name.replace(/\s*\(.*?\)/, '') : id;
  }

  function lookupOpening(openingId, placement, turn, playerSide) {
    if (!openingId || openingId === 'none') return null;
    const allBooks = window.SF_OPENING_BOOK || {};
    const key = `${placement} ${turn}`;
    const isStart = placement === 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
    if (isStart) {
      wasInBookThisGame = false;
    }

    if (openingId === 'auto') {
      if (isStart) {
        lastAutoOpeningId = null;
        lastDetectedOpeningName = '';
      }

      if (lastAutoOpeningId && allBooks[lastAutoOpeningId]?.[key]) {
        const name = getOpeningName(lastAutoOpeningId);
        lastDetectedOpeningName = name;
        wasInBookThisGame = true;
        return { ...allBooks[lastAutoOpeningId][key], openingId: lastAutoOpeningId, openingName: name };
      }

      const candidates = AUTO_PRIORITY[playerSide] || [];
      for (const id of candidates) {
        if (allBooks[id]?.[key]) {
          lastAutoOpeningId = id;
          const name = getOpeningName(id);
          lastDetectedOpeningName = name;
          wasInBookThisGame = true;
          return { ...allBooks[id][key], openingId: id, openingName: name };
        }
      }
      return null;
    }

    const entry = allBooks[openingId]?.[key];
    const name = getOpeningName(openingId);
    lastDetectedOpeningName = name;
    if (entry) {
      wasInBookThisGame = true;
      return { ...entry, openingId, openingName: name };
    }
    return null;
  }

  function toRemoteBookEntry(remote) {
    if (!remote?.moves?.length) return null;
    const top = remote.moves[0];
    return {
      source: remote.source, // 'polyglot' | 'cloud'
      uci: top.uci,
      san: top.san || '',
      pct: top.pct || 0,
      weight: top.weight || top.games || 0,
      bookName: remote.bookName || 'Book',
      openingName: remote.openingName || remote.bookName || 'Book',
      lineName: remote.source === 'polyglot' ? remote.bookName : (remote.openingName || remote.bookName),
      isGambit: remote.source === 'polyglot',
      extraMoves: remote.moves,
    };
  }

  function resolvePremoveBookMove(fen, oppBestUci) {
    const activeOpeningId = currentPlayerSide === 'w' ? settings.whiteOpening : settings.blackOpening;
    if (!activeOpeningId || activeOpeningId === 'none' || !globalThis.Chess || !fen || !oppBestUci || oppBestUci.length < 4) {
      return null;
    }
    try {
      const c = new globalThis.Chess(fen);
      const moved = c.move({
        from: oppBestUci.slice(0, 2),
        to: oppBestUci.slice(2, 4),
        promotion: oppBestUci[4] || undefined,
      });
      if (!moved) return null;
      const nextPlacement = c.fen().split(' ')[0];
      const book = lookupOpening(activeOpeningId, nextPlacement, currentPlayerSide, currentPlayerSide);
      if (!book?.uci) return null;
      const legalCheck = c.move({
        from: book.uci.slice(0, 2),
        to: book.uci.slice(2, 4),
        promotion: book.uci[4] || undefined,
      });
      return legalCheck ? { ...book, source: 'builtin' } : null;
    } catch {
      return null;
    }
  }

  function resolveCurrentBook(activeOpeningId, placement, turn, playerSide) {
    if (!activeOpeningId || activeOpeningId === 'none') return null;

    const builtin = lookupOpening(activeOpeningId, placement, turn, playerSide);
    const polyglotEntry = toRemoteBookEntry(polyglotBookResult);
    const cloudEntry = toRemoteBookEntry(cloudBookResult);

    if (activeOpeningId === 'auto') {
      if (polyglotEntry) {
        wasInBookThisGame = true;
        lastDetectedOpeningName = polyglotEntry.openingName;
        return polyglotEntry;
      }
      if (builtin) {
        return { ...builtin, source: 'builtin' };
      }
      if (cloudEntry) {
        wasInBookThisGame = true;
        lastDetectedOpeningName = cloudEntry.openingName;
        return cloudEntry;
      }
      return null;
    }

    if (builtin) {
      return { ...builtin, source: 'builtin' };
    }
    if (polyglotEntry) {
      wasInBookThisGame = true;
      return polyglotEntry;
    }
    if (cloudEntry) {
      wasInBookThisGame = true;
      return cloudEntry;
    }
    return null;
  }

  function evaluateBookSafety(bookMove, engineLines, activeOpeningId) {
    if (!bookMove) return 'none';
    if (!engineLines || !engineLines.length) return 'active';

    const isExplicitOrPolyglot = bookMove.source === 'polyglot' ||
      (activeOpeningId && activeOpeningId !== 'auto' && bookMove.isGambit);

    const top = engineLines[0];
    if (top.scoreType === 'mate' && top.scoreVal < 0) return 'trouble';
    if (top.scoreType === 'mate' && top.scoreVal > 0 && bookMove.uci !== top.uci) return 'trouble';

    const match = engineLines.find((l) => l.uci === bookMove.uci);
    if (match) {
      if (match.scoreType === 'mate' && match.scoreVal < 0) return 'trouble';
      if (top.scoreType === 'cp' && match.scoreType === 'cp') {
        const drop = top.scoreVal - match.scoreVal;
        const threshold = isExplicitOrPolyglot ? 550 : (bookMove.isGambit ? 300 : 130);
        if (drop > threshold) return 'trouble';
      }
    } else if (engineLines.length >= 3 && !isExplicitOrPolyglot) {
      const lowestTop = engineLines[engineLines.length - 1];
      if (!bookMove.isGambit && top.scoreType === 'cp' && lowestTop.scoreType === 'cp') {
        if (top.scoreVal - lowestTop.scoreVal > 160) return 'trouble';
      }
    }

    return 'active';
  }

  function formatEval(line, turn) {
    if (!line) return '0.00';
    const sign = turn === 'w' ? 1 : -1;
    if (line.scoreType === 'mate') {
      const m = line.scoreVal * sign;
      return m > 0 ? `+M${m}` : `-M${Math.abs(m)}`;
    }
    const pawns = (line.scoreVal * sign) / 100;
    return (pawns > 0 ? '+' : '') + pawns.toFixed(2);
  }

  function populateHudOpeningSelect(selectEl) {
    const side = currentPlayerSide;
    const activeVal = side === 'w' ? settings.whiteOpening : settings.blackOpening;
    const metas = (window.SF_OPENINGS_META || []).filter((m) => m.side === side);
    const sig = `${side}:${metas.map((m) => m.id).join(',')}`;
    if (selectEl.dataset.sig !== sig) {
      selectEl.dataset.sig = sig;
      selectEl.innerHTML =
        '<option value="auto">Opening: Auto</option>' +
        '<option value="none">Opening: None (Engine)</option>';
      for (const m of metas) {
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.textContent = m.name.replace(/\s*\(.*?\)/, '');
        selectEl.appendChild(opt);
      }
    }
    if (selectEl.value !== activeVal) {
      selectEl.value = activeVal || 'auto';
    }
  }

  function ensureHud() {
    if (hudHost) return;

    hudHost = document.createElement('div');
    hudHost.style.cssText = 'position:fixed;z-index:2147483647;top:16px;right:16px;';
    hudShadow = hudHost.attachShadow({ mode: 'open' });

    hudShadow.innerHTML = `
      <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        .hud {
          width: 244px;
          background: rgba(25, 24, 22, 0.96);
          color: #edeae4;
          border: 1px solid #35322d;
          border-radius: 6px;
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
          font-size: 11.5px;
          line-height: 1.35;
          box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
          overflow: hidden;
          user-select: none;
          -webkit-font-smoothing: antialiased;
        }
        .hud-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 8px 11px;
          background: #22201d;
          border-bottom: 1px solid #33302b;
          cursor: move;
        }
        .hud-brand {
          display: flex;
          align-items: center;
          gap: 6px;
        }
        .hud-dot {
          width: 6px;
          height: 6px;
          border-radius: 50%;
          background: #6c9e38;
          flex-shrink: 0;
        }
        .hud-title {
          font-size: 12px;
          font-weight: 600;
          letter-spacing: -0.01em;
          color: #edeae4;
        }
        .hud-meta {
          display: flex;
          align-items: center;
          gap: 8px;
        }
        .depth-txt {
          font-family: ui-monospace, SFMono-Regular, monospace;
          font-size: 10.5px;
          color: #8c877e;
          font-variant-numeric: tabular-nums;
        }
        .collapse-btn {
          background: transparent;
          border: none;
          color: #8c877e;
          width: 16px;
          height: 16px;
          border-radius: 3px;
          font-size: 13px;
          line-height: 1;
          cursor: pointer;
          display: grid;
          place-items: center;
        }
        .collapse-btn:hover {
          color: #edeae4;
          background: #2f2c27;
        }
        .hud-body {
          padding: 10px 11px 9px;
        }
        .hud-body.hidden {
          display: none;
        }
        .eval-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          margin-bottom: 7px;
        }
        .eval-score {
          font-size: 20px;
          font-weight: 700;
          letter-spacing: -0.025em;
          font-variant-numeric: tabular-nums;
          color: #f4f1eb;
          line-height: 1;
          flex-shrink: 0;
        }
        .status-col {
          display: flex;
          flex-direction: column;
          align-items: flex-end;
          min-width: 0;
        }
        .turn-line {
          font-size: 11px;
          font-weight: 500;
          color: #ccc7bd;
          white-space: nowrap;
        }
        .state-line {
          font-size: 10px;
          color: #837e75;
          max-width: 130px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .eval-track {
          width: 100%;
          height: 4px;
          background: #33302b;
          border-radius: 2px;
          overflow: hidden;
          margin-bottom: 9px;
        }
        .eval-fill {
          height: 100%;
          width: 50%;
          background: #e8e4db;
          border-radius: 2px;
          transition: width 280ms cubic-bezier(0.22, 1, 0.36, 1);
        }
        .select-wrap {
          position: relative;
          margin-bottom: 6px;
        }
        .opening-select {
          width: 100%;
          -webkit-appearance: none;
          appearance: none;
          background: #22201d;
          background-image: none;
          color: #e2dfd7;
          border: 1px solid #33302b;
          border-radius: 4px;
          padding: 5px 24px 5px 8px;
          font-size: 11px;
          font-weight: 500;
          outline: none;
          cursor: pointer;
        }
        .opening-select::picker-icon {
          display: none;
        }
        .opening-select:hover {
          border-color: #46423c;
        }
        .opening-select:focus {
          border-color: #6c9e38;
        }
        .select-wrap::after {
          content: '';
          position: absolute;
          right: 8px;
          top: 50%;
          width: 9px;
          height: 9px;
          transform: translateY(-50%);
          pointer-events: none;
          background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20' fill='%238c877e'%3E%3Cpath fill-rule='evenodd' d='M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z' clip-rule='evenodd'/%3E%3C/svg%3E");
          background-size: contain;
          background-repeat: no-repeat;
        }
        .opening-note {
          font-size: 10.5px;
          color: #8c877e;
          margin-bottom: 7px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          display: none;
        }
        .opening-note.active { display: block; color: #d4a24c; }
        .opening-note.trouble { display: block; color: #de8f3c; }
        .opening-note.ended { display: block; color: #7c776f; }
        .trap-tip {
          font-size: 10px;
          line-height: 1.35;
          color: #b7ae9c;
          background: rgba(212, 162, 76, 0.08);
          border-left: 2px solid #d4a24c;
          padding: 4px 7px;
          border-radius: 0 3px 3px 0;
          margin-bottom: 7px;
          display: none;
        }
        .trap-tip.visible { display: block; }
        .classify-pill {
          display: none;
          align-items: center;
          gap: 6px;
          margin-top: 6px;
          padding: 4px 7px;
          border-radius: 4px;
          background: #1f1d1a;
          border: 1px solid #2e2c28;
          font-size: 10.5px;
          color: #cbc6bc;
        }
        .classify-pill.visible { display: flex; }
        .classify-badge {
          font-weight: 700;
          padding: 1px 5px;
          border-radius: 3px;
          font-size: 10px;
          color: #ffffff;
        }
        .moves {
          border-top: 1px solid #2e2c28;
          padding-top: 2px;
        }
        .move-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 4px 2px;
          border-bottom: 1px solid #282622;
          font-size: 11.5px;
          color: #a8a399;
        }
        .move-row:last-child {
          border-bottom: none;
        }
        .move-row.r1 {
          color: #edeae4;
          font-weight: 600;
        }
        .move-row.r-book {
          color: #e4bd6d;
          font-weight: 600;
        }
        .move-row.r-elo {
          color: #e9d5ff;
          font-weight: 600;
        }
        .move-row.r-threat {
          color: #fca5a5;
          font-weight: 600;
        }
        .move-row.r-premove {
          color: #67e8f9;
          font-weight: 600;
        }
        .move-row.r-tb {
          color: #5eead4;
          font-weight: 600;
        }
        .move-left {
          display: flex;
          align-items: center;
          gap: 7px;
        }
        .rank-dot {
          width: 6px;
          height: 6px;
          border-radius: 50%;
          background: #6c675f;
          flex-shrink: 0;
        }
        .move-row.r-book .rank-dot { background: #f59e0b; }
        .move-row.r-elo .rank-dot { background: #9333ea; }
        .move-row.r-threat .rank-dot { background: #dc2626; }
        .move-row.r-premove .rank-dot { background: #06b6d4; }
        .move-row.r-tb .rank-dot { background: #14b8a6; }
        .move-row.r1 .rank-dot { background: #16a34a; }
        .move-row.r2 .rank-dot { background: #0284c7; }
        .move-row.r3 .rank-dot { background: #f97316; }
        .move-uci {
          font-family: ui-monospace, SFMono-Regular, monospace;
          font-size: 11.5px;
        }
        .move-eval {
          font-family: ui-monospace, SFMono-Regular, monospace;
          font-size: 10.5px;
          font-variant-numeric: tabular-nums;
          color: #98938a;
        }
        .move-row.r-book .move-eval {
          color: #d4a24c;
        }
        .empty {
          font-size: 11px;
          color: #7c776f;
          padding: 6px 0 3px;
        }
        .hud-wm {
          display: flex;
          justify-content: space-between;
          align-items: center;
          gap: 6px;
          margin-top: 7px;
          padding-top: 6px;
          border-top: 1px solid #2a2824;
          font-size: 10px;
          color: #6e6a62;
        }
        .pgn-btn {
          background: #25231f;
          color: #b7b1a6;
          border: 1px solid #35322c;
          border-radius: 3px;
          padding: 1px 6px;
          font-size: 9.5px;
          font-weight: 600;
          cursor: pointer;
        }
        .pgn-btn:hover {
          color: #f3efe6;
          border-color: #6c9e38;
        }
      </style>
      <div class="hud">
        <div class="hud-head" id="dragHandle">
          <div class="hud-brand">
            <span class="hud-dot"></span>
            <span class="hud-title">MeiChess</span>
          </div>
          <div class="hud-meta">
            <span class="depth-txt" id="depthTag">d16</span>
            <button class="collapse-btn" id="collapseBtn" title="Collapse / Expand">−</button>
          </div>
        </div>
        <div class="hud-body" id="hudBody">
          <div class="eval-header">
            <span class="eval-score" id="evalNum">0.00</span>
            <div class="status-col">
              <span class="turn-line" id="turnLine">White to move</span>
              <span class="state-line" id="stateLabel">Ready</span>
            </div>
          </div>
          <div class="eval-track"><div class="eval-fill" id="evalFill"></div></div>
          <div class="select-wrap">
            <select class="opening-select" id="hudOpeningSelect"></select>
          </div>
          <div class="opening-note" id="openingBanner"></div>
          <div class="trap-tip" id="trapTip"></div>
          <div class="moves" id="movesBox">
            <div class="empty">Waiting...</div>
          </div>
          <div class="classify-pill" id="classifyBox">
            <span class="classify-badge" id="classifyBadge"></span>
            <span id="classifyText"></span>
          </div>
          <div class="hud-wm">
            <span id="modeTag">GM Style</span>
            <span id="accTag"></span>
            <button class="pgn-btn" id="copyPgnBtn" title="Copy game PGN">PGN</button>
          </div>
        </div>
      </div>
    `;

    document.documentElement.appendChild(hudHost);

    const collapseBtn = hudShadow.getElementById('collapseBtn');
    const hudBody = hudShadow.getElementById('hudBody');
    collapseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      hudCollapsed = !hudCollapsed;
      hudBody.classList.toggle('hidden', hudCollapsed);
      collapseBtn.textContent = hudCollapsed ? '+' : '−';
    });

    const copyPgnBtn = hudShadow.getElementById('copyPgnBtn');
    copyPgnBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const text = buildPgnText();
      if (!text) return;
      navigator.clipboard?.writeText(text).then(() => {
        copyPgnBtn.textContent = 'Copied';
        setTimeout(() => { copyPgnBtn.textContent = 'PGN'; }, 1400);
      }).catch(() => {});
    });

    const hudSelect = hudShadow.getElementById('hudOpeningSelect');
    hudSelect.addEventListener('change', () => {
      if (currentPlayerSide === 'w') {
        settings.whiteOpening = hudSelect.value;
      } else {
        settings.blackOpening = hudSelect.value;
      }
      lastAutoOpeningId = null;
      lastDetectedOpeningName = '';
      lastActiveBookLabel = '';
      wasInBookThisGame = false;
      lastHudRenderKey = '';
      lastArrowRenderKey = '';
      chrome.storage.local.set({ sfSettings: settings });
      tick();
    });

    const handle = hudShadow.getElementById('dragHandle');
    let dragOffset = null;
    handle.addEventListener('mousedown', (e) => {
      if (e.target === collapseBtn) return;
      const r = hudHost.getBoundingClientRect();
      dragOffset = { dx: e.clientX - r.left, dy: e.clientY - r.top };
    });
    window.addEventListener('mousemove', (e) => {
      if (!dragOffset) return;
      const left = Math.max(8, Math.min(window.innerWidth - 252, e.clientX - dragOffset.dx));
      const top = Math.max(8, Math.min(window.innerHeight - 60, e.clientY - dragOffset.dy));
      hudHost.style.right = 'auto';
      hudHost.style.left = `${left}px`;
      hudHost.style.top = `${top}px`;
    });
    window.addEventListener('mouseup', () => {
      dragOffset = null;
    });
  }

  function updateHud(visible) {
    ensureHud();
    const shouldShow = visible && settings.showHud;
    hudHost.style.display = shouldShow ? 'block' : 'none';
    if (!shouldShow) return;

    populateHudOpeningSelect(hudShadow.getElementById('hudOpeningSelect'));

    const activeOpeningId = currentPlayerSide === 'w' ? settings.whiteOpening : settings.blackOpening;
    const hudKey = [
      currentPlayerSide,
      lastTurn,
      settings.style,
      settings.elo,
      settings.multiPv,
      settings.depth,
      settings.suggestPremove,
      settings.syzygy,
      settings.tacticalScan,
      settings.timeTrouble,
      currentTimeModeTag,
      currentSyzygy ? `${currentSyzygy.category}:${currentSyzygy.dtz}:${currentSyzygy.moves?.[0]?.uci || ''}` : '',
      gameAccuracySamples.length,
      activeOpeningId,
      lastDetectedOpeningName,
      wasInBookThisGame,
      bookStatus,
      currentBookMove?.source || '',
      currentBookMove?.uci || '',
      currentBookMove?.openingName || '',
      currentTrapTip,
      currentThreatUci,
      currentPremove ? `${currentPremove.uci}:${currentPremove.oppBestUci}:${currentPremove.confidencePct}:${currentPremove.depth}:${currentPremove.scoreVal}` : '',
      lastClassifiedMove ? `${lastClassifiedMove.toSq}:${lastClassifiedMove.code}` : '',
      currentSfLine ? `${currentSfLine.uci}:${currentSfLine.scoreVal}` : '',
      engineStateText,
      currentLines.map((l) => `${l.rank}:${l.uci}:${l.scoreType}:${l.scoreVal}:${l.depth}`).join('|'),
    ].join('~');

    if (hudKey === lastHudRenderKey) return;
    lastHudRenderKey = hudKey;

    const banner = hudShadow.getElementById('openingBanner');
    banner.className = 'opening-note';
    banner.title = '';
    if (activeOpeningId && activeOpeningId !== 'none') {
      if (settings.syzygy && currentSyzygy?.moves?.length && eloVal >= 3200) {
      const tbMove = currentSyzygy.moves[0];
      if (tbMove?.uci && !seenUci.has(tbMove.uci)) {
        arrows.push({
          uci: tbMove.uci,
          fill: '#14b8a6',
          shaftW: 14,
          headW: 34,
          headLen: 28,
          opacity: '0.95',
        });
        seenUci.add(tbMove.uci);
      }
    }

    if (bookStatus === 'active' && currentBookMove) {
        banner.classList.add('active');
        if (currentBookMove.source === 'polyglot') {
          banner.title = `Polyglot .bin: ${currentBookMove.bookName}`;
          banner.textContent = `Polyglot · ${currentBookMove.bookName}`;
        } else if (currentBookMove.source === 'cloud') {
          banner.title = `${currentBookMove.bookName}: ${currentBookMove.openingName}`;
          banner.textContent = `${currentBookMove.bookName} · ${currentBookMove.openingName}`;
        } else {
          banner.title = `${currentBookMove.openingName} — ${currentBookMove.lineName}`;
          banner.textContent = activeOpeningId === 'auto'
            ? `Auto · ${currentBookMove.openingName}`
            : currentBookMove.lineName;
        }
        lastActiveBookLabel = banner.textContent;
      } else if (bookStatus === 'waiting') {
        if (wasInBookThisGame && lastActiveBookLabel) {
          banner.classList.add('active');
          banner.textContent = lastActiveBookLabel;
        } else if (activeOpeningId !== 'auto' && lastDetectedOpeningName) {
          banner.classList.add('ended');
          banner.textContent = `${lastDetectedOpeningName} · Ready`;
        }
      } else if (bookStatus === 'trouble') {
        banner.classList.add('trouble');
        const name = currentBookMove?.openingName || 'Opening';
        banner.textContent = `${name} risk · Stockfish`;
      } else if (bookStatus === 'ended') {
        banner.classList.add('ended');
        if (wasInBookThisGame && lastDetectedOpeningName) {
          banner.textContent = `Out of ${lastDetectedOpeningName} · Stockfish`;
        } else if (activeOpeningId !== 'auto' && lastDetectedOpeningName) {
          banner.textContent = `${lastDetectedOpeningName} mismatch · Stockfish`;
        } else {
          banner.textContent = 'Out of book · Stockfish';
        }
      }
    }

    if (settings.syzygy && currentSyzygy?.moves?.length) {
      banner.className = 'opening-note active';
      const cat = currentSyzygy.category || 'TB';
      const dtzTxt = currentSyzygy.dtz !== null ? ` (DTZ ${Math.abs(currentSyzygy.dtz)})` : '';
      banner.textContent = `Syzygy · ${cat.toUpperCase()}${dtzTxt}`;
    }

    const trapTipEl = hudShadow.getElementById('trapTip');
    if (currentTrapTip) {
      trapTipEl.textContent = currentTrapTip;
      trapTipEl.className = 'trap-tip visible';
    } else {
      trapTipEl.textContent = '';
      trapTipEl.className = 'trap-tip';
    }

    const classifyBox = hudShadow.getElementById('classifyBox');
    if (settings.moveClassify && lastClassifiedMove) {
      const badge = hudShadow.getElementById('classifyBadge');
      badge.textContent = lastClassifiedMove.symbol;
      badge.style.background = lastClassifiedMove.color;
      hudShadow.getElementById('classifyText').textContent =
        `${lastClassifiedMove.playedUci.slice(0, 2)}–${lastClassifiedMove.playedUci.slice(2, 4)} · ${lastClassifiedMove.label}`;
      classifyBox.className = 'classify-pill visible';
    } else {
      classifyBox.className = 'classify-pill';
    }

    const eloVal = Number(settings.elo) || 3200;
    const styleLabel = settings.style === 'gm' ? 'GM Style' : 'Pure Engine';
    hudShadow.getElementById('modeTag').textContent = eloVal >= 3200 ? styleLabel : `Elo ${eloVal}`;
    const isWaitingTurn = lastTurn !== currentPlayerSide;
    const premoveActive = isWaitingTurn && settings.suggestPremove && Boolean(currentPremove?.uci);
    const topDepth = premoveActive ? (currentPremove.depth || settings.depth) : (currentLines[0]?.depth || settings.depth);
    hudShadow.getElementById('depthTag').textContent = `d${topDepth}${currentTimeModeTag}`;
    const accEl = hudShadow.getElementById('accTag');
    if (accEl) accEl.textContent = computeLiveAccuracyText();
    const sideText = currentPlayerSide === 'w' ? 'White' : 'Black';
    hudShadow.getElementById('turnLine').textContent = `${sideText} · ${isWaitingTurn ? 'Waiting' : 'Your turn'}`;
    hudShadow.getElementById('stateLabel').textContent = engineStateText;

    const topLine = premoveActive ? currentPremove : (currentSfLine || currentLines[0]);
    const evalFill = hudShadow.getElementById('evalFill');
    const evalNum = hudShadow.getElementById('evalNum');

    if (topLine) {
      const sign = lastTurn === 'w' ? 1 : -1;
      const whiteVal = topLine.scoreVal * sign;
      let pct = 50;
      if (topLine.scoreType === 'mate') {
        pct = whiteVal > 0 ? 96 : 4;
      } else {
        const cp = Math.max(-900, Math.min(900, whiteVal));
        pct = 50 + (cp / 900) * 46;
      }
      evalFill.style.width = `${pct.toFixed(1)}%`;
      evalNum.textContent = formatEval(topLine, lastTurn);
    }

    const movesBox = hudShadow.getElementById('movesBox');
    const rows = [];

    if (bookStatus === 'active' && currentBookMove) {
      const from = currentBookMove.uci.slice(0, 2);
      const to = currentBookMove.uci.slice(2, 4);
      const label = currentBookMove.san
        ? `${currentBookMove.san} (${from}–${to})`
        : `${from}–${to}`;
      const rightTag = currentBookMove.source === 'polyglot'
        ? (currentBookMove.pct ? `${currentBookMove.pct}% .bin` : '.bin')
        : currentBookMove.source === 'cloud'
          ? (currentBookMove.pct ? `${currentBookMove.pct}% DB` : 'Cloud')
          : 'Book';
      rows.push(`
        <div class="move-row r-book">
          <div class="move-left">
            <span class="rank-dot"></span>
            <span class="move-uci">${label}</span>
          </div>
          <span class="move-eval">${rightTag}</span>
        </div>
      `);
    }

    if (eloVal < 3200 && currentLines.length > 0) {
      const eloLine = currentLines[0];
      const sfLine = currentSfLine;
      const eFrom = eloLine.uci.slice(0, 2);
      const eTo = eloLine.uci.slice(2, 4);
      const ePromo = eloLine.uci.length > 4 ? `=${eloLine.uci[4].toUpperCase()}` : '';

      if (sfLine && sfLine.uci !== eloLine.uci) {
        const sFrom = sfLine.uci.slice(0, 2);
        const sTo = sfLine.uci.slice(2, 4);
        const sPromo = sfLine.uci.length > 4 ? `=${sfLine.uci[4].toUpperCase()}` : '';
        rows.push(`
          <div class="move-row r-elo">
            <div class="move-left">
              <span class="rank-dot"></span>
              <span class="move-uci">${eFrom}–${eTo}${ePromo}</span>
            </div>
            <span class="move-eval">Elo ${eloVal}</span>
          </div>
          <div class="move-row r1">
            <div class="move-left">
              <span class="rank-dot"></span>
              <span class="move-uci">${sFrom}–${sTo}${sPromo}</span>
            </div>
            <span class="move-eval">${formatEval(sfLine, lastTurn)} · SF</span>
          </div>
        `);
      } else {
        const refLine = sfLine || eloLine;
        const tag = sfLine ? `${formatEval(refLine, lastTurn)} · Match` : `Elo ${eloVal}`;
        rows.push(`
          <div class="move-row ${sfLine ? 'r1' : 'r-elo'}">
            <div class="move-left">
              <span class="rank-dot"></span>
              <span class="move-uci">${eFrom}–${eTo}${ePromo}</span>
            </div>
            <span class="move-eval">${tag}</span>
          </div>
        `);
      }
    } else {
      for (const line of currentLines.slice(0, settings.multiPv)) {
        const from = line.uci.slice(0, 2);
        const to = line.uci.slice(2, 4);
        const promo = line.uci.length > 4 ? `=${line.uci[4].toUpperCase()}` : '';
        rows.push(`
          <div class="move-row r${line.rank}">
            <div class="move-left">
              <span class="rank-dot"></span>
              <span class="move-uci">${from}–${to}${promo}</span>
            </div>
            <span class="move-eval">${formatEval(line, lastTurn)}</span>
          </div>
        `);
      }
    }

    if (!isWaitingTurn && settings.syzygy && currentSyzygy?.moves?.length) {
      const tbMove = currentSyzygy.moves[0];
      const tbLabel = tbMove.san || `${tbMove.uci.slice(0, 2)}–${tbMove.uci.slice(2, 4)}`;
      const tbEval = tbMove.category === 'win' ? 'Win' : tbMove.category === 'loss' ? 'Loss' : 'Draw';
      rows.push(`
        <div class="move-row r-tb">
          <div class="move-left">
            <span class="rank-dot"></span>
            <span class="move-uci">${tbLabel}</span>
          </div>
          <span class="move-eval">TB · ${tbEval}</span>
        </div>
      `);
    }

    if (premoveActive) {
      const list = currentPremoves.length ? currentPremoves : [currentPremove];
      const showLimit = eloVal < 3200 ? 2 : Math.max(1, Math.min(2, settings.multiPv));
      for (const pm of list.slice(0, showLimit)) {
        const pFrom = pm.uci.slice(0, 2);
        const pTo = pm.uci.slice(2, 4);
        const pPromo = pm.uci.length > 4 ? `=${pm.uci[4].toUpperCase()}` : '';
        const pct = Math.max(1, Math.min(100, Number(pm.confidencePct) || 50));
        const rowClass = pm.isBook ? 'r-book' : pm.isElo ? 'r-elo' : 'r-premove';
        const roleTag = pm.isBook
          ? (pm.isGambit ? 'Gambit' : 'Book')
          : pm.isElo
            ? `Elo ${eloVal}`
            : pm.isSfRef
              ? 'SF'
              : (pm.oppBestUci ? `vs ${pm.oppBestUci.slice(0, 2)}–${pm.oppBestUci.slice(2, 4)}` : 'Premove');
        rows.push(`
          <div class="move-row ${rowClass}">
            <div class="move-left">
              <span class="rank-dot"></span>
              <span class="move-uci">${pFrom}–${pTo}${pPromo}</span>
            </div>
            <span class="move-eval">${pct}% · ${roleTag}</span>
          </div>
        `);
      }
    }

    if (settings.threatArrow && currentThreatUci) {
      const tFrom = currentThreatUci.slice(0, 2);
      const tTo = currentThreatUci.slice(2, 4);
      rows.push(`
        <div class="move-row r-threat">
          <div class="move-left">
            <span class="rank-dot"></span>
            <span class="move-uci">${tFrom}–${tTo}</span>
          </div>
          <span class="move-eval">Threat</span>
        </div>
      `);
    }

    movesBox.innerHTML = rows.length ? rows.join('') : `<div class="empty">${engineStateText}</div>`;
  }

  function ensureOverlay(board) {
    const rect = getBoardRect(board);
    if (!svgOverlay) {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 800 800');
      svg.setAttribute('preserveAspectRatio', 'none');
      svg.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483646;';

      const styleEl = document.createElementNS('http://www.w3.org/2000/svg', 'style');
      styleEl.textContent = `
        @keyframes meiArrowIn {
          from { opacity: 0; transform: scale(0.97); }
          to { opacity: 1; transform: scale(1); }
        }
        @keyframes meiBadgePop {
          from { opacity: 0; transform: scale(0.82); }
          to { opacity: 1; transform: scale(1); }
        }
        @keyframes meiTargetPulse {
          0%, 100% { opacity: 0.78; transform: scale(0.95); }
          50% { opacity: 0.32; transform: scale(1.07); }
        }
        .mei-anim-arrow {
          transform-box: fill-box;
          transform-origin: center;
          animation: meiArrowIn 180ms cubic-bezier(0.22, 1, 0.36, 1) both;
        }
        .mei-anim-badge {
          transform-box: fill-box;
          transform-origin: center;
          animation: meiBadgePop 240ms cubic-bezier(0.34, 1.56, 0.64, 1) both;
        }
        .mei-target-ring {
          transform-box: fill-box;
          transform-origin: center;
          animation: meiTargetPulse 1.3s ease-in-out infinite;
        }
      `;
      svg.appendChild(styleEl);

      const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      g.setAttribute('id', 'sf-ext-arrows');
      svg.appendChild(g);

      const badgeGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      badgeGroup.setAttribute('id', 'sf-ext-badge');
      svg.appendChild(badgeGroup);

      const wm = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      wm.setAttribute('x', '788');
      wm.setAttribute('y', '786');
      wm.setAttribute('text-anchor', 'end');
      wm.setAttribute('fill', 'rgba(245, 241, 232, 0.92)');
      wm.setAttribute('stroke', 'rgba(18, 17, 15, 0.78)');
      wm.setAttribute('stroke-width', '3');
      wm.setAttribute('stroke-linejoin', 'round');
      wm.setAttribute('paint-order', 'stroke');
      wm.setAttribute('font-size', '16');
      wm.setAttribute('font-family', "-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif");
      wm.setAttribute('font-weight', '700');
      wm.setAttribute('letter-spacing', '0.9');
      wm.textContent = 'meilaa_ck';
      svg.appendChild(wm);

      document.documentElement.appendChild(svg);
      svgOverlay = svg;
      console.info('[MeiChess] Loaded — Made by meilaa_ck');
    }

    const visible = rect.width >= 80 && rect.height >= 80 && settings.enabled;
    const rectKey = `${visible}:${Math.round(rect.left)}:${Math.round(rect.top)}:${Math.round(rect.width)}:${Math.round(rect.height)}`;
    if (rectKey !== lastRectKey) {
      lastRectKey = rectKey;
      svgOverlay.style.display = visible ? 'block' : 'none';
      if (visible) {
        svgOverlay.style.left = `${rect.left}px`;
        svgOverlay.style.top = `${rect.top}px`;
        svgOverlay.style.width = `${rect.width}px`;
        svgOverlay.style.height = `${rect.height}px`;
      }
    }

    updateHud(rect.width >= 80 && rect.height >= 80 && settings.enabled);
    return svgOverlay;
  }

  function squareToCenter(sq, orientation) {
    const f = FILES.indexOf(sq[0]);
    const r = RANKS.indexOf(sq[1]);
    const xIdx = orientation === 'w' ? f : 7 - f;
    const yIdx = orientation === 'w' ? r : 7 - r;
    return { x: xIdx * 100 + 50, y: yIdx * 100 + 50 };
  }

  /**
   * Builds a unified polygon arrow path with a rounded tail cap and optional
   * perpendicular offset so overlapping arrows never collide.
   */
  function buildArrowPath(x1, y1, x2, y2, shaftW, headW, headLen, offsetPx = 0) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len < 10) return '';

    const ux = dx / len;
    const uy = dy / len;
    const px = -uy;
    const py = ux;

    const ox = px * offsetPx;
    const oy = py * offsetPx;
    const startOffset = 16;
    const endOffset = 10;
    const usableLen = Math.max(20, len - startOffset - endOffset);
    const actualHeadLen = Math.min(headLen, usableLen * 0.44);

    const sx = x1 + ux * startOffset + ox;
    const sy = y1 + uy * startOffset + oy;
    const tx = x2 - ux * endOffset + ox;
    const ty = y2 - uy * endOffset + oy;
    const bx = tx - ux * actualHeadLen;
    const by = ty - uy * actualHeadLen;

    const sw = shaftW / 2;
    const hw = headW / 2;

    const tailTopX = sx + px * sw;
    const tailTopY = sy + py * sw;
    const tailBotX = sx - px * sw;
    const tailBotY = sy - py * sw;

    return [
      `M ${tailTopX.toFixed(1)} ${tailTopY.toFixed(1)}`,
      `L ${(bx + px * sw).toFixed(1)} ${(by + py * sw).toFixed(1)}`,
      `L ${(bx + px * hw).toFixed(1)} ${(by + py * hw).toFixed(1)}`,
      `L ${tx.toFixed(1)} ${ty.toFixed(1)}`,
      `L ${(bx - px * hw).toFixed(1)} ${(by - py * hw).toFixed(1)}`,
      `L ${(bx - px * sw).toFixed(1)} ${(by - py * sw).toFixed(1)}`,
      `L ${tailBotX.toFixed(1)} ${tailBotY.toFixed(1)}`,
      `A ${sw.toFixed(1)} ${sw.toFixed(1)} 0 0 1 ${tailTopX.toFixed(1)} ${tailTopY.toFixed(1)}`,
      'Z',
    ].join(' ');
  }

  function appendTacticalRing(group, sq, orientation, color) {
    if (!sq || sq.length < 2) return;
    const c = squareToCenter(sq, orientation);
    const ring = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    ring.setAttribute('cx', String(c.x));
    ring.setAttribute('cy', String(c.y));
    ring.setAttribute('r', '40');
    ring.setAttribute('fill', 'none');
    ring.setAttribute('stroke', color);
    ring.setAttribute('stroke-width', '3.5');
    ring.setAttribute('class', 'mei-target-ring');
    group.appendChild(ring);
  }

  function appendArrowPath(group, uci, orientation, { fill, shaftW, headW, headLen, opacity, dashed, offsetPx = 0 }) {
    const p1 = squareToCenter(uci.slice(0, 2), orientation);
    const p2 = squareToCenter(uci.slice(2, 4), orientation);
    const d = buildArrowPath(p1.x, p1.y, p2.x, p2.y, shaftW, headW, headLen, offsetPx);
    if (!d) return;

    const eff = settings.arrowEffect || 'smooth';
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', fill);
    path.setAttribute('fill-opacity', opacity);
    path.setAttribute('stroke', dashed ? '#083344' : 'rgba(12, 11, 10, 0.82)');
    path.setAttribute('stroke-width', dashed ? '2.6' : '2.2');
    if (dashed) {
      path.setAttribute('stroke-dasharray', '10 5');
    }
    path.setAttribute('stroke-linejoin', 'round');

    if (eff !== 'classic') {
      const animKey = `${uci}:${fill}`;
      if (!animatedArrowKeys.has(animKey)) {
        animatedArrowKeys.add(animKey);
        path.setAttribute('class', 'mei-anim-arrow');
      }
      if (eff === 'neon') {
        path.style.filter = `drop-shadow(0 0 6px ${fill})`;
      } else if (eff === 'smooth') {
        path.style.filter = 'drop-shadow(0 2px 4px rgba(0, 0, 0, 0.42))';
      }
    }

    group.appendChild(path);
  }

  function playCueSound(code) {
    if (!settings.soundAlert) return;
    if (code !== 'inaccuracy' && code !== 'mistake' && code !== 'blunder') return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      const freq = code === 'blunder' ? 210 : code === 'mistake' ? 270 : 340;
      osc.frequency.setValueAtTime(freq, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(freq * 0.72, ctx.currentTime + 0.16);
      gain.gain.setValueAtTime(0.06, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.17);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.18);
      setTimeout(() => ctx.close?.().catch?.(() => {}), 300);
    } catch {}
  }

  function computeSideMaterial(grid, side) {
    const val = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
    let sum = 0;
    for (let r = 0; r < 8; r++) {
      for (let f = 0; f < 8; f++) {
        const ch = grid[r][f];
        if (!ch) continue;
        const isWhite = ch >= 'A' && ch <= 'Z';
        if ((side === 'w') === isWhite) {
          sum += val[ch.toLowerCase()] || 0;
        }
      }
    }
    return sum;
  }

  function detectPlayedMoveUci(oldGrid, newGrid, movedSide) {
    if (!oldGrid || !newGrid) return '';
    let fromSq = '';
    let toSq = '';
    let promo = '';
    for (let r = 0; r < 8; r++) {
      for (let f = 0; f < 8; f++) {
        const a = oldGrid[r][f];
        const b = newGrid[r][f];
        if (a === b) continue;
        const sq = FILES[f] + RANKS[r];
        if (a && !b) {
          const aWhite = a >= 'A' && a <= 'Z';
          if ((movedSide === 'w') === aWhite) {
            // Prefer King square if castling moved both King and Rook
            if (!fromSq || a.toLowerCase() === 'k') fromSq = sq;
          }
        } else if (b) {
          const bWhite = b >= 'A' && b <= 'Z';
          if ((movedSide === 'w') === bWhite) {
            if (!toSq || b.toLowerCase() === 'k') {
              toSq = sq;
              if ((r === 0 || r === 7) && b.toLowerCase() !== 'k' && b.toLowerCase() !== 'p') {
                promo = b.toLowerCase();
              }
            }
          }
        }
      }
    }
    return fromSq && toSq ? `${fromSq}${toSq}${promo}` : '';
  }

  function renderClassificationBadge(svg, orientation) {
    const badgeGroup = svg.querySelector('#sf-ext-badge');
    if (!badgeGroup) return;
    badgeGroup.innerHTML = '';
    if (!settings.enabled || !settings.moveClassify || !lastClassifiedMove?.toSq) return;

    const c = squareToCenter(lastClassifiedMove.toSq, orientation);
    const bx = Math.min(782, c.x + 32);
    const by = Math.max(18, c.y - 32);

    const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    circle.setAttribute('cx', String(bx));
    circle.setAttribute('cy', String(by));
    circle.setAttribute('r', '16');
    circle.setAttribute('fill', lastClassifiedMove.color);
    circle.setAttribute('stroke', '#ffffff');
    circle.setAttribute('stroke-width', '2');

    const txt = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    txt.setAttribute('x', String(bx));
    txt.setAttribute('y', String(by + 5));
    txt.setAttribute('text-anchor', 'middle');
    txt.setAttribute('fill', '#ffffff');
    txt.setAttribute('font-size', lastClassifiedMove.symbol.length > 1 ? '14' : '15');
    txt.setAttribute('font-weight', '800');
    txt.setAttribute('font-family', "-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif");
    txt.textContent = lastClassifiedMove.symbol;

    const eff = settings.arrowEffect || 'smooth';
    if (eff !== 'classic') {
      badgeGroup.setAttribute('class', 'mei-anim-badge');
    } else {
      badgeGroup.removeAttribute('class');
    }
    badgeGroup.appendChild(circle);
    badgeGroup.appendChild(txt);
  }

  function renderHangingMarkers(group, orientation) {
    if (!settings.tacticalScan || !currentHangingSquares.length) return;
    for (const item of currentHangingSquares) {
      const c = squareToCenter(item.sq, orientation);
      const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      dot.setAttribute('cx', String(c.x - 34));
      dot.setAttribute('cy', String(c.y - 34));
      dot.setAttribute('r', '8.5');
      dot.setAttribute('fill', item.kind === 'danger' ? '#ef4444' : '#22c55e');
      dot.setAttribute('stroke', '#0f0e0c');
      dot.setAttribute('stroke-width', '2');
      group.appendChild(dot);
    }
  }

  function renderArrows(lines, orientation) {
    if (!boardRef) return;
    const svg = ensureOverlay(boardRef);

    const eloVal = Number(settings.elo) || 3200;
    const arrowKey = [
      settings.enabled,
      settings.threatArrow,
      settings.moveClassify,
      settings.suggestPremove,
      settings.syzygy,
      settings.tacticalScan,
      settings.arrowEffect || 'smooth',
      lastTurn === currentPlayerSide,
      eloVal,
      orientation,
      settings.multiPv,
      bookStatus,
      currentBookMove?.uci || '',
      currentSyzygy?.moves?.[0]?.uci || '',
      currentHangingSquares.map((h) => `${h.sq}:${h.kind}`).join(','),
      currentSfLine?.uci || '',
      currentThreatUci,
      currentPremoves.map((p) => `${p.uci}:${p.confidencePct}`).join(','),
      lastClassifiedMove ? `${lastClassifiedMove.toSq}:${lastClassifiedMove.code}` : '',
      lines.slice(0, settings.multiPv).map((l) => `${l.rank}:${l.uci}`).join(','),
    ].join('|');

    if (arrowKey === lastArrowRenderKey) return;
    lastArrowRenderKey = arrowKey;

    const fenScope = `${lastSentFen}|${settings.arrowEffect || 'smooth'}`;
    if (fenScope !== animatedArrowsFen) {
      animatedArrowsFen = fenScope;
      animatedArrowKeys = new Set();
    }

    const group = svg.querySelector('#sf-ext-arrows');
    group.innerHTML = '';
    if (!settings.enabled) {
      renderClassificationBadge(svg, orientation);
      return;
    }

    renderHangingMarkers(group, orientation);

    const styles = [
      { fill: '#16a34a', shaftW: 14, headW: 34, headLen: 28, opacity: '0.95' },
      { fill: '#0284c7', shaftW: 11.5, headW: 28, headLen: 23, opacity: '0.90' },
      { fill: '#f97316', shaftW: 9.5, headW: 24, headLen: 20, opacity: '0.88' },
    ];

    const arrows = [];
    const seenUci = new Set();

    if (lastTurn !== currentPlayerSide) {
      const list = settings.suggestPremove
        ? (currentPremoves.length ? currentPremoves : (currentPremove?.uci ? [currentPremove] : []))
        : [];
      const maxPm = eloVal < 3200 ? 2 : Math.max(1, Math.min(2, settings.multiPv));
      const shown = list.slice(0, maxPm).filter((p) => p?.uci);

      const eff = settings.arrowEffect || 'smooth';
      for (let i = shown.length - 1; i >= 0; i--) {
        const pm = shown[i];
        const fill = pm.isBook
          ? '#f59e0b'
          : pm.isElo
            ? '#9333ea'
            : (i === 0 || pm.isSfRef ? '#06b6d4' : '#38bdf8');
        const offsetPx = shown.length > 1 && pm.uci.slice(0, 2) === shown[0].uci.slice(0, 2) && i === 1 ? 8 : 0;
        if (eff === 'tactical' && i === 0) {
          appendTacticalRing(group, pm.uci.slice(2, 4), orientation, fill);
        }
        appendArrowPath(group, pm.uci, orientation, {
          fill,
          shaftW: i === 0 ? 13 : 11,
          headW: i === 0 ? 32 : 27,
          headLen: i === 0 ? 26 : 22,
          opacity: i === 0 ? '0.92' : '0.85',
          dashed: true,
          offsetPx,
        });
      }

      // Draw 1-100% confidence pill on each premove destination square
      const seenSq = new Set();
      for (let i = 0; i < shown.length; i++) {
        const pm = shown[i];
        const toSq = pm.uci.slice(2, 4);
        if (seenSq.has(toSq)) continue;
        seenSq.add(toSq);

        const pct = Math.max(1, Math.min(100, Number(pm.confidencePct) || 50));
        const label = `${pct}%`;
        const c = squareToCenter(toSq, orientation);
        const w = label.length >= 4 ? 48 : label.length === 3 ? 42 : 34;
        const h = 22;
        const bx = Math.max(w / 2 + 4, Math.min(800 - w / 2 - 4, c.x + 20));
        const by = Math.max(h / 2 + 4, Math.min(800 - h / 2 - 4, c.y - 24));
        const pillFill = pm.isBook
          ? '#d97706'
          : pm.isElo
            ? '#7e22ce'
            : (i === 0 || pm.isSfRef ? '#0891b2' : '#0369a1');

        const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        rect.setAttribute('x', String(bx - w / 2));
        rect.setAttribute('y', String(by - h / 2));
        rect.setAttribute('width', String(w));
        rect.setAttribute('height', String(h));
        rect.setAttribute('rx', '6');
        rect.setAttribute('fill', pillFill);
        rect.setAttribute('stroke', '#ecfeff');
        rect.setAttribute('stroke-width', '1.6');

        const txt = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        txt.setAttribute('x', String(bx));
        txt.setAttribute('y', String(by + 4.5));
        txt.setAttribute('text-anchor', 'middle');
        txt.setAttribute('fill', '#ffffff');
        txt.setAttribute('font-size', '12.5');
        txt.setAttribute('font-weight', '800');
        txt.setAttribute('font-family', "-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif");
        txt.textContent = label;

        const pillWrap = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        if (eff !== 'classic') {
          pillWrap.setAttribute('class', 'mei-anim-badge');
        }
        pillWrap.appendChild(rect);
        pillWrap.appendChild(txt);
        group.appendChild(pillWrap);
      }

      renderClassificationBadge(svg, orientation);
      return;
    }

    if (settings.syzygy && currentSyzygy?.moves?.length && eloVal >= 3200) {
      const tbMove = currentSyzygy.moves[0];
      if (tbMove?.uci && !seenUci.has(tbMove.uci)) {
        arrows.push({
          uci: tbMove.uci,
          fill: '#14b8a6',
          shaftW: 14,
          headW: 34,
          headLen: 28,
          opacity: '0.95',
        });
        seenUci.add(tbMove.uci);
      }
    }

    if (bookStatus === 'active' && currentBookMove) {
      arrows.push({
        uci: currentBookMove.uci,
        fill: '#f59e0b',
        shaftW: 14,
        headW: 34,
        headLen: 28,
        opacity: '0.95',
      });
      seenUci.add(currentBookMove.uci);
    }

    if (eloVal < 3200 && lines.length > 0) {
      // Elo-limited mode: Deep Purple = chosen Elo move, Bold Green = Stockfish Max; merged into 1 arrow if identical.
      const eloLine = lines[0];
      const sfLine = currentSfLine;
      const sameMove = sfLine && sfLine.uci === eloLine.uci;

      if (sameMove) {
        if (!seenUci.has(sfLine.uci)) {
          seenUci.add(sfLine.uci);
          arrows.push({ uci: sfLine.uci, ...styles[0] });
        }
      } else {
        if (eloLine && !seenUci.has(eloLine.uci)) {
          seenUci.add(eloLine.uci);
          arrows.push({
            uci: eloLine.uci,
            fill: '#9333ea',
            shaftW: 14,
            headW: 34,
            headLen: 28,
            opacity: '0.95',
          });
        }
        if (sfLine && !seenUci.has(sfLine.uci)) {
          seenUci.add(sfLine.uci);
          arrows.push({ uci: sfLine.uci, ...styles[0] });
        }
      }
    } else {
      const maxEngineArrows = bookStatus === 'active' && currentBookMove
        ? Math.max(0, settings.multiPv - 1)
        : settings.multiPv;

      for (const line of lines) {
        if (arrows.length >= settings.multiPv) break;
        if (seenUci.has(line.uci)) continue;
        if (bookStatus === 'active' && currentBookMove && maxEngineArrows === 0) break;
        seenUci.add(line.uci);
        const styleIdx = Math.min(2, arrows.length);
        arrows.push({ uci: line.uci, ...styles[styleIdx] });
      }
    }

    // Draw opponent's crimson Threat Arrow beneath player arrows so warnings never obscure best moves.
    const eff = settings.arrowEffect || 'smooth';
    if (settings.threatArrow && currentThreatUci && !seenUci.has(currentThreatUci)) {
      if (eff === 'tactical') {
        appendTacticalRing(group, currentThreatUci.slice(2, 4), orientation, '#dc2626');
      }
      appendArrowPath(group, currentThreatUci, orientation, {
        fill: '#dc2626',
        shaftW: 11,
        headW: 27,
        headLen: 22,
        opacity: '0.90',
      });
    }

    // Offset parallel/reverse overlapping arrows slightly so both remain readable
    for (let i = 0; i < arrows.length; i++) {
      for (let j = i + 1; j < arrows.length; j++) {
        const a = arrows[i].uci;
        const b = arrows[j].uci;
        if (a.slice(0, 2) === b.slice(0, 2) || (a.slice(0, 2) === b.slice(2, 4) && a.slice(2, 4) === b.slice(0, 2))) {
          arrows[j].offsetPx = 7;
        }
      }
    }

    // Draw secondary arrows underneath so the primary arrow stays clean on top
    if (eff === 'tactical' && arrows[0]?.uci) {
      appendTacticalRing(group, arrows[0].uci.slice(2, 4), orientation, arrows[0].fill);
    }
    for (const item of arrows.reverse()) {
      appendArrowPath(group, item.uci, orientation, item);
    }
    renderClassificationBadge(svg, orientation);
  }

  function tick() {
    const board = findBoard();
    if (!board) {
      if (svgOverlay) svgOverlay.style.display = 'none';
      if (hudHost) hudHost.style.display = 'none';
      lastRectKey = '';
      return;
    }
    boardRef = board;

    const grid = isLichess() ? readLichessBoard(board) : readChessComBoard(board);
    if (!grid) {
      // Transient animation/loading frame: keep existing overlay synced without clearing arrows!
      ensureOverlay(board);
      return;
    }

    const placement = gridToPlacement(grid);
    const orientation = getOrientation(board);
    const playerSide = settings.side === 'auto' ? orientation : settings.side;
    currentPlayerSide = playerSide;

    const rawBridgeFen = !isLichess() ? document.documentElement.getAttribute('data-meichess-fen') : null;
    const bridgeMatch = rawBridgeFen && rawBridgeFen.trim().split(/\s+/)[0] === placement;
    const bridgeParts = bridgeMatch
      ? rawBridgeFen.trim().split(/\s+/)
      : (lastBridgeState && lastBridgeState.placement === placement ? lastBridgeState.fen.trim().split(/\s+/) : null);

    let turn = lastTurn;
    if (bridgeParts && (bridgeParts[1] === 'w' || bridgeParts[1] === 'b')) {
      turn = bridgeParts[1];
      lastEpSquare = bridgeParts[3] || '-';
    } else if (!lastBoardKey) {
      lastEpSquare = '-';
      turn = detectTurn(board, placement, null, grid);
    } else if (placement !== lastBoardKey) {
      lastEpSquare = detectEnPassant(prevGrid, grid);
      turn = detectTurn(board, placement, prevGrid, grid);
    } else {
      turn = detectTurn(board, placement, null, grid);
    }

    const previousGrid = prevGrid;
    const previousPlacement = lastBoardKey;
    const previousTurn = lastTurn;

    lastTurn = turn;
    lastBoardKey = placement;
    prevGrid = grid;
    currentTrapTip = (window.SF_TRAP_NOTES && window.SF_TRAP_NOTES[`${placement} ${turn}`]) || '';

    if (placement === 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR') {
      lastClassifiedMove = null;
      prevPlayerSnapshot = null;
      currentThreatUci = '';
      currentSyzygy = null;
      lastActiveBookLabel = '';
      gameMoves = [];
      gameAccuracySamples = [];
      ratedFensSet = new Set();
    } else if (previousGrid && previousPlacement && placement !== previousPlacement) {
      const castlingNow = bridgeParts?.[2] || computeCastling(grid);
      const afterFenNow = `${placement} ${turn} ${castlingNow} ${lastEpSquare} 0 1`;
      recordGameMove(previousGrid, grid, previousTurn, afterFenNow);
    }

    const scanCastling = bridgeParts?.[2] || computeCastling(grid);
    const scanFen = `${placement} ${turn} ${scanCastling} ${lastEpSquare} 0 1`;
    currentHangingSquares = settings.enabled ? scanHangingPieces(scanFen, playerSide) : [];

    if (!settings.enabled) {
      currentLines = [];
      currentBookMove = null;
      currentThreatUci = '';
      bookStatus = 'none';
      renderArrows([], orientation);
      if (lastSentFen) {
        lastSentFen = '';
        safeSend({ type: 'STOP' });
      }
      return;
    }

    if (turn !== playerSide) {
      // Detect the exact move the player just played and trigger background Move Classification during opponent's turn
      if (
        settings.moveClassify &&
        previousTurn === playerSide &&
        previousGrid &&
        previousPlacement &&
        placement !== previousPlacement &&
        prevPlayerSnapshot?.placement === previousPlacement
      ) {
        const playedUci = detectPlayedMoveUci(previousGrid, grid, playerSide);
        if (playedUci) {
          const isSacrifice = computeSideMaterial(grid, playerSide) < computeSideMaterial(previousGrid, playerSide);
          const afterCastling = bridgeParts?.[2] || computeCastling(grid);
          const afterFen = `${placement} ${turn} ${afterCastling} ${lastEpSquare} 0 1`;
          safeSend({
            type: 'CLASSIFY_MOVE',
            prevFen: prevPlayerSnapshot.fen || '',
            afterFen,
            playedUci,
            prevBookUci: prevPlayerSnapshot.bookUci || '',
            prevBestUci: prevPlayerSnapshot.bestUci,
            prevBestCp: prevPlayerSnapshot.bestCp,
            prevSecondCp: prevPlayerSnapshot.secondCp,
            isSacrifice,
          });
        }
      }

      currentLines = [];
      currentSfLine = null;
      currentBookMove = null;
      polyglotBookResult = null;
      cloudBookResult = null;
      currentThreatUci = '';
      bookStatus = 'waiting';

      if (settings.suggestPremove) {
        const castling = bridgeParts?.[2] || computeCastling(grid);
        const fen = `${placement} ${turn} ${castling} ${lastEpSquare} 0 1`;
        if (fen !== lastSentFen) {
          lastSentFen = fen;
          lastAnalyzeSentAt = Date.now();
          const reqId = ++analyzeSeq;
          currentReqId = reqId;
          currentPremove = null;
          currentPremoves = [];
          premoveFinalReceived = false;
          engineStateText = 'Premove...';
          renderArrows([], orientation);
          safeSend({
            type: 'ANALYZE',
            fen,
            reqId,
            premove: true,
            multiPv: 1,
            depth: settings.depth,
            style: settings.style,
            turbo: settings.turbo,
            threatArrow: false,
            elo: settings.elo,
          });
        } else {
          if (!currentPremove && !premoveFinalReceived && Date.now() - lastAnalyzeSentAt > 3500) {
            lastAnalyzeSentAt = Date.now();
            const reqId = ++analyzeSeq;
            currentReqId = reqId;
            engineStateText = 'Premove...';
            safeSend({
              type: 'ANALYZE',
              fen,
              reqId,
              premove: true,
              multiPv: 1,
              depth: settings.depth,
              style: settings.style,
              turbo: settings.turbo,
              threatArrow: false,
              elo: settings.elo,
            });
          }
          renderArrows([], orientation);
        }
        return;
      }

      engineStateText = 'Opponent turn';
      currentPremove = null;
      currentPremoves = [];
      renderArrows([], orientation);
      if (lastSentFen) {
        lastSentFen = '';
        safeSend({ type: 'STOP' });
      }
      return;
    }

    currentPremove = null;
    currentPremoves = [];

    const castling = bridgeParts?.[2] || computeCastling(grid);
    const fen = `${placement} ${turn} ${castling} ${lastEpSquare} 0 1`;
    const adaptive = getAdaptiveTiming(settings.depth, readPlayerClockSeconds(orientation, playerSide));
    currentTimeModeTag = adaptive.tag;

    const activeOpeningId = playerSide === 'w' ? settings.whiteOpening : settings.blackOpening;
    const fenChanged = !lastSentFen || lastSentFen.split(' ')[0] !== placement;

    if (fen !== lastSentFen) {
      lastSentFen = fen;
      lastAnalyzeSentAt = Date.now();
      const reqId = ++analyzeSeq;
      currentReqId = reqId;
      if (fenChanged) {
        currentLines = [];
        currentSfLine = null;
        currentSyzygy = null;
        polyglotBookResult = null;
        cloudBookResult = null;
        currentThreatUci = '';
      }
      currentBookMove = resolveCurrentBook(activeOpeningId, placement, turn, playerSide);
      prevPlayerSnapshot = {
        placement,
        fen,
        bookUci: currentBookMove?.uci || '',
        bestUci: '',
        bestCp: null,
        secondCp: null,
      };
      bookStatus = currentBookMove
        ? evaluateBookSafety(currentBookMove, currentLines, activeOpeningId)
        : activeOpeningId !== 'none'
          ? 'ended'
          : 'none';
      engineStateText = 'Thinking...';
      renderArrows(currentLines, orientation);
      safeSend({
        type: 'ANALYZE',
        fen,
        reqId,
        multiPv: settings.multiPv,
        depth: adaptive.depth,
        maxMoveTimeMs: adaptive.maxMoveTimeMs,
        style: settings.style,
        turbo: settings.turbo,
        threatArrow: settings.threatArrow,
        elo: settings.elo,
        cloudBook: bookConfig.cloudBook,
        polyglotMode: bookConfig.polyglotMode,
        activeBookId: bookConfig.activeBookId,
      });
    } else {
      currentBookMove = resolveCurrentBook(activeOpeningId, placement, turn, playerSide);
      if (prevPlayerSnapshot?.placement === placement && currentBookMove?.uci) {
        prevPlayerSnapshot.bookUci = currentBookMove.uci;
      }
      if (!currentLines.length && Date.now() - lastAnalyzeSentAt > 3500) {
        lastAnalyzeSentAt = Date.now();
        const reqId = ++analyzeSeq;
        currentReqId = reqId;
        engineStateText = 'Retrying...';
        safeSend({
          type: 'ANALYZE',
          fen,
          reqId,
          multiPv: settings.multiPv,
          depth: adaptive.depth,
          maxMoveTimeMs: adaptive.maxMoveTimeMs,
          style: settings.style,
          turbo: settings.turbo,
          threatArrow: settings.threatArrow,
          elo: settings.elo,
          cloudBook: bookConfig.cloudBook,
          polyglotMode: bookConfig.polyglotMode,
          activeBookId: bookConfig.activeBookId,
        });
      }
      bookStatus = currentBookMove
        ? evaluateBookSafety(currentBookMove, currentLines, activeOpeningId)
        : activeOpeningId !== 'none'
          ? 'ended'
          : 'none';
      renderArrows(currentLines, orientation);
    }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'SETTINGS_SYNC') {
      if (msg.sfBookConfig) applyBookConfigUpdate(msg.sfBookConfig);
      if (msg.sfSettings) applySettingsUpdate(msg.sfSettings);
      return;
    }
    if (msg.type === 'BOOKS_UPDATED') {
      chrome.storage.local.get(['sfBookConfig'], (res) => {
        if (res?.sfBookConfig) applyBookConfigUpdate(res.sfBookConfig);
        else {
          polyglotBookResult = null;
          lastSentFen = '';
          tick();
        }
      });
      return;
    }
    if (msg.type === 'ENGINE_STATUS') {
      if (lastTurn === currentPlayerSide) {
        engineStateText = msg.text || engineStateText;
        if (msg.state === 'ready' && lastSentFen && !currentLines.length) {
          lastSentFen = '';
        }
      }
      if (boardRef) ensureOverlay(boardRef);
      return;
    }
    if (msg.type === 'PREMOVE_UPDATE' && msg.fen === lastSentFen && (!msg.reqId || msg.reqId === currentReqId)) {
      if (msg.isFinal) premoveFinalReceived = true;
      let list = Array.isArray(msg.premoves) && msg.premoves.length
        ? msg.premoves
        : msg.premoveUci
          ? [{
              uci: msg.premoveUci,
              oppBestUci: msg.oppBestUci || '',
              confidencePct: Math.max(1, Math.min(100, Number(msg.confidencePct) || 50)),
              depth: msg.depth || 0,
              scoreType: msg.scoreType || 'cp',
              scoreVal: msg.scoreVal || 0,
            }]
          : [];

      const bookPm = resolvePremoveBookMove(lastSentFen, msg.oppBestUci);
      if (bookPm) {
        currentBookMove = bookPm;
        bookStatus = 'active';
        const bookEntry = {
          uci: bookPm.uci,
          oppBestUci: msg.oppBestUci || '',
          confidencePct: Math.max(85, Math.min(99, Number(msg.confidencePct) || 88)),
          isBook: true,
          isGambit: Boolean(bookPm.isGambit),
          openingName: bookPm.openingName || '',
          depth: msg.depth || 0,
          scoreType: msg.scoreType || 'cp',
          scoreVal: msg.scoreVal || 0,
        };
        list = [bookEntry, ...list.filter((p) => p.uci !== bookPm.uci)];
      }

      currentPremoves = list;
      currentPremove = list[0] || null;
      engineStateText = currentPremove ? 'Premove' : (msg.isFinal ? 'No safe premove' : 'Waiting');
      if (boardRef) renderArrows([], getOrientation(boardRef));
      return;
    }
    if (msg.type === 'THREAT_UPDATE' && msg.fen === lastSentFen && (!msg.reqId || msg.reqId === currentReqId)) {
      currentThreatUci = msg.threatUci || '';
      if (boardRef) renderArrows(currentLines, getOrientation(boardRef));
      return;
    }
    if (msg.type === 'MOVE_CLASSIFIED') {
      lastClassifiedMove = msg;
      if (msg.afterFen && !ratedFensSet.has(msg.afterFen)) {
        ratedFensSet.add(msg.afterFen);
        gameAccuracySamples.push({ cpLoss: msg.cpLoss || 0, code: msg.code || 'good' });
      }
      if (msg.afterFen && msg.afterFen !== lastPlayedAudioFen) {
        lastPlayedAudioFen = msg.afterFen;
        playCueSound(msg.code);
      }
      if (boardRef) {
        lastArrowRenderKey = '';
        lastHudRenderKey = '';
        renderArrows(currentLines, getOrientation(boardRef));
      }
      return;
    }
    if (msg.type === 'SYZYGY_RESULT' && msg.fen === lastSentFen && (!msg.reqId || msg.reqId === currentReqId)) {
      currentSyzygy = msg;
      if (boardRef) {
        lastArrowRenderKey = '';
        lastHudRenderKey = '';
        renderArrows(currentLines, getOrientation(boardRef));
      }
      return;
    }
    if (msg.type === 'BOOK_RESULT' && msg.fen === lastSentFen && (!msg.reqId || msg.reqId === currentReqId)) {
      if (msg.source === 'polyglot') {
        polyglotBookResult = msg;
      } else if (msg.source === 'cloud') {
        cloudBookResult = msg;
      }
      if (boardRef && lastBoardKey) {
        const activeOpeningId = currentPlayerSide === 'w' ? settings.whiteOpening : settings.blackOpening;
        currentBookMove = resolveCurrentBook(activeOpeningId, lastBoardKey, lastTurn, currentPlayerSide);
        bookStatus = currentBookMove
          ? evaluateBookSafety(currentBookMove, currentLines, activeOpeningId)
          : activeOpeningId !== 'none'
            ? 'ended'
            : 'none';
        renderArrows(currentLines, getOrientation(boardRef));
      }
      return;
    }
    if (msg.type === 'SF_BEST_UPDATE' && msg.fen === lastSentFen && (!msg.reqId || msg.reqId === currentReqId)) {
      currentSfLine = msg.sfLine || null;
      if (currentSfLine && prevPlayerSnapshot?.placement === lastBoardKey) {
        const toCp = (l) => l.scoreType === 'mate' ? (l.scoreVal > 0 ? 10000 : -10000) : l.scoreVal;
        prevPlayerSnapshot.bestUci = currentSfLine.uci;
        prevPlayerSnapshot.bestCp = toCp(currentSfLine);
      }
      if (boardRef) renderArrows(currentLines, getOrientation(boardRef));
      return;
    }
    if (msg.type === 'COACH_UPDATE' && msg.fen === lastSentFen && (!msg.reqId || msg.reqId === currentReqId)) {
      currentLines = msg.lines || [];
      if (msg.sfLine) {
        currentSfLine = msg.sfLine;
      } else if ((Number(settings.elo) || 3200) >= 3200 && currentLines.length > 0) {
        currentSfLine = currentLines[0];
      }
      if (currentLines.length > 0 && lastBoardKey) {
        const evalRef = currentSfLine || currentLines[0];
        const l2 = currentLines[1];
        const toCp = (l) => l.scoreType === 'mate' ? (l.scoreVal > 0 ? 10000 : -10000) : l.scoreVal;
        prevPlayerSnapshot = {
          placement: lastBoardKey,
          fen: lastSentFen,
          bookUci: currentBookMove?.uci || prevPlayerSnapshot?.bookUci || '',
          bestUci: evalRef.uci,
          bestCp: toCp(evalRef),
          secondCp: l2 ? toCp(l2) : null,
        };
      }
      const activeOpeningId = currentPlayerSide === 'w' ? settings.whiteOpening : settings.blackOpening;
      bookStatus = currentBookMove
        ? evaluateBookSafety(currentBookMove, currentLines, activeOpeningId)
        : activeOpeningId !== 'none'
          ? 'ended'
          : 'none';
      engineStateText = 'Ready';
      if (boardRef) {
        renderArrows(currentLines, getOrientation(boardRef));
      }
    }
  });

  window.addEventListener('scroll', () => { if (boardRef) ensureOverlay(boardRef); }, { passive: true });
  window.addEventListener('resize', () => { if (boardRef) ensureOverlay(boardRef); }, { passive: true });
  setInterval(tick, 180);
})();
