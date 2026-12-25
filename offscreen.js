// Runs Stockfish 19 WASM inside Web Workers + handles Polyglot (.bin / .pgn), Lichess Explorer,
// upgraded GM Style move ranking, Threat Arrow null-move probes, and Move Classification.

let worker = null;
let ready = false;
let searching = false;
let stopSent = false;
let queuedAnalyze = null;
let currentFen = '';
let currentReqId = 0;
let currentStyle = 'gm';
let currentSearchMultiPv = 1;
let currentTargetDepth = 16;
let currentTurbo = false;
let currentThreatEnabled = true;
let currentElo = 3200; // 3200 = Max (Full Stockfish 19), 400..3100 = Elo-calibrated
let currentPremoveMode = false;
let lastEmittedDepth = 0;
let configuredMultiPv = null;
let configuredHash = null;
let configuredLimitStrength = null;
let configuredUciElo = null;
let configuredSkillLevel = null;
let searchWatchdog = null;
let latestRequestedFen = '';
let latestRequestedReqId = 0;
let premoveVerifySession = null;
const pvMap = new Map();

// Dedicated lightweight second worker for Threat Arrow & Move Classification
// so main player search is never interrupted or delayed.
let auxWorker = null;
let auxReady = false;
let auxBusy = false;
let auxStopSent = false;
let auxCurrentTask = null;
let auxQueuedTask = null;
let auxWatchdog = null;
let auxLatestScore = null;

// Cache baseline eval of each analyzed player position so Threat Arrow measures real net danger
const baselineScoreByFen = new Map();
const MAX_BASELINE_CACHE = 80;

let bookConfig = {
  activeBookId: null,
  polyglotMode: 'best',
  cloudBook: 'off',
};
let loadedBook = { id: null, name: '', buffer: null };
let bookLoadPromise = null;
const cloudCache = new Map();
const MAX_CLOUD_CACHE = 300;

const CENTRAL_SQUARES = new Set([
  'c3', 'd3', 'e3', 'f3',
  'c4', 'd4', 'e4', 'f4',
  'c5', 'd5', 'e5', 'f5',
  'c6', 'd6', 'e6', 'f6',
]);
const WHITE_PRESSURE = new Set(['f7', 'g7', 'h7', 'e6', 'd6']);
const BLACK_PRESSURE = new Set(['f2', 'g2', 'h2', 'e3', 'd3']);
const EDGE_SQUARES = new Set(['a3', 'h3', 'a6', 'h6', 'a4', 'h4', 'a5', 'h5']);

function clearWatchdog() {
  if (searchWatchdog) {
    clearTimeout(searchWatchdog);
    searchWatchdog = null;
  }
}

function clearAuxWatchdog() {
  if (auxWatchdog) {
    clearTimeout(auxWatchdog);
    auxWatchdog = null;
  }
}

function sendToBackground(msg) {
  chrome.runtime.sendMessage({ target: 'background', ...msg }).catch(() => {});
}

function notifyStatus(state, text) {
  sendToBackground({ type: 'ENGINE_STATUS', state, text });
}

function scoreToCp(scoreType, scoreVal) {
  if (scoreType === 'mate') {
    return scoreVal > 0 ? 10000 - Math.min(99, Math.abs(scoreVal)) * 20 : -10000 + Math.min(99, Math.abs(scoreVal)) * 20;
  }
  return Number(scoreVal) || 0;
}

// Chess.com / Lichess logistic Expected Points (Win%) formula: Win% in [0, 100]
function cpToWinPct(cp) {
  const clamped = Math.max(-2000, Math.min(2000, cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * clamped)) - 1);
}

function scoreToWinPct(scoreType, scoreVal) {
  if (scoreType === 'mate') {
    return scoreVal > 0 ? 100 : 0;
  }
  return cpToWinPct(Number(scoreVal) || 0);
}

function detectChessComSacrifice(prevFen, playedUci, materialDropped) {
  if (materialDropped) return true;
  if (!globalThis.Chess || !prevFen || !playedUci || playedUci.length < 4) return false;
  const VAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
  try {
    const chess = new globalThis.Chess(prevFen);
    const from = playedUci.slice(0, 2);
    const to = playedUci.slice(2, 4);
    const promo = playedUci.length > 4 ? playedUci[4] : undefined;
    const targetBefore = chess.get(to);
    const moveObj = chess.move({ from, to, promotion: promo });
    if (!moveObj) return false;
    const moverVal = VAL[moveObj.piece] || 0;
    const capturedVal = targetBefore ? (VAL[targetBefore.type] || 0) : 0;
    if (moverVal < 3) return false; // Pawn moves don't trigger Brilliant piece sacrifice on destination
    const oppColor = chess.turn(); // Turn has flipped to opponent
    const attackedOnDest = chess.isAttacked(to, oppColor);
    return attackedOnDest && moverVal > capturedVal;
  } catch {
    return false;
  }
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
  configuredHash = null;
  configuredLimitStrength = null;
  configuredUciElo = null;
  configuredSkillLevel = null;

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

function initAuxWorker() {
  clearAuxWatchdog();
  if (auxWorker) {
    try { auxWorker.terminate(); } catch {}
    auxWorker = null;
  }
  auxReady = false;
  auxBusy = false;
  auxStopSent = false;
  auxCurrentTask = null;

  auxWorker = new Worker(chrome.runtime.getURL('stockfish/stockfish-19-lite-single.js'));
  auxWorker.onmessage = (e) => handleAuxLine(String(e.data || ''));
  auxWorker.onerror = (err) => {
    err?.preventDefault?.();
    auxReady = false;
    auxBusy = false;
    auxStopSent = false;
    auxCurrentTask = null;
    clearAuxWatchdog();
  };
  auxWorker.postMessage('uci');
}

function countBoardPieces(boardArr) {
  let cnt = 0;
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      if (boardArr[r][c]) cnt++;
    }
  }
  return cnt;
}

