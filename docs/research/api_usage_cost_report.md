# Gemini API Usage & Cost Report (Phases 1–5, 60-Game Benchmark)

Generated: `2026-12-19T06:45:12Z`

> **Security Note**: `GEMINI_API_KEY` is never printed, logged, or stored anywhere in this report or repository.

## 1. Metadata Probes (`GET /v1beta/models`)
- Total calls: **2** (initial Phase 1 probe + `gemini-helium` re-probe)
- Cost: **$0.00** (metadata endpoint)

## 2. Smoke Tests, Dev Probes & Warmup (Excluded from 60-Game Stats)
- Smoke `gemini-decision-1`: 47 moves, 0 retries, 24,625 in / 0 out tokens
- Smoke `gemini-decision-2`: 56 moves, 0 retries, 42,081 in / 0 out tokens
- Probe `othello_d2_probe` (`gemini-decision-2`:normal): 1 req, 259 in / 0 out tokens
- Probe `othello_f38_probe` (`gemini-3.8-flash`:normal): 1 req, 190 in / 183 out tokens
- Probe `othello_h4_probe` (`gemini-4-hydrogen`:normal): 1 req, 288 in / 135 out tokens
- Probe `othello_d2_hard_probe` (`gemini-decision-2`:hard): 2 req, 3,706 in / 0 out tokens
- Probe `othello_he4_probe` (`gemini-4-helium`:normal): 1 req, 288 in / 111 out tokens
- Probe `othello_helium_alias_probe` (`gemini-helium`:normal): 1 req, 288 in / 166 out tokens
- Probe `othello_ne4_probe` (`gemini-4-neon`:normal): 1 req, 288 in / 182 out tokens
- Warmup `gemini-decision-2` (`normal`): 1 req, 259 in / 0 out tokens
- Warmup `gemini-decision-1` (`normal`): 1 req, 277 in / 0 out tokens
- Warmup `gemini-3.8-flash` (`normal`): 1 req, 190 in / 222 out tokens
- Warmup `gemini-4-hydrogen` (`normal`): 1 req, 288 in / 186 out tokens

## 3. Full 60-Game CLI Benchmark (15 Matchups: 8 Othello + 7 Chess)
- Total completed games: **60** (32 Othello + 28 Chess)
- Total API move decisions: **3,402** (plus retry HTTP calls below)
- Total input tokens: **5,684,187** | Total output tokens: **2,062,340**
- Benchmark-only est. cost: **$21.7799 USD** *(incl. unverified `gemini-4-helium` placeholder `$1.50/$7.50`)*
- Partial cancelled run note: `task-86` was cancelled ~50s into `chs_d2n_vs_f38n_p1_ab` to avoid duplicating `task-201`; those ~10 unpersisted calls are not in replay JSONs.

### By Model ID (60-game benchmark only)
- `gemini-3.8-flash`: 249 moves, 20 retries, 0 fallbacks, 91,393 in / 120,926 out tokens, est. $0.5220
- `gemini-4-helium`: 404 moves, 1,419 retries, 350 fallbacks, 614,860 in / 744,553 out tokens, est. $6.5064
- `gemini-4-hydrogen`: 436 moves, 1,436 retries, 348 fallbacks, 655,050 in / 759,720 out tokens, est. $6.6805
- `gemini-4-neon`: 250 moves, 819 retries, 196 fallbacks, 372,940 in / 437,141 out tokens, est. $7.6759
- `gemini-decision-1`: 450 moves, 0 retries, 0 fallbacks, 2,082,152 in / 0 out tokens, est. $0.2082
- `gemini-decision-2`: 1,613 moves, 0 retries, 0 fallbacks, 1,867,792 in / 0 out tokens, est. $0.1868

### Key Config Finding: `maxOutputTokens=512` Thinking-Token Truncation
- In `src/ai/gen_player.py`, `normal` sets `maxOutputTokens: 512` without disabling thinking. Reasoning-capable models (`gemini-3.8-flash`, `gemini-4-hydrogen`, `gemini-4-helium`, `gemini-4-neon`) count hidden thinking tokens inside `maxOutputTokens`, so complex positions truncate mid-thought and trigger up to 3 retries (`2,048 = 4x512` output tokens) and deterministic fallback to `legal[0]`.
- This is a **harness configuration choice**, NOT an API spec limit. `gemini-decision-2` and `gemini-decision-1` emit **0 output tokens** and recorded **0 retries, 0 illegal attempts, and 0 fallbacks** across all 60 games.

