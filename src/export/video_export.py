"""Render Othello and Chess replay JSON logs to MP4 (via ffmpeg) or GIF (via Pillow).

CLI usage:
    python -m src.export.video_export --input replays/match.json --output out.mp4
"""

from __future__ import annotations

import argparse
import json
import math
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from PIL import Image, ImageDraw, ImageFont

DEFAULT_PROBE_PATH = Path("docs/research/env_probe.json")

# Color palette (clean dark studio look, suitable for video recording)
BG_COLOR = (15, 19, 26)
PANEL_BG = (24, 30, 41)
PANEL_BORDER = (46, 56, 74)
TEXT_PRIMARY = (236, 241, 248)
TEXT_MUTED = (148, 163, 184)
ACCENT_BLUE = (79, 140, 255)
ACCENT_GREEN = (52, 211, 153)
ACCENT_AMBER = (251, 191, 36)
ACCENT_RED = (248, 113, 113)

OTHELLO_LIGHT = (28, 118, 78)
OTHELLO_DARK = (23, 102, 67)
OTHELLO_GRID = (16, 68, 45)

CHESS_LIGHT = (218, 224, 232)
CHESS_DARK = (106, 126, 154)
HIGHLIGHT_LAST = (251, 191, 36)

CHESS_UNICODE_PIECES: Dict[str, str] = {
    "K": "\u2654",
    "Q": "\u2655",
    "R": "\u2656",
    "B": "\u2657",
    "N": "\u2658",
    "P": "\u2659",
    "k": "\u265a",
    "q": "\u265b",
    "r": "\u265c",
    "b": "\u265d",
    "n": "\u265e",
    "p": "\u265f",
}

CHESS_ASCII_LABELS: Dict[str, str] = {
    "K": "K",
    "Q": "Q",
    "R": "R",
    "B": "B",
    "N": "N",
    "P": "P",
    "k": "k",
    "q": "q",
    "r": "r",
    "b": "b",
    "n": "n",
    "p": "p",
}


def _load_font(size: int, bold: bool = False) -> ImageFont.ImageFont:
    candidates = (
        [
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
        ]
        if bold
        else [
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
        ]
    )
    for path in candidates:
        if Path(path).is_file():
            try:
                return ImageFont.truetype(path, size=size)
            except OSError:
                continue
    return ImageFont.load_default()


def _load_chess_font(size: int) -> Optional[ImageFont.ImageFont]:
    candidates = [
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/freefont/FreeSerif.ttf",
        "/usr/share/fonts/truetype/noto/NotoSansSymbols2-Regular.ttf",
    ]
    for path in candidates:
        if Path(path).is_file():
            try:
                return ImageFont.truetype(path, size=size)
            except OSError:
                continue
    return None


def detect_ffmpeg_available(probe_path: Optional[Path] = DEFAULT_PROBE_PATH) -> Tuple[bool, str]:
    """Check env_probe.json first, then fall back to shutil.which('ffmpeg')."""
    if probe_path and probe_path.is_file():
        try:
            probe = json.loads(probe_path.read_text(encoding="utf-8"))
            video = probe.get("video_export") or probe.get("video") or probe.get("ffmpeg") or {}
            if isinstance(video, dict):
                if "ffmpeg_available" in video:
                    avail = bool(video["ffmpeg_available"])
                    src = "env_probe.json"
                    if avail and not shutil.which("ffmpeg"):
                        return False, "env_probe.json reported true but ffmpeg not on PATH"
                    return avail, src
                if "available" in video:
                    avail = bool(video["available"])
                    if avail and not shutil.which("ffmpeg"):
                        return False, "env_probe.json reported true but ffmpeg not on PATH"
                    return avail, "env_probe.json"
                if "ffmpeg" in video and isinstance(video["ffmpeg"], dict):
                    avail = bool(video["ffmpeg"].get("available"))
                    if avail and not shutil.which("ffmpeg"):
                        return False, "env_probe.json reported true but ffmpeg not on PATH"
                    return avail, "env_probe.json"
            elif isinstance(video, bool):
                if video and not shutil.which("ffmpeg"):
                    return False, "env_probe.json reported true but ffmpeg not on PATH"
                return video, "env_probe.json"
        except (OSError, json.JSONDecodeError):
            pass

    found = shutil.which("ffmpeg") is not None
    return found, "shutil.which"