/**
 * Evaluates natural GM / aggressive attacking move preferences without ever overriding
 * clear tactical advantages (> 18 cp gap).
 */
function gmNaturalBonus(uci, chess, pieceCount) {
  const from = uci.slice(0, 2);
  const to = uci.slice(2, 4);
  const promo = uci.length > 4 ? uci[4] : undefined;
  let bonus = 0;

  if (chess) {
    try {
      const targetPiece = chess.get(to);
      const mover = chess.get(from);
      const moveObj = chess.move({ from, to, promotion: promo });
      if (moveObj) {
        // Avoid trading Queens early while pieces remain active (preserves Gambit / attack pressure).
        if (mover?.type === 'q' && targetPiece?.type === 'q' && pieceCount >= 20) {
          bonus -= 12;
        }
        // Favor forcing checks and attacking the opponent's king zone.
        if (chess.inCheck()) {
          bonus += 8;
        }
        if ((mover?.color === 'w' && WHITE_PRESSURE.has(to)) ||
            (mover?.color === 'b' && BLACK_PRESSURE.has(to))) {
          bonus += 5;
        }
        if (moveObj.isKingsideCastle?.() || moveObj.isQueensideCastle?.()) {
          bonus += 14;
        }
        chess.undo();
      }
    } catch {}
  } else if ((from === 'e1' && (to === 'g1' || to === 'c1')) ||
             (from === 'e8' && (to === 'g8' || to === 'c8'))) {
    bonus += 14;
  }

  if (CENTRAL_SQUARES.has(to)) bonus += 6;
  if (EDGE_SQUARES.has(to)) bonus -= 5;
  if (from[1] === '1' || from[1] === '8') bonus += 4;
  return bonus;
}

function rankLines(rawLines) {
  if (currentStyle !== 'gm' || rawLines.length <= 1) return rawLines;
  const top = rawLines[0];
  if (top.scoreType === 'mate') return rawLines;

  let chess = null;
  let pieceCount = 32;
  if (globalThis.Chess && currentFen) {
    try {
      chess = new globalThis.Chess(currentFen);
      pieceCount = countBoardPieces(chess.board());
    } catch {
      chess = null;
    }
  }

  const candidates = rawLines.map((line) => {
    if (line.scoreType === 'mate') return { ...line, gmScore: -10000 };
    const diffFromTop = top.scoreVal - line.scoreVal;
    if (diffFromTop > 18) return { ...line, gmScore: line.scoreVal };
    return { ...line, gmScore: line.scoreVal + gmNaturalBonus(line.uci, chess, pieceCount) };
  });

  candidates.sort((a, b) => b.gmScore - a.gmScore);
  return candidates.map((item, idx) => ({ ...item, rank: idx + 1 }));
}

/**
 * Deterministic Boltzmann Softmax move picker for Elo 400..1300 (below Stockfish's native
 * UCI_Elo minimum of 1320). Keyed strictly by (fen, elo) so arrows never flicker on ticks.
 */
function pickEloCalibratedLines(rawLines, elo, fen) {
  if (!rawLines || rawLines.length <= 1 || elo >= 1320) return rawLines;

  // Map elo 400..1300 -> Win% softmax temperature 16.0 -> 2.4
  const clamped = Math.max(400, Math.min(1300, elo));
  const tNorm = (clamped - 400) / (1300 - 400);
  const temperature = 16.0 - tNorm * 13.6;

  // Filter out instant self-mates (-M1..-M2) if safer moves exist (makes ~450 Elo feel natural, not random)
  const nonInstantMate = rawLines.filter((l) => !(l.scoreType === 'mate' && l.scoreVal < 0 && l.scoreVal >= -2));
  const pool = nonInstantMate.length > 0 ? nonInstantMate : rawLines;

  const winPcts = pool.map((l) => scoreToWinPct(l.scoreType, l.scoreVal));
  const maxWin = Math.max(...winPcts);
  const weights = winPcts.map((w) => Math.exp((w - maxWin) / temperature));
  const totalWeight = weights.reduce((a, b) => a + b, 0);

  let chosenIdx = 0;
  if (totalWeight > 0) {
    const seed = stableHash32(`${fen}:${clamped}`);
    let r = ((seed % 100000) / 100000) * totalWeight;
    for (let i = 0; i < weights.length; i++) {
      r -= weights[i];
      if (r <= 0) {
        chosenIdx = i;
        break;
      }
    }
  }

  const chosen = pool[chosenIdx];
  const rest = rawLines.filter((l) => l.uci !== chosen.uci);
  return [chosen, ...rest].map((item, idx) => ({ ...item, rank: idx + 1 }));
}

