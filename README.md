# MeiChess

Chrome extension (Manifest V3) by **meilaa_ck** that reads live positions on Chess.com and Lichess and draws Stockfish 19 WASM move arrows + a small evaluation overlay on the board.

> **Educational use only.** Built for personal study, opening practice, and post-game review. Do not use this to cheat in online rated games.

## What it does

- Reads the board directly from Chess.com and Lichess and draws SVG move arrows on top of the squares (1 arrow by default, or 2–3 lines).
- Runs Stockfish 19 Lite (single-thread WASM) locally inside an offscreen Web Worker, with a draggable HUD for eval, depth, and opening selection.
- Supports **GM Style** (prefers natural development and castling when top moves are within 15 cp) and **Pure** engine ranking.
- Includes 10 opening lines with common transpositions (Alien Gambit, Italian / Fried Liver & Evans, Vienna Gambit, London System, Queen's Gambit, Caro-Kann, Sicilian Najdorf, Stafford Gambit, French Defense, King's Indian) plus an **Auto** mode. Stockfish runs alongside book moves and takes over automatically if the opponent leaves theory or a tactical mistake is spotted.

## Install

1. Go to `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select this `MeiChess` folder.
3. Open Chess.com or Lichess and click the extension icon in your toolbar to change side, arrow count, depth, style, or openings.

## Contact & Donate

Author: **meilaa_ck**  
TikTok / Discord: `meilaa_ck`

- MB Bank: `0762791238`
- Litecoin (LTC): `LWczHK8FpGGmfTrFLWpZ3c9ZkPWV6LJzX4`
- Solana (SOL): `FCfsmNVMXXGkaQp8za7RV831qJhpMcuu4ntcyWB8Jae9`

## License

GPL-3.0 — see [LICENSE](./LICENSE).
