# MeiChess

Chrome extension (Manifest V3) by **meilaa_ck** that reads live positions on Chess.com and Lichess and draws Stockfish 19 WASM move arrows, opponent threat warnings, move classifications, and tactical trap notes directly on the board.

> **Educational use only.** Built for personal study, opening practice, and post-game review. Do not use this to cheat in online rated games.

## Features

- **Polyglot (`.bin`) & PGN (`.pgn`) Custom Books**: Open **Manage Books** to drop in `.bin` opening books or import/paste `.pgn` files (including multi-game studies and variations), compiled locally into sorted Polyglot binary format in IndexedDB.
- **Lichess Opening Explorer**: Optional live lookup against Lichess Masters or Lichess 2000+ databases alongside local analysis.
- **18 Built-in Openings & Gambits (725 positions) + Trap Tooltips**:
  - White: Italian / Fried Liver & Evans, Alien Gambit, Vienna Gambit, King's Gambit, Danish Gambit, Halloween Gambit, Blackmar-Diemer Gambit, Jerome Gambit, London System, Queen's Gambit.
  - Black: Stafford Gambit, Englund Gambit, Rousseau Gambit, Albin Countergambit, Caro-Kann, Sicilian Najdorf, French Defense, King's Indian Defense.
  - Displays short tactical trap explanations on the HUD when key Gambit motifs appear.
- **Threat Arrow**: Dedicated auxiliary Stockfish worker runs parallel null-move threat checks and draws a subtle red warning arrow when the opponent threatens decisive material or checkmate.
- **Move Classification (`!!`, `!`, `★`, `✓`, `?!`, `?`, `??`) + Audio Cue**: Grades your move on the destination square during your opponent's turn, with a soft Web Audio chime on inaccuracies/mistakes/blunders.
- **Upgraded GM Style & Turbo 128MB Hash**: Avoids premature Queen trades while maintaining attack tension, rewards forcing checks/castling/king-ring pressure within 18 cp, and offers a Turbo 128MB Hash preset (note: `stockfish-19-lite-single.wasm` runs single-threaded per worker to stay compatible with MV3 offscreen CORS rules, while spawning a parallel second worker for Threats & Classification).
- **Resilient Board Reader**: Combines Chess.com/Lichess DOM selectors with `data-square` and rendered bounding-box geometric fallback.

## Install

1. Go to `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select this `MeiChess` folder (if extracting a GitHub `.zip`, pick the inner folder containing `manifest.json`).
3. Open Chess.com or Lichess and click the extension icon in your toolbar to configure arrows, Threat Arrow, Move Rating, Turbo 128MB, Sound Alert, openings, or `.bin`/`.pgn` books.

## Contact & Donate

Author: **meilaa_ck**  
TikTok / Discord: `meilaa_ck`

- MB Bank: `0762791238`
- Litecoin (LTC): `LWczHK8FpGGmfTrFLWpZ3c9ZkPWV6LJzX4`
- Solana (SOL): `FCfsmNVMXXGkaQp8za7RV831qJhpMcuu4ntcyWB8Jae9`

## License

GPL-3.0 — see [LICENSE](./LICENSE). Vendor `chess.js` bundled under BSD-2-Clause.
