"""FastAPI backend for Gemini Decisions API Othello & Chess Arena.

Serves:
- EN/JA web UI (live play + replay mode)
- Available models & export format from docs/research/env_probe.json
- Saved replay browsing & video/GIF export trigger
- Live game session endpoints (wired to src.engine & src.ai)
"""

from __future__ import annotations

import json
import os
import re
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from src.export.video_export import DEFAULT_PROBE_PATH, detect_export_format, export_replay_video

ROOT_DIR = Path(__file__).resolve().parents[2]
STATIC_DIR = Path(__file__).resolve().parent / "static"
REPLAYS_DIR = ROOT_DIR / "replays"
EXPORTS_DIR = ROOT_DIR / "replays" / "exports"
PROBE_PATH = ROOT_DIR / DEFAULT_PROBE_PATH

SAFE_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")
DIFFICULTIES = ["easy", "normal", "hard"]


class CreateGameRequest(BaseModel):
    game_type: str = Field(..., pattern="^(othello|chess)$")
    p1_model: str = Field(default="human")
    p1_difficulty: str = Field(default="normal", pattern="^(easy|normal|hard|human)$")
    p2_model: str = Field(default="gemini-decision-2")
    p2_difficulty: str = Field(default="normal", pattern="^(easy|normal|hard|human)$")


class HumanMoveRequest(BaseModel):
    move: str


class ExportRequest(BaseModel):
    format: str = Field(default="auto", pattern="^(auto|mp4|gif)$")
    fps: float = Field(default=2.0, ge=0.25, le=12.0)
    hold_final: int = Field(default=4, ge=1, le=20)


def _read_probe(probe_path: Path = PROBE_PATH) -> Dict[str, Any]:
    if not probe_path.is_file():
        return {}
    try:
        return json.loads(probe_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}


PRESET_DECISION_MODELS = (
    "gemini-decision-2",
    "gemini-decision-1",
)

PRESET_GENERATION_MODELS = (
    "gemini-3.8-flash",
    "gemini-4-hydrogen",
    "gemini-4-helium",
    "gemini-4-neon",
)


def _discover_models(probe: Dict[str, Any]) -> Dict[str, Any]:
    """Return the curated active preset models plus manual custom model support."""
    del probe  # Presets are intentionally curated to active benchmark models only.
    decisions = list(PRESET_DECISION_MODELS)
    generation = list(PRESET_GENERATION_MODELS)
    return {
        "human": ["human"],
        "decisions": decisions,
        "generation": generation,
        "all": ["human", *decisions, *generation],
        "allow_custom": True,
    }


def _safe_filename(name: str, allowed_suffixes: tuple[str, ...]) -> str:
    if not SAFE_NAME_RE.match(name) or ".." in name:
        raise HTTPException(status_code=400, detail="Invalid filename")
    if not any(name.endswith(suf) for suf in allowed_suffixes):
        raise HTTPException(status_code=400, detail=f"Unsupported file type; expected {allowed_suffixes}")
    return name


def _summarize_replay(path: Path) -> Dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return {"filename": path.name, "error": f"Failed to parse: {type(exc).__name__}"}

    meta = data.get("metadata") if isinstance(data.get("metadata"), dict) else data
    moves = data.get("moves") or data.get("history") or []
    p1 = meta.get("p1") or meta.get("player1") or {}
    p2 = meta.get("p2") or meta.get("player2") or {}
    return {
        "filename": path.name,
        "game_type": meta.get("game_type") or meta.get("game") or data.get("game_type") or "othello",
        "timestamp": meta.get("timestamp") or data.get("timestamp"),
        "p1_model": (p1.get("model_id") or p1.get("model")) if isinstance(p1, dict) else str(p1),
        "p1_difficulty": p1.get("difficulty") if isinstance(p1, dict) else "",
        "p2_model": (p2.get("model_id") or p2.get("model")) if isinstance(p2, dict) else str(p2),
        "p2_difficulty": p2.get("difficulty") if isinstance(p2, dict) else "",
        "winner": meta.get("winner") or data.get("winner"),
        "win_reason": meta.get("win_reason") or meta.get("reason") or data.get("win_reason"),
        "move_count": len(moves) if isinstance(moves, list) else 0,
        "size_bytes": path.stat().st_size,
    }


