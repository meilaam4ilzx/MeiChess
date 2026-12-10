// Runs Stockfish 19 WASM inside a dedicated Web Worker under the extension's offscreen page.

let worker = null;
let ready = false;
let searching = false;
let stopSent = false;
let queuedAnalyze = null;
let currentFen = '';
let currentStyle = 'gm';
let currentSearchMultiPv = 1;
let currentTargetDepth = 16;
let lastEmittedDepth = 0;
let configuredMultiPv = null;
let searchWatchdog = null;
const pvMap = new Map();

// Natural GM-style tie-breaker squares when top moves are nearly equal (within 15 cp).
const CENTRAL_SQUARES = new Set([
  'c3', 'd3', 'e3', 'f3',
  'c4', 'd4', 'e4', 'f4',
  'c5', 'd5', 'e5', 'f5',
  'c6', 'd6', 'e6', 'f6',
]);
const EDGE_SQUARES = new Set(['a3', 'h3', 'a6', 'h6', 'a4', 'h4', 'a5', 'h5']);

function clearWatchdog() {
  if (searchWatchdog) {
    clearTimeout(searchWatchdog);
    searchWatchdog = null;
  }
}

function notifyStatus(state, text) {
  chrome.runtime.sendMessage({
    target: 'background',
    type: 'ENGINE_STATUS',
    state,
    text,
  }).catch(() => {});
}

function initWorker() {
  clearWatchdog();
  if (worker) {
    try { worker.terminate(); } catch {}
    worker = null;
  }
  ready = false;
  searching = false;
  stopSent = false;
  configuredMultiPv = null;

  notifyStatus('loading', 'Loading engine...');
  worker = new Worker(chrome.runtime.getURL('stockfish/stockfish-19-lite-single.js'));
  worker.onmessage = (e) => handleLine(String(e.data || ''));
  worker.onerror = (err) => {
    err?.preventDefault?.();
    ready = false;
    searching = false;
    stopSent = false;
    clearWatchdog();
    notifyStatus('loading', 'Restarting engine...');
    setTimeout(() => initWorker(), 200);
  };
  worker.postMessage('uci');
}

function gmNaturalBonus(uci) {
  const from = uci.slice(0, 2);
  const to = uci.slice(2, 4);
  let bonus = 0;

  // Prefer castling and central development when evaluations are tied.
  if ((from === 'e1' && (to === 'g1' || to === 'c1')) ||
      (from === 'e8' && (to === 'g8' || to === 'c8'))) {
    bonus += 12;
  }
  if (CENTRAL_SQUARES.has(to)) bonus += 6;
  if (EDGE_SQUARES.has(to)) bonus -= 4;
  if (from[1] === '1' || from[1] === '8') bonus += 3;
  return bonus;
}

function rankLines(rawLines) {
  if (currentStyle !== 'gm' || rawLines.length <= 1) return rawLines;
  const top = rawLines[0];
  if (top.scoreType === 'mate') return rawLines;

  const candidates = rawLines.map((line) => {
    if (line.scoreType === 'mate') return { ...line, gmScore: -10000 };
    const diffFromTop = top.scoreVal - line.scoreVal;
    // Never override a move that's clearly stronger tactically (> 15 cp gap).
    if (diffFromTop > 15) return { ...line, gmScore: line.scoreVal };
    return { ...line, gmScore: line.scoreVal + gmNaturalBonus(line.uci) };
  });

  candidates.sort((a, b) => b.gmScore - a.gmScore);
  return candidates.map((item, idx) => ({ ...item, rank: idx + 1 }));
}

function startSearch({ fen, multiPv = 1, depth = 16, style = 'gm' }) {
  if (!worker || !ready) return;
  searching = true;
  stopSent = false;
  currentFen = fen;
  currentStyle = style;
  currentTargetDepth = depth;
  lastEmittedDepth = 0;
  pvMap.clear();

  const searchMultiPv = style === 'gm' ? Math.max(3, multiPv) : multiPv;
  currentSearchMultiPv = searchMultiPv;
  const moveTime = depth >= 20 ? 5500 : depth >= 16 ? 3000 : 1500;

  // Guard against WASM hangs so the UI never stays stuck on "Thinking...".
  clearWatchdog();
  searchWatchdog = setTimeout(() => {
    if (searching) {
      queuedAnalyze = { fen: currentFen, multiPv, depth, style: currentStyle };
      initWorker();
    }
  }, moveTime + 3500);

  if (configuredMultiPv !== searchMultiPv) {
    configuredMultiPv = searchMultiPv;
    worker.postMessage(`setoption name MultiPV value ${searchMultiPv}`);
  }
  worker.postMessage(`position fen ${fen}`);
  worker.postMessage(`go depth ${depth} movetime ${moveTime}`);
}