function startSearch({
  fen,
  reqId = 0,
  premove = false,
  maxMoveTimeMs = 0,
  multiPv = 1,
  depth = 16,
  style = 'gm',
  turbo = false,
  threatArrow = true,
  elo = 3200,
}) {
  if (!worker || !ready) return;
  searching = true;
  stopSent = false;
  currentFen = fen;
  currentReqId = reqId;
  currentPremoveMode = Boolean(premove);
  currentStyle = style;
  currentElo = Math.max(400, Math.min(3200, Number(elo) || 3200));
  currentTurbo = Boolean(turbo);
  currentThreatEnabled = currentPremoveMode ? false : Boolean(threatArrow);
  lastEmittedDepth = 0;
  pvMap.clear();

  const isMax = currentPremoveMode || currentElo >= 3200;
  const isSubNative = !currentPremoveMode && currentElo < 1320;
  const isNativeLimited = !isMax && !isSubNative; // 1320..3100

  const effectiveDepth = currentPremoveMode
    ? Math.min(depth, 10)
    : isMax
      ? depth
      : isSubNative
        ? Math.min(depth, 8)
        : Math.min(depth, currentElo < 1700 ? 8 : currentElo < 2300 ? 11 : 14);
  currentTargetDepth = effectiveDepth;

  const searchMultiPv = currentPremoveMode
    ? 4
    : isMax
      ? (style === 'gm' ? Math.max(3, multiPv) : multiPv)
      : isSubNative
        ? Math.max(10, multiPv)
        : Math.max(3, multiPv);
  currentSearchMultiPv = searchMultiPv;

  const targetHash = currentTurbo ? 128 : 32;
  const baseTime = currentPremoveMode
    ? (currentTurbo ? 800 : 550)
    : effectiveDepth >= 20 ? 5500 : effectiveDepth >= 16 ? 3000 : isSubNative ? 650 : 1200;
  let moveTime = isMax && !currentPremoveMode && currentTurbo ? Math.round(baseTime * 1.5) : baseTime;
  const capMs = Number(maxMoveTimeMs) || 0;
  if (capMs > 0) {
    moveTime = Math.min(moveTime, capMs);
  }

  // Under 1320 we run full-strength MultiPV=10 at depth 8 so we get BOTH true Stockfish #1 and Elo 400..1300 in one search.
  const wantLimit = isNativeLimited;
  const wantUciElo = wantLimit ? Math.max(1320, Math.min(3190, currentElo)) : 3190;
  const wantSkill = 20;

  clearWatchdog();
  searchWatchdog = setTimeout(() => {
    if (searching) {
      queuedAnalyze = {
        fen: currentFen,
        reqId: currentReqId,
        premove: currentPremoveMode,
        multiPv,
        depth,
        style: currentStyle,
        turbo: currentTurbo,
        threatArrow: currentThreatEnabled,
        elo: currentElo,
      };
      initWorker();
    }
  }, moveTime + 3500);

  if (configuredHash !== targetHash) {
    configuredHash = targetHash;
    worker.postMessage(`setoption name Hash value ${targetHash}`);
  }
  if (configuredSkillLevel !== wantSkill) {
    configuredSkillLevel = wantSkill;
    worker.postMessage(`setoption name Skill Level value ${wantSkill}`);
  }
  if (configuredLimitStrength !== wantLimit) {
    configuredLimitStrength = wantLimit;
    worker.postMessage(`setoption name UCI_LimitStrength value ${wantLimit ? 'true' : 'false'}`);
  }
  if (wantLimit && configuredUciElo !== wantUciElo) {
    configuredUciElo = wantUciElo;
    worker.postMessage(`setoption name UCI_Elo value ${wantUciElo}`);
  }
  if (configuredMultiPv !== searchMultiPv) {
    configuredMultiPv = searchMultiPv;
    worker.postMessage(`setoption name MultiPV value ${searchMultiPv}`);
  }
  worker.postMessage(`position fen ${fen}`);
  worker.postMessage(`go depth ${effectiveDepth} movetime ${moveTime}`);

  if (isNativeLimited) {
    enqueueAuxTask({
      kind: 'sf_best',
      fen,
      reqId,
      searchFen: fen,
      depth: Math.min(12, depth),
    });
  }
}

function emitUpdate(isFinal = false, bestMoveUci = '') {
  if (!pvMap.size) return;
  const rawSorted = Array.from(pvMap.values()).sort((a, b) => a.rank - b.rank);
  const topRaw = rawSorted[0];
  if (topRaw && currentFen) {
    if (baselineScoreByFen.size >= MAX_BASELINE_CACHE) {
      baselineScoreByFen.delete(baselineScoreByFen.keys().next().value);
    }
    baselineScoreByFen.set(currentFen, {
      scoreType: topRaw.scoreType,
      scoreVal: topRaw.scoreVal,
      cp: scoreToCp(topRaw.scoreType, topRaw.scoreVal),
    });
  }

  let lines;
  let sfLine = null;
  if (currentElo >= 3200) {
    lines = rankLines(rawSorted);
    sfLine = lines[0] || null;
  } else if (currentElo < 1320) {
    const sfRanked = rankLines(rawSorted);
    sfLine = sfRanked[0] || null;
    lines = pickEloCalibratedLines(rawSorted, currentElo, currentFen);
  } else if (bestMoveUci && bestMoveUci !== '(none)') {
    // Stockfish UCI_LimitStrength emits the calibrated move in `bestmove`; promote it to #1.
    const existing = rawSorted.find((l) => l.uci === bestMoveUci);
    const chosen = existing || {
      rank: 1,
      depth: topRaw?.depth || currentTargetDepth,
      uci: bestMoveUci,
      scoreType: topRaw?.scoreType || 'cp',
      scoreVal: topRaw?.scoreVal || 0,
    };
    const rest = rawSorted.filter((l) => l.uci !== bestMoveUci);
    lines = [chosen, ...rest].map((item, idx) => ({ ...item, rank: idx + 1 }));
  } else {
    lines = rawSorted;
  }

  sendToBackground({
    type: 'COACH_UPDATE',
    fen: currentFen,
    reqId: currentReqId,
    lines,
    sfLine,
    isFinal,
  });
}