## 4. Grand Total by Model (Smoke + Probes + Warmup + 60-Game Benchmark, excl. Nano Banana 3)
- `gemini-3.8-flash`: ~271 HTTP calls (251 moves + 20 retries), 91,773 in / 121,331 out tokens -> **$0.5238** (Intro pricing per metrics_design.md (std $1.50/$7.50))
- `gemini-4-helium`: ~1,824 HTTP calls (405 moves + 1,419 retries), 615,148 in / 744,664 out tokens -> **$6.5077** (UNVERIFIED placeholder ($1.50/$7.50 per 1M) — recompute from official pricing)
- `gemini-4-hydrogen`: ~1,874 HTTP calls (438 moves + 1,436 retries), 655,626 in / 760,041 out tokens -> **$6.6837** (Standard paid tier per metrics_design.md)
- `gemini-4-neon`: ~1,070 HTTP calls (251 moves + 819 retries), 373,228 in / 437,323 out tokens -> **$7.6795** (Standard paid tier per metrics_design.md)
- `gemini-decision-1`: ~498 HTTP calls (498 moves + 0 retries), 2,107,054 in / 0 out tokens -> **$0.2107** (Gemini Decisions API paid tier)
- `gemini-decision-2`: ~1,673 HTTP calls (1,672 moves + 0 retries), 1,914,097 in / 0 out tokens -> **$0.1914** (Gemini Decisions API paid tier)
- `gemini-helium`: ~1 HTTP calls (1 moves + 0 retries), 288 in / 166 out tokens -> **TBD** (unverified / TBD (alias of gemini-4-helium))

**Estimated Total (excl. Nano Banana 3 & cancelled ~50s partial run)**: **$21.7969 USD** *(~¥3,488 at 1 USD = 160 JPY)*

## 5. Nano Banana 3 Infographics (`gemini-nano-banana-3`)
- **FINAL total `generateContent` calls: 55** (9 early pre-logging + 46 with captured `usageMetadata`; pricing unverified / TBD — verify against live Google AI billing)
  - Phase 5 `fig3b_decisions_workflow` (3 calls incl. 1 EN regen): **`1,671`** prompt / **`3,360`** image candidates / **`7,612`** thoughts / **`12,643`** total tokens
  - Phase 5 final 60-game figs (`fig4_results`, `fig6_latency`, `fig7_positioning` EN/JA, 6 calls): **`5,217`** prompt / **`6,720`** image candidates / **`11,326`** thoughts / **`23,263`** total tokens
    - `fig4_results_en`: 811 / 1,120 / 2,837 / 4,768 | `fig4_results_ja`: 823 / 1,120 / 1,270 / 3,213
    - `fig6_latency_en`: 976 / 1,120 / 1,474 / 3,570 | `fig6_latency_ja`: 995 / 1,120 / 1,376 / 3,491
    - `fig7_positioning_en`: 798 / 1,120 / 3,273 / 5,191 | `fig7_positioning_ja`: 814 / 1,120 / 1,096 / 3,030
  - Phase 5 visual polish (`fig1_hero_en/ja`, `fig5_findings_en/ja`, `fig4_results_ja`, `fig6_latency_ja`, 6 calls): **`4,001`** prompt / **`6,720`** image candidates / **`11,092`** thoughts / **`21,813`** total tokens
    - `fig1_hero_en`: 491 / 1,120 / 2,035 / 3,646 | `fig1_hero_ja`: 512 / 1,120 / 1,597 / 3,229
    - `fig5_findings_en`: 559 / 1,120 / 2,226 / 3,905 | `fig5_findings_ja`: 569 / 1,120 / 2,371 / 4,060
    - `fig4_results_ja`: 850 / 1,120 / 1,244 / 3,214 | `fig6_latency_ja`: 1,020 / 1,120 / 1,619 / 3,759
  - Phase 5 `fig5c_d2_vs_helium_series` (`fig5c_en/ja`, 2 calls): **`1,500`** prompt / **`2,240`** image candidates / **`5,465`** thoughts / **`9,205`** total tokens
    - `fig5c_en`: 732 / 1,120 / 2,857 / 4,709 | `fig5c_ja`: 768 / 1,120 / 2,608 / 4,496
  - Phase 5 `fig6b_game_cost` (`fig6b_en/ja`, 4 calls incl. 2 v1->v2 regens): **`4,154`** prompt / **`4,480`** image candidates / **`15,704`** thoughts / **`24,338`** total tokens
    - `fig6b_en` (v1): 911 / 1,120 / 2,124 / 4,155 | `fig6b_ja` (v1): 958 / 1,120 / 3,088 / 5,166
    - `fig6b_en` (final): 1,119 / 1,120 / 1,525 / 3,764 | `fig6b_ja` (final): 1,166 / 1,120 / 8,967 / 11,253
  - Phase 5 `fig8_six_discoveries` (`fig8_en/ja`, 2 calls): **`1,288`** prompt / **`2,240`** image candidates / **`5,744`** thoughts / **`9,272`** total tokens
    - `fig8_en`: 619 / 1,120 / 3,467 / 5,206 | `fig8_ja`: 669 / 1,120 / 2,277 / 4,066
  - Phase 5 `fig3c_gen_workflow` (`fig3c_en/ja`, 2 calls): **`1,131`** prompt / **`2,240`** image candidates / **`4,757`** thoughts / **`8,128`** total tokens
    - `fig3c_en`: 544 / 1,120 / 1,959 / 3,623 | `fig3c_ja`: 587 / 1,120 / 2,798 / 4,505
  - **Captured `usageMetadata` total (last 46 calls)**: **`31,987`** prompt / **`51,520`** image candidates / **`108,233`** thoughts / **`191,740`** total tokens.

