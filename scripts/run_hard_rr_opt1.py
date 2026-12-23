#!/usr/bin/env python3
"""Option 1 — Clean 60-game `hard` Round-Robin benchmark runner.

- Roster (6 models): gemini-decision-2, gemini-decision-1, gemini-3.8-flash,
  gemini-4-hydrogen, gemini-4-helium, gemini-4-neon
- Difficulty: hard for all 6 models
- Standard Gen: thinkingConfig={"thinkingBudget": 1024}, maxOutputTokens=4096, temperature=0.0
- Chess max_ply: 120
- Pairs: C(6,2) = 15 pairs x 2 (B/W swap) x 2 games (Othello + Chess) = 60 games
- Outputs: replays/hard_rr_opt1/<match_id>.json (+ .pgn) & docs/research/hard_rr_opt1_summary.json
- Budget safety brake: halts submitting new games and exits code 2 if cumulative spend > $45 USD.
"""

from __future__ import annotations

import argparse
import itertools
import json
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Dict, List, Tuple

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from src.ai.decisions_player import (
    DEFAULT_HARD_BEAM,
    DEFAULT_HARD_OPP_REPLIES,
    MAX_CHOICE_OPTIONS,
    MAX_QUESTIONS_PER_REQUEST,
    SCORE_RUBRIC,
    DecisionsPlayer,
)
from src.ai.gen_player import GenPlayer
from src.benchmark.runner import MatchJob, is_decisions_model, run_single_match
from src.engine.replay_schema import load_replay, validate_replay_dict

ROSTER = [
    "gemini-decision-2",
    "gemini-decision-1",
    "gemini-3.8-flash",
    "gemini-4-hydrogen",
    "gemini-4-helium",
    "gemini-4-neon",
]

SHORT = {
    "gemini-decision-2": "d2",
    "gemini-decision-1": "d1",
    "gemini-3.8-flash": "f38",
    "gemini-4-hydrogen": "h4",
    "gemini-4-helium": "he4",
    "gemini-4-neon": "ne4",
}

PRICING_PER_1M: Dict[str, Dict[str, Any]] = {
    "gemini-decision-2": {"input": 0.10, "output": 0.00, "note": "Gemini Decisions API paid tier"},
    "gemini-decision-1": {"input": 0.10, "output": 0.00, "note": "Gemini Decisions API paid tier"},
    "gemini-3.8-flash": {"input": 0.75, "output": 3.75, "note": "Intro pricing (std $1.50/$7.50)"},
    "gemini-4-hydrogen": {"input": 1.50, "output": 7.50, "note": "Standard paid tier"},
    "gemini-4-helium": {"input": 1.50, "output": 7.50, "note": "UNVERIFIED placeholder — verify official pricing"},
    "gemini-4-neon": {"input": 3.00, "output": 15.00, "note": "Standard paid tier"},
}

FX_JPY_PER_USD = 160.0
MAX_OUT_OVERRIDE = 4096
THINKING_CONFIG_OVERRIDE = {"thinkingBudget": 1024}
CHESS_MAX_PLY = 120
BUDGET_CAP_USD = 45.0
STANDARD_MOVES_PER_SIDE = {"othello": 30, "chess": 40}


def _cost_usd(model_id: str, in_tok: int, out_tok: int) -> float:
    p = PRICING_PER_1M[model_id]
    return (in_tok / 1_000_000.0) * p["input"] + (out_tok / 1_000_000.0) * p["output"]


def _replay_cost_usd(replay_dict: Dict[str, Any]) -> float:
    tot = 0.0
    for mv in replay_dict["moves"]:
        tot += _cost_usd(mv["model_id"], int(mv.get("input_tokens", 0)), int(mv.get("output_tokens", 0)))
    return tot


