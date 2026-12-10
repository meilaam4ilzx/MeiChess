# MeiChess

Chrome extension (Manifest V3) by **meilaa_ck** that reads live positions on Chess.com and Lichess and draws Stockfish 19 WASM move arrows + a lightweight evaluation overlay on the board.

> **Educational use only.** Built for personal study, opening practice, and post-game review. Do not use this to cheat in online rated games.

## What it does

- Reads the board directly from Chess.com and Lichess and draws SVG move arrows on top of the squares (1 arrow by default, or 2–3 lines).
- **Polyglot (`.bin`) opening books**: Import any standard 16-byte Polyglot `.bin` book via **Manage .bin** (stored locally in IndexedDB), supporting Top Weight or Weighted Pick selection.
- **Lichess Opening Explorer**: Optional online lookup against the Lichess Masters or Lichess 2000+ databases alongside local engine calculation.
- **18 built-in opening & gambit repertoires (725 positions)**:
  - White: Italian / Fried Liver & Evans, Alien Gambit, Vienna Gambit, King's Gambit, Danish Gambit, Halloween Gambit, Blackmar-Diemer Gambit, Jerome Gambit, London System, Queen's Gambit.
  - Black: Stafford Gambit, Englund Gambit, Rousseau Gambit, Albin Countergambit, Caro-Kann, Sicilian Najdorf, French Defense, King's Indian Defense.
  - Includes **Auto** detection with transposition handling; Stockfish runs in parallel and takes over when theory ends.
- **GM Style vs. Pure**: GM Style prefers natural development and castling when top moves are within 15 cp.

## Install

1. Go to `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select this `MeiChess` folder (if extracting from GitHub `.zip`, pick the inner folder containing `manifest.json`).
3. Open Chess.com or Lichess and click the extension icon in your toolbar to change side, arrows, depth, openings, cloud book, or manage `.bin` files.

## Contact & Donate

Author: **meilaa_ck**  
TikTok / Discord: `meilaa_ck`

- MB Bank: `0762791238`
- Litecoin (LTC): `LWczHK8FpGGmfTrFLWpZ3c9ZkPWV6LJzX4`
- Solana (SOL): `FCfsmNVMXXGkaQp8za7RV831qJhpMcuu4ntcyWB8Jae9`

## License

GPL-3.0 — see [LICENSE](./LICENSE).