## 6. Phase 6: `hard` Round-Robin Probes, Paused Uncapped Run & Clean Option 1 Run (`2026-12-20`)
*(FX rate used consistently: **`1 USD = 160 JPY`**)*

### 6.1 Pre-Flight Probes
- **Opening `hard` probe** (`docs/research/hard_rr_probe.json`, 6 calls): `8,166` in / `874` out+thoughts tokens, est. **`$0.0103 USD`** (`~¥2`)
- **Option 1 midgame probe** (`docs/research/hard_rr_opt1_probe.json`, 4 calls, `thinkingBudget=1024, maxOutputTokens=4096`): `1,078` in / `3,333` out+thoughts tokens, est. **`$0.0340 USD`** (`~¥5`)

### 6.2 Paused Uncapped `hard @4096` Run (`replays/hard_rr/`, 11 games — Safety Pause)
- Stopped cleanly at **11/60 games** to prevent projected `$220–$320` overrun (`gemini-4-hydrogen`/`helium`/`neon` still truncated mid-thought at `4,096` tokens without `thinkingBudget`).
- Totals: `2,462,740` in / `1,863,110` out tokens, **`385` retries / `90` fallbacks**, est. **`$14.7769 USD`** (**`¥2,364`**).
- By model:
  - `gemini-3.8-flash`: `122` moves, `0` ret / `0` fb, `25,340` in / `219,563` out, **`$0.8424`** (`¥135`)
  - `gemini-4-helium`: `54` moves, `194` ret / `48` fb, `66,793` in / `808,756` out, **`$6.1659`** (`¥987`, unverified `$1.50/$7.50` placeholder)
  - `gemini-4-hydrogen`: `53` moves, `156` ret / `35` fb, `56,754` in / `680,721` out, **`$5.1905`** (`¥830`)
  - `gemini-4-neon`: `12` moves, `35` ret / `7` fb, `12,301` in / `154,070` out, **`$2.3480`** (`¥376`)
  - `gemini-decision-1`: `122` moves, `0` ret / `0` fb, `759,274` in / `0` out, **`$0.0759`** (`¥12`)
  - `gemini-decision-2`: `242` moves, `0` ret / `0` fb, `1,542,278` in / `0` out, **`$0.1542`** (`¥25`)

### 6.3 Clean Option 1 `hard` Round-Robin (`replays/hard_rr_opt1/`, 60 games)
- Config: ALL 6 models at `difficulty="hard"`, standard models with `thinkingConfig={"thinkingBudget": 1024}`, `maxOutputTokens=4096`, `temperature=0.0`, Chess `max_ply=120`.
- Totals: **`60` games**, **`3,819` API moves**, **`9,288,980` in / `2,312,539` out tokens**, **`1` retry (`0.026%`) / `0` fallbacks**, est. **`$24.0159 USD`** (**`¥3,842`**).
- By model (10 Othello + 10 Chess = 20 games each):
  - `gemini-decision-2`: Othello `$0.188` + Chess `$0.265` = **`$0.453`** (`¥72`), `0` ret / `0` fb
  - `gemini-decision-1`: Othello `$0.181` + Chess `$0.184` = **`$0.365`** (`¥58`), `0` ret / `0` fb
  - `gemini-3.8-flash` (intro `$0.75/$3.75`): Othello `$0.982` + Chess `$0.918` = **`$1.900`** (`¥304`), `1` ret / `0` fb
  - `gemini-4-helium` (unverified `$1.50/$7.50` placeholder): Othello `$1.662` + Chess `$2.335` = **`$3.997`** (`¥640`), `0` ret / `0` fb
  - `gemini-4-hydrogen`: Othello `$2.272` + Chess `$2.839` = **`$5.111`** (`¥818`), `0` ret / `0` fb
  - `gemini-4-neon`: Othello `$6.706` + Chess `$5.483` = **`$12.189`** (`¥1,950`), `0` ret / `0` fb

## 7. Combined Project Total (Phases 1–6, excl. Nano Banana 3)
- Phases 1–5 (`normal @512` 60g + smoke + probes + warmup): **`$21.7969 USD`** (`¥3,488`)
- Phase 6 probes (`hard_rr_probe` + `hard_rr_opt1_probe`): **`$0.0443 USD`** (`¥7`)
- Phase 6 paused uncapped `hard @4096` (11 games): **`$14.7769 USD`** (`¥2,364`)
- Phase 6 clean Option 1 `hard` RR (60 games): **`$24.0159 USD`** (`¥3,842`)
- **Grand Total (excl. Nano Banana 3 TBD pricing & cancelled ~50s partial run)**: **`$60.6340 USD`** (**`¥9,701`** at `1 USD = 160 JPY`)