def detect_export_format(
    requested: str = "auto",
    probe_path: Optional[Path] = DEFAULT_PROBE_PATH,
) -> Dict[str, Any]:
    """Return active export format and reason."""
    ffmpeg_ok, source = detect_ffmpeg_available(probe_path)
    req = (requested or "auto").lower().strip()
    if req == "mp4":
        if ffmpeg_ok:
            return {"format": "mp4", "ffmpeg_available": True, "reason": f"requested mp4 ({source})"}
        return {
            "format": "gif",
            "ffmpeg_available": False,
            "reason": f"mp4 requested but ffmpeg unavailable ({source}); fell back to gif",
        }
    if req == "gif":
        return {"format": "gif", "ffmpeg_available": ffmpeg_ok, "reason": "requested gif"}
    # auto
    if ffmpeg_ok:
        return {"format": "mp4", "ffmpeg_available": True, "reason": f"ffmpeg available ({source})"}
    return {
        "format": "gif",
        "ffmpeg_available": False,
        "reason": f"ffmpeg unavailable ({source}); using Pillow GIF fallback",
    }


def load_replay(path: Path) -> Dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def _get_meta(replay: Dict[str, Any]) -> Dict[str, Any]:
    if isinstance(replay.get("metadata"), dict):
        return replay["metadata"]
    return replay


def _get_game_type(replay: Dict[str, Any]) -> str:
    meta = _get_meta(replay)
    gt = str(meta.get("game_type") or meta.get("game") or replay.get("game_type") or "othello").lower()
    return "chess" if "chess" in gt else "othello"


def _get_players(replay: Dict[str, Any]) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    meta = _get_meta(replay)
    p1 = meta.get("p1") or meta.get("player1") or replay.get("player1") or {}
    p2 = meta.get("p2") or meta.get("player2") or replay.get("player2") or {}
    if not isinstance(p1, dict):
        p1 = {"model": str(p1)}
    if not isinstance(p2, dict):
        p2 = {"model": str(p2)}
    p1_out = {
        "name": p1.get("model_id") or p1.get("model") or meta.get("p1_model") or "Player 1",
        "difficulty": p1.get("difficulty") or meta.get("p1_difficulty") or "",
        "role": p1.get("color") or ("White" if _get_game_type(replay) == "chess" else "Black"),
    }
    p2_out = {
        "name": p2.get("model_id") or p2.get("model") or meta.get("p2_model") or "Player 2",
        "difficulty": p2.get("difficulty") or meta.get("p2_difficulty") or "",
        "role": p2.get("color") or ("Black" if _get_game_type(replay) == "chess" else "White"),
    }
    return p1_out, p2_out


def _get_moves(replay: Dict[str, Any]) -> List[Dict[str, Any]]:
    moves = replay.get("moves") or replay.get("history") or []
    return moves if isinstance(moves, list) else []


def _parse_fen_board(fen: str) -> List[List[Optional[str]]]:
    board: List[List[Optional[str]]] = []
    placement = fen.split(" ")[0]
    for rank in placement.split("/"):
        row: List[Optional[str]] = []
        for ch in rank:
            if ch.isdigit():
                row.extend([None] * int(ch))
            else:
                row.append(ch)
        if len(row) == 8:
            board.append(row)
    while len(board) < 8:
        board.append([None] * 8)
    return board[:8]


def _default_othello_board() -> List[List[int]]:
    b = [[0] * 8 for _ in range(8)]
    b[3][3] = 2  # White
    b[3][4] = 1  # Black
    b[4][3] = 1
    b[4][4] = 2
    return b