def _percentile(sorted_vals: List[float], p: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    idx = (len(sorted_vals) - 1) * p
    lo = int(idx)
    hi = min(lo + 1, len(sorted_vals) - 1)
    frac = idx - lo
    return sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac


def _make_player(model_id: str) -> DecisionsPlayer | GenPlayer:
    if is_decisions_model(model_id):
        return DecisionsPlayer(model_id=model_id, difficulty="hard", timeout=90.0, max_retries=5)
    return GenPlayer(
        model_id=model_id,
        difficulty="hard",
        timeout=120.0,
        max_illegal_retries=3,
        max_http_retries=4,
        max_output_tokens_override=MAX_OUT_OVERRIDE,
        thinking_config_override=THINKING_CONFIG_OVERRIDE,
    )


def build_rr_jobs() -> List[MatchJob]:
    jobs: List[MatchJob] = []
    for gtype in ("othello", "chess"):
        gp = "oth" if gtype == "othello" else "chs"
        for a, b in itertools.combinations(ROSTER, 2):
            sa, sb = SHORT[a], SHORT[b]
            jobs.append(MatchJob(
                match_id=f"opt1_{gp}_{sa}_vs_{sb}_ab",
                game_type=gtype,
                p1_model=a, p1_diff="hard",
                p2_model=b, p2_diff="hard",
                is_warmup=False,
                max_ply=CHESS_MAX_PLY,
            ))
            jobs.append(MatchJob(
                match_id=f"opt1_{gp}_{sa}_vs_{sb}_ba",
                game_type=gtype,
                p1_model=b, p1_diff="hard",
                p2_model=a, p2_diff="hard",
                is_warmup=False,
                max_ply=CHESS_MAX_PLY,
            ))
    return jobs


def build_summary(out_dir: Path, jobs: List[MatchJob]) -> Dict[str, Any]:
    by_game_model: Dict[str, Dict[str, Any]] = {}
    matrices: Dict[str, Dict[str, Dict[str, Dict[str, int]]]] = {}
    total_games = 0
    total_api_moves = 0
    total_in = 0
    total_out = 0
    total_ret = 0
    total_fb = 0
    total_cost = 0.0
    win_reasons_all: Dict[str, Dict[str, int]] = {"othello": {}, "chess": {}}
    matchup_rows: List[Dict[str, Any]] = []

    for gtype in ("othello", "chess"):
        matrices[gtype] = {a: {b: {"w": 0, "l": 0, "d": 0} for b in ROSTER} for a in ROSTER}
        moves_by_model: Dict[str, List[Dict[str, Any]]] = {m: [] for m in ROSTER}
        wld_by_model: Dict[str, Dict[str, int]] = {m: {"wins": 0, "losses": 0, "draws": 0, "games": 0} for m in ROSTER}

        for j in jobs:
            if j.game_type != gtype:
                continue
            p = out_dir / f"{j.match_id}.json"
            if not p.exists():
                continue
            d = load_replay(p)
            errs = validate_replay_dict(d)
            if errs:
                raise RuntimeError(f"Invalid replay {p}: {errs}")
            total_games += 1
            wr = d["win_reason"] or "unknown"
            win_reasons_all[gtype][wr] = win_reasons_all[gtype].get(wr, 0) + 1

            p1m, p1c = d["player1"]["model_id"], d["player1"]["color"]
            p2m, p2c = d["player2"]["model_id"], d["player2"]["color"]
            w = d["winner"]
            wld_by_model[p1m]["games"] += 1
            wld_by_model[p2m]["games"] += 1
            if w == "draw":
                wld_by_model[p1m]["draws"] += 1
                wld_by_model[p2m]["draws"] += 1
                matrices[gtype][p1m][p2m]["d"] += 1
                matrices[gtype][p2m][p1m]["d"] += 1
            elif w == p1c:
                wld_by_model[p1m]["wins"] += 1
                wld_by_model[p2m]["losses"] += 1
                matrices[gtype][p1m][p2m]["w"] += 1
                matrices[gtype][p2m][p1m]["l"] += 1
            elif w == p2c:
                wld_by_model[p2m]["wins"] += 1
                wld_by_model[p1m]["losses"] += 1
                matrices[gtype][p2m][p1m]["w"] += 1
                matrices[gtype][p1m][p2m]["l"] += 1

            for mv in d["moves"]:
                moves_by_model[mv["model_id"]].append(mv)

            matchup_rows.append({
                "match_id": d["match_id"],
                "game_type": gtype,
                "p1": f"{p1m}({p1c})",
                "p2": f"{p2m}({p2c})",
                "winner": w,
                "winner_model": "draw" if w == "draw" else (p1m if w == p1c else p2m),
                "win_reason": wr,
                "total_moves": d["total_moves"],
                "final_counts": d["final_counts"],
                "duration_ms": d["duration_ms"],
                "cost_usd": round(_replay_cost_usd(d), 6),
            })

        agg: Dict[str, Any] = {}
        std_side = STANDARD_MOVES_PER_SIDE[gtype]
        for m in ROSTER:
            mvs = moves_by_model[m]
            api_mvs = [x for x in mvs if x.get("extra", {}).get("mode") not in ("forced_pass", "forced_single_move")]
            lats = sorted(float(x["latency_ms"]) for x in api_mvs if float(x["latency_ms"]) > 0)
            in_t = sum(int(x.get("input_tokens", 0)) for x in mvs)
            out_t = sum(int(x.get("output_tokens", 0)) for x in mvs)
            ret = sum(int(x.get("retries", 0)) for x in mvs)
            ill = sum(int(x.get("illegal_attempts", 0)) for x in mvs)
            fb = sum(1 for x in mvs if x.get("fallback_used"))
            cost = _cost_usd(m, in_t, out_t)
            n_api = len(api_mvs)
            mean_lat = sum(lats) / len(lats) if lats else 0.0
            med_lat = _percentile(lats, 0.50)
            p25 = _percentile(lats, 0.25)
            p75 = _percentile(lats, 0.75)
            p95 = _percentile(lats, 0.95)
            wld = wld_by_model[m]
            sr = (wld["wins"] + 0.5 * wld["draws"]) / wld["games"] if wld["games"] else 0.0
            cost_per_mv = cost / n_api if n_api else 0.0

            total_api_moves += n_api
            total_in += in_t
            total_out += out_t
            total_ret += ret
            total_fb += fb
            total_cost += cost

            agg[m] = {
                **wld,
                "score_rate": round(sr, 4),
                "total_moves": len(mvs),
                "api_moves": n_api,
                "mean_latency_ms": round(mean_lat, 2),
                "median_latency_ms": round(med_lat, 2),
                "p95_latency_ms": round(p95, 2),
                "iqr_latency_ms": round(p75 - p25, 2),
                "input_tokens": in_t,
                "output_tokens": out_t,
                "total_tokens": in_t + out_t,
                "retries": ret,
                "illegal_attempts": ill,
                "fallbacks": fb,
                "total_cost_usd": round(cost, 6),
                "total_cost_jpy": round(cost * FX_JPY_PER_USD, 1),
                "mean_cost_per_move_usd": round(cost_per_mv, 6),
                "normalized_game_time_s": round((mean_lat / 1000.0) * std_side, 2),
                "normalized_game_cost_usd": round(cost_per_mv * std_side, 6),
                "normalized_game_cost_jpy": round(cost_per_mv * std_side * FX_JPY_PER_USD, 2),
            }
        by_game_model[gtype] = agg

    return {
        "schema_version": "1.0.0",
        "scenario": "Option 1 — 6-model full round-robin (all hard, thinkingBudget=1024, maxOutputTokens=4096)",
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "fx_jpy_per_usd": FX_JPY_PER_USD,
        "budget_cap_usd": BUDGET_CAP_USD,
        "roster": ROSTER,
        "total_games": total_games,
        "total_api_moves": total_api_moves,
        "total_input_tokens": total_in,
        "total_output_tokens": total_out,
        "total_retries": total_ret,
        "total_fallbacks": total_fb,
        "total_estimated_cost_usd": round(total_cost, 6),
        "total_estimated_cost_jpy": round(total_cost * FX_JPY_PER_USD, 1),
        "pricing_per_1m_tokens_usd": PRICING_PER_1M,
        "config_and_prompts": {
            "decisions_api_hard": {
                "endpoint": "https://generativelanguage.googleapis.com/v1beta/decisions",
                "difficulty": "hard",
                "mode": "2ply_beam_score",
                "max_choice_options": MAX_CHOICE_OPTIONS,
                "beam_size": DEFAULT_HARD_BEAM,
                "opp_replies_per_candidate": DEFAULT_HARD_OPP_REPLIES,
                "max_leaf_questions_per_request": MAX_QUESTIONS_PER_REQUEST,
                "step1_choice_instructions_template": (
                    "You are a strong {game_label} player playing as {turn_str.upper()}. "
                    "Choose the single strongest legal move from the options."
                ),
                "step2_score_instructions_template": "How good is position [{key}] for {me_str}?",
                "step2_score_rubric": SCORE_RUBRIC,
                "output_tokens": 0,
            },
            "standard_gen_hard": {
                "endpoint": "https://generativelanguage.googleapis.com/v1beta/models/{model_id}:generateContent",
                "difficulty": "hard",
                "temperature": 0.0,
                "max_output_tokens": MAX_OUT_OVERRIDE,
                "thinking_config": THINKING_CONFIG_OVERRIDE,
                "response_mime_type": "application/json",
                "max_illegal_retries": 3,
                "instructions": (
                    "Play as strongly as possible. Calculate opponent replies, endgame parity, and tactical threats carefully."
                ),
                "response_format": '{"move": "<legal_move>", "confidence": 0.0_to_1.0}',
            },
            "chess_max_ply": CHESS_MAX_PLY,
        },
        "win_reasons": win_reasons_all,
        "matrices": matrices,
        "by_game_model": by_game_model,
        "games": matchup_rows,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output-dir", default="replays/hard_rr_opt1")
    parser.add_argument("--summary-path", default="docs/research/hard_rr_opt1_summary.json")
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument("--budget-cap", type=float, default=BUDGET_CAP_USD)
    parser.add_argument("--resume", action="store_true", default=True)
    args = parser.parse_args()

    out_dir = Path(args.output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    ckpt_path = out_dir / "_checkpoint.json"
    summary_path = Path(args.summary_path)
    summary_path.parent.mkdir(parents=True, exist_ok=True)

    jobs = build_rr_jobs()
    completed: set[str] = set()
    cum_cost = 0.0
    if args.resume and ckpt_path.exists():
        completed = set(json.loads(ckpt_path.read_text(encoding="utf-8")).get("completed_ids", []))
    for j in jobs:
        p = out_dir / f"{j.match_id}.json"
        if p.exists():
            completed.add(j.match_id)
            cum_cost += _replay_cost_usd(load_replay(p))

    pending = [j for j in jobs if j.match_id not in completed]
    print(
        f"Option 1 hard RR (thinkingBudget=1024, maxOut=4096): "
        f"total={len(jobs)} completed={len(completed)} pending={len(pending)} "
        f"workers={args.workers} budget_cap=${args.budget_cap:.2f} spend_so_far=${cum_cost:.2f}",
        flush=True,
    )

    lock = threading.Lock()
    brake_triggered = threading.Event()
    t0 = time.perf_counter()
    done_this_run = 0
    tot_ret = 0
    tot_fb = 0
    errors: List[str] = []

    def _run_one(job: MatchJob) -> Tuple[str, str, str, int, float, int, int, float]:
        if brake_triggered.is_set():
            return (job.match_id, "SKIPPED", "budget_brake", 0, 0.0, 0, 0, 0.0)
        p1 = _make_player(job.p1_model)
        p2 = _make_player(job.p2_model)
        try:
            replay = run_single_match(job, p1, p2, output_dir=out_dir)
        finally:
            if hasattr(p1, "close"):
                p1.close()
            if hasattr(p2, "close"):
                p2.close()
        m_ret = sum(m.retries for m in replay.moves)
        m_fb = sum(1 for m in replay.moves if m.fallback_used)
        g_cost = sum(_cost_usd(m.model_id, m.input_tokens, m.output_tokens) for m in replay.moves)
        return (
            replay.match_id,
            str(replay.winner),
            str(replay.win_reason),
            replay.total_moves,
            replay.duration_ms / 1000.0,
            m_ret,
            m_fb,
            g_cost,
        )

    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        futs = {pool.submit(_run_one, j): j for j in pending}
        for fut in as_completed(futs):
            j = futs[fut]
            try:
                mid, w, wr, nm, dur_s, m_ret, m_fb, g_cost = fut.result()
            except Exception as exc:
                with lock:
                    errors.append(f"{j.match_id}: {type(exc).__name__}: {exc}")
                    print(f"[ERR] {j.match_id}: {type(exc).__name__}: {exc}", flush=True)
                continue

            if w == "SKIPPED":
                continue

            with lock:
                completed.add(mid)
                done_this_run += 1
                tot_ret += m_ret
                tot_fb += m_fb
                cum_cost += g_cost
                elapsed = time.perf_counter() - t0
                rem = len(jobs) - len(completed)
                eta = (elapsed / done_this_run) * rem if done_this_run else 0.0
                ckpt_path.write_text(json.dumps({"completed_ids": sorted(completed), "cum_cost_usd": round(cum_cost, 4)}, indent=2), encoding="utf-8")
                print(
                    f"[{len(completed)}/{len(jobs)}] {mid} | w={w} ({wr}) moves={nm} "
                    f"dur={dur_s:.1f}s cost=${g_cost:.3f}(tot=${cum_cost:.2f}) | "
                    f"ret={m_ret}(tot={tot_ret}) fb={m_fb}(tot={tot_fb}) | "
                    f"elapsed={elapsed:.0f}s eta={eta:.0f}s",
                    flush=True,
                )
                if cum_cost >= args.budget_cap and not brake_triggered.is_set():
                    brake_triggered.set()
                    print(f"[BUDGET BRAKE] Cumulative spend ${cum_cost:.2f} >= cap ${args.budget_cap:.2f}! Skipping remaining unstarted games.", flush=True)

    if brake_triggered.is_set():
        print(f"STOPPED EARLY BY BUDGET BRAKE at {len(completed)}/{len(jobs)} games, ${cum_cost:.2f} USD.", flush=True)
        return 2

    if errors:
        print(f"FINISHED WITH {len(errors)} ERRORS:", flush=True)
        for e in errors:
            print("  ", e, flush=True)
        return 1

    summary = build_summary(out_dir, jobs)
    summary_path.write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(
        f"DONE: wrote {summary_path} | games={summary['total_games']} "
        f"api_moves={summary['total_api_moves']} ret={summary['total_retries']} fb={summary['total_fallbacks']} "
        f"cost=${summary['total_estimated_cost_usd']:.4f} (¥{summary['total_estimated_cost_jpy']:.0f})",
        flush=True,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
