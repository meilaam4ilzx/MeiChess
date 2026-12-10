# MeiChess — Stockfish 19 Live Analysis Overlay

Open-source Chrome Extension (Manifest V3) by **meilaa_ck** for studying chess openings and reviewing board positions in real time on **Chess.com** and **Lichess.org**, powered by **Stockfish 19 WASM**.

> **Educational Use Only**
> This project is built strictly for **educational, study, and personal training purposes**. Do **not** use this extension to cheat or gain an unfair advantage in rated or competitive online games. Always respect platform Fair Play policies.

---

## Features

- **Classic Board Arrow Overlay**: Renders clean, borderless vector arrows directly over the board (`1` focused move arrow by default, or `2`–`3` candidate lines).
- **Minimal Floating HUD**: Draggable, collapsible Shadow DOM panel featuring a serif evaluation readout, thin advantage bar, opening selector, and ranked engine lines.
- **GM Style vs. Pure Engine**:
  - **GM Style**: When top candidate moves are nearly equal (`<= 15 cp`), favors natural development, castling, and central control while preserving decisive tactics and forced mates.
  - **Pure Engine**: Uses Stockfish's raw evaluation ordering.
- **10 Opening Repertoires (499 Verified Positions) + Auto Mode**:
  - Includes **Alien Gambit**, **Italian / Fried Liver & Evans**, **Vienna Gambit**, **London System**, **Queen's Gambit**, **Caro-Kann Defense**, **Sicilian Najdorf**, **Stafford Gambit**, **French Defense**, and **King's Indian Defense** with common move-order transpositions.
  - **Auto Mode**: Automatically detects the matching opening based on the live board state and displays the active opening and variation name.
  - **Adaptive Safety Check**: Stockfish always calculates in parallel. If an opponent deviates, theory ends, or a tactical risk is detected, the extension smoothly hands full control over to Stockfish.
- **Manifest V3 Resilient**: Runs Stockfish 19 inside an offscreen Web Worker (`offscreen.js`), queues Asyncify commands cleanly across `bestmove`, and survives MV3 service worker sleep cycles.

---

## Project Structure

```text
MeiChess/
├── manifest.json          # Chrome Manifest V3 configuration
├── background.js          # Service worker bridge (tab <-> offscreen worker)
├── offscreen.html         # Offscreen document hosting the WASM worker
├── offscreen.js           # Stockfish 19 UCI queue, watchdog & GM tie-breaker
├── openings.js            # 10 verified opening repertoires (499 positions)
├── content.js             # Board state reader, SVG arrows & floating HUD
├── popup.html             # Extension toolbar popup (English UI)
├── popup.js               # Settings persistence & instant tab sync
├── stockfish/             # Stockfish 19 Lite Single-Thread WASM
│   ├── stockfish-19-lite-single.js
│   └── stockfish-19-lite-single.wasm
├── LICENSE                # Ownership, educational disclaimer & GPL-3.0 terms
└── README.md
```

---

## Installation

1. Open Chrome (or Edge / Brave) and go to `chrome://extensions`.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select the `MeiChess/` directory.
4. Open **Chess.com** or **Lichess.org** and click the **MeiChess** toolbar icon to configure side, arrows, playstyle, search depth, and preferred openings.

---

## Author, Contact & Support

Owned and maintained by **meilaa_ck**.

- **TikTok**: `meilaa_ck`
- **Discord**: `meilaa_ck`

If you find this project helpful and want to support development:

- **MB Bank (Vietnam)**: `0762791238`
- **Litecoin (LTC)**: `LWczHK8FpGGmfTrFLWpZ3c9ZkPWV6LJzX4`
- **Solana (SOL)**: `FCfsmNVMXXGkaQp8za7RV831qJhpMcuu4ntcyWB8Jae9`

---

## License

Copyright (c) 2026 **meilaa_ck**. Distributed under the **GNU General Public License v3.0 (GPL-3.0)** in compliance with Stockfish 19 WASM. See [LICENSE](./LICENSE) for details.
