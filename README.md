# Gemini Decisions API Benchmark: Othello & Chess

![Gemini Decisions API Othello and Chess Benchmark](images/fig1_hero_en.png)

A reproducible benchmark suite, interactive EN/JA web arena, and replay-to-video pipeline comparing Google's **Gemini Decisions API** (`gemini-decision-2`, `gemini-decision-1`) against standard token-generating Gemini models (`gemini-3.8-flash`, `gemini-4-hydrogen`, `gemini-4-helium`, `gemini-4-neon`) on **Othello** and **Chess**.

> **Balanced 60-Game Results**: [`docs/research/hard_rr_opt1_summary.json`](docs/research/hard_rr_opt1_summary.json)  
> **Repository**: [`https://github.com/tanaikech/gemini-decisions-board-arena`](https://github.com/tanaikech/gemini-decisions-board-arena)  
> **Cost & Usage Report**: [`docs/research/api_usage_cost_report.md`](docs/research/api_usage_cost_report.md)

> **Total Project Cost (Phases 1–6, excl. Nano Banana 3)**: **`$60.6340 USD`** (**`¥9,701`** at `1 USD = 160 JPY`) across Phases 1–5 (`$21.7969 USD` / `¥3,488`), Phase 6 probes (`$0.0443 USD` / `¥7`), paused uncapped `hard @4096` run (`$14.7769 USD` / `¥2,364`), and clean Option 1 `hard` Round-Robin (`$24.0159 USD` / `¥3,842`).  
> Excludes **55** `gemini-nano-banana-3` infographic calls (pricing unverified/TBD; last 46 captured calls total `191,740` tokens) and 2 free metadata probes; `gemini-4-helium` uses an unverified `$1.50/$7.50` placeholder — full breakdown in [`docs/research/api_usage_cost_report.md`](docs/research/api_usage_cost_report.md).

---

## Primary Results: Option 1 `hard` Round-Robin (60 Games, `2026-12-20`)

All 6 models played a full color-swapped round-robin (**30 Othello + 30 Chess games**, 10 games per model per game, Chess `max_ply=120`) at `difficulty="hard"`. Standard generation models used `thinkingConfig={"thinkingBudget": 1024}`, `maxOutputTokens=4096`, and `temperature=0.0`, eliminating thinking-token truncation: **`3,819` API moves, only `1` retry (`0.026%`), `0` fallbacks, `$24.02 USD` (`¥3,842`)**.

- **`gemini-4-helium` (`hard`, unverified `$1.50/$7.50` placeholder)**: Chess **`9–0–1`** (score `0.95`, mean `3.74 s/move`, norm `$0.2312` / `¥36.99`); Othello **`4–5–1`** (score `0.45`, mean `4.47 s/move`, norm `$0.2052` / `¥32.83`).
- **`gemini-4-hydrogen` (`hard`)**: Othello co-leader **`8–2–0`** (score `0.80`, mean `6.05 s/move`, norm `$0.2350` / `¥37.60`); Chess **`3–7–0`** (score `0.30`, mean `4.93 s/move`, norm `$0.2605` / `¥41.68`).
- **`gemini-4-neon` (`hard`)**: Othello co-leader **`8–2–0`** (score `0.80`, mean `12.83 s/move`, norm `$0.6729` / `¥107.66`); Chess **`7–2–1`** (score `0.75`, mean `8.20 s/move`, norm `$0.5149` / `¥82.38`).
- **`gemini-3.8-flash` (`hard`, intro `$0.75/$3.75`)**: Strong value baseline — Othello **`5–4–1`** (score `0.55`, mean `7.44 s/move`, norm `$0.0992` / `¥15.88`); Chess **`7–3–0`** (score `0.70`, mean `4.94 s/move`, norm `$0.0818` / `¥13.08`, sole `1` retry in the suite).
- **`gemini-decision-2` (`hard`, 2-ply beam)**: Fastest & cheapest per move — Othello **`2–8–0`** (score `0.20`, mean `0.48 s/move`, norm `$0.0233` / `¥3.73`); Chess **`2–8–0`** (score `0.20`, mean `0.58 s/move`, norm `$0.0390` / `¥6.23`), **`0` retries / `0` fallbacks**.
- **`gemini-decision-1` (`hard`, 2-ply beam)**: Othello **`2–8–0`** (score `0.20`, mean `0.72 s/move`, norm `$0.0220` / `¥3.51`); Chess **`1–9–0`** (score `0.10`, mean `0.82 s/move`, norm `$0.0346` / `¥5.53`), **`0` retries / `0` fallbacks**.

Full data: [`docs/research/hard_rr_opt1_summary.json`](docs/research/hard_rr_opt1_summary.json) · Runner: [`scripts/run_hard_rr_opt1.py`](scripts/run_hard_rr_opt1.py).

---

## Earlier Baselines & Reliability Lessons (Phases 1–5 & Uncapped `hard @4096`)

- **Phases 1–5 `normal @512` Suite (60 Games, 15 Matchups, 3,402 Decisions, `2026-12-19`)**: Cost **`$21.7969 USD`** (`¥3,488`, incl. smoke/probes/warmup; benchmark-only `$21.7799 USD`).
  - `gemini-decision-2` & `gemini-decision-1`: **`0` output tokens, `0` retries, `0` fallbacks** across all **2,063** Decisions API moves.
  - `d2:normal` swept `d1:normal` **`8–0`**; 2-ply `d1:hard` beat casual-sampling `d2:easy` **`7–0–1`**; `gemini-3.8-flash:normal` swept `d2:normal` **`8–0`** (at higher latency/cost).
  - Under the `normal` harness cap (`maxOutputTokens=512`, no `thinkingConfig` override), hidden thinking tokens truncated JSON on `gemini-4-hydrogen` (`1,436` retries / `348` fallbacks), `gemini-4-helium` (`1,419` / `350`), and `gemini-4-neon` (`819` / `196`).
- **Paused Uncapped `hard @4096` Run (11/60 Games, `2026-12-20`)**: Safety-paused at **`$14.7769 USD`** (`¥2,364`) after `385` retries / `90` fallbacks showed reasoning models still truncated at `4,096` tokens without an explicit `thinkingBudget` cap.

See [`docs/research/benchmark_summary.json`](docs/research/benchmark_summary.json) for full Phases 1–5 per-matchup data.

---

## Architecture & Algorithm Design

A core design rule is **separating deterministic game rules from probabilistic move selection**:

- **Game Engines** (`src/engine/othello.py`, `src/engine/chess_game.py` using `python-chess`): Own board state, legal move enumeration, check/repetition rules, and win/draw detection. Neither API family is trusted to enforce rules on its own.
- **Decisions API Player** (`src/ai/decisions_player.py`): Calls `POST https://generativelanguage.googleapis.com/v1beta/decisions` with the current board state and exact legal move list (`MAX_CHOICE_OPTIONS=255`).
  - `easy`: 1-ply `choice` with weighted sampling from the top `5` candidates.
  - `normal`: 1-ply `choice`, picking the highest-probability move (argmax). `0` output tokens, 1 API call/move.
  - `hard`: 2-ply lookahead beam search (`DEFAULT_HARD_BEAM=6` × up to `DEFAULT_HARD_OPP_REPLIES=6`, max 36 leaves ≤ 1,000 Q/req), evaluated in a single batched `score` request using a 7-level positional rubric (`SCORE_RUBRIC`) with minimax backup. `0` output tokens, 2 API calls/move.
- **Standard Generation Player** (`src/ai/gen_player.py`): Calls `generateContent` with `responseMimeType: "application/json"`, up to **3 illegal-move retries** with error feedback (`easy`: `temperature=1.0`, `maxOutputTokens=256`, random fallback; `normal`: `temperature=0.2`, `maxOutputTokens=512`, `legal[0]` fallback; `hard`: `temperature=0.0`, `maxOutputTokens=1024` in default harness or `thinkingBudget=1024, maxOutputTokens=4096` in Option 1 RR, `legal[0]` fallback). Both players use exponential backoff on HTTP `429`/`5xx`.

> **Scope Note**: All runs target **Google AI Studio** (`generativelanguage.googleapis.com/v1beta`), which differs from Vertex AI / Gemini Enterprise endpoints and pricing. This is a community benchmark repository, not an official Google product.

---

## Prerequisites

- **Python**: `3.10+`
- **API Key**: A Google AI Studio **`GEMINI_API_KEY`** exported in your environment (never commit keys or `.env` files).
- **Optional — `ffmpeg`**: Recommended for MP4 (`libx264` / `yuv420p`) video exports. If `ffmpeg` is unavailable or fails, `src/export/video_export.py` automatically falls back to animated **GIF** via Pillow.

---

## Installation & Setup

```bash
git clone https://github.com/tanaikech/gemini-decisions-board-arena.git
cd gemini-decisions-board-arena

python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

export GEMINI_API_KEY="your-api-key-here"
```

Run unit tests (no API calls required):

```bash
python -m pytest
```

---

## Web UI Usage (Live Play & Replay Viewer)

Start the FastAPI web arena:

```bash
uvicorn src.web.app:app --reload --port 8000
```

Open `http://127.0.0.1:8000` in your browser. Features include:

- **EN / JA language toggle** in the UI header.
- **Curated 6 active model presets + custom model ID input**: Choose from `gemini-decision-2`, `gemini-decision-1`, `gemini-3.8-flash`, `gemini-4-hydrogen`, `gemini-4-helium`, and `gemini-4-neon`, or enter any **custom model ID** manually.
- **Free matchmaking**: Play Human vs. AI, AI vs. AI, or Human vs. Human across Othello and Chess.
- **Difficulty selectors**: `easy`, `normal`, and `hard` per AI player slot — selecting **`Human` automatically disables its `Difficulty` selector**.
- **Othello Human `PASS` button**: Appears when `PASS` is the only legal move for a human player in Othello.
- **Live visualization**: Interactive board, per-move probability bars, confidence scores, latency/token telemetry, and retry counters.
- **Saved replay browsing**: Load any JSON replay from `replays/` and trigger MP4/GIF export directly from the browser.

### Live Web UI Preview (Mid-Game Replays)

The screenshots below are captured directly from the live English FastAPI Web UI stepping through saved replays from the Option 1 `hard` round-robin (`replays/hard_rr_opt1/`):

![Live Web UI mid-game Othello replay: gemini-decision-2 (hard) vs gemini-4-helium (hard) at move 41/61](images/ui_othello_midgame_en.png)
*Othello mid-game replay (`opt1_oth_d2_vs_he4_ab.json`, move **41 / 61**, `B7` highlighted): `gemini-decision-2 (hard)` (Black) vs. `gemini-4-helium (hard)` (White), count **Black 17 : 28 White**. The telemetry panel displays `gemini-decision-2`'s top-6 move probability distribution (`B7` `20.9%`, `E7` `20.6%`, `C7` `18.6%`, `G4` `17.2%`, `A7` `13.5%`, `H5` `9.2%`), confidence `20.9%`, latency `451 ms`, `10,626` input tokens, and `0` retries.*

![Live Web UI mid-game Chess replay: gemini-decision-2 (hard) vs gemini-4-helium (hard) at ply 25/62](images/ui_chess_midgame_en.png)
*Chess mid-game replay (`opt1_chs_d2_vs_he4_ab.json`, ply **25 / 62**, `g3f4` highlighted): `gemini-decision-2 (hard)` (White) vs. `gemini-4-helium (hard)` (Black), piece count **White 15 : 14 Black**. The telemetry panel displays `gemini-decision-2`'s top-6 move probability distribution (`g3f4` `42.0%`, `e3d2` `25.6%`, `e3f4` `10.3%`, `e3d4` `7.9%`, `d1d2` `7.4%`, `f3h4` `6.9%`), confidence `42.0%`, latency `516 ms`, `10,425` input tokens, and `0` retries.*

---

## CLI Benchmark Usage (Battle-Record Only)

### Option 1 `hard` Round-Robin (60 Games, `thinkingBudget=1024, maxOutputTokens=4096`)

```bash
python scripts/run_hard_rr_opt1.py \
  --output-dir replays/hard_rr_opt1 \
  --summary-path docs/research/hard_rr_opt1_summary.json \
  --resume
```

Key flags: `--output-dir`, `--summary-path`, `--workers`, `--budget-cap`, `--resume`.

### Paired Matchup Runner (`scripts/run_benchmark.py`)

Run paired color-swapped benchmarks with checkpointing and resume support (replays saved as schema `1.0.0` JSON + PGN for Chess):

```bash
# Paired color-swapped benchmark (2 pairs = 4 games) with 1 warmup pair and resume support
python scripts/run_benchmark.py \
  --game othello \
  --model-a gemini-decision-2 --diff-a normal \
  --model-b gemini-decision-1 --diff-b normal \
  --pairs 2 \
  --warmup-pairs 1 \
  --match-id oth_d2n_vs_d1n \
  --output-dir replays \
  --checkpoint replays/_ckpt_oth_d2n_vs_d1n.json \
  --resume
```

Single-match Chess example:

```bash
python scripts/run_benchmark.py \
  --game chess \
  --model-a gemini-decision-2 --diff-a normal \
  --model-b gemini-3.8-flash --diff-b normal \
  --single-match \
  --max-ply 120 \
  --match-id chs_d2n_vs_f38n_sample \
  --output-dir replays
```

Key flags: `--game`, `--model-a`, `--diff-a`, `--model-b`, `--diff-b`, `--pairs`, `--warmup-pairs`, `--single-match`, `--match-id`, `--max-ply` (default `160`), `--output-dir`, `--checkpoint`, `--resume`.

---

## Showcase Videos, Animated GIFs & Video Export

> **Note**: The two replay GIFs below come from an earlier `normal @512` uncapped-thinking run where thinking-token truncation and fallbacks affected outcomes. The main balanced 60-game round-robin results live in [`docs/research/hard_rr_opt1_summary.json`](docs/research/hard_rr_opt1_summary.json).

### Othello Replay (`p1_ba`): `gemini-4-helium` (Black) vs. `gemini-decision-2` (White)

![Othello replay: gemini-4-helium vs gemini-decision-2](images/demo_othello_d2_vs_helium.gif)

`gemini-4-helium` (Black) beat `gemini-decision-2` (White) **58–6** across 65 moves (earlier `normal @512` uncapped-thinking run where fallbacks affected outcomes).

### Chess Replay (`p1_ab`): `gemini-decision-2` (White) vs. `gemini-4-helium` (Black)

![Chess replay: gemini-decision-2 vs gemini-4-helium](images/demo_chess_d2_vs_helium.gif)

`gemini-decision-2` (White) checkmated `gemini-4-helium` (Black) in **49 ply** (earlier `normal @512` uncapped-thinking run).

### Pre-Rendered Exports

- **10-second demo MP4s** (`replays/exports/`): `demo_othello_10s.mp4`, `demo_chess_10s.mp4`
- **`gemini-decision-2` vs. `gemini-4-helium` MP4s** (`replays/exports/`): `demo_othello_d2_vs_helium.mp4`, `demo_chess_d2_vs_helium.mp4`
- **Embedded replay GIFs** (`images/`): `demo_othello_d2_vs_helium.gif`, `demo_chess_d2_vs_helium.gif`

Convert any saved replay JSON into an MP4 (or GIF fallback) with `src.export.video_export`:

```bash
# Auto-detect ffmpeg (MP4 if available, GIF fallback otherwise)
python -m src.export.video_export \
  --input replays/oth_d2n_vs_d1n_p1_ab.json \
  --output replays/exports/oth_d2n_vs_d1n_p1_ab.mp4 \
  --fps 2.0 \
  --hold-final 4

# Force animated GIF output (no ffmpeg required)
python -m src.export.video_export \
  --input replays/chs_d2n_vs_f38n_p1_ab.json \
  --output replays/exports/chs_d2n_vs_f38n_p1_ab.gif \
  --format gif \
  --fps 1.5 \
  --width 1280 \
  --height 720
```

Options:
- `--format` / `-f`: `auto` (default), `mp4`, or `gif`
- `--fps`: playback speed in frames per second (default `2.0`; lower is slower, higher is faster)
- `--width`, `--height`: output dimensions (default `1280×720`)
- `--hold-final`: number of extra frames to hold the final result banner (default `4`)

---

## Repository Structure

```text
.
├── config/infographics/     # Infographic generation specifications
├── docs/research/           # Option 1 hard RR summary, Phases 1–5 summary, cost report & design docs
├── images/                  # Hero image and embedded replay GIFs used in this README
├── replays/                 # Saved JSON/PGN replay records, hard_rr_opt1/, & showcase MP4 exports
├── scripts/                 # Option 1 hard RR runner, paired CLI runner, infographic & article tools
├── src/
│   ├── ai/                  # Decisions API & standard generateContent players
│   ├── benchmark/           # Paired match runner & phase 2 aggregation
│   ├── engine/              # Othello, Chess (python-chess), and replay schema 1.0.0
│   ├── export/              # Pillow + ffmpeg MP4/GIF replay video exporter
│   └── web/                 # FastAPI backend & EN/JA frontend (6 presets + custom model ID)
└── tests/                   # Engine, web API, and export unit tests
```

---

## Documentation & Reports

- [Option 1 `hard` Round-Robin Summary (`docs/research/hard_rr_opt1_summary.json`)](docs/research/hard_rr_opt1_summary.json)
- [Phases 1–5 Benchmark Summary (`docs/research/benchmark_summary.json`)](docs/research/benchmark_summary.json)
- [API Usage & Cost Report (`docs/research/api_usage_cost_report.md`)](docs/research/api_usage_cost_report.md)
- [Metrics & Evaluation Design (`docs/research/metrics_design.md`)](docs/research/metrics_design.md)

---

## Google Sheets / Apps Script Edition (`for_google_apps_script/`)

Play **8×8 Othello** directly inside **Google Sheets** with zero servers using Google Apps Script (V8), storing your API key securely in `PropertiesService` (`GEMINI_API_KEY`).

![Live AI vs AI Demo on Google Sheets](images/gas_demo_othello.gif)

- **8 Model Options (Decisions, Reasoning & Hybrid Router)**: Independent **Black** (`M4`/`O4`) and **White** (`M5`/`O5`) player dropdowns (`Human` + 8 AI models: `gemini-decision-2`, `gemini-decision-1`, `gemini-4-hydrogen`, `gemini-4-helium` (unverified placeholder pricing), `gemini-4-neon` via `GenPlayer.gs` with `gemini-3.8-flash` intentionally excluded, and `hybrid:d2->hydrogen`, `hybrid:d2->helium`, `hybrid:d2->neon`), with bidirectional `M4`/`M5` ↔ `M3` mode sync (`Human vs Human` included).
- **Zero-Server Trigger Architecture**: Uses an installable `onEdit` trigger (`onSheetEdit`), `LockService.getScriptLock()` concurrency protection, `SpreadsheetApp.flush()` for instant move feedback, a manual **`Continue AI` checkbox (`O6`)** with amber highlight to safely resume paused `AI vs AI (Demo)` runs, and `SPARKLINE` horizontal bars for the Top 5 candidate probabilities (`N22:P26`).
- **Setup & Usage Guide**: See [`for_google_apps_script/README.md`](for_google_apps_script/README.md) for manual editor copy-paste and `clasp` deployment instructions (verified with `37/37` Node mock tests in `for_google_apps_script/tests/verify_gas.js`).

---

## Version History

- **`v1.0.0` (2026-12-21)** — Initial public release.
  - Deterministic Python Othello (8×8) and Chess (`python-chess`) engines with structured JSON/PGN replay logging (`schema 1.0.0`).
  - Pluggable AI players for Gemini Decisions API (`gemini-decision-2`, `gemini-decision-1`; `easy` / `normal` / `hard` 2-ply beam + minimax) and standard `generateContent` models (`gemini-3.8-flash`, `gemini-4-hydrogen`, `gemini-4-helium`, `gemini-4-neon`).
  - Bilingual (`EN` / `JA`) FastAPI Web UI supporting Human vs. AI, AI vs. AI, Human vs. Human, custom model ID input, replay viewer with speed controls, and live move telemetry.
  - MP4/GIF replay video exporter (`Pillow` + optional `ffmpeg`) and CLI benchmark runners with `--resume` checkpointing.
  - Balanced 60-game `hard` round-robin dataset (`thinkingBudget=1024`, `maxOutputTokens=4096`; 3,819 moves, 1 retry, 0 fallbacks) plus earlier uncapped-thinking case-study logs and API cost report.
