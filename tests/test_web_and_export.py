"""Tests for src.web.app and src.export.video_export."""

from __future__ import annotations

import json
from pathlib import Path

from fastapi.testclient import TestClient
from PIL import Image

from src.export.video_export import (
    detect_export_format,
    export_replay_video,
    render_frame,
)
from src.web.app import create_app


def _sample_othello_replay() -> dict:
    b0 = [[0] * 8 for _ in range(8)]
    b0[3][3] = 2
    b0[3][4] = 1
    b0[4][3] = 1
    b0[4][4] = 2

    b1 = [row[:] for row in b0]
    b1[2][3] = 1
    b1[3][3] = 1

    b2 = [row[:] for row in b1]
    b2[2][2] = 2
    b2[3][3] = 2

    return {
        "metadata": {
            "game_type": "othello",
            "timestamp": "2026-12-19T00:00:00Z",
            "p1": {"model_id": "gemini-decision-2", "difficulty": "normal", "color": "Black"},
            "p2": {"model_id": "gemini-decision-1", "difficulty": "normal", "color": "White"},
            "winner": "Black (gemini-decision-2)",
            "win_reason": "score",
        },
        "initial_board": b0,
        "moves": [
            {
                "move_number": 1,
                "player": "gemini-decision-2",
                "color": "Black",
                "move": "d6",
                "board_after": b1,
                "probabilities": {"d6": 0.62, "c5": 0.21, "e3": 0.12, "f4": 0.05},
                "confidence": 0.62,
                "latency_ms": 145.3,
                "tokens": 120,
                "retries": 0,
            },
            {
                "move_number": 2,
                "player": "gemini-decision-1",
                "color": "White",
                "move": "c6",
                "board_after": b2,
                "probabilities": {"c6": 0.55, "c4": 0.30, "e6": 0.15},
                "confidence": 0.55,
                "latency_ms": 210.8,
                "tokens": 135,
                "retries": 0,
            },
        ],
    }


def _sample_chess_replay() -> dict:
    return {
        "metadata": {
            "game_type": "chess",
            "timestamp": "2026-12-19T00:01:00Z",
            "p1": {"model_id": "gemini-decision-2", "difficulty": "normal", "color": "White"},
            "p2": {"model_id": "gemini-4-hydrogen", "difficulty": "easy", "color": "Black"},
            "winner": "White",
            "win_reason": "checkmate",
        },
        "initial_fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
        "moves": [
            {
                "move_number": 1,
                "player": "gemini-decision-2",
                "color": "White",
                "move": "e2e4",
                "fen": "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
                "probabilities": {"e2e4": 0.48, "d2d4": 0.32, "g1f3": 0.20},
                "confidence": 0.48,
                "latency_ms": 182.0,
                "tokens": 210,
                "retries": 0,
            },
            {
                "move_number": 2,
                "player": "gemini-4-hydrogen",
                "color": "Black",
                "move": "e7e5",
                "fen": "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
                "probabilities": {"e7e5": 1.0},
                "confidence": 0.9,
                "latency_ms": 420.5,
                "tokens": 350,
                "retries": 1,
            },
        ],
    }


def test_detect_export_format_mp4_and_gif_fallback(tmp_path: Path) -> None:
    probe_ok = tmp_path / "probe_ok.json"
    probe_ok.write_text(json.dumps({"video_export": {"ffmpeg_available": True}}), encoding="utf-8")
    info_ok = detect_export_format("auto", probe_path=probe_ok)
    assert info_ok["format"] in ("mp4", "gif")

    probe_no = tmp_path / "probe_no.json"
    probe_no.write_text(json.dumps({"video_export": {"ffmpeg_available": False}}), encoding="utf-8")
    info_no = detect_export_format("auto", probe_path=probe_no)
    assert info_no["format"] == "gif"
    assert info_no["ffmpeg_available"] is False


def test_render_frame_othello_and_chess() -> None:
    oth = _sample_othello_replay()
    f0 = render_frame(oth, -1, width=640, height=360)
    f1 = render_frame(oth, 0, width=640, height=360)
    f_end = render_frame(oth, 1, width=640, height=360, show_final_banner=True)
    assert isinstance(f0, Image.Image) and f0.size == (640, 360)
    assert f1.size == (640, 360)
    assert f_end.size == (640, 360)

    ch = _sample_chess_replay()
    fc = render_frame(ch, 0, width=640, height=360, show_final_banner=True)
    assert isinstance(fc, Image.Image) and fc.size == (640, 360)


