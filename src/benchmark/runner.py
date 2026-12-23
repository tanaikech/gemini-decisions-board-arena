"""Battle-record-only benchmark runner with Black/White swap pairs & resume."""

from __future__ import annotations

import json
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from src.ai.decisions_player import DecisionsPlayer, MoveDecision
from src.ai.gen_player import GenPlayer
from src.engine.chess_game import ChessGame, DEFAULT_MAX_PLY
from src.engine.othello import OthelloGame
from src.engine.replay_schema import (
    MoveRecord,
    PlayerSpec,
    ReplayRecord,
    SCHEMA_VERSION,
    compute_match_summary,
    utc_now_iso,
)


def is_decisions_model(model_id: str) -> bool:
    return "decision" in model_id.lower()


def create_player(model_id: str, difficulty: str = "normal", seed: Optional[int] = None) -> DecisionsPlayer | GenPlayer:
    if is_decisions_model(model_id):
        return DecisionsPlayer(model_id=model_id, difficulty=difficulty, seed=seed)
    return GenPlayer(model_id=model_id, difficulty=difficulty, seed=seed)


def provider_name(model_id: str) -> str:
    return "decisions" if is_decisions_model(model_id) else "generate"


@dataclass
class MatchJob:
    match_id: str
    game_type: str
    p1_model: str
    p1_diff: str
    p2_model: str
    p2_diff: str
    is_warmup: bool = False
    max_ply: int = DEFAULT_MAX_PLY


def run_single_match(
    job: MatchJob,
    p1_player: Any,
    p2_player: Any,
    output_dir: str | Path = "replays",
    seed: Optional[int] = None,
) -> ReplayRecord:
    """Execute one complete Othello or Chess match and save replay JSON (+ PGN for Chess)."""
    t_match0 = time.perf_counter()

    if job.game_type == "othello":
        game: OthelloGame | ChessGame = OthelloGame.new_game()
        p1_color, p2_color = "black", "white"
    elif job.game_type == "chess":
        game = ChessGame.new_game(max_ply=job.max_ply)
        p1_color, p2_color = "white", "black"
    else:
        raise ValueError(f"Unsupported game_type: {job.game_type!r}")

    p1_spec = PlayerSpec(
        model_id=job.p1_model,
        difficulty=job.p1_diff,
        provider=provider_name(job.p1_model),
        color=p1_color,
    )
    p2_spec = PlayerSpec(
        model_id=job.p2_model,
        difficulty=job.p2_diff,
        provider=provider_name(job.p2_model),
        color=p2_color,
    )
    color_to_spec = {p1_color: p1_spec, p2_color: p2_spec}
    color_to_player = {p1_color: p1_player, p2_color: p2_player}

    initial_board = game.snapshot()
    moves: List[MoveRecord] = []

    while not game.is_over:
        cur_color = ("black" if game.turn == 1 else "white") if isinstance(game, OthelloGame) else game.turn
        spec = color_to_spec[cur_color]
        agent = color_to_player[cur_color]
        legal = game.legal_moves()
        legal_recorded = legal if legal else ["PASS"]

        decision: MoveDecision = agent.choose_move(game)
        applied_move = decision.move
        game.apply_move(applied_move)

        rec = MoveRecord(
            ply=len(moves) + 1,
            player=cur_color,
            model_id=spec.model_id,
            difficulty=spec.difficulty,
            move=applied_move,
            legal_moves=legal_recorded,
            probabilities=decision.probabilities,
            confidence=decision.confidence,
            latency_ms=decision.latency_ms,
            input_tokens=decision.input_tokens,
            output_tokens=decision.output_tokens,
            total_tokens=decision.total_tokens,
            retries=decision.retries,
            illegal_attempts=decision.illegal_attempts,
            fallback_used=decision.fallback_used,
            error=decision.error,
            board_after=game.snapshot(),
            extra=decision.extra,
        )
        moves.append(rec)

    duration_ms = round((time.perf_counter() - t_match0) * 1000.0, 2)
    pgn = None
    if isinstance(game, ChessGame):
        pgn = game.to_pgn(
            white_name=f"{p1_spec.model_id}({p1_spec.difficulty})",
            black_name=f"{p2_spec.model_id}({p2_spec.difficulty})",
        )

    replay = ReplayRecord(
        schema_version=SCHEMA_VERSION,
        match_id=job.match_id,
        game_type=job.game_type,
        timestamp=utc_now_iso(),
        is_warmup=job.is_warmup,
        player1=p1_spec,
        player2=p2_spec,
        winner=game.winner,
        win_reason=game.win_reason,
        final_counts=game.counts(),
        total_moves=len(moves),
        duration_ms=duration_ms,
        initial_board=initial_board,
        final_board=game.snapshot(),
        moves=moves,
        pgn=pgn,
        summary=compute_match_summary(moves),
    )
    out_path = Path(output_dir) / f"{job.match_id}.json"
    replay.save_json(out_path)
    return replay