function emitUpdate(isFinal = false) {
  if (!pvMap.size) return;
  const rawSorted = Array.from(pvMap.values()).sort((a, b) => a.rank - b.rank);
  const lines = rankLines(rawSorted);
  chrome.runtime.sendMessage({
    target: 'background',
    type: 'COACH_UPDATE',
    fen: currentFen,
    lines,
    isFinal,
  }).catch(() => {});
}

function handleLine(line) {
  if (line === 'uciok') {
    worker.postMessage('setoption name Hash value 32');
    worker.postMessage('setoption name Skill Level value 20');
    worker.postMessage('isready');
    return;
  }
  if (line === 'readyok') {
    ready = true;
    notifyStatus('ready', 'Ready');
    if (queuedAnalyze) {
      const req = queuedAnalyze;
      queuedAnalyze = null;
      startSearch(req);
    }
    return;
  }
  if (line.startsWith('bestmove ')) {
    clearWatchdog();
    // Flush final settled lines if the search stopped before hitting currentSearchMultiPv (e.g., forced mate/single legal move).
    if (!stopSent && pvMap.size > 0) {
      emitUpdate(true);
    }
    // Give single-threaded Asyncify WASM ample margin after `bestmove` to finish unwinding before starting the next search.
    setTimeout(() => {
      searching = false;
      stopSent = false;
      if (queuedAnalyze) {
        const next = queuedAnalyze;
        queuedAnalyze = null;
        startSearch(next);
      }
    }, 35);
    return;
  }
  if (line.startsWith('info ') && line.includes(' pv ') && line.includes(' score ')) {
    if (line.includes('upperbound') || line.includes('lowerbound')) return;

    const depthMatch = line.match(/\bdepth\s+(\d+)/);
    const multiPvMatch = line.match(/\bmultipv\s+(\d+)/);
    const scoreCpMatch = line.match(/\bscore\s+cp\s+(-?\d+)/);
    const scoreMateMatch = line.match(/\bscore\s+mate\s+(-?\d+)/);
    const pvMatch = line.match(/\bpv\s+(.+)$/);
    if (!pvMatch) return;

    const multipv = multiPvMatch ? Number(multiPvMatch[1]) : 1;
    const depth = depthMatch ? Number(depthMatch[1]) : 0;
    const pvMoves = pvMatch[1].trim().split(/\s+/);
    const firstMove = pvMoves[0];
    if (!firstMove) return;

    let scoreType = 'cp';
    let scoreVal = 0;
    if (scoreMateMatch) {
      scoreType = 'mate';
      scoreVal = Number(scoreMateMatch[1]);
    } else if (scoreCpMatch) {
      scoreType = 'cp';
      scoreVal = Number(scoreCpMatch[1]);
    }

    pvMap.set(multipv, {
      rank: multipv,
      depth,
      uci: firstMove,
      scoreType,
      scoreVal,
    });

    // Wait until Stockfish reaches at least depth 9 and completes all PV lines for this depth
    // so arrows don't jump around during shallow depth 1-8 iterations.
    const minEmitDepth = Math.min(9, currentTargetDepth);
    if (depth >= minEmitDepth && multipv >= currentSearchMultiPv && depth > lastEmittedDepth) {
      lastEmittedDepth = depth;
      emitUpdate(depth >= currentTargetDepth);
    }
  }
}

function requestAnalyze(req) {
  if (!ready) {
    queuedAnalyze = req;
    if (!worker) initWorker();
    return;
  }
  if (searching) {
    queuedAnalyze = req;
    if (!stopSent) {
      stopSent = true;
      worker.postMessage('stop');
    }
    return;
  }
  startSearch(req);
}

function requestStop() {
  queuedAnalyze = null;
  if (worker && ready && searching && !stopSent) {
    stopSent = true;
    worker.postMessage('stop');
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.target !== 'offscreen') return;
  if (msg.type === 'ANALYZE') {
    requestAnalyze(msg);
  } else if (msg.type === 'STOP') {
    requestStop();
  }
});

initWorker();
chrome.runtime.sendMessage({ target: 'background', type: 'OFFSCREEN_READY' }).catch(() => {});