def _normalize_othello_board(raw: Any) -> List[List[int]]:
    if isinstance(raw, dict):
        if isinstance(raw.get("matrix"), list):
            raw = raw["matrix"]
        elif isinstance(raw.get("board"), list):
            raw = raw["board"]
    if isinstance(raw, list) and len(raw) == 8:
        out: List[List[int]] = []
        for row in raw:
            if not isinstance(row, list) or len(row) != 8:
                return _default_othello_board()
            nrow: List[int] = []
            for cell in row:
                if cell in (1, "B", "b", "black", "BLACK"):
                    nrow.append(1)
                elif cell in (2, -1, "W", "w", "white", "WHITE"):
                    nrow.append(2)
                else:
                    nrow.append(0)
            out.append(nrow)
        return out
    return _default_othello_board()


def _extract_chess_board(snapshot: Any) -> List[List[Optional[str]]]:
    if isinstance(snapshot, str) and "/" in snapshot:
        return _parse_fen_board(snapshot)
    if isinstance(snapshot, dict):
        if isinstance(snapshot.get("fen"), str):
            return _parse_fen_board(snapshot["fen"])
        if isinstance(snapshot.get("board"), list):
            return snapshot["board"]
        if isinstance(snapshot.get("pieces"), dict):
            board: List[List[Optional[str]]] = [[None] * 8 for _ in range(8)]
            for sq, piece in snapshot["pieces"].items():
                if len(sq) == 2 and sq[0] in "abcdefgh" and sq[1] in "12345678":
                    c = ord(sq[0]) - ord("a")
                    r = 8 - int(sq[1])
                    board[r][c] = str(piece)
            return board
    return _parse_fen_board("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1")


def _parse_square(move_str: Optional[str], game_type: str = "chess") -> Optional[Tuple[int, int]]:
    if not move_str or not isinstance(move_str, str):
        return None
    s = move_str.strip().lower()
    if s in ("pass", "none", ""):
        return None
    # Chess UCI e.g. "e2e4" (return destination square; row 0 = rank 8)
    if len(s) >= 4 and s[2] in "abcdefgh" and s[3] in "12345678":
        return (8 - int(s[3]), ord(s[2]) - ord("a"))
    # Othello e.g. "d3" (src/engine/othello.py uses row 0 = rank 1)
    if len(s) == 2 and s[0] in "abcdefgh" and s[1] in "12345678":
        row = (int(s[1]) - 1) if game_type == "othello" else (8 - int(s[1]))
        return (row, ord(s[0]) - ord("a"))
    return None


