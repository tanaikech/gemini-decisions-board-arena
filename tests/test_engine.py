"""Deterministic tests for Othello, Chess, replay schema, AI clients, and runner."""

from __future__ import annotations

import json
import random
from pathlib import Path

import chess
import httpx
import pytest

from src.ai.decisions_player import DecisionsPlayer, MAX_QUESTIONS_PER_REQUEST
from src.ai.gen_player import GenPlayer
from src.benchmark.runner import MatchJob, build_swap_pair_jobs, run_benchmark_jobs, run_single_match
from src.engine.chess_game import ChessGame
from src.engine.othello import BLACK, WHITE, OthelloGame, coord_to_notation, notation_to_coord
from src.engine.replay_schema import load_replay, validate_replay_dict


# ---------- Othello tests ----------

def test_othello_notation_roundtrip():
    assert coord_to_notation(0, 0) == "A1"
    assert coord_to_notation(7, 7) == "H8"
    assert notation_to_coord("d3") == (2, 3)
    assert notation_to_coord("H8") == (7, 7)
    with pytest.raises(ValueError):
        notation_to_coord("I1")


def test_othello_initial_and_flips():
    g = OthelloGame.new_game()
    assert g.counts() == {"black": 2, "white": 2, "empty": 60}
    legal = g.legal_moves()
    assert legal == ["C4", "D3", "E6", "F5"]
    flips = g.apply_move("D3")
    assert flips == ["D4"]
    assert g.counts() == {"black": 4, "white": 1, "empty": 59}
    assert g.turn == WHITE


def test_othello_illegal_move_and_pass():
    g = OthelloGame.new_game()
    with pytest.raises(ValueError):
        g.apply_move("A1")
    with pytest.raises(ValueError):
        g.apply_move("PASS")


def test_othello_wipeout_end():
    board2 = [[BLACK for _ in range(8)] for _ in range(8)]
    board2[7][6] = WHITE
    board2[7][7] = 0
    g = OthelloGame(board=board2, turn=BLACK)
    flips = g.apply_move("H8")
    assert "G8" in flips
    assert g.is_over is True
    assert g.winner == "black"
    assert g.win_reason == "wipeout"


def test_othello_double_pass_end_condition():
    # White has no legal moves, Black has a legal move -> valid single PASS
    g = OthelloGame.new_game()
    g.board = [[0 for _ in range(8)] for _ in range(8)]
    g.board[0][0] = BLACK
    g.board[0][1] = WHITE
    g.board[7][7] = WHITE
    g.turn = WHITE
    assert g.legal_moves(WHITE) == []
    assert "C1" in g.legal_moves(BLACK)
    g.apply_move("PASS")
    assert g.is_over is False
    assert g.consecutive_passes == 1
    assert g.turn == BLACK

    # Neither player has a legal move -> double pass ends game
    g2 = OthelloGame.new_game()
    g2.board = [[0 for _ in range(8)] for _ in range(8)]
    g2.board[0][0] = BLACK
    g2.board[0][1] = BLACK
    g2.board[7][7] = WHITE
    g2.turn = WHITE
    assert g2.legal_moves(WHITE) == []
    assert g2.legal_moves(BLACK) == []
    g2.apply_move("PASS")
    g2.apply_move("PASS")
    assert g2.is_over is True
    assert g2.win_reason == "double_pass"
    assert g2.winner == "black"


def test_othello_full_random_game_consistency():
    rng = random.Random(42)
    g = OthelloGame.new_game()
    while not g.is_over:
        legal = g.legal_moves()
        if not legal:
            g.apply_move("PASS")
        else:
            g.apply_move(rng.choice(legal))
        c = g.counts()
        assert c["black"] + c["white"] + c["empty"] == 64
    assert g.winner in ("black", "white", "draw")
    assert g.win_reason is not None


# ---------- Chess tests ----------

def test_chess_fools_mate_and_pgn():
    g = ChessGame.new_game()
    for mv in ("f2f3", "e7e5", "g2g4", "d8h4"):
        g.apply_move(mv)
    assert g.is_over is True
    assert g.winner == "black"
    assert g.win_reason == "checkmate"
    pgn = g.to_pgn(white_name="A", black_name="B")
    assert '[Result "0-1"]' in pgn
    assert '[Termination "checkmate"]' in pgn


def test_chess_castling_en_passant_promotion():
    # Castling
    b_castle = chess.Board("r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1")
    g = ChessGame(board=b_castle)
    assert "e1g1" in g.legal_moves()
    g.apply_move("e1g1")
    assert g.snapshot()["pieces"]["g1"] == "K"
    assert g.snapshot()["pieces"]["f1"] == "R"

    # En passant
    g_ep = ChessGame.new_game()
    for mv in ("e2e4", "a7a6", "e4e5", "d7d5"):
        g_ep.apply_move(mv)
    assert "e5d6" in g_ep.legal_moves()
    g_ep.apply_move("e5d6")
    assert "d5" not in g_ep.snapshot()["pieces"]

    # Promotion
    b_promo = chess.Board("7k/4P3/8/8/8/8/8/7K w - - 0 1")
    g_p = ChessGame(board=b_promo)
    assert "e7e8q" in g_p.legal_moves()
    g_p.apply_move("e7e8q")
    assert g_p.snapshot()["pieces"]["e8"] == "Q"


