#!/usr/bin/env python3
"""CLI entrypoint for running Othello & Chess benchmarks (battle-record only)."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

# Allow running directly as `python scripts/run_benchmark.py`
ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from src.benchmark.runner import MatchJob, build_swap_pair_jobs, run_benchmark_jobs
from src.engine.chess_game import DEFAULT_MAX_PLY


def main() -> int:
    parser = argparse.ArgumentParser(description="Gemini Decisions API Board Game Benchmark Runner")
    parser.add_argument("--game", choices=["othello", "chess"], required=True)
    parser.add_argument("--model-a", required=True, help="Player A model ID (e.g. gemini-decision-2)")
    parser.add_argument("--diff-a", choices=["easy", "normal", "hard"], default="normal")
    parser.add_argument("--model-b", required=True, help="Player B model ID (e.g. gemini-decision-1)")
    parser.add_argument("--diff-b", choices=["easy", "normal", "hard"], default="normal")
    parser.add_argument("--pairs", type=int, default=1, help="Number of color-swapped pairs")
    parser.add_argument("--warmup-pairs", type=int, default=0, help="Number of warmup swap pairs")
    parser.add_argument("--single-match", action="store_true", help="Run exactly 1 match (A as first mover)")
    parser.add_argument("--match-id", default=None, help="Custom match ID (used with --single-match or prefix)")
    parser.add_argument("--max-ply", type=int, default=DEFAULT_MAX_PLY, help="Chess max-ply cap (default 160)")
    parser.add_argument("--output-dir", default="replays", help="Directory to save replay JSON (+ PGN)")
    parser.add_argument("--checkpoint", default=None, help="Path to checkpoint JSON")
    parser.add_argument("--resume", action="store_true", help="Resume from checkpoint JSON")
    args = parser.parse_args()

    if args.single_match:
        mid = args.match_id or f"{args.game}_{args.model_a}-{args.diff_a}_vs_{args.model_b}-{args.diff_b}_single"
        jobs = [
            MatchJob(
                match_id=mid,
                game_type=args.game,
                p1_model=args.model_a,
                p1_diff=args.diff_a,
                p2_model=args.model_b,
                p2_diff=args.diff_b,
                is_warmup=False,
                max_ply=args.max_ply,
            )
        ]
    else:
        jobs = build_swap_pair_jobs(
            game_type=args.game,
            model_a=args.model_a,
            diff_a=args.diff_a,
            model_b=args.model_b,
            diff_b=args.diff_b,
            pairs=args.pairs,
            warmup_pairs=args.warmup_pairs,
            max_ply=args.max_ply,
            prefix=args.match_id,
        )

    run_benchmark_jobs(
        jobs=jobs,
        output_dir=args.output_dir,
        checkpoint_path=args.checkpoint,
        resume=args.resume,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