def _try_build_game(game_type: str):
    """Instantiate engine game object from src.engine when available."""
    if game_type == "othello":
        try:
            from src.engine import othello as othello_mod  # type: ignore

            for cls_name in ("OthelloGame", "Othello", "OthelloBoard"):
                cls = getattr(othello_mod, cls_name, None)
                if cls is not None:
                    return cls()
        except ImportError:
            pass
    elif game_type == "chess":
        try:
            from src.engine import chess_game as chess_mod  # type: ignore

            for cls_name in ("ChessGame", "Chess", "ChessBoard"):
                cls = getattr(chess_mod, cls_name, None)
                if cls is not None:
                    return cls()
        except ImportError:
            pass
    return None


def _try_build_ai(model_id: str, difficulty: str):
    """Instantiate AI player from src.ai when available."""
    if model_id.lower() == "human":
        return None
    if "decision" in model_id.lower():
        try:
            from src.ai import decisions_player as dp_mod  # type: ignore

            for cls_name in ("DecisionsPlayer", "GeminiDecisionsPlayer"):
                cls = getattr(dp_mod, cls_name, None)
                if cls is not None:
                    return cls(model_id=model_id, difficulty=difficulty)
        except (ImportError, TypeError):
            return None
    else:
        try:
            from src.ai import gen_player as gp_mod  # type: ignore

            for cls_name in ("GenPlayer", "GeminiGenPlayer", "GenerationPlayer"):
                cls = getattr(gp_mod, cls_name, None)
                if cls is not None:
                    return cls(model_id=model_id, difficulty=difficulty)
        except (ImportError, TypeError):
            return None
    return None


def _game_snapshot(session: Dict[str, Any]) -> Dict[str, Any]:
    game = session["game"]
    game_type = session["game_type"]

    # Flexible adapters; will be tightened once engine-dev posts exact schema
    legal_moves = []
    if hasattr(game, "legal_moves"):
        lm = game.legal_moves() if callable(game.legal_moves) else game.legal_moves
        legal_moves = [str(m) for m in lm] if lm else []
    elif hasattr(game, "get_legal_moves"):
        legal_moves = [str(m) for m in game.get_legal_moves()]

    board_snap: Any = None
    if hasattr(game, "snapshot"):
        snap = game.snapshot()
        board_snap = snap
    elif hasattr(game, "to_matrix"):
        board_snap = game.to_matrix()
    elif hasattr(game, "fen"):
        board_snap = {"fen": game.fen() if callable(game.fen) else game.fen}
    elif hasattr(game, "board"):
        board_snap = getattr(game, "board")

    counts = {}
    if hasattr(game, "counts"):
        counts = game.counts() if callable(game.counts) else game.counts
    elif hasattr(game, "disc_counts"):
        counts = game.disc_counts() if callable(game.disc_counts) else game.disc_counts

    current_turn = ""
    if hasattr(game, "current_player"):
        cp = game.current_player
        current_turn = str(cp() if callable(cp) else cp)
    elif hasattr(game, "turn"):
        t = game.turn
        current_turn = str(t() if callable(t) else t)

    is_over = False
    if hasattr(game, "is_game_over"):
        is_over = bool(game.is_game_over() if callable(game.is_game_over) else game.is_game_over)
    elif hasattr(game, "game_over"):
        is_over = bool(game.game_over)

    winner = getattr(game, "winner", None)
    if callable(winner):
        winner = winner()
    win_reason = getattr(game, "win_reason", None)
    if callable(win_reason):
        win_reason = win_reason()

    p1 = session["p1"]
    p2 = session["p2"]
    active_player = p1 if (len(session["moves"]) % 2 == 0) else p2

    return {
        "game_id": session["game_id"],
        "game_type": game_type,
        "p1": p1,
        "p2": p2,
        "active_player": active_player,
        "current_turn": current_turn,
        "board": board_snap,
        "legal_moves": legal_moves,
        "counts": counts,
        "is_game_over": is_over,
        "winner": winner,
        "win_reason": win_reason,
        "moves": session["moves"],
    }