def _draw_othello_board(
    draw: ImageDraw.ImageDraw,
    board: List[List[int]],
    x0: int,
    y0: int,
    size: int,
    last_move: Optional[str] = None,
) -> Tuple[int, int]:
    cell = size // 8
    actual = cell * 8
    draw.rectangle([x0 - 3, y0 - 3, x0 + actual + 3, y0 + actual + 3], fill=OTHELLO_GRID, outline=PANEL_BORDER, width=2)
    last_rc = _parse_square(last_move, game_type="othello")
    black_cnt = 0
    white_cnt = 0
    for r in range(8):
        for c in range(8):
            cx1 = x0 + c * cell
            cy1 = y0 + r * cell
            cx2 = cx1 + cell
            cy2 = cy1 + cell
            fill = OTHELLO_LIGHT if (r + c) % 2 == 0 else OTHELLO_DARK
            draw.rectangle([cx1, cy1, cx2, cy2], fill=fill, outline=OTHELLO_GRID, width=1)
            if last_rc == (r, c):
                draw.rectangle([cx1 + 2, cy1 + 2, cx2 - 2, cy2 - 2], outline=HIGHLIGHT_LAST, width=3)
            val = board[r][c]
            pad = max(4, cell // 9)
            if val == 1:
                black_cnt += 1
                draw.ellipse([cx1 + pad, cy1 + pad, cx2 - pad, cy2 - pad], fill=(18, 22, 28), outline=(90, 102, 120), width=2)
            elif val == 2:
                white_cnt += 1
                draw.ellipse([cx1 + pad, cy1 + pad, cx2 - pad, cy2 - pad], fill=(242, 245, 250), outline=(170, 180, 195), width=2)
    # Coords (Othello engine uses row 0 = rank 1 .. row 7 = rank 8)
    coord_font = _load_font(max(12, cell // 4))
    for i in range(8):
        draw.text((x0 + i * cell + cell // 2 - 4, y0 + actual + 6), "abcdefgh"[i], fill=TEXT_MUTED, font=coord_font)
        draw.text((x0 - 18, y0 + i * cell + cell // 2 - 7), str(i + 1), fill=TEXT_MUTED, font=coord_font)
    return black_cnt, white_cnt


def _draw_chess_board(
    draw: ImageDraw.ImageDraw,
    board: List[List[Optional[str]]],
    x0: int,
    y0: int,
    size: int,
    last_move: Optional[str] = None,
) -> Tuple[int, int]:
    cell = size // 8
    actual = cell * 8
    draw.rectangle([x0 - 3, y0 - 3, x0 + actual + 3, y0 + actual + 3], fill=(40, 48, 62), outline=PANEL_BORDER, width=2)
    last_rc = _parse_square(last_move)
    chess_font = _load_chess_font(int(cell * 0.68))
    fallback_font = _load_font(int(cell * 0.50), bold=True)
    white_cnt = 0
    black_cnt = 0
    for r in range(8):
        for c in range(8):
            cx1 = x0 + c * cell
            cy1 = y0 + r * cell
            cx2 = cx1 + cell
            cy2 = cy1 + cell
            fill = CHESS_LIGHT if (r + c) % 2 == 0 else CHESS_DARK
            draw.rectangle([cx1, cy1, cx2, cy2], fill=fill)
            if last_rc == (r, c):
                draw.rectangle([cx1 + 2, cy1 + 2, cx2 - 2, cy2 - 2], outline=HIGHLIGHT_LAST, width=4)
            piece = board[r][c]
            if piece:
                is_white = piece.isupper()
                if is_white:
                    white_cnt += 1
                else:
                    black_cnt += 1
                glyph = CHESS_UNICODE_PIECES.get(piece, piece) if chess_font else CHESS_ASCII_LABELS.get(piece, piece)
                font = chess_font or fallback_font
                bbox = draw.textbbox((0, 0), glyph, font=font)
                tw = bbox[2] - bbox[0]
                th = bbox[3] - bbox[1]
                tx = cx1 + (cell - tw) / 2 - bbox[0]
                ty = cy1 + (cell - th) / 2 - bbox[1]
                if chess_font:
                    text_color = (248, 250, 252) if is_white else (16, 20, 28)
                    stroke_color = (20, 25, 34) if is_white else (225, 232, 240)
                    draw.text((tx, ty), glyph, fill=text_color, font=font, stroke_width=1, stroke_fill=stroke_color)
                else:
                    text_color = (248, 250, 252) if is_white else (16, 20, 28)
                    draw.text((tx, ty), glyph, fill=text_color, font=font)
    coord_font = _load_font(max(12, cell // 4))
    for i in range(8):
        draw.text((x0 + i * cell + cell // 2 - 4, y0 + actual + 6), "abcdefgh"[i], fill=TEXT_MUTED, font=coord_font)
        draw.text((x0 - 18, y0 + i * cell + cell // 2 - 7), str(8 - i), fill=TEXT_MUTED, font=coord_font)
    return white_cnt, black_cnt


def _truncate(text: str, max_len: int = 34) -> str:
    return text if len(text) <= max_len else text[: max_len - 1] + "…"


def render_frame(
    replay: Dict[str, Any],
    move_index: int,
    width: int = 1280,
    height: int = 720,
    show_final_banner: bool = False,
) -> Image.Image:
    """Render a single replay frame as a Pillow RGB Image."""
    img = Image.new("RGB", (width, height), BG_COLOR)
    draw = ImageDraw.Draw(img)

    title_font = _load_font(28, bold=True)
    h2_font = _load_font(20, bold=True)
    body_font = _load_font(17)
    small_font = _load_font(14)
    banner_font = _load_font(24, bold=True)

    meta = _get_meta(replay)
    game_type = _get_game_type(replay)
    p1, p2 = _get_players(replay)
    moves = _get_moves(replay)
    total_moves = len(moves)

    move_obj: Optional[Dict[str, Any]] = None
    if 0 <= move_index < total_moves:
        move_obj = moves[move_index]

    # Header bar
    draw.rectangle([0, 0, width, 66], fill=PANEL_BG)
    draw.line([0, 66, width, 66], fill=PANEL_BORDER, width=2)
    game_label = "OTHELLO" if game_type == "othello" else "CHESS"
    draw.text((28, 17), f"{game_label}  ·  {_truncate(p1['name'], 22)} vs {_truncate(p2['name'], 22)}", fill=TEXT_PRIMARY, font=title_font)

    step_label = f"Move {move_index + 1} / {total_moves}" if move_obj else f"Start (0 / {total_moves})"
    step_bbox = draw.textbbox((0, 0), step_label, font=h2_font)
    draw.text((width - (step_bbox[2] - step_bbox[0]) - 28, 21), step_label, fill=ACCENT_BLUE, font=h2_font)

    # Board area (left)
    board_size = min(height - 130, 560)
    board_x = 56
    board_y = 92
    last_move = str(move_obj.get("move") or move_obj.get("uci") or "") if move_obj else None

    snapshot = None
    if move_obj:
        snapshot = move_obj.get("board_after") or move_obj.get("board_snapshot") or move_obj.get("board") or move_obj.get("fen")
    elif replay.get("initial_board") is not None:
        snapshot = replay.get("initial_board")
    elif replay.get("initial_fen") is not None:
        snapshot = replay.get("initial_fen")

    if game_type == "othello":
        board_mat = _normalize_othello_board(snapshot)
        c1, c2 = _draw_othello_board(draw, board_mat, board_x, board_y, board_size, last_move=last_move)
        counts_text = f"Black: {c1}   |   White: {c2}"
    else:
        board_mat = _extract_chess_board(snapshot)
        c1, c2 = _draw_chess_board(draw, board_mat, board_x, board_y, board_size, last_move=last_move)
        counts_text = f"White pieces: {c1}   |   Black pieces: {c2}"

    # Side panel (right)
    px = board_x + board_size + 44
    pw = width - px - 28
    py = 90
    ph = height - py - 28
    draw.rounded_rectangle([px, py, px + pw, py + ph], radius=12, fill=PANEL_BG, outline=PANEL_BORDER, width=2)

    y = py + 16
    # Prominent color-coded matchup cards for both competing models
    active_side = str(move_obj.get("player") or move_obj.get("color") or "").lower() if move_obj else ""
    for p_label, p_info in (("P1", p1), ("P2", p2)):
        role_low = str(p_info["role"]).lower()
        is_black = "black" in role_low
        is_active = bool(active_side) and (active_side == role_low or active_side == str(p_info["name"]).lower())
        card_border = ACCENT_AMBER if is_active else PANEL_BORDER
        card_bg = (30, 38, 52) if is_active else (18, 23, 32)
        draw.rounded_rectangle([px + 16, y, px + pw - 16, y + 54], radius=8, fill=card_bg, outline=card_border, width=2 if is_active else 1)
        # Piece color swatch
        swatch_fill = (20, 24, 30) if is_black else (244, 247, 251)
        swatch_outline = (160, 174, 192) if is_black else (100, 116, 139)
        draw.ellipse([px + 28, y + 14, px + 54, y + 40], fill=swatch_fill, outline=swatch_outline, width=2)
        role_tag = "BLACK" if is_black else "WHITE"
        diff_tag = f" ({p_info['difficulty']})" if p_info["difficulty"] else ""
        model_line = _truncate(f"{p_info['name']}{diff_tag}", 32)
        draw.text((px + 66, y + 7), f"{p_label} · {role_tag}" + ("  · LAST MOVE" if is_active else ""), fill=ACCENT_AMBER if is_active else TEXT_MUTED, font=small_font)
        draw.text((px + 66, y + 25), model_line, fill=TEXT_PRIMARY, font=h2_font)
        y += 62
    y += 6
    draw.line([px + 20, y, px + pw - 20, y], fill=PANEL_BORDER, width=1)
    y += 14

    # Counts & current move
    draw.text((px + 20, y), counts_text, fill=ACCENT_GREEN, font=h2_font)
    y += 34
    if move_obj:
        side = move_obj.get("player") or move_obj.get("color") or move_obj.get("turn") or ""
        mv_str = move_obj.get("move") or move_obj.get("san") or move_obj.get("uci") or "-"
        draw.text((px + 20, y), f"Played: {mv_str}  ({side})", fill=TEXT_PRIMARY, font=h2_font)
        y += 34

        lat = move_obj.get("latency_ms")
        conf = move_obj.get("confidence")
        tokens = move_obj.get("total_tokens")
        if tokens is None:
            tokens = move_obj.get("tokens")
        if isinstance(tokens, dict):
            tokens_str = str(tokens.get("total") or tokens.get("total_tokens") or sum(v for v in tokens.values() if isinstance(v, (int, float))))
        else:
            tokens_str = str(tokens) if tokens is not None else "—"
        retries = move_obj.get("retries", move_obj.get("retry_count", 0))

        lat_str = f"{lat:.0f} ms" if isinstance(lat, (int, float)) else "—"
        conf_str = f"{conf:.1%}" if isinstance(conf, (int, float)) and conf <= 1.0 else (f"{conf:.2f}" if isinstance(conf, (int, float)) else "—")
        draw.text((px + 20, y), f"Latency: {lat_str}    Confidence: {conf_str}", fill=TEXT_MUTED, font=body_font)
        y += 26
        draw.text((px + 20, y), f"Tokens: {tokens_str}    Retries: {retries}", fill=TEXT_MUTED, font=body_font)
        y += 34

        # Probabilities bar chart
        draw.line([px + 20, y, px + pw - 20, y], fill=PANEL_BORDER, width=1)
        y += 14
        draw.text((px + 20, y), "Move Probabilities (Top candidates)", fill=TEXT_PRIMARY, font=h2_font)
        y += 32

        probs = move_obj.get("probabilities") or {}
        if isinstance(probs, dict) and probs:
            sorted_probs = sorted(
                [(str(k), float(v)) for k, v in probs.items() if isinstance(v, (int, float))],
                key=lambda kv: kv[1],
                reverse=True,
            )[:8]
            bar_x = px + 92
            bar_max_w = pw - 190
            for label, val in sorted_probs:
                if y > py + ph - 52:
                    break
                pct = max(0.0, min(1.0, val))
                is_chosen = label.lower() == str(mv_str).lower()
                draw.text((px + 22, y + 2), _truncate(label, 8), fill=ACCENT_AMBER if is_chosen else TEXT_PRIMARY, font=body_font)
                draw.rectangle([bar_x, y + 2, bar_x + bar_max_w, y + 22], fill=(35, 43, 58))
                fill_w = int(bar_max_w * pct)
                if fill_w > 0:
                    draw.rectangle([bar_x, y + 2, bar_x + fill_w, y + 22], fill=ACCENT_AMBER if is_chosen else ACCENT_BLUE)
                draw.text((bar_x + bar_max_w + 10, y + 2), f"{pct * 100:5.1f}%", fill=TEXT_MUTED, font=small_font)
                y += 32
        else:
            draw.text((px + 20, y), "No probability distribution recorded for this move.", fill=TEXT_MUTED, font=body_font)
    else:
        draw.text((px + 20, y), "Initial Position", fill=TEXT_MUTED, font=h2_font)

    # Final banner overlay when requested
    if show_final_banner:
        winner = meta.get("winner") or replay.get("winner") or "Draw"
        reason = meta.get("win_reason") or meta.get("reason") or replay.get("win_reason") or "game_over"
        banner_text = f"FINAL: {winner}  —  {reason}"
        bw = board_size + 40
        bh = 68
        bx = board_x - 20
        by = board_y + (board_size - bh) // 2
        draw.rounded_rectangle([bx, by, bx + bw, by + bh], radius=10, fill=(14, 19, 28), outline=ACCENT_AMBER, width=3)
        bb = draw.textbbox((0, 0), banner_text, font=banner_font)
        tw = bb[2] - bb[0]
        th = bb[3] - bb[1]
        draw.text((bx + (bw - tw) / 2, by + (bh - th) / 2 - 2), banner_text, fill=ACCENT_AMBER, font=banner_font)

    return img


def export_replay_video(
    replay_path: Path,
    output_path: Path,
    fmt: str = "auto",
    fps: float = 2.0,
    width: int = 1280,
    height: int = 720,
    hold_final: int = 4,
    probe_path: Optional[Path] = DEFAULT_PROBE_PATH,
) -> Dict[str, Any]:
    """Export a replay JSON file to MP4 (if ffmpeg available) or GIF fallback."""
    replay = load_replay(replay_path)
    moves = _get_moves(replay)
    fmt_info = detect_export_format(fmt, probe_path=probe_path)
    active_fmt = fmt_info["format"]

    # Adjust extension to match active format
    out = output_path.with_suffix(f".{active_fmt}")
    out.parent.mkdir(parents=True, exist_ok=True)

    frames: List[Image.Image] = []
    # Initial position frame
    frames.append(render_frame(replay, -1, width=width, height=height, show_final_banner=False))
    # Move frames
    for idx in range(len(moves)):
        frames.append(render_frame(replay, idx, width=width, height=height, show_final_banner=False))
    # Final banner hold frames
    last_idx = len(moves) - 1
    for _ in range(max(1, hold_final)):
        frames.append(render_frame(replay, last_idx, width=width, height=height, show_final_banner=True))

    if active_fmt == "mp4":
        with tempfile.TemporaryDirectory() as tmp:
            tmpdir = Path(tmp)
            for i, frame in enumerate(frames):
                frame.save(tmpdir / f"frame_{i:05d}.png", format="PNG")
            cmd = [
                "ffmpeg",
                "-y",
                "-framerate",
                str(max(0.25, fps)),
                "-i",
                str(tmpdir / "frame_%05d.png"),
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-movflags",
                "+faststart",
                str(out),
            ]
            proc = subprocess.run(cmd, capture_output=True, text=True)
            if proc.returncode != 0:
                # Graceful fallback to GIF if ffmpeg encode fails
                active_fmt = "gif"
                fmt_info["reason"] = f"ffmpeg encode failed ({proc.returncode}); fell back to gif"
                out = output_path.with_suffix(".gif")
                _save_gif(frames, out, fps=fps)
    else:
        _save_gif(frames, out, fps=fps)

    size_bytes = out.stat().st_size if out.exists() else 0
    return {
        "output_path": str(out),
        "format": active_fmt,
        "reason": fmt_info["reason"],
        "ffmpeg_available": fmt_info["ffmpeg_available"],
        "frame_count": len(frames),
        "file_size_bytes": size_bytes,
        "width": width,
        "height": height,
        "fps": fps,
    }


def _save_gif(frames: Sequence[Image.Image], output_path: Path, fps: float) -> None:
    duration_ms = max(80, int(round(1000.0 / max(0.25, fps))))
    quantized = [f.quantize(colors=128) for f in frames]
    quantized[0].save(
        output_path,
        format="GIF",
        save_all=True,
        append_images=quantized[1:],
        duration=duration_ms,
        loop=0,
        optimize=True,
    )


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Export replay JSON to MP4 or GIF.")
    parser.add_argument("--input", "-i", type=Path, required=True, help="Path to replay JSON file")
    parser.add_argument("--output", "-o", type=Path, required=True, help="Output file path")
    parser.add_argument("--format", "-f", choices=["auto", "mp4", "gif"], default="auto")
    parser.add_argument("--fps", type=float, default=2.0)
    parser.add_argument("--width", type=int, default=1280)
    parser.add_argument("--height", type=int, default=720)
    parser.add_argument("--hold-final", type=int, default=4)
    parser.add_argument("--probe", type=Path, default=DEFAULT_PROBE_PATH)
    args = parser.parse_args(argv)

    if not args.input.is_file():
        print(f"Error: replay file not found: {args.input}", file=sys.stderr)
        return 1

    result = export_replay_video(
        replay_path=args.input,
        output_path=args.output,
        fmt=args.format,
        fps=args.fps,
        width=args.width,
        height=args.height,
        hold_final=args.hold_final,
        probe_path=args.probe,
    )
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
