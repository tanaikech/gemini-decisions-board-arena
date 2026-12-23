# Othello Arena for Google Sheets (Google Apps Script)

A standalone, zero-server **8×8 Othello (Reversi)** arena running inside **Google Sheets** using **Google Apps Script (V8)** and the **Gemini Decisions API** (`gemini-decision-2` and `gemini-decision-1`).

This folder is completely self-contained and is part of the parent benchmark repository:
[gemini-decisions-board-arena](https://github.com/tanaikech/gemini-decisions-board-arena)

![Live AI vs AI Demo on Google Sheets](images/gas_demo_othello.gif)

*Recorded `AI vs AI (Demo)` run inside Google Sheets: `gemini-decision-2 (hard)` (Black) vs. `gemini-decision-1 (hard)` (White), `474–613 ms/move` across sampled frames, live amber last-move highlight, real-time `SPARKLINE` top-5 probability bars, and cumulative cost `$0.0488` by Move 52 (`840×754`, `7 fps`, `1.32 MiB`).*

---

## Key Features

- **Zero-Output-Token AI Moves:** Calls `POST https://generativelanguage.googleapis.com/v1beta/decisions` directly via `UrlFetchApp`, returning calibrated move probabilities with `0` output tokens (`$0.10 / 1M input tokens`, `$0.00` output).
- **Three Difficulty Modes:**
  - `easy`: 1-ply `choice` query with weighted sampling across the top 5 candidates (1 API call/move).
  - `normal`: 1-ply `choice` query taking the argmax move (1 API call/move).
  - `hard`: 2-ply minimax beam search — 1-ply `choice` beam (top 6) expanded against up to 6 heuristic-narrowed opponent replies per candidate (up to 36 leaves), evaluated in **one batched `score` request** using a 7-level string-array rubric (2 API calls/move).
- **Live Telemetry & `SPARKLINE` Bars:** Tracks last latency, input tokens, cumulative cost, retry/fallback counts, and renders the Top 5 candidate probabilities as horizontal `SPARKLINE` bar charts inside the sheet (`L22:P26`).
- **Concurrency-Safe & Tamper-Resistant:** Uses `LockService.getScriptLock()` to prevent race conditions during AI turns, stores authoritative game state in `PropertiesService.getDocumentProperties()` (`OTHELLO_STATE_JSON`, `OTHELLO_TOTALS_JSON`), and flushes the human move via `SpreadsheetApp.flush()` before calling the API.
- **Deterministic Fallback:** Automatically retries transient HTTP `429`/`5xx` errors with exponential backoff and falls back to a deterministic heuristic move if the API is unreachable, clearly flagged in telemetry.

---

## Architecture

| File | Purpose |
| :--- | :--- |
| `OthelloEngine.gs` | Pure, deterministic 8×8 Othello rules engine (zero GAS service dependencies). Handles legal moves, flips, `PASS`, game-over detection, heuristic evaluation, and prompt rendering. |
| `DecisionsPlayer.gs` | Gemini Decisions API client (`UrlFetchApp` + `PropertiesService`). Implements `easy`/`normal`/`hard` 2-ply minimax, retry/backoff, heuristic fallback, pricing calculation, and `testConnection()`. |
| `GenPlayer.gs` | Standard `generateContent` client (`gemini-4-hydrogen`, `gemini-4-helium` (also exposed under the alias `gemini-helium`), `gemini-4-neon`) and `HybridPlayer` router (`hybrid:d2->*`). Uses paired `thinkingBudget: 1024` + `maxOutputTokens: 4096` for `hard` mode to avoid reasoning truncation. |
| `SheetUI.gs` | Google Sheets layout & styling renderer for the `Othello` tab (`B3:I10` board, `L:P` controls, status, telemetry, conditional formatting, and `SPARKLINE` probability bars). |
| `MainController.gs` | Orchestrator for the `Othello Arena` custom menu, idempotent installable `onEdit` trigger (`onSheetEdit`), `LockService` locking, `DocumentProperties` persistence, `GEMINI_API_KEY` prompt, and auto-pass / AI turn loops. |
| `appsscript.json` | V8 manifest declaring `UTC` time zone, `STACKDRIVER` logging, and minimal OAuth scopes (`spreadsheets.currentonly`, `script.external_request`, `script.scriptapp`). |
| `.clasp.json.example` | Template for CLI deployment with `clasp` (copy to `.clasp.json` and insert your Script ID). |

---

## Prerequisites

- A **Google account** with access to Google Sheets and Google Apps Script.
- A **Google AI Studio API key** with access to the Gemini Decisions API (`gemini-decision-2` / `gemini-decision-1`).
- *(Optional, for CLI deployment)* Node.js and [`@google/clasp`](https://github.com/google/clasp).

---

## Installation

### Option A: Manual Installation (Google Sheets Apps Script Editor)

1. Create a new Google Sheet and open **Extensions → Apps Script**.
2. In **Project Settings** (gear icon), enable **Show "appsscript.json" manifest file in editor**.
3. Replace the contents of `appsscript.json` with `for_google_apps_script/appsscript.json`.
4. Delete the default `Code.gs` file (or rename it) and create five script files matching these names, pasting each file's contents:
   - `OthelloEngine.gs`
   - `DecisionsPlayer.gs`
   - `GenPlayer.gs`
   - `SheetUI.gs`
   - `MainController.gs`
5. Save the project (`Ctrl+S` / `Cmd+S`) and reload your Google Sheet.
6. The custom **Othello Arena** menu appears in the top menu bar.

### Option B: CLI Deployment with `clasp`

1. Install and authenticate `clasp`:
   ```bash
   npm install -g @google/clasp
   clasp login
   ```
2. Navigate to `for_google_apps_script/` and copy `.clasp.json.example` to `.clasp.json`:
   ```bash
   cd for_google_apps_script
   cp .clasp.json.example .clasp.json
   ```
3. Replace `YOUR_APPS_SCRIPT_PROJECT_ID` in `.clasp.json` with the Script ID from your spreadsheet's **Apps Script → Project Settings**.
4. Push the project files (6 deployable files when deploying via `clasp` or `ggsrun`: `OthelloEngine.gs`, `DecisionsPlayer.gs`, `GenPlayer.gs`, `SheetUI.gs`, `MainController.gs`, and `appsscript.json`):
   ```bash
   clasp push
   ```
5. Reload your Google Sheet to load the **Othello Arena** menu.

---

## Configure `GEMINI_API_KEY`

The API key is read exclusively from **Script Properties** (`GEMINI_API_KEY`) and is never logged, returned, or written to any cell.

### Method 1: Via the Spreadsheet Menu (Recommended)
1. Click **Othello Arena → Set GEMINI_API_KEY**.
2. Paste your Google AI Studio API key and click **OK**.
3. Click **Othello Arena → Test Decisions API Connection** to confirm connectivity, latency, and input token count.

### Method 2: Via Apps Script Project Settings
1. Open **Extensions → Apps Script → Project Settings**.
2. Scroll to **Script Properties** and click **Add script property**.
3. Set Property to `GEMINI_API_KEY` and Value to your API key, then click **Save script properties**.

---

## Install the Edit Trigger & OAuth Authorization

Google Apps Script **simple `onEdit(e)` triggers** run with restricted permissions and **cannot call `UrlFetchApp`**. To allow cell edits on the board to call the Gemini Decisions API, this project uses an **installable `onEdit` trigger** bound to `onSheetEdit`.

1. Click **Othello Arena → Setup / Reset Game Sheet** to build the `Othello` tab (`B3:I10` board and `L:P` sidebar).
2. Click **Othello Arena → Install Edit Trigger**.
3. On first run, Google displays the OAuth authorization dialog requesting only the three minimal scopes in `appsscript.json`:
   - `https://www.googleapis.com/auth/spreadsheets.currentonly` (read/write this spreadsheet only)
   - `https://www.googleapis.com/auth/script.external_request` (call `generativelanguage.googleapis.com`)
   - `https://www.googleapis.com/auth/script.scriptapp` (create/remove the installable `onEdit` trigger)
4. Approve the prompt. Trigger installation is **idempotent**: running **Install Edit Trigger** again will not create duplicate triggers. To clean up, use **Othello Arena → Remove Edit Trigger**.

---

## How to Play

### Custom Menu (`Othello Arena`)

- **Setup / Reset Game Sheet** — Creates or rebuilds the `Othello` tab and starts a fresh game.
- **New Game** — Resets board state and telemetry using the current dropdown settings.
- **Install Edit Trigger** — Registers the installable `onEdit` trigger (`onSheetEdit`).
- **Remove Edit Trigger** — Deletes all `onSheetEdit` triggers for this project.
- **Set GEMINI_API_KEY** — Securely prompts for and saves your API key to Script Properties.
- **Test Decisions API Connection** — Calls `DecisionsPlayer.testConnection(modelId)` and displays pass/fail, latency, and input tokens.
- **Play One AI Move (Debug)** — Forces the AI to play exactly one move for the current side (also useful to step a paused demo).

### Board & Sidebar Controls (`Othello` Tab)

- **Board (`B3:I10`):** Black discs are shown as `●`, White discs as `○`, and legal moves for the current player as `・`. The last move is highlighted in amber.
- **Placing a Move:** Type `x` (also accepts `X`, `1`, `●`, `○`, or any non-empty marker) into any cell marked with `・`. Your disc renders immediately via `SpreadsheetApp.flush()`, followed by the AI's reply.
- **Passing:** If a player has no legal moves, the controller automatically applies `PASS`, shows a toast notification, and continues play. Two consecutive passes (or a full board) end the game.
- **Settings Panel (`M3:P6`):**
  - `M3` (`M3:P3`) **Mode** (automatically stays in sync bidirectionally with `M4` / `M5`):
    - `Human (Black) vs AI (White)` — You move first; White uses the selected AI model and difficulty.
    - `AI (Black) vs Human (White)` — Black AI immediately plays the opening move when a new game starts.
    - `AI vs AI (Demo)` — Plays automatically with independent models and difficulties per side (for example, `gemini-decision-2 (hard)` vs `gemini-decision-1 (normal)`), capped at 60 steps and 240 seconds to stay safely below Google Apps Script's 6-minute timeout.
    - `Human vs Human` — Two humans alternate moves on the same sheet with zero API calls.
  - `M4` / `O4` **Black:** Player dropdown (`Human` + the 8 AI model options below, default `Human`) and Difficulty (`easy`, `normal`, or `hard`, default `hard`).
  - `M5` / `O5` **White:** Player dropdown (`Human` + the 8 AI model options below, default `gemini-decision-2`) and Difficulty (`easy`, `normal`, or `hard`, default `normal`).
  - **Bidirectional Auto-Sync (`M4`/`M5` ↔ `M3`):** Changing `M4` or `M5` automatically updates `M3` (`Human + AI`, `AI + Human`, `AI vs AI (Demo)`, or `Human vs Human`). Changing `M3` directly automatically updates `M4` and `M5` to match (replacing `Human` with `gemini-decision-2` / `gemini-decision-1` as needed).
  - `M6` **New Game Checkbox:** Check `M6` to immediately reset and start a new game (the checkbox automatically unchecks itself).
  - `O6` **Continue AI Checkbox (`N6:P6`):** When `AI vs AI (Demo)` pauses safely before Google Apps Script's 6-minute execution limit (240 s / 60 steps), `N6:P6` highlights in soft amber with **`Check to resume!`**. Check `O6` to resume immediately (it resets itself to `false` and clears the highlight).
- **Why a manual `Continue AI` checkbox instead of auto-resuming triggers:** Avoids extra OAuth scopes and Advanced Services required by `Sheets API + onChange` workarounds and prevents unattended runaway loops or accidental API burn compared with time-driven one-shot triggers (note that installable `onEdit` triggers also share Google's 90 min/day consumer trigger quota).
- **Telemetry & Top 5 Probabilities (`M14:M19`, `L22:P26`):** Displays last latency (ms), last input tokens, last mode & API call count, cumulative input tokens, cumulative estimated cost (`$0.0000`), total retries/fallbacks, and horizontal `SPARKLINE` probability bars for the AI's top 5 candidate moves.

### Supported Models & Estimated API Cost

The **Black AI** (`M4`) and **White AI** (`M5`) dropdowns expose **8 model options** (`gemini-3.8-flash` is intentionally excluded):

| Model Option | API / Router | Input Tokens | Output Tokens | Notes |
| :--- | :--- | :--- | :--- | :--- |
| `gemini-decision-2` | Decisions API | `$0.10 / 1M` | `$0.00` | Fastest, 0 output tokens |
| `gemini-decision-1` | Decisions API | `$0.10 / 1M` | `$0.00` | Fastest, 0 output tokens |
| `gemini-4-hydrogen` | `generateContent` | `$1.50 / 1M` | `$7.50 / 1M` | `hard`: `thinkingBudget: 1024`, `maxOutputTokens: 4096` |
| `gemini-4-helium` | `generateContent` | `$1.50 / 1M` | `$7.50 / 1M` | **UNVERIFIED placeholder** pricing (also exposed under the alias `gemini-helium`); `hard`: `1024 / 4096` |
| `gemini-4-neon` | `generateContent` | `$3.00 / 1M` | `$15.00 / 1M` | `hard`: `thinkingBudget: 1024`, `maxOutputTokens: 4096` |
| `hybrid:d2->hydrogen` | Hybrid Router | Gate + Escalation | Gate `$0` / Esc. `$7.50` | Escalates to `gemini-4-hydrogen` when `Δp < 0.15` |
| `hybrid:d2->helium` | Hybrid Router | Gate + Escalation | Gate `$0` / Esc. `$7.50` | Escalates to `gemini-4-helium` (unverified pricing) when `Δp < 0.15` |
| `hybrid:d2->neon` | Hybrid Router | Gate + Escalation | Gate `$0` / Esc. `$15.00` | Escalates to `gemini-4-neon` when `Δp < 0.15` |

Because the Decisions API produces `0` output tokens, a full 60-ply Decisions-only game typically costs well under a penny (`< $0.01`). Reasoning models use paired `thinkingBudget: 1024` + `maxOutputTokens: 4096` in `hard` mode to prevent hidden thinking tokens from truncating JSON responses.

### Hybrid Router (`hybrid:d2->*`)

`HybridPlayer` (in `GenPlayer.gs`) pairs the fast, zero-output-token `gemini-decision-2` gate with a reasoning fallback model (`gemini-4-hydrogen`, `gemini-4-helium`, or `gemini-4-neon`):

- **Naming convention:** `hybrid:d2->hydrogen`, `hybrid:d2->helium`, `hybrid:d2->neon`.
- **Uncertainty trigger:** Computes the probability margin `Δp = top1 - top2` from the `gemini-decision-2` `normal` `choice` call. If `Δp >= 0.15`, the gate move is played directly (**1 API call**). If `Δp < 0.15`, the turn escalates to the reasoning model with the near-tie candidates included as guidance (**2 API calls**), summing latency, tokens, and cost while preserving the Decisions API `topCandidates` for the `SPARKLINE` chart.
- **Latency tradeoff:** `~0.5 s` on direct moves vs. `~0.5 s + 2–4 s` on escalated moves.
- **Cost tradeoff:** Saves roughly `50–80%+` on obvious moves compared with running a reasoning model every turn, spending reasoning tokens only on contested positions.
- **Telemetry visibility:** `M16` reports the routing outcome explicitly (for example, `Black AI (hybrid:d2->helium | direct dp=0.31)` or `Black AI (hybrid:d2->helium | escalated dp=0.04)`).

---

## Troubleshooting

- **HTTP 400 (`invalid_request`) on `score` criteria:** The Gemini Decisions API `score` question type requires `criteria` to be a **string array** (7 rubric strings in `DecisionsPlayer.gs`), not an array of objects. Ensure you have the latest `DecisionsPlayer.gs` unmodified.
- **HTTP 429 (Rate Limit) or `5xx` errors:** `DecisionsPlayer.gs` automatically retries with exponential backoff and jitter. If retries are exhausted, it falls back to a deterministic heuristic move and increments the fallback counter in `M19`. Lower the difficulty to `normal` (1 API call/move) if hitting tight free-tier quotas.
- **Nothing happens when typing `x` on the board:** Make sure you ran **Othello Arena → Install Edit Trigger** and approved the OAuth prompt. Also verify you are editing the tab named `Othello` and entering a single cell marked with `・`.
- **"AI is currently thinking" / busy lock toast:** `LockService` prevents overlapping API requests from corrupting game state. Wait a few seconds for the active AI turn to finish before editing again.
- **AI vs AI Demo pauses mid-game:** To stay safely under Google Apps Script's 6-minute execution limit, the demo stops after 240 seconds (or 60 steps) and highlights `N6:P6` in amber. Check **`Continue AI` (`O6`)** to resume (or use **Othello Arena → Play One AI Move (Debug)** for a single step).
