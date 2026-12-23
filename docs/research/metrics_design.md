# Fair Evaluation Metrics Design (Othello & Chess Benchmark)

## 1. Why Raw Totals Are Misleading

Comparing AI models across board games using raw "total game time" or "total game cost" introduces severe length bias:

- An **Othello** game can end early by wipeout (e.g., 16 moves) or go the full board (60 moves).
- A **Chess** game can end in a 20-ply tactical miniature or drag past 120 ply in an endgame.
- A model that wins quickly looks artificially cheap and fast by total-game metrics, even if its per-move latency is slower. Conversely, a resilient model that forces long endgames looks artificially expensive.

To compare **Decisions API** models (`gemini-decision-2`, `gemini-decision-1`) fairly against standard token-generating Gemini models (`generateContent`), every metric is defined at the **per-decision (move/ply) level**, **normalized to a standard game length**, and **stratified by game phase**.

## 2. Core Metrics & Statistical Rationale

### 2.1 Per-Move Latency (Mean, Median, P95, IQR)
- **Unit**: milliseconds (`ms`), measured wall-clock around each API call (excluding local deterministic board validation, which is recorded separately).
- **Why all four statistics?**
  - **Mean**: Needed for additive total-time budgeting.
  - **Median (P50)**: Typical player-perceived move speed; resistant to rare network spikes.
  - **P95**: Tail latency matters for interactive games and timeout budgets.
  - **IQR (P75 − P25)**: Captures response-time consistency across positions without letting outliers dominate.
- **Warmup exclusion**: Discard the first warmup call per model before computing latency distributions so cold TLS/connection setup does not distort early moves.

### 2.2 Normalized Standard-Game Time
- **Formula**: `Normalized Game Time (s) = mean_latency_per_move_s × standard_moves_per_side` (also reported for a full two-player game when comparing identical matchups).
- **Standard lengths**:
  - **Othello**: **60 moves** total (30 moves per side) — a full standard 8×8 board starting from 4 discs.
  - **Chess**: **80 ply** total (40 moves per side) — standard tournament-style benchmark horizon.
- **Why?** Allows apples-to-apples speed comparison regardless of whether a specific game ended in 18 ply or 110 ply.

### 2.3 Cost per Move & Cost per Standard Game
- **Formula**:
  - `Cost per Move = (input_tokens / 1e6) × P_input + (output_tokens / 1e6) × P_output`
  - `Normalized Standard-Game Cost = mean_cost_per_move × standard_moves`
- **Verified Pricing Source (checked 2026-12-19)**:
  - **Gemini Decisions API** (`gemini-decision-1` and `gemini-decision-2`): **$0.10 / 1M input tokens**, **$0.00 / 1M output tokens** (paid tier, single forward pass, shared input billed once per request; up to 262,144 total tokens). Source: [Google Blog — Gemini Decisions API](https://blog.google) and [Gemini Developer API Pricing](https://ai.google.dev/gemini-api/docs/pricing).
  - **Standard Generation Models** (`generateContent`): Paid-tier pricing varies by model: `gemini-3.8-flash` introductory `$0.75 / $3.75` (standard `$1.50 / $7.50`) per 1M input/output tokens; `gemini-4-hydrogen` `$1.50 / $7.50`; `gemini-4-helium` uses an **unverified `$1.50 / $7.50` placeholder** pending official pricing publication. Thinking tokens emitted by reasoning models are billed at output rates.
  - **Note on exactness**: Always record `input_tokens`, `output_tokens`, and `thought_tokens` (if returned) in every replay JSON row so costs can be recomputed deterministically if Google updates pricing.

### 2.4 Phase Breakdown (Opening / Midgame / Endgame)
Board complexity, legal-move branching factor, and token length change dramatically over a game:

- **Othello** (by total discs played, 1–60):
  - **Opening**: moves 1–16 (small branching factor, tactical tempo)
  - **Midgame**: moves 17–44 (largest branching factor, mobility trade-offs)
  - **Endgame**: moves 45–60 (narrowing legal moves, exact parity/corner races)
- **Chess** (by ply):
  - **Opening**: ply 1–20 (moves 1–10)
  - **Midgame**: ply 21–60 (moves 11–30)
  - **Endgame**: ply 61+ (move 31+, fewer pieces, repetition/mate risks)

Reporting latency, cost, and illegal-move rate **per phase** reveals whether a model slows down as the move history grows or struggles with endgame legality.

### 2.5 Illegal-Move Retry Rate & Fallback Rate
- **Definitions**:
  - `Illegal-Move Attempt Rate (%) = illegal_attempts / total_attempts × 100`
  - `Retry Recovery Rate (%) = recovered_via_retry / moves_requiring_retry × 100`
  - `Fallback Rate (%) = fallback_random_or_forfeit / total_moves × 100`
- **Why?**
  - **Decisions API** evaluates a typed choice over the **exact list of legal moves** passed in the request, making illegal moves structurally avoided by design.
  - **Generative models** (`generateContent`) must emit valid move notation (e.g., UCI/SAN or board coordinates) as text tokens; parsing failures, hallucinated squares, and illegal moves incur extra retries, hidden latency, and hidden token cost.
  - Recording both **first-attempt** and **total-including-retries** latency/cost exposes the real operational cost of text generation.

### 2.6 Competitive Results (W / L / D & Paired Color Swaps)
- Every matchup is played in **paired games** where models swap Black/White (First/Second player) to neutralize first-move advantage.
- Report:
  - **Wins / Losses / Draws (W / L / D)**
  - **Score Rate**: `(W + 0.5 × D) / N`
  - **Material / Disc Differential** (average final disc margin in Othello; average game length & termination reason in Chess: checkmate, stalemate, insufficient material, threefold repetition, 50-move rule, or move cap).
- Report sample size `N` transparently with every percentage. With small benchmark sample sizes, avoid claiming statistical significance beyond what the paired results support.

### 2.7 Efficiency Ratios (Strength per Second & Strength per Dollar)
To answer the practical engineering question ("which model gives the best trade-off?"), compute two derived ratios:

- **Score per Second** = `Score Rate / mean_latency_per_move_s`
  - Higher means more competitive play per second of inference time.
- **Score per Dollar** = `Score Rate / normalized_standard_game_cost_usd`
  - Higher means more competitive play per dollar spent (for a fixed standard game horizon).
- **Speedup vs. Baseline** = `baseline_mean_latency / model_mean_latency`
- **Cost Ratio vs. Baseline** = `baseline_normalized_cost / model_normalized_cost`

*(Always display the underlying numerator and denominator alongside any ratio so readers can verify the arithmetic.)*

## 3. Data Schema Requirements for Replays

Every move record logged by the benchmark runner should include:
- `game_id`, `pair_id`, `game_type` (`othello` | `chess`), `move_index` / `ply`, `phase` (`opening` | `midgame` | `endgame`)
- `player_color`, `model_id`, `api_type` (`decisions` | `generateContent`), `difficulty_or_prompt_tier`
- `legal_moves_count`, `chosen_move`, `attempts`, `illegal_attempts`, `used_fallback`
- `latency_ms` (total including retries), `first_attempt_latency_ms`
- `input_tokens`, `output_tokens`, `thought_tokens` (0 for Decisions API)
- `is_warmup` (boolean, excluded from summary statistics)
