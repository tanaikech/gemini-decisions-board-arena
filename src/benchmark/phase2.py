"""Phase 2 28-game benchmark suite runner and metrics aggregator.

Writes:
- replays/<match_id>.json (+ .pgn for Chess)
- replays/_phase2_checkpoint.json
- docs/research/benchmark_summary.json
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from src.benchmark.runner import MatchJob, build_swap_pair_jobs, create_player, run_single_match
from src.engine.chess_game import ChessGame
from src.engine.othello import OthelloGame
from src.engine.replay_schema import load_replay

# Pricing verified 2026-12-19 per docs/research/metrics_design.md (USD per 1M tokens)
PRICING_PER_1M: Dict[str, Dict[str, Any]] = {
    "gemini-decision-2": {"input": 0.10, "output": 0.00, "note": "Gemini Decisions API paid tier"},
    "gemini-decision-1": {"input": 0.10, "output": 0.00, "note": "Gemini Decisions API paid tier"},
    "gemini-3.8-flash": {"input": 0.75, "output": 3.75, "note": "Intro pricing per metrics_design.md (std $1.50/$7.50)"},
    "gemini-4-hydrogen": {"input": 1.50, "output": 7.50, "note": "Standard paid tier per metrics_design.md"},
    "gemini-4-helium": {"input": 1.50, "output": 7.50, "note": "Estimated placeholder — verify official gemini-4-helium pricing before publication"},
    "gemini-4-neon": {"input": 3.00, "output": 15.00, "note": "Standard paid tier per metrics_design.md"},
}

STANDARD_TOTAL_MOVES = {"othello": 60, "chess": 80}
STANDARD_MOVES_PER_SIDE = {"othello": 30, "chess": 40}

MATCHUP_SPECS: List[Dict[str, Any]] = [
    # Othello (16 games, 2 swap pairs each)
    {"id": "oth_d2n_vs_d1n", "game": "othello", "a": ("gemini-decision-2", "normal"), "b": ("gemini-decision-1", "normal"), "pairs": 2, "max_ply": 120},
    {"id": "oth_d2h_vs_d2n", "game": "othello", "a": ("gemini-decision-2", "hard"), "b": ("gemini-decision-2", "normal"), "pairs": 2, "max_ply": 120},
    {"id": "oth_d2n_vs_f38n", "game": "othello", "a": ("gemini-decision-2", "normal"), "b": ("gemini-3.8-flash", "normal"), "pairs": 2, "max_ply": 120},
    {"id": "oth_d2n_vs_h4n", "game": "othello", "a": ("gemini-decision-2", "normal"), "b": ("gemini-4-hydrogen", "normal"), "pairs": 2, "max_ply": 120},
    {"id": "oth_d2n_vs_he4n", "game": "othello", "a": ("gemini-decision-2", "normal"), "b": ("gemini-4-helium", "normal"), "pairs": 2, "max_ply": 120},
    {"id": "oth_d2n_vs_ne4n", "game": "othello", "a": ("gemini-decision-2", "normal"), "b": ("gemini-4-neon", "normal"), "pairs": 2, "max_ply": 120},
    {"id": "oth_he4n_vs_h4n", "game": "othello", "a": ("gemini-4-helium", "normal"), "b": ("gemini-4-hydrogen", "normal"), "pairs": 2, "max_ply": 120},
    {"id": "oth_d2e_vs_d1h", "game": "othello", "a": ("gemini-decision-2", "easy"), "b": ("gemini-decision-1", "hard"), "pairs": 2, "max_ply": 120},
    # Chess (28 games, 2 swap pairs each, max_ply=120)
    {"id": "chs_d2n_vs_d1n", "game": "chess", "a": ("gemini-decision-2", "normal"), "b": ("gemini-decision-1", "normal"), "pairs": 2, "max_ply": 120},
    {"id": "chs_d2n_vs_f38n", "game": "chess", "a": ("gemini-decision-2", "normal"), "b": ("gemini-3.8-flash", "normal"), "pairs": 2, "max_ply": 120},
    {"id": "chs_d2n_vs_h4n", "game": "chess", "a": ("gemini-decision-2", "normal"), "b": ("gemini-4-hydrogen", "normal"), "pairs": 2, "max_ply": 120},
    {"id": "chs_d2n_vs_he4n", "game": "chess", "a": ("gemini-decision-2", "normal"), "b": ("gemini-4-helium", "normal"), "pairs": 2, "max_ply": 120},
    {"id": "chs_d2n_vs_ne4n", "game": "chess", "a": ("gemini-decision-2", "normal"), "b": ("gemini-4-neon", "normal"), "pairs": 2, "max_ply": 120},
    {"id": "chs_he4n_vs_h4n", "game": "chess", "a": ("gemini-4-helium", "normal"), "b": ("gemini-4-hydrogen", "normal"), "pairs": 2, "max_ply": 120},
    {"id": "chs_d2e_vs_d1h", "game": "chess", "a": ("gemini-decision-2", "easy"), "b": ("gemini-decision-1", "hard"), "pairs": 2, "max_ply": 120},
]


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


def _phase_of_move(game_type: str, ply: int) -> str:
    if game_type == "othello":
        if ply <= 16:
            return "opening"
        if ply <= 44:
            return "midgame"
        return "endgame"
    else:
        if ply <= 20:
            return "opening"
        if ply <= 60:
            return "midgame"
        return "endgame"


def _cost_usd(model_id: str, input_tokens: int, output_tokens: int) -> float:
    p = PRICING_PER_1M.get(model_id, {"input": 0.0, "output": 0.0})
    return (input_tokens / 1_000_000.0) * p["input"] + (output_tokens / 1_000_000.0) * p["output"]


def _label(model_id: str, diff: str) -> str:
    return f"{model_id}:{diff}"


def _stats_from_moves(moves: List[Dict[str, Any]], game_type: str, model_id: str) -> Dict[str, Any]:
    api_moves = [m for m in moves if m.get("extra", {}).get("mode") not in ("forced_pass", "forced_single_move")]
    lats = sorted(float(m["latency_ms"]) for m in api_moves if float(m["latency_ms"]) > 0)
    n_total = len(moves)
    n_api = len(api_moves)

    mean_lat = sum(lats) / len(lats) if lats else 0.0
    med_lat = _percentile(lats, 0.50)
    p25 = _percentile(lats, 0.25)
    p75 = _percentile(lats, 0.75)
    p95 = _percentile(lats, 0.95)
    iqr = p75 - p25

    in_tok = sum(int(m.get("input_tokens", 0)) for m in moves)
    out_tok = sum(int(m.get("output_tokens", 0)) for m in moves)
    tot_tok = sum(int(m.get("total_tokens", 0)) for m in moves)
    retries = sum(int(m.get("retries", 0)) for m in moves)
    illegal = sum(int(m.get("illegal_attempts", 0)) for m in moves)
    fallbacks = sum(1 for m in moves if m.get("fallback_used"))
    confs = [float(m["confidence"]) for m in api_moves if m.get("confidence") is not None]

    total_cost = _cost_usd(model_id, in_tok, out_tok)
    mean_cost_per_move = total_cost / n_api if n_api else 0.0
    std_per_side = STANDARD_MOVES_PER_SIDE[game_type]
    norm_game_time_s = (mean_lat / 1000.0) * std_per_side
    norm_game_cost_usd = mean_cost_per_move * std_per_side

    # Phase breakdown
    phases: Dict[str, Dict[str, Any]] = {}
    for ph in ("opening", "midgame", "endgame"):
        pm = [m for m in api_moves if _phase_of_move(game_type, int(m["ply"])) == ph]
        plats = sorted(float(m["latency_ms"]) for m in pm if float(m["latency_ms"]) > 0)
        pin = sum(int(m.get("input_tokens", 0)) for m in pm)
        pout = sum(int(m.get("output_tokens", 0)) for m in pm)
        phases[ph] = {
            "moves": len(pm),
            "mean_latency_ms": round(sum(plats) / len(plats), 2) if plats else 0.0,
            "median_latency_ms": round(_percentile(plats, 0.50), 2) if plats else 0.0,
            "p95_latency_ms": round(_percentile(plats, 0.95), 2) if plats else 0.0,
            "input_tokens": pin,
            "output_tokens": pout,
            "cost_usd": round(_cost_usd(model_id, pin, pout), 6),
            "retries": sum(int(m.get("retries", 0)) for m in pm),
            "illegal_attempts": sum(int(m.get("illegal_attempts", 0)) for m in pm),
            "fallbacks": sum(1 for m in pm if m.get("fallback_used")),
        }

    return {
        "total_moves": n_total,
        "api_moves": n_api,
        "mean_latency_ms": round(mean_lat, 2),
        "median_latency_ms": round(med_lat, 2),
        "p95_latency_ms": round(p95, 2),
        "p25_latency_ms": round(p25, 2),
        "p75_latency_ms": round(p75, 2),
        "iqr_latency_ms": round(iqr, 2),
        "min_latency_ms": round(lats[0], 2) if lats else 0.0,
        "max_latency_ms": round(lats[-1], 2) if lats else 0.0,
        "input_tokens": in_tok,
        "output_tokens": out_tok,
        "total_tokens": tot_tok,
        "mean_input_tokens_per_move": round(in_tok / n_api, 1) if n_api else 0.0,
        "mean_output_tokens_per_move": round(out_tok / n_api, 1) if n_api else 0.0,
        "total_cost_usd": round(total_cost, 6),
        "mean_cost_per_move_usd": round(mean_cost_per_move, 6),
        "normalized_moves_per_side": std_per_side,
        "normalized_game_time_s": round(norm_game_time_s, 2),
        "normalized_game_cost_usd": round(norm_game_cost_usd, 6),
        "retries": retries,
        "illegal_attempts": illegal,
        "illegal_attempt_rate_pct": round((illegal / max(1, n_api + illegal)) * 100.0, 2),
        "fallbacks": fallbacks,
        "fallback_rate_pct": round((fallbacks / max(1, n_total)) * 100.0, 2),
        "mean_confidence": round(sum(confs) / len(confs), 4) if confs else None,
        "phases": phases,
    }


def build_all_jobs() -> Tuple[List[MatchJob], Dict[str, str]]:
    all_jobs: List[MatchJob] = []
    job_to_matchup: Dict[str, str] = {}
    for spec in MATCHUP_SPECS:
        a_m, a_d = spec["a"]
        b_m, b_d = spec["b"]
        jobs = build_swap_pair_jobs(
            game_type=spec["game"],
            model_a=a_m,
            diff_a=a_d,
            model_b=b_m,
            diff_b=b_d,
            pairs=spec["pairs"],
            warmup_pairs=0,
            max_ply=spec["max_ply"],
            prefix=spec["id"],
        )
        for j in jobs:
            all_jobs.append(j)
            job_to_matchup[j.match_id] = spec["id"]
    return all_jobs, job_to_matchup


def run_warmup() -> List[Dict[str, Any]]:
    models = [
        ("gemini-decision-2", "normal"),
        ("gemini-decision-1", "normal"),
        ("gemini-3.8-flash", "normal"),
        ("gemini-4-hydrogen", "normal"),
    ]
    g = OthelloGame.new_game()
    results = []
    for mid, diff in models:
        p = create_player(mid, diff)
        try:
            d = p.choose_move(g)
        finally:
            if hasattr(p, "close"):
                p.close()
        results.append({
            "model_id": mid,
            "difficulty": diff,
            "move": d.move,
            "latency_ms": d.latency_ms,
            "input_tokens": d.input_tokens,
            "output_tokens": d.output_tokens,
            "fallback_used": d.fallback_used,
            "error": d.error,
        })
        print(f"[WARMUP] {mid} ({diff}): move={d.move} lat={d.latency_ms:.0f}ms fb={d.fallback_used}", flush=True)
    return results


def build_summary(output_dir: Path, warmup: List[Dict[str, Any]]) -> Dict[str, Any]:
    all_jobs, _ = build_all_jobs()
    matchups_out: List[Dict[str, Any]] = []
    total_games = 0
    total_cost_usd = 0.0
    total_input_tokens = 0
    total_output_tokens = 0
    total_requests = 0

    for spec in MATCHUP_SPECS:
        mid_prefix = spec["id"]
        gtype = spec["game"]
        a_m, a_d = spec["a"]
        b_m, b_d = spec["b"]
        a_lbl = _label(a_m, a_d)
        b_lbl = _label(b_m, b_d)

        replays = []
        for j in all_jobs:
            if j.match_id.startswith(mid_prefix + "_"):
                p = output_dir / f"{j.match_id}.json"
                if p.exists():
                    replays.append(load_replay(p))

        a_w = a_l = draws = 0
        win_reasons: Dict[str, int] = {}
        disc_margins_a: List[int] = []
        moves_a: List[Dict[str, Any]] = []
        moves_b: List[Dict[str, Any]] = []
        game_rows: List[Dict[str, Any]] = []

        for r in replays:
            total_games += 1
            p1_lbl = _label(r["player1"]["model_id"], r["player1"]["difficulty"])
            p1_col = r["player1"]["color"]
            p2_col = r["player2"]["color"]
            # Careful: self-play (d2:hard vs d2:normal) distinguishes by difficulty in label!
            a_col = p1_col if p1_lbl == a_lbl else p2_col
            b_col = p2_col if p1_col == a_col else p1_col

            w = r["winner"]
            wr = r["win_reason"] or "unknown"
            win_reasons[wr] = win_reasons.get(wr, 0) + 1
            if w == "draw":
                draws += 1
            elif w == a_col:
                a_w += 1
            elif w == b_col:
                a_l += 1

            if gtype == "othello":
                fc = r["final_counts"]
                disc_margins_a.append(fc[a_col] - fc[b_col])

            for m in r["moves"]:
                mlbl = _label(m["model_id"], m["difficulty"])
                if mlbl == a_lbl:
                    moves_a.append(m)
                elif mlbl == b_lbl:
                    moves_b.append(m)

            game_rows.append({
                "match_id": r["match_id"],
                "a_color": a_col,
                "winner": w,
                "a_result": "draw" if w == "draw" else ("win" if w == a_col else "loss"),
                "win_reason": wr,
                "total_moves": r["total_moves"],
                "final_counts": r["final_counts"],
                "duration_ms": r["duration_ms"],
                "replay_file": f"replays/{r['match_id']}.json",
                "pgn_file": f"replays/{r['match_id']}.pgn" if gtype == "chess" else None,
            })

        n_games = len(replays)
        score_a = (a_w + 0.5 * draws) / n_games if n_games else 0.0
        score_b = (a_l + 0.5 * draws) / n_games if n_games else 0.0

        sa = _stats_from_moves(moves_a, gtype, a_m)
        sb = _stats_from_moves(moves_b, gtype, b_m)

        # Efficiency ratios
        sa["score_rate"] = round(score_a, 4)
        sa["score_per_second"] = round(score_a / (sa["mean_latency_ms"] / 1000.0), 4) if sa["mean_latency_ms"] > 0 else 0.0
        sa["score_per_dollar"] = round(score_a / sa["normalized_game_cost_usd"], 2) if sa["normalized_game_cost_usd"] > 0 else 0.0

        sb["score_rate"] = round(score_b, 4)
        sb["score_per_second"] = round(score_b / (sb["mean_latency_ms"] / 1000.0), 4) if sb["mean_latency_ms"] > 0 else 0.0
        sb["score_per_dollar"] = round(score_b / sb["normalized_game_cost_usd"], 2) if sb["normalized_game_cost_usd"] > 0 else 0.0

        total_cost_usd += sa["total_cost_usd"] + sb["total_cost_usd"]
        total_input_tokens += sa["input_tokens"] + sb["input_tokens"]
        total_output_tokens += sa["output_tokens"] + sb["output_tokens"]
        total_requests += sa["api_moves"] + sb["api_moves"]

        matchups_out.append({
            "matchup_id": mid_prefix,
            "game_type": gtype,
            "games_completed": n_games,
            "player_a": a_lbl,
            "player_b": b_lbl,
            "a_wins": a_w,
            "b_wins": a_l,
            "draws": draws,
            "a_score_rate": round(score_a, 4),
            "b_score_rate": round(score_b, 4),
            "avg_moves": round(sum(r["total_moves"] for r in replays) / n_games, 1) if n_games else 0.0,
            "avg_disc_margin_a": round(sum(disc_margins_a) / len(disc_margins_a), 2) if disc_margins_a else None,
            "win_reasons": win_reasons,
            "stats_a": sa,
            "stats_b": sb,
            "games": game_rows,
        })

    # Overall aggregate per (game_type, model_label)
    by_game_model: Dict[str, Dict[str, Any]] = {}
    for gtype in ("othello", "chess"):
        model_moves: Dict[str, Tuple[str, List[Dict[str, Any]]]] = {}
        model_wld: Dict[str, Dict[str, int]] = {}
        for m in matchups_out:
            if m["game_type"] != gtype:
                continue
            for side, lbl_key, w_key, l_key in (
                ("a", "player_a", "a_wins", "b_wins"),
                ("b", "player_b", "b_wins", "a_wins"),
            ):
                lbl = m[lbl_key]
                mid = lbl.split(":")[0]
                if lbl not in model_wld:
                    model_wld[lbl] = {"wins": 0, "losses": 0, "draws": 0, "games": 0}
                model_wld[lbl]["wins"] += m[w_key]
                model_wld[lbl]["losses"] += m[l_key]
                model_wld[lbl]["draws"] += m["draws"]
                model_wld[lbl]["games"] += m["games_completed"]

            for g in m["games"]:
                r = load_replay(Path(g["replay_file"]))
                for mv in r["moves"]:
                    lbl = _label(mv["model_id"], mv["difficulty"])
                    if lbl not in model_moves:
                        model_moves[lbl] = (mv["model_id"], [])
                    model_moves[lbl][1].append(mv)

        agg: Dict[str, Any] = {}
        for lbl, (mid, mvs) in sorted(model_moves.items()):
            st = _stats_from_moves(mvs, gtype, mid)
            wld = model_wld.get(lbl, {"wins": 0, "losses": 0, "draws": 0, "games": 0})
            sr = (wld["wins"] + 0.5 * wld["draws"]) / wld["games"] if wld["games"] else 0.0
            st.update({
                "wins": wld["wins"],
                "losses": wld["losses"],
                "draws": wld["draws"],
                "games": wld["games"],
                "score_rate": round(sr, 4),
                "score_per_second": round(sr / (st["mean_latency_ms"] / 1000.0), 4) if st["mean_latency_ms"] > 0 else 0.0,
                "score_per_dollar": round(sr / st["normalized_game_cost_usd"], 2) if st["normalized_game_cost_usd"] > 0 else 0.0,
            })
            agg[lbl] = st
        by_game_model[gtype] = agg

    return {
        "schema_version": "1.0.0",
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "total_games": total_games,
        "total_api_requests": total_requests,
        "total_input_tokens": total_input_tokens,
        "total_output_tokens": total_output_tokens,
        "total_estimated_cost_usd": round(total_cost_usd, 6),
        "standard_horizons": STANDARD_TOTAL_MOVES,
        "pricing_per_1m_tokens_usd": PRICING_PER_1M,
        "pricing_note": "Verified 2026-12-19 per docs/research/metrics_design.md; gemini-3.8-flash uses intro $0.75/$3.75 (std $1.50/$7.50). Warmup excluded from all stats.",
        "warmup": warmup,
        "matchups": matchups_out,
        "by_game_model": by_game_model,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output-dir", default="replays")
    parser.add_argument("--summary-path", default="docs/research/benchmark_summary.json")
    parser.add_argument("--resume", action="store_true")
    parser.add_argument("--skip-warmup", action="store_true")
    args = parser.parse_args()

    out_dir = Path(args.output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    ckpt = out_dir / "_phase2_checkpoint.json"
    summary_path = Path(args.summary_path)
    summary_path.parent.mkdir(parents=True, exist_ok=True)

    completed_ids: set[str] = set()
    warmup: List[Dict[str, Any]] = []
    if args.resume and ckpt.exists():
        data = json.loads(ckpt.read_text(encoding="utf-8"))
        completed_ids = set(data.get("completed_ids", []))
        warmup = list(data.get("warmup", []))

    if not warmup and not args.skip_warmup:
        warmup = run_warmup()
        ckpt.write_text(json.dumps({"completed_ids": sorted(completed_ids), "warmup": warmup}, indent=2), encoding="utf-8")

    all_jobs, job_to_matchup = build_all_jobs()
    total = len(all_jobs)
    t0 = time.perf_counter()
    done_this_run = 0
    total_retries = 0
    total_fallbacks = 0
    all_lats: List[float] = []

    for idx, job in enumerate(all_jobs, start=1):
        if job.match_id in completed_ids and (out_dir / f"{job.match_id}.json").exists():
            print(f"[{idx}/{total}] SKIP {job.match_id}", flush=True)
            continue

        p1 = create_player(job.p1_model, job.p1_diff)
        p2 = create_player(job.p2_model, job.p2_diff)
        try:
            replay = run_single_match(job, p1, p2, output_dir=out_dir)
        finally:
            if hasattr(p1, "close"):
                p1.close()
            if hasattr(p2, "close"):
                p2.close()

        done_this_run += 1
        completed_ids.add(job.match_id)

        lats = [m.latency_ms for m in replay.moves if m.latency_ms > 0]
        all_lats.extend(lats)
        m_ret = sum(m.retries for m in replay.moves)
        m_fb = sum(1 for m in replay.moves if m.fallback_used)
        total_retries += m_ret
        total_fallbacks += m_fb

        sl = sorted(all_lats)
        med = sl[len(sl) // 2] if sl else 0.0
        mean = sum(sl) / len(sl) if sl else 0.0
        elapsed = time.perf_counter() - t0
        rem = total - len(completed_ids)
        eta = (elapsed / done_this_run) * rem if done_this_run else 0.0

        ckpt.write_text(json.dumps({"completed_ids": sorted(completed_ids), "warmup": warmup}, indent=2), encoding="utf-8")
        print(
            f"[{len(completed_ids)}/{total}] {replay.match_id} | "
            f"winner={replay.winner} ({replay.win_reason}) moves={replay.total_moves} | "
            f"match_dur={replay.duration_ms/1000:.1f}s | lat med={med:.0f}ms mean={mean:.0f}ms | "
            f"retries={m_ret}(tot={total_retries}) fb={m_fb}(tot={total_fallbacks}) | "
            f"elapsed={elapsed:.1f}s eta={eta:.1f}s",
            flush=True,
        )

    summary = build_summary(out_dir, warmup)
    summary_path.write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(f"DONE: wrote {summary_path} ({summary['total_games']} games, ${summary['total_estimated_cost_usd']:.4f} est.)", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
