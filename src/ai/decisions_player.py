"""Direct HTTP client for Gemini Decisions API (v1beta/decisions).

Supports:
- easy: 1-ply choice question, weighted sampling from top candidates
- normal: 1-ply choice question, argmax selection
- hard: 2-ply lookahead with beam narrowing + batched score evaluation (<= 1000 questions/req)
"""

from __future__ import annotations

import math
import os
import random
import time
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple

import httpx

from src.engine.chess_game import ChessGame
from src.engine.othello import OthelloGame, board_to_ascii

DECISIONS_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/decisions"
MAX_QUESTIONS_PER_REQUEST = 1000
MAX_CHOICE_OPTIONS = 255
DEFAULT_HARD_BEAM = 6
DEFAULT_HARD_OPP_REPLIES = 6

SCORE_RUBRIC = [
    "Losing position for the side to move (decisive disadvantage)",
    "Clear disadvantage for the side to move",
    "Slightly worse position for the side to move",
    "Balanced / roughly equal position",
    "Slightly better position for the side to move",
    "Clear advantage for the side to move",
    "Winning position for the side to move (decisive advantage)",
]


@dataclass
class MoveDecision:
    move: str
    probabilities: Dict[str, float]
    confidence: Optional[float]
    latency_ms: float
    input_tokens: int = 0
    output_tokens: int = 0
    total_tokens: int = 0
    retries: int = 0
    illegal_attempts: int = 0
    fallback_used: bool = False
    error: Optional[str] = None
    extra: Dict[str, Any] = field(default_factory=dict)


def _extract_usage(resp_json: Dict[str, Any]) -> Tuple[int, int, int]:
    usage = resp_json.get("usage") or resp_json.get("usageMetadata") or {}
    in_tok = int(
        usage.get("input_tokens")
        or usage.get("total_input_tokens")
        or usage.get("promptTokenCount")
        or usage.get("inputTokenCount")
        or 0
    )
    out_tok = int(
        usage.get("output_tokens")
        or usage.get("total_output_tokens")
        or usage.get("candidatesTokenCount")
        or usage.get("outputTokenCount")
        or 0
    )
    tot_tok = int(
        usage.get("total_tokens")
        or usage.get("totalTokenCount")
        or (in_tok + out_tok)
    )
    return in_tok, out_tok, tot_tok


def _normalize_probs(probs: Dict[str, float], legal: List[str]) -> Dict[str, float]:
    filtered = {k: max(0.0, float(v)) for k, v in probs.items() if k in legal}
    s = sum(filtered.values())
    if s <= 0:
        return {}
    return {k: round(v / s, 6) for k, v in filtered.items()}


def _softmax(scores: Dict[str, float], temperature: float = 0.7) -> Dict[str, float]:
    if not scores:
        return {}
    m = max(scores.values())
    exps = {k: math.exp((v - m) / max(1e-6, temperature)) for k, v in scores.items()}
    s = sum(exps.values())
    return {k: round(v / s, 6) for k, v in exps.items()}


def _weighted_sample(probs: Dict[str, float], rng: random.Random, top_k: int = 5) -> str:
    items = sorted(probs.items(), key=lambda kv: kv[1], reverse=True)[:top_k]
    total = sum(v for _, v in items)
    if total <= 0:
        return items[0][0]
    r = rng.random() * total
    acc = 0.0
    for move, p in items:
        acc += p
        if r <= acc:
            return move
    return items[-1][0]