def test_export_replay_gif_and_auto(tmp_path: Path) -> None:
    replay_path = tmp_path / "sample_othello.json"
    replay_path.write_text(json.dumps(_sample_othello_replay()), encoding="utf-8")

    # Force GIF fallback check
    gif_res = export_replay_video(
        replay_path=replay_path,
        output_path=tmp_path / "out_gif",
        fmt="gif",
        fps=2.0,
        width=640,
        height=360,
        hold_final=2,
    )
    assert gif_res["format"] == "gif"
    assert Path(gif_res["output_path"]).is_file()
    assert gif_res["file_size_bytes"] > 0
    assert gif_res["frame_count"] == 5  # init + 2 moves + 2 hold

    # Auto (MP4 when system ffmpeg is present)
    auto_res = export_replay_video(
        replay_path=replay_path,
        output_path=tmp_path / "out_auto",
        fmt="auto",
        fps=2.0,
        width=640,
        height=360,
        hold_final=2,
    )
    assert auto_res["format"] in ("mp4", "gif")
    assert Path(auto_res["output_path"]).is_file()
    assert auto_res["file_size_bytes"] > 0


def test_fastapi_endpoints(tmp_path: Path) -> None:
    replays_dir = tmp_path / "replays"
    exports_dir = tmp_path / "exports"
    replays_dir.mkdir()
    replay_file = replays_dir / "test_match.json"
    replay_file.write_text(json.dumps(_sample_othello_replay()), encoding="utf-8")

    probe_file = tmp_path / "env_probe.json"
    probe_file.write_text(
        json.dumps(
            {
                "gemini_api_key_set": False,
                "decision_models": ["gemini-decision-1", "gemini-decision-2"],
                "hydrogen_neon_models": ["gemini-4-hydrogen", "gemini-4-neon"],
                "notable_generation_models": ["gemini-2.5-flash", "gemini-2.5-flash-tts"],
                "video_export": {"ffmpeg_available": False},
            }
        ),
        encoding="utf-8",
    )

    app = create_app(replays_dir=replays_dir, exports_dir=exports_dir, probe_path=probe_file)
    client = TestClient(app)

    # Index HTML
    r = client.get("/")
    assert r.status_code == 200
    assert "Gemini Decisions Arena" in r.text
    assert "lang-ja" in r.text

    # Config
    cfg = client.get("/api/config")
    assert cfg.status_code == 200
    data = cfg.json()
    assert data["models"]["all"] == [
        "human",
        "gemini-decision-2",
        "gemini-decision-1",
        "gemini-3.8-flash",
        "gemini-4-hydrogen",
        "gemini-4-helium",
        "gemini-4-neon",
    ]
    assert data["models"]["allow_custom"] is True
    assert "gemini-2.5-flash" not in data["models"]["generation"]
    assert "gemini-2.5-flash-tts" not in data["models"]["generation"]
    assert data["export"]["format"] == "gif"
    assert "GEMINI_API_KEY" not in json.dumps(data)

    # List & get replay
    lst = client.get("/api/replays")
    assert lst.status_code == 200
    assert len(lst.json()["replays"]) == 1

    got = client.get("/api/replays/test_match.json")
    assert got.status_code == 200
    assert got.json()["metadata"]["game_type"] == "othello"

    # Path traversal blocked
    bad = client.get("/api/replays/..%2Fsecret.json")
    assert bad.status_code in (400, 404)

    # Export replay via API
    exp = client.post(
        "/api/replays/test_match.json/export",
        json={"format": "auto", "fps": 2.0, "hold_final": 2},
    )
    assert exp.status_code == 200
    exp_data = exp.json()
    assert exp_data["format"] == "gif"
    assert exp_data["file_size_bytes"] > 0

    dl = client.get(exp_data["download_url"])
    assert dl.status_code == 200
    assert len(dl.content) == exp_data["file_size_bytes"]