function buildOpponentBranches(oppMove = '', ponderMove = '') {
  const rawSorted = Array.from(pvMap.values()).sort((a, b) => a.rank - b.rank).slice(0, 4);
  if (!rawSorted.length && oppMove && oppMove !== '(none)') {
    rawSorted.push({ rank: 1, depth: 0, uci: oppMove, ponderUci: ponderMove, scoreType: 'cp', scoreVal: 0 });
  }
  if (!rawSorted.length) return [];

  if (oppMove && oppMove !== '(none)' && rawSorted[0].uci === oppMove && ponderMove && ponderMove !== '(none)') {
    rawSorted[0].ponderUci = ponderMove;
  }

  const topCp = scoreToCp(rawSorted[0].scoreType, rawSorted[0].scoreVal);
  const weights = rawSorted.map((b) => {
    const cp = scoreToCp(b.scoreType, b.scoreVal);
    return Math.exp(Math.max(-6, (cp - topCp) / 85));
  });
  const wSum = weights.reduce((a, b) => a + b, 0) || 1;
  return rawSorted.map((b, i) => ({
    ...b,
    oppCp: scoreToCp(b.scoreType, b.scoreVal),
    weight: weights[i] / wSum,
  }));
}

function isLegalAfterOppMove(fen, oppUci, replyUci) {
  if (!globalThis.Chess || !fen || !oppUci || !replyUci || replyUci.length < 4) return null;
  try {
    const c = new globalThis.Chess(fen);
    const oppRes = c.move({
      from: oppUci.slice(0, 2),
      to: oppUci.slice(2, 4),
      promotion: oppUci[4] || undefined,
    });
    if (!oppRes) return null;
    const replyRes = c.move({
      from: replyUci.slice(0, 2),
      to: replyUci.slice(2, 4),
      promotion: replyUci[4] || undefined,
    });
    if (!replyRes) return null;
    return c.fen();
  } catch {
    return null;
  }
}

function scorePremoveCandidates(fen, branches, probeResults) {
  if (!branches.length) return [];
  const mainReply = branches[0].ponderUci || '';
  const candSet = [];
  for (const b of branches) {
    if (b.ponderUci && b.ponderUci !== '(none)' && !candSet.includes(b.ponderUci)) {
      candSet.push(b.ponderUci);
    }
    if (candSet.length >= 3) break;
  }

  const scored = [];
  for (const candUci of candSet) {
    let safeWeight = 0;
    let legalWeight = 0;
    let hasBlunderOrMistake = false;
    let worstCpLoss = 0;

    for (let bi = 0; bi < branches.length; bi++) {
      const b = branches[bi];
      const afterFen = isLegalAfterOppMove(fen, b.uci, candUci);
      if (!afterFen) continue;
      legalWeight += b.weight;

      if (candUci === b.ponderUci) {
        safeWeight += b.weight;
        continue;
      }

      const probeKey = `${bi}:${candUci}`;
      const probedCp = probeResults?.get(probeKey);
      if (probedCp === undefined) {
        // Static quick phase before aux probes settle: treat legal non-matching replies conservatively.
        safeWeight += b.weight * 0.45;
      } else {
        // oppCp is opponent's POV before oppUci; probedCp is opponent's POV after candUci.
        const cpLoss = Math.max(0, probedCp - b.oppCp);
        worstCpLoss = Math.max(worstCpLoss, cpLoss);
        if (cpLoss >= 220 || (cpLoss >= 130 && b.weight >= 0.12)) {
          hasBlunderOrMistake = true;
        } else if (cpLoss < 60) {
          safeWeight += b.weight;
        } else {
          safeWeight += b.weight * 0.5;
        }
      }
    }

    if (legalWeight <= 0) continue;
    if (hasBlunderOrMistake) continue;

    const rawPct = Math.round(safeWeight * 92 + (candUci === mainReply ? 7 : 0));
    const confidencePct = Math.max(1, Math.min(100, rawPct));
    scored.push({
      uci: candUci,
      oppBestUci: branches[0].uci,
      confidencePct,
      worstCpLoss,
      depth: branches[0].depth || 0,
      scoreType: branches[0].scoreType || 'cp',
      scoreVal: branches[0].scoreVal || 0,
    });
  }

  scored.sort((a, b) => b.confidencePct - a.confidencePct || a.worstCpLoss - b.worstCpLoss);
  return scored;
}

function emitScoredPremove(fen, reqId, scored, branches, isFinal) {
  if (fen !== latestRequestedFen || reqId !== latestRequestedReqId) return;
  const sfBest = scored[0] || null;
  let outList = scored.slice(0, 2);
  let primary = sfBest;

  if (currentElo < 3200 && sfBest) {
    let eloPick = sfBest;
    if (scored.length >= 2) {
      const alt = scored[1];
      if (currentElo < 1200 && alt.confidencePct >= 50) {
        eloPick = alt;
      } else if (currentElo < 2000 && alt.confidencePct >= 65) {
        eloPick = alt;
      }
    }
    if (eloPick.uci !== sfBest.uci) {
      outList = [
        { ...eloPick, isElo: true },
        { ...sfBest, isSfRef: true },
      ];
      primary = outList[0];
    } else {
      outList = [{ ...sfBest, isEloMatch: true }];
      primary = outList[0];
    }
  }

  const ref = branches[0];
  sendToBackground({
    type: 'PREMOVE_UPDATE',
    fen,
    reqId,
    premoveUci: primary ? primary.uci : '',
    confidencePct: primary ? primary.confidencePct : 0,
    premoves: outList,
    oppBestUci: ref?.uci || '',
    depth: ref?.depth || 0,
    scoreType: ref?.scoreType || 'cp',
    scoreVal: ref?.scoreVal || 0,
    isFinal,
  });
}

