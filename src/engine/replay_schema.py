"""Shared JSON (+ PGN for Chess) replay schema helpers."""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

SCHEMA_VERSION = "1.0.0"


@dataclass
class PlayerSpec:
    model_id: str
    difficulty: str  # "easy" | "normal" | "hard" | "human"
    provider: str    # "decisions" | "generate" | "human"
    color: str       # "black" | "white"


@dataclass
class MoveRecord:
    ply: int
    player: str                      # "black" | "white"
    model_id: str
    difficulty: str
    move: str                        # Othello algebraic (e.g. "D3" / "PASS") or Chess UCI (e.g. "e2e4")
    legal_moves: List[str]
    probabilities: Dict[str, float]  # candidate move -> probability (sums ~1.0 when available)
    confidence: Optional[float]      # top probability or model-reported confidence in [0, 1]
    latency_ms: float
    input_tokens: int = 0
    output_tokens: int = 0
    total_tokens: int = 0
    retries: int = 0
    illegal_attempts: int = 0
    fallback_used: bool = False
    error: Optional[str] = None
    board_after: Dict[str, Any] = field(default_factory=dict)
    extra: Dict[str, Any] = field(default_factory=dict)


@dataclass
class ReplayRecord:
    schema_version: str
    match_id: str
    game_type: str                   # "othello" | "chess"
    timestamp: str                   # ISO-8601 UTC
    is_warmup: bool
    player1: PlayerSpec              # Black in Othello, White in Chess (first mover)
    player2: PlayerSpec              # White in Othello, Black in Chess (second mover)
    winner: Optional[str]            # "black" | "white" | "draw" | None
    win_reason: Optional[str]
    final_counts: Dict[str, int]
    total_moves: int
    duration_ms: float
    initial_board: Dict[str, Any]
    final_board: Dict[str, Any]
    moves: List[MoveRecord] = field(default_factory=list)
    pgn: Optional[str] = None
    summary: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)

    def save_json(self, path: str | Path) -> Path:
        p = Path(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        with p.open("w", encoding="utf-8") as f:
            json.dump(self.to_dict(), f, indent=2, ensure_ascii=False)
        if self.game_type == "chess" and self.pgn:
            pgn_path = p.with_suffix(".pgn")
            pgn_path.write_text(self.pgn, encoding="utf-8")
        return p


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def load_replay(path: str | Path) -> Dict[str, Any]:
    with Path(path).open("r", encoding="utf-8") as f:
        return json.load(f)


def compute_match_summary(moves: List[MoveRecord]) -> Dict[str, Any]:
    """Compute per-player latency, tokens, retry, and illegal-attempt aggregates."""
    by_player: Dict[str, Dict[str, Any]] = {}
    for color in ("black", "white"):
        pm = [m for m in moves if m.player == color]
        latencies = sorted(m.latency_ms for m in pm)
        n = len(latencies)
        if n == 0:
            by_player[color] = {
                "moves": 0,
                "mean_latency_ms": 0.0,
                "median_latency_ms": 0.0,
                "p95_latency_ms": 0.0,
                "total_tokens": 0,
                "input_tokens": 0,
                "output_tokens": 0,
                "retries": 0,
                "illegal_attempts": 0,
                "fallbacks": 0,
                "mean_confidence": None,
            }
            continue
        mid = n // 2
        median = latencies[mid] if n % 2 == 1 else (latencies[mid - 1] + latencies[mid]) / 2.0
        p95_idx = min(n - 1, max(0, int(round(0.95 * (n - 1)))))
        confs = [m.confidence for m in pm if m.confidence is not None]
        by_player[color] = {
            "moves": n,
            "mean_latency_ms": round(sum(latencies) / n, 2),
            "median_latency_ms": round(median, 2),
            "p95_latency_ms": round(latencies[p95_idx], 2),
            "total_tokens": sum(m.total_tokens for m in pm),
            "input_tokens": sum(m.input_tokens for m in pm),
            "output_tokens": sum(m.output_tokens for m in pm),
            "retries": sum(m.retries for m in pm),
            "illegal_attempts": sum(m.illegal_attempts for m in pm),
            "fallbacks": sum(1 for m in pm if m.fallback_used),
            "mean_confidence": round(sum(confs) / len(confs), 4) if confs else None,
        }
    return {"by_player": by_player}


def validate_replay_dict(data: Dict[str, Any]) -> List[str]:
    """Validate required fields on a replay dict; returns list of error strings (empty = valid)."""
    errors: List[str] = []
    required_top = [
        "schema_version", "match_id", "game_type", "timestamp",
        "player1", "player2", "winner", "win_reason",
        "final_counts", "total_moves", "initial_board", "final_board", "moves",
    ]
    for key in required_top:
        if key not in data:
            errors.append(f"Missing top-level field: {key}")
    if data.get("game_type") not in ("othello", "chess"):
        errors.append(f"Invalid game_type: {data.get('game_type')}")
    moves = data.get("moves", [])
    if not isinstance(moves, list):
        errors.append("moves must be a list")
    else:
        for i, m in enumerate(moves):
            for k in ("ply", "player", "move", "legal_moves", "probabilities", "confidence", "latency_ms", "board_after"):
                if k not in m:
                    errors.append(f"moves[{i}] missing field: {k}")
    return errors