def create_app(
    replays_dir: Optional[Path] = None,
    exports_dir: Optional[Path] = None,
    probe_path: Optional[Path] = None,
) -> FastAPI:
    app = FastAPI(title="Gemini Decisions Arena", version="0.1.0")
    active_replays_dir = replays_dir or REPLAYS_DIR
    active_exports_dir = exports_dir or EXPORTS_DIR
    active_probe_path = probe_path or PROBE_PATH
    app.state.sessions: Dict[str, Dict[str, Any]] = {}
    app.state.replays_dir = active_replays_dir
    app.state.exports_dir = active_exports_dir
    app.state.probe_path = active_probe_path

    if STATIC_DIR.is_dir():
        app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

    @app.get("/", response_class=HTMLResponse)
    async def index() -> Any:
        index_file = STATIC_DIR / "index.html"
        if index_file.is_file():
            return FileResponse(index_file)
        return HTMLResponse("<h1>Gemini Decisions Arena</h1><p>Static UI not found.</p>")

    @app.get("/api/config")
    async def get_config() -> Dict[str, Any]:
        probe = _read_probe(app.state.probe_path)
        models = _discover_models(probe)
        export_info = detect_export_format("auto", probe_path=app.state.probe_path)
        api_key_set = bool(os.environ.get("GEMINI_API_KEY"))
        if not api_key_set and isinstance(probe.get("gemini_api_key_set"), bool):
            api_key_set = probe["gemini_api_key_set"]
        return {
            "games": ["othello", "chess"],
            "difficulties": DIFFICULTIES,
            "models": models,
            "export": export_info,
            "api_key_configured": api_key_set,
        }

    @app.get("/api/replays")
    async def list_replays() -> Dict[str, Any]:
        rdir: Path = app.state.replays_dir
        if not rdir.is_dir():
            return {"replays": []}
        items = [
            _summarize_replay(p)
            for p in sorted(rdir.glob("*.json"), key=lambda x: x.stat().st_mtime, reverse=True)
            if not p.name.startswith("_")
        ]
        return {"replays": items}

    @app.get("/api/replays/{filename}")
    async def get_replay(filename: str) -> Any:
        safe = _safe_filename(filename, (".json",))
        path = app.state.replays_dir / safe
        if not path.is_file():
            raise HTTPException(status_code=404, detail="Replay not found")
        try:
            return JSONResponse(json.loads(path.read_text(encoding="utf-8")))
        except (OSError, json.JSONDecodeError) as exc:
            raise HTTPException(status_code=500, detail=f"Invalid replay JSON: {type(exc).__name__}")

    @app.post("/api/replays/{filename}/export")
    async def export_replay(filename: str, req: ExportRequest) -> Dict[str, Any]:
        safe = _safe_filename(filename, (".json",))
        path = app.state.replays_dir / safe
        if not path.is_file():
            raise HTTPException(status_code=404, detail="Replay not found")
        stem = Path(safe).stem
        out_base = app.state.exports_dir / stem
        result = export_replay_video(
            replay_path=path,
            output_path=out_base,
            fmt=req.format,
            fps=req.fps,
            hold_final=req.hold_final,
            probe_path=app.state.probe_path,
        )
        out_name = Path(result["output_path"]).name
        result["download_url"] = f"/api/exports/{out_name}"
        return result

    @app.get("/api/exports/{filename}")
    async def download_export(filename: str) -> Any:
        safe = _safe_filename(filename, (".mp4", ".gif", ".webm"))
        path = app.state.exports_dir / safe
        if not path.is_file():
            raise HTTPException(status_code=404, detail="Export not found")
        media_type = "video/mp4" if safe.endswith(".mp4") else ("video/webm" if safe.endswith(".webm") else "image/gif")
        return FileResponse(path, media_type=media_type, filename=safe)

    @app.post("/api/games")
    async def create_game(req: CreateGameRequest) -> Dict[str, Any]:
        game = _try_build_game(req.game_type)
        if game is None:
            raise HTTPException(
                status_code=503,
                detail=f"Engine for '{req.game_type}' is not yet available.",
            )
        game_id = uuid.uuid4().hex[:10]
        p1_role = "Black" if req.game_type == "othello" else "White"
        p2_role = "White" if req.game_type == "othello" else "Black"
        p1_model = req.p1_model.strip()
        p2_model = req.p2_model.strip()
        if not p1_model or not p2_model:
            raise HTTPException(status_code=400, detail="Model ID must not be empty")
        p1_diff = "human" if p1_model.lower() == "human" else req.p1_difficulty
        p2_diff = "human" if p2_model.lower() == "human" else req.p2_difficulty
        session = {
            "game_id": game_id,
            "game_type": req.game_type,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "game": game,
            "p1": {"model_id": p1_model, "difficulty": p1_diff, "role": p1_role},
            "p2": {"model_id": p2_model, "difficulty": p2_diff, "role": p2_role},
            "ai": {
                "p1": _try_build_ai(p1_model, p1_diff),
                "p2": _try_build_ai(p2_model, p2_diff),
            },
            "moves": [],
        }
        app.state.sessions[game_id] = session
        return _game_snapshot(session)

    @app.get("/api/games/{game_id}")
    async def get_game(game_id: str) -> Dict[str, Any]:
        session = app.state.sessions.get(game_id)
        if not session:
            raise HTTPException(status_code=404, detail="Game session not found")
        return _game_snapshot(session)

    @app.post("/api/games/{game_id}/move")
    async def make_human_move(game_id: str, req: HumanMoveRequest) -> Dict[str, Any]:
        session = app.state.sessions.get(game_id)
        if not session:
            raise HTTPException(status_code=404, detail="Game session not found")
        game = session["game"]
        t0 = time.perf_counter()
        try:
            if hasattr(game, "apply_move"):
                game.apply_move(req.move)
            elif hasattr(game, "make_move"):
                game.make_move(req.move)
            elif hasattr(game, "push"):
                game.push(req.move)
            else:
                raise HTTPException(status_code=501, detail="Game engine does not expose a move method")
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

        latency_ms = (time.perf_counter() - t0) * 1000.0
        snap = _game_snapshot(session)
        session["moves"].append(
            {
                "move_number": len(session["moves"]) + 1,
                "player": "human",
                "move": req.move,
                "board_after": snap["board"],
                "probabilities": {req.move: 1.0},
                "confidence": 1.0,
                "latency_ms": round(latency_ms, 2),
                "tokens": 0,
                "retries": 0,
            }
        )
        return _game_snapshot(session)

    @app.post("/api/games/{game_id}/ai-step")
    async def make_ai_move(game_id: str) -> Dict[str, Any]:
        session = app.state.sessions.get(game_id)
        if not session:
            raise HTTPException(status_code=404, detail="Game session not found")
        turn_key = "p1" if len(session["moves"]) % 2 == 0 else "p2"
        ai_player = session["ai"].get(turn_key)
        p_info = session[turn_key]
        if p_info["model_id"].lower() == "human":
            raise HTTPException(status_code=400, detail="Current turn belongs to a Human player")
        if ai_player is None:
            raise HTTPException(
                status_code=503,
                detail=f"AI adapter for '{p_info['model_id']}' is not yet available.",
            )

        game = session["game"]
        t0 = time.perf_counter()
        if hasattr(ai_player, "choose_move"):
            decision = ai_player.choose_move(game)
        elif hasattr(ai_player, "select_move"):
            decision = ai_player.select_move(game)
        else:
            raise HTTPException(status_code=501, detail="AI player missing choose_move/select_move")
        latency_ms = (time.perf_counter() - t0) * 1000.0

        if isinstance(decision, dict):
            mv = str(decision.get("move") or "")
            probs = decision.get("probabilities") or {}
            conf = decision.get("confidence")
            input_tokens = decision.get("input_tokens")
            output_tokens = decision.get("output_tokens")
            total_tokens = decision.get("total_tokens")
            if total_tokens is None:
                total_tokens = decision.get("tokens")
            retries = decision.get("retries", decision.get("retry_count", 0))
            lat = decision.get("latency_ms", latency_ms)
        else:
            mv = str(getattr(decision, "move", decision))
            probs = getattr(decision, "probabilities", {}) or {}
            conf = getattr(decision, "confidence", None)
            input_tokens = getattr(decision, "input_tokens", None)
            output_tokens = getattr(decision, "output_tokens", None)
            total_tokens = getattr(decision, "total_tokens", None)
            if total_tokens is None:
                total_tokens = getattr(decision, "tokens", None)
            retries = getattr(decision, "retries", getattr(decision, "retry_count", 0))
            lat = getattr(decision, "latency_ms", latency_ms)

        if hasattr(game, "apply_move"):
            game.apply_move(mv)
        elif hasattr(game, "make_move"):
            game.make_move(mv)
        elif hasattr(game, "push"):
            game.push(mv)

        snap = _game_snapshot(session)
        session["moves"].append(
            {
                "move_number": len(session["moves"]) + 1,
                "player": p_info["model_id"],
                "color": p_info["role"],
                "move": mv,
                "board_after": snap["board"],
                "probabilities": probs,
                "confidence": conf,
                "latency_ms": round(float(lat), 2),
                "input_tokens": input_tokens,
                "output_tokens": output_tokens,
                "total_tokens": total_tokens,
                "tokens": total_tokens,
                "retries": retries,
            }
        )
        return _game_snapshot(session)

    return app


app = create_app()