function startPremoveVerification(fen, reqId, oppMove = '', ponderMove = '') {
  const branches = buildOpponentBranches(oppMove, ponderMove);
  if (!branches.length) return;

  const initialScored = scorePremoveCandidates(fen, branches, null);
  emitScoredPremove(fen, reqId, initialScored, branches, false);

  if (!globalThis.Chess) {
    emitScoredPremove(fen, reqId, initialScored, branches, true);
    return;
  }

  const candSet = [];
  for (const b of branches) {
    if (b.ponderUci && b.ponderUci !== '(none)' && !candSet.includes(b.ponderUci)) {
      candSet.push(b.ponderUci);
    }
    if (candSet.length >= 3) break;
  }

  const probes = [];
  for (const candUci of candSet) {
    for (let bi = 0; bi < branches.length; bi++) {
      const b = branches[bi];
      if (candUci === b.ponderUci) continue;
      if (b.weight < 0.12 && bi > 1) continue;
      const afterFen = isLegalAfterOppMove(fen, b.uci, candUci);
      if (afterFen) {
        probes.push({ key: `${bi}:${candUci}`, searchFen: afterFen });
      }
      if (probes.length >= 2) break;
    }
    if (probes.length >= 2) break;
  }

  if (!probes.length) {
    emitScoredPremove(fen, reqId, initialScored, branches, true);
    return;
  }

  premoveVerifySession = {
    fen,
    reqId,
    branches,
    probes,
    probeResults: new Map(),
  };

  const first = premoveVerifySession.probes.shift();
  enqueueAuxTask({
    kind: 'premove_verify',
    fen,
    reqId,
    probeKey: first.key,
    searchFen: first.searchFen,
  });
}

function emitPremoveUpdate(isFinal = false, oppMove = '', ponderMove = '') {
  const branches = buildOpponentBranches(oppMove, ponderMove);
  if (!branches.length) return;
  const scored = scorePremoveCandidates(currentFen, branches, null);
  emitScoredPremove(currentFen, currentReqId, scored, branches, isFinal);
}

function handleLine(line) {
  if (line === 'uciok') {
    worker.postMessage('setoption name Hash value 32');
    configuredHash = 32;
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
    const parts = line.split(/\s+/);
    const bm = parts[1] || '';
    const ponderIdx = parts.indexOf('ponder');
    const ponderBm = ponderIdx >= 0 ? (parts[ponderIdx + 1] || '') : '';
    if (!stopSent && pvMap.size > 0) {
      if (currentPremoveMode) {
        startPremoveVerification(currentFen, currentReqId, bm, ponderBm);
      } else {
        emitUpdate(true, bm);
      }
    }
    if (!stopSent && !currentPremoveMode && currentThreatEnabled && currentFen === latestRequestedFen && currentReqId === latestRequestedReqId) {
      enqueueThreatProbe(currentFen, currentReqId);
    }
    // Give Asyncify WASM ample margin to unwind cleanly after `bestmove`.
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
    const pvTokens = pvMatch[1].trim().split(/\s+/);
    const firstMove = pvTokens[0];
    const ponderMove = pvTokens[1] || '';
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
      ponderUci: ponderMove,
      scoreType,
      scoreVal,
    });

    if (currentPremoveMode) {
      return;
    }

    // Only emit early progressive depths at Max strength; Elo-limited modes emit once `bestmove` settles.
    const minEmitDepth = Math.min(11, currentTargetDepth);
    if (currentElo >= 3200 && depth >= minEmitDepth && multipv >= currentSearchMultiPv && depth > lastEmittedDepth) {
      lastEmittedDepth = depth;
      emitUpdate(depth >= currentTargetDepth);
    }
  }
}

// ---------------- Auxiliary Worker (Threat Arrow & Move Classification) ----------------

function enqueueAuxTask(task) {
  if (!auxWorker) {
    initAuxWorker();
  }
  if (!auxReady) {
    auxQueuedTask = task;
    return;
  }
  if (auxBusy) {
    // Don't interrupt an in-flight `sf_best` search on the same FEN if a threat probe arrives right after.
    if (task.kind === 'threat' && auxCurrentTask?.kind === 'sf_best' && auxCurrentTask.fen === task.fen) {
      auxQueuedTask = task;
      return;
    }
    auxQueuedTask = task;
    if (!auxStopSent) {
      auxStopSent = true;
      auxWorker.postMessage('stop');
    }
    return;
  }
  runAuxTask(task);
}

function runAuxTask(task) {
  if (!auxWorker || !auxReady) return;
  auxBusy = true;
  auxStopSent = false;
  auxCurrentTask = task;
  auxLatestScore = null;

  clearAuxWatchdog();
  const moveTime = task.kind === 'sf_best' ? 850 : task.kind === 'threat' ? 280 : task.kind === 'premove_verify' ? 110 : 320;
  const depth = task.kind === 'sf_best' ? (task.depth || 12) : task.kind === 'threat' ? 9 : task.kind === 'premove_verify' ? 6 : 10;
  auxWatchdog = setTimeout(() => {
    if (auxBusy) initAuxWorker();
  }, moveTime + 3000);

  auxWorker.postMessage(`position fen ${task.searchFen}`);
  auxWorker.postMessage(`go depth ${depth} movetime ${moveTime}`);
}

function enqueueThreatProbe(fen, reqId = 0) {
  if (!globalThis.Chess || !fen) return;
  try {
    const chess = new globalThis.Chess(fen);
    if (chess.inCheck()) {
      sendToBackground({ type: 'THREAT_UPDATE', fen, reqId, threatUci: '' });
      return;
    }
    const parts = fen.split(' ');
    const oppTurn = parts[1] === 'w' ? 'b' : 'w';
    const flippedFen = `${parts[0]} ${oppTurn} ${parts[2]} - 0 1`;
    // Verify flipped position is strictly legal before sending to Stockfish WASM.
    new globalThis.Chess(flippedFen);
    enqueueAuxTask({ kind: 'threat', fen, reqId, searchFen: flippedFen });
  } catch {
    sendToBackground({ type: 'THREAT_UPDATE', fen, reqId, threatUci: '' });
  }
}