def build_swap_pair_jobs(
    game_type: str,
    model_a: str,
    diff_a: str,
    model_b: str,
    diff_b: str,
    pairs: int = 1,
    warmup_pairs: int = 0,
    max_ply: int = DEFAULT_MAX_PLY,
    prefix: Optional[str] = None,
) -> List[MatchJob]:
    """Generate paired matches swapping first/second mover colors."""
    tag = prefix or f"{game_type}_{model_a}-{diff_a}_vs_{model_b}-{diff_b}"
    tag = tag.replace("/", "_").replace(":", "_")
    jobs: List[MatchJob] = []
    for i in range(warmup_pairs):
        jobs.append(MatchJob(
            match_id=f"{tag}_warmup_p{i+1}_ab",
            game_type=game_type,
            p1_model=model_a, p1_diff=diff_a,
            p2_model=model_b, p2_diff=diff_b,
            is_warmup=True, max_ply=max_ply,
        ))
        jobs.append(MatchJob(
            match_id=f"{tag}_warmup_p{i+1}_ba",
            game_type=game_type,
            p1_model=model_b, p1_diff=diff_b,
            p2_model=model_a, p2_diff=diff_a,
            is_warmup=True, max_ply=max_ply,
        ))
    for i in range(pairs):
        jobs.append(MatchJob(
            match_id=f"{tag}_p{i+1}_ab",
            game_type=game_type,
            p1_model=model_a, p1_diff=diff_a,
            p2_model=model_b, p2_diff=diff_b,
            is_warmup=False, max_ply=max_ply,
        ))
        jobs.append(MatchJob(
            match_id=f"{tag}_p{i+1}_ba",
            game_type=game_type,
            p1_model=model_b, p1_diff=diff_b,
            p2_model=model_a, p2_diff=diff_a,
            is_warmup=False, max_ply=max_ply,
        ))
    return jobs


def run_benchmark_jobs(
    jobs: List[MatchJob],
    output_dir: str | Path = "replays",
    checkpoint_path: Optional[str | Path] = None,
    resume: bool = False,
    progress_cb: Optional[Callable[[str], None]] = None,
) -> List[Dict[str, Any]]:
    """Run a list of MatchJobs with optional checkpointing and periodic progress reporting."""
    out_dir = Path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    ckpt = Path(checkpoint_path) if checkpoint_path else (out_dir / "_checkpoint.json")

    completed_ids: set[str] = set()
    results: List[Dict[str, Any]] = []
    if resume and ckpt.exists():
        data = json.loads(ckpt.read_text(encoding="utf-8"))
        completed_ids = set(data.get("completed_ids", []))
        results = list(data.get("results", []))

    t_start = time.perf_counter()
    total = len(jobs)
    done_this_run = 0
    w_a = w_b = draws = 0
    total_retries = 0
    total_fallbacks = 0
    all_latencies: List[float] = []

    def _emit(msg: str) -> None:
        if progress_cb:
            progress_cb(msg)
        else:
            print(msg, flush=True)

    for idx, job in enumerate(jobs, start=1):
        if job.match_id in completed_ids:
            _emit(f"[{idx}/{total}] SKIP (checkpoint) {job.match_id}")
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

        if replay.winner == "draw":
            draws += 1
        elif replay.winner == replay.player1.color:
            w_a += 1
        elif replay.winner == replay.player2.color:
            w_b += 1

        match_lats = [m.latency_ms for m in replay.moves if m.latency_ms > 0]
        all_latencies.extend(match_lats)
        m_retries = sum(m.retries for m in replay.moves)
        m_fallbacks = sum(1 for m in replay.moves if m.fallback_used)
        total_retries += m_retries
        total_fallbacks += m_fallbacks

        sl = sorted(all_latencies)
        med_lat = sl[len(sl) // 2] if sl else 0.0
        mean_lat = sum(sl) / len(sl) if sl else 0.0
        elapsed = time.perf_counter() - t_start
        remaining = total - len(completed_ids)
        eta = (elapsed / done_this_run) * remaining if done_this_run else 0.0

        row = {
            "match_id": replay.match_id,
            "game_type": replay.game_type,
            "is_warmup": replay.is_warmup,
            "p1": f"{replay.player1.model_id}:{replay.player1.difficulty}({replay.player1.color})",
            "p2": f"{replay.player2.model_id}:{replay.player2.difficulty}({replay.player2.color})",
            "winner": replay.winner,
            "win_reason": replay.win_reason,
            "total_moves": replay.total_moves,
            "duration_ms": replay.duration_ms,
            "retries": m_retries,
            "fallbacks": m_fallbacks,
            "replay_path": str(out_dir / f"{replay.match_id}.json"),
        }
        results.append(row)
        ckpt.parent.mkdir(parents=True, exist_ok=True)
        ckpt.write_text(
            json.dumps({"completed_ids": sorted(completed_ids), "results": results}, indent=2),
            encoding="utf-8",
        )

        _emit(
            f"[{len(completed_ids)}/{total}] {replay.match_id} | "
            f"winner={replay.winner} ({replay.win_reason}) moves={replay.total_moves} | "
            f"P1/P2/D={w_a}/{w_b}/{draws} | lat med={med_lat:.0f}ms mean={mean_lat:.0f}ms | "
            f"retries={total_retries} fallbacks={total_fallbacks} | "
            f"elapsed={elapsed:.1f}s eta={eta:.1f}s"
        )

    return results