def test_chess_stalemate_and_threefold():
    # Known stalemate position
    b_stale = chess.Board("7k/5Q2/6K1/8/8/8/8/8 b - - 0 1")
    g_s = ChessGame(board=b_stale)
    g_s._check_termination()
    assert g_s.is_over is True
    assert g_s.winner == "draw"
    assert g_s.win_reason == "stalemate"

    # Threefold repetition
    g_r = ChessGame.new_game()
    cycle = ["g1f3", "g8f6", "f3g1", "f6g8"]
    for _ in range(3):
        for mv in cycle:
            if g_r.is_over:
                break
            g_r.apply_move(mv)
    assert g_r.is_over is True
    assert g_r.winner == "draw"
    assert g_r.win_reason == "threefold_repetition"


def test_chess_max_ply_adjudication():
    g = ChessGame.new_game(max_ply=2)
    g.apply_move("e2e4")
    assert g.is_over is False
    g.apply_move("e7e5")
    assert g.is_over is True
    assert g.winner == "draw"
    assert g.win_reason == "max_ply_draw"


# ---------- AI Clients (mocked HTTP) ----------

def test_decisions_player_normal_and_hard_mock():
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        calls.append(body)
        qs = body["questions"]
        assert len(qs) <= MAX_QUESTIONS_PER_REQUEST
        if "best_move" in qs:
            opts = list(qs["best_move"]["criteria"].keys())
            probs = {k: (0.7 if i == 0 else 0.3 / max(1, len(opts) - 1)) for i, k in enumerate(opts)}
            return httpx.Response(200, json={
                "answers": {
                    "best_move": {
                        "type": "choice",
                        "choice": opts[0],
                        "probabilities": probs,
                        "confidence": 0.7,
                    }
                },
                "usage": {"input_tokens": 120, "output_tokens": 0, "total_tokens": 120},
            })
        # Hard 2-ply score batch
        answers = {}
        for idx, k in enumerate(qs.keys()):
            answers[k] = {"type": "score", "score": 2.0 + (idx % 4), "confidence": 0.8}
        return httpx.Response(200, json={
            "answers": answers,
            "usage": {"input_tokens": 300, "output_tokens": 0, "total_tokens": 300},
        })

    transport = httpx.MockTransport(handler)
    client = httpx.Client(transport=transport)
    g = OthelloGame.new_game()

    p_norm = DecisionsPlayer("gemini-decision-2", "normal", api_key="dummy", client=client)
    d1 = p_norm.choose_move(g)
    assert d1.move in g.legal_moves()
    assert abs(sum(d1.probabilities.values()) - 1.0) < 1e-4
    assert d1.output_tokens == 0
    assert d1.input_tokens == 120

    p_hard = DecisionsPlayer("gemini-decision-2", "hard", api_key="dummy", client=client)
    d2 = p_hard.choose_move(g)
    assert d2.move in g.legal_moves()
    assert d2.extra["mode"] == "2ply_beam_score"
    assert d2.extra["leaf_questions"] <= MAX_QUESTIONS_PER_REQUEST
    assert d2.input_tokens == 420
    client.close()


def test_gen_player_retry_on_illegal_move():
    attempts = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        attempts["n"] += 1
        if attempts["n"] == 1:
            txt = '{"move": "Z9", "confidence": 0.5}'
        else:
            txt = '{"move": "D3", "confidence": 0.85}'
        return httpx.Response(200, json={
            "candidates": [{"content": {"parts": [{"text": txt}]}}],
            "usageMetadata": {"promptTokenCount": 50, "candidatesTokenCount": 12, "totalTokenCount": 62},
        })

    client = httpx.Client(transport=httpx.MockTransport(handler))
    p = GenPlayer("gemini-2.5-flash", "normal", api_key="dummy", client=client)
    g = OthelloGame.new_game()
    d = p.choose_move(g)
    assert d.move == "D3"
    assert d.illegal_attempts == 1
    assert d.retries == 1
    assert d.confidence == 0.85
    assert d.fallback_used is False
    client.close()


# ---------- Benchmark runner & replay schema ----------

class _DummyAgent:
    def __init__(self, seed: int = 0):
        self.rng = random.Random(seed)

    def choose_move(self, game):
        from src.ai.decisions_player import MoveDecision
        legal = game.legal_moves()
        if not legal:
            return MoveDecision("PASS", {"PASS": 1.0}, 1.0, 1.0)
        mv = self.rng.choice(legal)
        return MoveDecision(mv, {mv: 1.0}, 1.0, 2.5, input_tokens=10, output_tokens=0, total_tokens=10)


def test_runner_and_replay_schema(tmp_path: Path):
    job = MatchJob("test_othello_1", "othello", "mA", "normal", "mB", "normal")
    replay = run_single_match(job, _DummyAgent(1), _DummyAgent(2), output_dir=tmp_path)
    assert (tmp_path / "test_othello_1.json").exists()
    data = load_replay(tmp_path / "test_othello_1.json")
    assert validate_replay_dict(data) == []
    assert data["total_moves"] == len(data["moves"])

    cjob = MatchJob("test_chess_1", "chess", "mA", "normal", "mB", "normal", max_ply=10)
    run_single_match(cjob, _DummyAgent(3), _DummyAgent(4), output_dir=tmp_path)
    assert (tmp_path / "test_chess_1.json").exists()
    assert (tmp_path / "test_chess_1.pgn").exists()
    cdata = load_replay(tmp_path / "test_chess_1.json")
    assert validate_replay_dict(cdata) == []


def test_swap_pair_job_builder():
    jobs = build_swap_pair_jobs("othello", "gemini-decision-2", "normal", "gemini-decision-1", "normal", pairs=2, warmup_pairs=1)
    assert len(jobs) == 6
    assert sum(1 for j in jobs if j.is_warmup) == 2
    assert jobs[2].p1_model == "gemini-decision-2"
    assert jobs[3].p1_model == "gemini-decision-1"