function handleAuxLine(line) {
  if (line === 'uciok') {
    auxWorker.postMessage('setoption name Hash value 16');
    auxWorker.postMessage('setoption name MultiPV value 1');
    auxWorker.postMessage('isready');
    return;
  }
  if (line === 'readyok') {
    auxReady = true;
    if (auxQueuedTask) {
      const t = auxQueuedTask;
      auxQueuedTask = null;
      runAuxTask(t);
    }
    return;
  }
  if (line.startsWith('info ') && line.includes(' pv ') && line.includes(' score ')) {
    if (line.includes('upperbound') || line.includes('lowerbound')) return;
    const scoreCpMatch = line.match(/\bscore\s+cp\s+(-?\d+)/);
    const scoreMateMatch = line.match(/\bscore\s+mate\s+(-?\d+)/);
    const pvMatch = line.match(/\bpv\s+(.+)$/);
    if (!pvMatch) return;
    const firstMove = pvMatch[1].trim().split(/\s+/)[0];
    let scoreType = 'cp';
    let scoreVal = 0;
    if (scoreMateMatch) {
      scoreType = 'mate';
      scoreVal = Number(scoreMateMatch[1]);
    } else if (scoreCpMatch) {
      scoreVal = Number(scoreCpMatch[1]);
    }
    auxLatestScore = { uci: firstMove, scoreType, scoreVal };
    return;
  }
  if (line.startsWith('bestmove ')) {
    clearAuxWatchdog();
    const finishedTask = auxCurrentTask;
    const scoreSnapshot = auxLatestScore;

    if (finishedTask && !auxStopSent) {
      if (finishedTask.kind === 'premove_verify') {
        finishPremoveVerifyTask(finishedTask, scoreSnapshot || { scoreType: 'cp', scoreVal: 0 });
      } else if (scoreSnapshot) {
        if (finishedTask.kind === 'threat') {
          finishThreatTask(finishedTask, scoreSnapshot);
        } else if (finishedTask.kind === 'classify') {
          finishClassifyTask(finishedTask, scoreSnapshot);
        } else if (finishedTask.kind === 'sf_best') {
          if (finishedTask.fen === latestRequestedFen && finishedTask.reqId === latestRequestedReqId) {
            sendToBackground({
              type: 'SF_BEST_UPDATE',
              fen: finishedTask.fen,
              reqId: finishedTask.reqId || 0,
              sfLine: {
                rank: 1,
                depth: finishedTask.depth || 12,
                uci: scoreSnapshot.uci,
                scoreType: scoreSnapshot.scoreType,
                scoreVal: scoreSnapshot.scoreVal,
              },
            });
          }
        }
      }
    }

    setTimeout(() => {
      auxBusy = false;
      auxStopSent = false;
      auxCurrentTask = null;
      if (auxQueuedTask) {
        const next = auxQueuedTask;
        auxQueuedTask = null;
        runAuxTask(next);
      }
    }, 35);
  }
}

function finishPremoveVerifyTask(task, res) {
  const sess = premoveVerifySession;
  if (!sess || sess.fen !== latestRequestedFen || sess.reqId !== latestRequestedReqId) return;
  if (task.fen !== sess.fen || task.reqId !== sess.reqId) return;

  sess.probeResults.set(task.probeKey, scoreToCp(res.scoreType, res.scoreVal));
  if (sess.probes.length > 0) {
    const next = sess.probes.shift();
    enqueueAuxTask({
      kind: 'premove_verify',
      fen: sess.fen,
      reqId: sess.reqId,
      probeKey: next.key,
      searchFen: next.searchFen,
    });
    return;
  }

  const finalScored = scorePremoveCandidates(sess.fen, sess.branches, sess.probeResults);
  emitScoredPremove(sess.fen, sess.reqId, finalScored, sess.branches, true);
  premoveVerifySession = null;
}

function finishThreatTask(task, res) {
  if (task.fen !== latestRequestedFen || task.reqId !== latestRequestedReqId) return;
  const oppThreatCp = scoreToCp(res.scoreType, res.scoreVal);
  const baseline = baselineScoreByFen.get(task.fen);
  const oppCurrentCp = baseline ? -baseline.cp : 0;
  const netGain = oppThreatCp - oppCurrentCp;

  const isMateThreat = res.scoreType === 'mate' && res.scoreVal > 0 && res.scoreVal <= 4;
  const showThreat = isMateThreat || (oppThreatCp >= 110 && netGain >= 110);

  sendToBackground({
    type: 'THREAT_UPDATE',
    fen: task.fen,
    reqId: task.reqId || 0,
    fen: task.fen,
    threatUci: showThreat ? res.uci : '',
    scoreType: res.scoreType,
    scoreVal: res.scoreVal,
    netGain,
  });
}