class DecisionsPlayer:
    """Gemini Decisions API player for Othello and Chess."""

    def __init__(
        self,
        model_id: str = "gemini-decision-2",
        difficulty: str = "normal",
        api_key: Optional[str] = None,
        timeout: float = 60.0,
        max_retries: int = 4,
        seed: Optional[int] = None,
        client: Optional[httpx.Client] = None,
    ) -> None:
        self.model_id = model_id
        self.difficulty = difficulty.lower()
        if self.difficulty not in ("easy", "normal", "hard"):
            raise ValueError(f"Invalid difficulty: {difficulty!r}")
        self._api_key = api_key if api_key is not None else os.environ.get("GEMINI_API_KEY", "")
        self.timeout = timeout
        self.max_retries = max_retries
        self.rng = random.Random(seed)
        self._external_client = client
        self._client = client or httpx.Client(timeout=timeout)

    def close(self) -> None:
        if self._external_client is None:
            self._client.close()

    def _post_decision(self, input_text: str, questions: Dict[str, Any]) -> Tuple[Dict[str, Any], float, int]:
        """POST to v1beta/decisions with exponential backoff on 429/5xx.

        Enforces len(questions) <= 1000.
        Returns (response_json, latency_ms, retries_used).
        """
        if not self._api_key:
            raise RuntimeError("GEMINI_API_KEY is not set in environment.")
        if not questions:
            raise ValueError("questions dict must not be empty.")
        if len(questions) > MAX_QUESTIONS_PER_REQUEST:
            raise ValueError(f"Too many questions ({len(questions)} > {MAX_QUESTIONS_PER_REQUEST}).")

        payload = {
            "model": self.model_id,
            "input": input_text,
            "questions": questions,
        }
        headers = {
            "x-goog-api-key": self._api_key,
            "Content-Type": "application/json",
        }

        retries = 0
        last_err: Optional[Exception] = None
        t0 = time.perf_counter()
        for attempt in range(self.max_retries + 1):
            try:
                resp = self._client.post(DECISIONS_ENDPOINT, headers=headers, json=payload, timeout=self.timeout)
                if resp.status_code in (429, 500, 502, 503, 504):
                    if attempt < self.max_retries:
                        retries += 1
                        backoff = min(16.0, (2 ** attempt) * 0.75 + self.rng.random() * 0.25)
                        time.sleep(backoff)
                        continue
                resp.raise_for_status()
                latency_ms = (time.perf_counter() - t0) * 1000.0
                return resp.json(), latency_ms, retries
            except (httpx.TimeoutException, httpx.TransportError) as exc:
                last_err = exc
                if attempt < self.max_retries:
                    retries += 1
                    backoff = min(16.0, (2 ** attempt) * 0.75 + self.rng.random() * 0.25)
                    time.sleep(backoff)
                    continue
                raise
            except httpx.HTTPStatusError as exc:
                last_err = exc
                raise
        raise RuntimeError(f"Decisions API failed after retries: {last_err}")

    def _build_choice_criteria(self, legal: List[str], game: OthelloGame | ChessGame) -> Dict[str, str]:
        criteria: Dict[str, str] = {}
        if isinstance(game, OthelloGame):
            for m in legal[:MAX_CHOICE_OPTIONS]:
                criteria[m] = f"Place disc at {m}"
        else:
            for m in legal[:MAX_CHOICE_OPTIONS]:
                criteria[m] = f"Play chess move {m}"
        return criteria

    def _choose_1ply(self, game: OthelloGame | ChessGame, legal: List[str]) -> MoveDecision:
        if len(legal) > MAX_CHOICE_OPTIONS:
            # Score-batch all moves or narrow deterministically via heuristic
            candidates = self._narrow_candidates(game, legal, MAX_CHOICE_OPTIONS)
        else:
            candidates = legal

        input_text = game.render_prompt(candidates)
        game_label = "Othello" if isinstance(game, OthelloGame) else "Chess"
        turn_str = ("black" if game.turn == 1 else "white") if isinstance(game, OthelloGame) else game.turn
        questions = {
            "best_move": {
                "type": "choice",
                "instructions": (
                    f"You are a strong {game_label} player playing as {turn_str.upper()}. "
                    f"Choose the single strongest legal move from the options."
                ),
                "criteria": self._build_choice_criteria(candidates, game),
            }
        }
        data, latency_ms, retries = self._post_decision(input_text, questions)
        in_tok, out_tok, tot_tok = _extract_usage(data)
        ans = (data.get("answers") or {}).get("best_move") or {}
        raw_probs = ans.get("probabilities") or {}
        probs = _normalize_probs(raw_probs, candidates)
        conf = ans.get("confidence")
        conf_f = float(conf) if conf is not None else (max(probs.values()) if probs else None)

        chosen = ans.get("choice")
        if self.difficulty == "easy" and probs:
            chosen = _weighted_sample(probs, self.rng, top_k=5)
        elif probs and (chosen not in candidates):
            chosen = max(probs.items(), key=lambda kv: kv[1])[0]
        elif chosen not in candidates:
            chosen = candidates[0]

        if not probs:
            probs = {chosen: 1.0}

        return MoveDecision(
            move=chosen,
            probabilities=probs,
            confidence=round(conf_f, 4) if conf_f is not None else None,
            latency_ms=round(latency_ms, 2),
            input_tokens=in_tok,
            output_tokens=out_tok,
            total_tokens=tot_tok,
            retries=retries,
            extra={"mode": "1ply_choice" if self.difficulty == "normal" else "1ply_easy_sample"},
        )

    def _narrow_candidates(self, game: OthelloGame | ChessGame, legal: List[str], k: int) -> List[str]:
        if len(legal) <= k:
            return legal
        scored: List[Tuple[float, str]] = []
        if isinstance(game, OthelloGame):
            p = game.turn
            for m in legal:
                g2 = game.copy()
                g2.apply_move(m)
                scored.append((g2.heuristic_eval(p), m))
        else:
            pw = game.turn == "white"
            for m in legal:
                g2 = game.copy()
                g2.apply_move(m)
                scored.append((g2.heuristic_eval(pw), m))
        scored.sort(key=lambda x: x[0], reverse=True)
        return [m for _, m in scored[:k]]

    def _choose_hard_2ply(self, game: OthelloGame | ChessGame, legal: List[str]) -> MoveDecision:
        """2-ply lookahead:
        Step 1: 1-ply `choice` to obtain candidate prior & narrow beam to top-B moves.
        Step 2: Expand top-B moves x top-R opponent replies and evaluate all leaf positions
                using a single batched `score` request (strictly <= 1,000 questions).
        Step 3: Minimax backup (worst opponent reply per candidate move).
        """
        t0 = time.perf_counter()
        first = self._choose_1ply(game, legal)
        beam_size = min(DEFAULT_HARD_BEAM, len(legal))
        sorted_moves = sorted(first.probabilities.items(), key=lambda kv: kv[1], reverse=True)
        beam = [m for m, _ in sorted_moves[:beam_size]]
        for m in legal:
            if len(beam) >= beam_size:
                break
            if m not in beam:
                beam.append(m)

        # Build leaf summaries for batched score request
        leaves: List[Tuple[str, str, str]] = []  # (key, my_move, summary_line)
        key_to_move: Dict[str, str] = {}
        immediate_terminal: Dict[str, float] = {}

        is_othello = isinstance(game, OthelloGame)
        my_perspective = game.turn if is_othello else (game.turn == "white")

        for my_move in beam:
            g1 = game.copy()
            g1.apply_move(my_move)
            if g1.is_over:
                if g1.winner == "draw":
                    immediate_terminal[my_move] = 3.0
                elif (is_othello and ((g1.winner == "black" and my_perspective == 1) or (g1.winner == "white" and my_perspective == -1))) or (
                    not is_othello and ((g1.winner == "white" and my_perspective) or (g1.winner == "black" and not my_perspective))
                ):
                    immediate_terminal[my_move] = 6.0
                else:
                    immediate_terminal[my_move] = 0.0
                continue

            opp_legal = g1.legal_moves()
            if not opp_legal:
                opp_replies = ["PASS"] if is_othello else []
            else:
                opp_replies = self._narrow_candidates(g1, opp_legal, DEFAULT_HARD_OPP_REPLIES)

            for idx, opp_mv in enumerate(opp_replies):
                if len(leaves) >= MAX_QUESTIONS_PER_REQUEST:
                    break
                g2 = g1.copy()
                g2.apply_move(opp_mv)
                key = f"m_{my_move}_r_{idx}"
                if is_othello:
                    assert isinstance(g2, OthelloGame)
                    c = g2.counts()
                    summary = (
                        f"[{key}] After {my_move} then opp {opp_mv}: "
                        f"B={c['black']}, W={c['white']}, empty={c['empty']}.\n"
                        f"{board_to_ascii(g2.board)}"
                    )
                else:
                    assert isinstance(g2, ChessGame)
                    mat = g2.counts()
                    summary = (
                        f"[{key}] After {my_move} then opp {opp_mv}: "
                        f"FEN={g2.board.fen()} (mat W={mat['white_material']}, B={mat['black_material']})"
                    )
                leaves.append((key, my_move, summary))
                key_to_move[key] = my_move

        if not leaves:
            total_ms = (time.perf_counter() - t0) * 1000.0
            first.latency_ms = round(total_ms, 2)
            first.extra["mode"] = "2ply_terminal_only"
            return first

        if is_othello:
            me_str = "BLACK" if my_perspective == 1 else "WHITE"
            game_label = "Othello"
        else:
            me_str = "WHITE" if my_perspective else "BLACK"
            game_label = "Chess"

        shared_input = (
            f"Evaluate each candidate {game_label} position below from {me_str}'s perspective.\n\n"
            + "\n\n".join(s for _, _, s in leaves)
        )
        questions: Dict[str, Any] = {}
        for key, my_move, _ in leaves:
            questions[key] = {
                "type": "score",
                "instructions": f"How good is position [{key}] for {me_str}?",
                "criteria": SCORE_RUBRIC,
            }

        data, _, retries2 = self._post_decision(shared_input, questions)
        in2, out2, tot2 = _extract_usage(data)
        answers = data.get("answers") or {}

        move_scores_list: Dict[str, List[float]] = {m: [] for m in beam}
        for key, my_move, _ in leaves:
            ans = answers.get(key) or {}
            sc = ans.get("score")
            if sc is not None:
                move_scores_list[my_move].append(float(sc))

        # Minimax backup: pick worst reply score for each candidate move (with slight blend of 1-ply prior)
        final_scores: Dict[str, float] = {}
        for m in beam:
            if m in immediate_terminal:
                final_scores[m] = immediate_terminal[m]
            elif move_scores_list[m]:
                final_scores[m] = min(move_scores_list[m])
            else:
                final_scores[m] = 3.0

        probs = _softmax(final_scores, temperature=0.8)
        best_move = max(final_scores.items(), key=lambda kv: kv[1])[0]
        total_ms = (time.perf_counter() - t0) * 1000.0
        conf = probs.get(best_move, first.confidence)

        return MoveDecision(
            move=best_move,
            probabilities=probs,
            confidence=round(conf, 4) if conf is not None else None,
            latency_ms=round(total_ms, 2),
            input_tokens=first.input_tokens + in2,
            output_tokens=first.output_tokens + out2,
            total_tokens=first.total_tokens + tot2,
            retries=first.retries + retries2,
            extra={
                "mode": "2ply_beam_score",
                "beam_size": len(beam),
                "leaf_questions": len(leaves),
                "minimax_scores": {k: round(v, 3) for k, v in final_scores.items()},
                "prior_1ply_top": max(first.probabilities.items(), key=lambda kv: kv[1])[0]
                if first.probabilities else first.move,
            },
        )

    def choose_move(self, game: OthelloGame | ChessGame) -> MoveDecision:
        """Choose the next legal move for the current game state."""
        legal = game.legal_moves()
        if not legal:
            if isinstance(game, OthelloGame):
                return MoveDecision(
                    move="PASS",
                    probabilities={"PASS": 1.0},
                    confidence=1.0,
                    latency_ms=0.0,
                    extra={"mode": "forced_pass"},
                )
            raise ValueError("No legal chess moves available.")

        if len(legal) == 1:
            return MoveDecision(
                move=legal[0],
                probabilities={legal[0]: 1.0},
                confidence=1.0,
                latency_ms=0.0,
                extra={"mode": "forced_single_move"},
            )

        try:
            if self.difficulty == "hard":
                return self._choose_hard_2ply(game, legal)
            return self._choose_1ply(game, legal)
        except Exception as exc:
            # Deterministic fallback so a transient API issue doesn't corrupt the entire match
            fallback_move = self._narrow_candidates(game, legal, 1)[0]
            return MoveDecision(
                move=fallback_move,
                probabilities={fallback_move: 1.0},
                confidence=None,
                latency_ms=0.0,
                fallback_used=True,
                error=f"{type(exc).__name__}: {exc}",
                extra={"mode": "heuristic_fallback"},
            )