function finishClassifyTask(task, res) {
  const afterPlayerCp = -scoreToCp(res.scoreType, res.scoreVal);
  const afterWinPct = res.scoreType === 'mate'
    ? (res.scoreVal < 0 ? 100 : 0)
    : cpToWinPct(afterPlayerCp);

  const prevBestCp = typeof task.prevBestCp === 'number' ? task.prevBestCp : afterPlayerCp;
  const prevWinPct = cpToWinPct(prevBestCp);
  const winLossPct = Math.max(0, prevWinPct - afterWinPct);
  const cpLoss = Math.max(0, prevBestCp - afterPlayerCp);

  const oppMatesUs = res.scoreType === 'mate' && res.scoreVal > 0;
  const weMateOpp = res.scoreType === 'mate' && res.scoreVal < 0;
  const isSacrifice = detectChessComSacrifice(task.prevFen, task.playedUci, task.isSacrifice);

  let code = 'good';
  let symbol = '✓';
  let label = 'Good';
  let color = '#95b37c';

  if (task.prevBookUci && task.playedUci === task.prevBookUci) {
    code = 'book';
    symbol = 'B';
    label = 'Book';
    color = '#a88865';
  } else if (oppMatesUs || winLossPct > 17.0) {
    code = 'blunder';
    symbol = '??';
    label = 'Blunder';
    color = '#ca3431';
  } else if (winLossPct > 10.0) {
    code = 'mistake';
    symbol = '?';
    label = 'Mistake';
    color = '#e68c24';
  } else if (winLossPct > 5.0) {
    code = 'inaccuracy';
    symbol = '?!';
    label = 'Inaccuracy';
    color = '#f7c631';
  } else if (
    isSacrifice &&
    winLossPct <= 2.5 &&
    prevWinPct < 94.0 &&
    (afterWinPct >= 44.0 || weMateOpp)
  ) {
    code = 'brilliant';
    symbol = '!!';
    label = 'Brilliant';
    color = '#1baca6';
  } else if (
    task.playedUci === task.prevBestUci &&
    typeof task.prevSecondCp === 'number' &&
    (prevWinPct - cpToWinPct(task.prevSecondCp)) >= 10.0
  ) {
    code = 'great';
    symbol = '!';
    label = 'Great';
    color = '#5c8bb0';
  } else if (task.playedUci === task.prevBestUci || winLossPct <= 0.5) {
    code = 'best';
    symbol = '★';
    label = 'Best';
    color = '#81b64c';
  } else if (winLossPct <= 2.0) {
    code = 'excellent';
    symbol = '✓';
    label = 'Excellent';
    color = '#96bc4b';
  }

  sendToBackground({
    type: 'MOVE_CLASSIFIED',
    afterFen: task.searchFen,
    playedUci: task.playedUci,
    toSq: task.playedUci.slice(2, 4),
    code,
    symbol,
    label,
    color,
    cpLoss,
    winLossPct: Number(winLossPct.toFixed(1)),
  });
}

// ---------------- Polyglot (.bin / .pgn) & Lichess Explorer Books ----------------

function countPiecesFromFen(fen) {
  const placement = (fen || '').split(' ')[0] || '';
  let count = 0;
  for (const ch of placement) {
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) count++;
  }
  return count;
}

function stableHash32(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function orderPolyglotMoves(moves, mode, fen) {
  if (!moves || moves.length <= 1 || mode !== 'weighted') return moves;
  const total = moves.reduce((s, m) => s + Math.max(1, m.weight), 0);
  if (total <= 0) return moves;
  let pick = stableHash32(fen) % total;
  let chosenIdx = 0;
  for (let i = 0; i < moves.length; i++) {
    pick -= Math.max(1, moves[i].weight);
    if (pick < 0) {
      chosenIdx = i;
      break;
    }
  }
  if (chosenIdx === 0) return moves;
  const chosen = moves[chosenIdx];
  return [chosen, ...moves.filter((_, idx) => idx !== chosenIdx)];
}

async function syncBookStateFromStorage(forceReload = false) {
  try {
    const res = await chrome.storage.local.get(['sfBookConfig']);
    if (res?.sfBookConfig) {
      bookConfig = { ...bookConfig, ...res.sfBookConfig };
    }
  } catch {}

  const targetId = bookConfig.activeBookId || null;
  if (!forceReload && targetId === loadedBook.id) return;

  if (!targetId || !globalThis.SF_BOOK_STORE) {
    loadedBook = { id: null, name: '', buffer: null };
    return;
  }

  bookLoadPromise = (async () => {
    try {
      const record = await globalThis.SF_BOOK_STORE.getBook(targetId);
      if (record && record.buffer instanceof ArrayBuffer) {
        loadedBook = { id: record.id, name: record.name, buffer: record.buffer };
      } else {
        loadedBook = { id: null, name: '', buffer: null };
      }
    } catch {
      loadedBook = { id: null, name: '', buffer: null };
    }
  })();

  await bookLoadPromise;
}

async function fetchLichessExplorer(fen, cloudMode) {
  const cacheKey = `${cloudMode}:${fen}`;
  if (cloudCache.has(cacheKey)) {
    return cloudCache.get(cacheKey);
  }

  const encodedFen = encodeURIComponent(fen);
  const url = cloudMode === 'masters'
    ? `https://explorer.lichess.ovh/masters?fen=${encodedFen}&topGames=0&recentGames=0`
    : `https://explorer.lichess.ovh/lichess?variant=standard&speeds=blitz,rapid,classical&ratings=2000,2200,2500&fen=${encodedFen}&topGames=0&recentGames=0`;

  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(2200) });
    if (!resp.ok) return null;
    const data = await resp.json();
    const rawMoves = Array.isArray(data?.moves) ? data.moves : [];
    const totalGamesAll = (data?.white || 0) + (data?.draws || 0) + (data?.black || 0);
    const parsed = [];

    for (const m of rawMoves) {
      const games = (m.white || 0) + (m.draws || 0) + (m.black || 0);
      if (games < 3) continue;
      parsed.push({
        uci: m.uci,
        san: m.san || '',
        games,
        pct: totalGamesAll > 0 ? Math.round((games / totalGamesAll) * 100) : 0,
      });
      if (parsed.length >= 5) break;
    }

    const result = {
      bookName: cloudMode === 'masters' ? 'Masters DB' : 'Lichess 2000+',
      openingName: data?.opening?.name || '',
      moves: parsed,
    };

    if (cloudCache.size >= MAX_CLOUD_CACHE) {
      cloudCache.delete(cloudCache.keys().next().value);
    }
    cloudCache.set(cacheKey, result);
    return result;
  } catch {
    return null;
  }
}

const syzygyCache = new Map();
const MAX_SYZYGY_CACHE = 200;

async function fetchSyzygyTablebase(fen) {
  if (syzygyCache.has(fen)) {
    return syzygyCache.get(fen);
  }
  const url = `https://tablebase.lichess.ovh/standard?fen=${encodeURIComponent(fen)}`;
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(2000) });
    if (!resp.ok) return null;
    const data = await resp.json();
    const rawMoves = Array.isArray(data?.moves) ? data.moves : [];
    const moves = rawMoves.slice(0, 3).map((m) => ({
      uci: m.uci,
      san: m.san || '',
      category: m.category || '',
      dtz: m.dtz ?? null,
      dtm: m.dtm ?? null,
      checkmate: Boolean(m.checkmate),
    }));
    const result = {
      category: data?.category || '',
      dtz: data?.dtz ?? null,
      dtm: data?.dtm ?? null,
      moves,
    };
    if (syzygyCache.size >= MAX_SYZYGY_CACHE) {
      syzygyCache.delete(syzygyCache.keys().next().value);
    }
    syzygyCache.set(fen, result);
    return result;
  } catch {
    return null;
  }
}

async function lookupBooksForAnalyze(req) {
  const { fen } = req;
  const reqId = req.reqId || 0;
  if (!fen) return;

  if (req.cloudBook !== undefined) bookConfig.cloudBook = req.cloudBook;
  if (req.polyglotMode !== undefined) bookConfig.polyglotMode = req.polyglotMode;
  if (req.activeBookId !== undefined && req.activeBookId !== loadedBook.id) {
    bookConfig.activeBookId = req.activeBookId;
    await syncBookStateFromStorage(true);
  } else if (bookLoadPromise) {
    await bookLoadPromise;
  }

  if (fen !== latestRequestedFen || reqId !== latestRequestedReqId) return;

  if (loadedBook.buffer && globalThis.SF_POLYGLOT) {
    const raw = globalThis.SF_POLYGLOT.lookup(loadedBook.buffer, fen);
    if (raw.length > 0) {
      const polyglotMoves = orderPolyglotMoves(raw, bookConfig.polyglotMode, fen);
      sendToBackground({
        type: 'BOOK_RESULT',
        fen,
        reqId,
        source: 'polyglot',
        bookName: loadedBook.name,
        openingName: loadedBook.name.replace(/\.(bin|pgn)$/i, ''),
        moves: polyglotMoves.slice(0, 5),
      });
    }
  }

  const cloudMode = bookConfig.cloudBook;
  if ((cloudMode === 'masters' || cloudMode === 'lichess') && countPiecesFromFen(fen) >= 18) {
    const cloud = await fetchLichessExplorer(fen, cloudMode);
    if (fen !== latestRequestedFen || reqId !== latestRequestedReqId) return;
    if (cloud && cloud.moves.length > 0) {
      sendToBackground({
        type: 'BOOK_RESULT',
        fen,
        reqId,
        source: 'cloud',
        bookName: cloud.bookName,
        openingName: cloud.openingName,
        moves: cloud.moves,
      });
    }
  }

  if (countPiecesFromFen(fen) <= 7) {
    const tb = await fetchSyzygyTablebase(fen);
    if (fen !== latestRequestedFen || reqId !== latestRequestedReqId) return;
    if (tb && tb.moves.length > 0) {
      sendToBackground({
        type: 'SYZYGY_RESULT',
        fen,
        reqId,
        category: tb.category,
        dtz: tb.dtz,
        dtm: tb.dtm,
        moves: tb.moves,
      });
    }
  }
}

function requestAnalyze(req) {
  latestRequestedFen = req.fen || '';
  latestRequestedReqId = req.reqId || 0;
  premoveVerifySession = null;
  if (!req.premove) {
    lookupBooksForAnalyze(req);
  }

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
  latestRequestedFen = '';
  latestRequestedReqId = 0;
  premoveVerifySession = null;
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
  } else if (msg.type === 'BOOKS_UPDATED') {
    syncBookStateFromStorage(true);
  } else if (msg.type === 'CLASSIFY_MOVE' && msg.afterFen) {
    if (msg.prevBookUci && msg.playedUci === msg.prevBookUci) {
      sendToBackground({
        type: 'MOVE_CLASSIFIED',
        afterFen: msg.afterFen,
        playedUci: msg.playedUci,
        toSq: msg.playedUci.slice(2, 4),
        code: 'book',
        symbol: 'B',
        label: 'Book',
        color: '#a88865',
        cpLoss: 0,
        winLossPct: 0,
      });
      return;
    }
    enqueueAuxTask({
      kind: 'classify',
      searchFen: msg.afterFen,
      prevFen: msg.prevFen || '',
      playedUci: msg.playedUci,
      prevBookUci: msg.prevBookUci || '',
      prevBestUci: msg.prevBestUci,
      prevBestCp: msg.prevBestCp,
      prevSecondCp: msg.prevSecondCp,
      isSacrifice: Boolean(msg.isSacrifice),
    });
  }
});

syncBookStateFromStorage(true);
initWorker();
sendToBackground({ type: 'OFFSCREEN_READY' });
