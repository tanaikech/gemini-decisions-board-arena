"""Standard Gemini generateContent player for Othello and Chess.

Supports Easy / Normal / Hard via prompt guidance, temperature, and optional thinkingConfig,
structured JSON parsing, and up to 3 retries with error feedback on illegal moves.
"""

from __future__ import annotations

import json
import os
import random
import re
import time
from typing import Any, Dict, List, Optional, Tuple

import httpx

from src.ai.decisions_player import MoveDecision
from src.engine.chess_game import ChessGame
from src.engine.othello import OthelloGame

GENERATE_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models"


def _extract_gen_usage(resp_json: Dict[str, Any]) -> Tuple[int, int, int]:
    usage = resp_json.get("usageMetadata") or {}
    in_tok = int(usage.get("promptTokenCount") or 0)
    out_tok = int(usage.get("candidatesTokenCount") or 0)
    thoughts_tok = int(usage.get("thoughtsTokenCount") or 0)
    tot_tok = int(usage.get("totalTokenCount") or (in_tok + out_tok + thoughts_tok))
    return in_tok, out_tok + thoughts_tok, tot_tok


def _extract_text(resp_json: Dict[str, Any]) -> str:
    candidates = resp_json.get("candidates") or []
    if not candidates:
        return ""
    parts = ((candidates[0].get("content") or {}).get("parts")) or []
    texts = [p.get("text", "") for p in parts if not p.get("thought")]
    return "\n".join(texts).strip()


def _parse_move_from_text(text: str, legal: List[str], is_othello: bool) -> Optional[str]:
    if not text:
        return None
    # Try JSON first
    json_match = re.search(r"\{.*?\}", text, re.DOTALL)
    if json_match:
        try:
            obj = json.loads(json_match.group(0))
            mv = str(obj.get("move", "")).strip()
            norm = mv.upper() if is_othello else mv
            if norm in legal:
                return norm
            # case-insensitive fallback
            for l in legal:
                if l.lower() == mv.lower():
                    return l
        except Exception:
            pass
    # Fallback regex scan against legal moves (prefer exact token matches)
    tokens = re.findall(r"[A-Za-z0-9]+", text)
    legal_map = {l.lower(): l for l in legal}
    for tok in reversed(tokens):
        if tok.lower() in legal_map:
            return legal_map[tok.lower()]
    return None


def _parse_confidence(text: str) -> Optional[float]:
    json_match = re.search(r"\{.*?\}", text, re.DOTALL)
    if not json_match:
        return None
    try:
        obj = json.loads(json_match.group(0))
        c = obj.get("confidence")
        if c is not None:
            val = float(c)
            if 0.0 <= val <= 1.0:
                return round(val, 4)
    except Exception:
        pass
    return None


class GenPlayer:
    """Standard generateContent API player with illegal-move retry tracking."""

    def __init__(
        self,
        model_id: str = "gemini-3.8-flash",
        difficulty: str = "normal",
        api_key: Optional[str] = None,
        timeout: float = 60.0,
        max_illegal_retries: int = 3,
        max_http_retries: int = 3,
        seed: Optional[int] = None,
        client: Optional[httpx.Client] = None,
        max_output_tokens_override: Optional[int] = None,
        thinking_config_override: Optional[Dict[str, Any]] = None,
    ) -> None:
        self.model_id = model_id
        self.difficulty = difficulty.lower()
        if self.difficulty not in ("easy", "normal", "hard"):
            raise ValueError(f"Invalid difficulty: {difficulty!r}")
        self._api_key = api_key if api_key is not None else os.environ.get("GEMINI_API_KEY", "")
        self.timeout = timeout
        self.max_illegal_retries = max_illegal_retries
        self.max_http_retries = max_http_retries
        self.rng = random.Random(seed)
        self._external_client = client
        self._client = client or httpx.Client(timeout=timeout)
        self.max_output_tokens_override = max_output_tokens_override
        self.thinking_config_override = thinking_config_override

    def close(self) -> None:
        if self._external_client is None:
            self._client.close()

    def _difficulty_config(self) -> Tuple[str, Dict[str, Any]]:
        if self.difficulty == "easy":
            instr = "Play casually and quickly. Pick a reasonable legal move."
            gen_cfg: Dict[str, Any] = {"temperature": 1.0, "maxOutputTokens": 256}
        elif self.difficulty == "normal":
            instr = "Play solidly. Consider mobility, piece safety, and basic tactics before choosing."
            gen_cfg = {"temperature": 0.2, "maxOutputTokens": 512}
        else:
            instr = "Play as strongly as possible. Calculate opponent replies, endgame parity, and tactical threats carefully."
            gen_cfg = {"temperature": 0.0, "maxOutputTokens": 1024}
        if self.max_output_tokens_override is not None:
            gen_cfg["maxOutputTokens"] = int(self.max_output_tokens_override)
        if self.thinking_config_override is not None:
            gen_cfg["thinkingConfig"] = dict(self.thinking_config_override)
        return instr, gen_cfg

    def _call_generate(self, prompt: str) -> Tuple[Dict[str, Any], float, int]:
        if not self._api_key:
            raise RuntimeError("GEMINI_API_KEY is not set in environment.")
        url = f"{GENERATE_BASE_URL}/{self.model_id}:generateContent"
        headers = {
            "x-goog-api-key": self._api_key,
            "Content-Type": "application/json",
        }
        _, gen_cfg = self._difficulty_config()
        payload: Dict[str, Any] = {
            "contents": [{"role": "user", "parts": [{"text": prompt}]}],
            "generationConfig": {
                **gen_cfg,
                "responseMimeType": "application/json",
            },
        }
        retries = 0
        t0 = time.perf_counter()
        for attempt in range(self.max_http_retries + 1):
            try:
                resp = self._client.post(url, headers=headers, json=payload, timeout=self.timeout)
                if resp.status_code in (429, 500, 502, 503, 504) and attempt < self.max_http_retries:
                    retries += 1
                    time.sleep(min(12.0, (2 ** attempt) * 0.75 + self.rng.random() * 0.25))
                    continue
                resp.raise_for_status()
                return resp.json(), (time.perf_counter() - t0) * 1000.0, retries
            except (httpx.TimeoutException, httpx.TransportError):
                if attempt < self.max_http_retries:
                    retries += 1
                    time.sleep(min(12.0, (2 ** attempt) * 0.75 + self.rng.random() * 0.25))
                    continue
                raise
        raise RuntimeError("generateContent failed after retries.")

    def choose_move(self, game: OthelloGame | ChessGame) -> MoveDecision:
        legal = game.legal_moves()
        is_othello = isinstance(game, OthelloGame)
        if not legal:
            if is_othello:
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

        instr, _ = self._difficulty_config()
        base_prompt = (
            f"{game.render_prompt(legal)}\n\n"
            f"Instructions: {instr}\n"
            f'Respond with ONLY a JSON object: {{"move": "<legal_move>", "confidence": 0.0_to_1.0}}'
        )

        t0 = time.perf_counter()
        total_in = 0
        total_out = 0
        total_tok = 0
        http_retries = 0
        illegal_attempts = 0
        feedback = ""
        last_err: Optional[str] = None

        for attempt in range(self.max_illegal_retries + 1):
            prompt = base_prompt + feedback
            try:
                data, _, r = self._call_generate(prompt)
                http_retries += r
                in_t, out_t, tot_t = _extract_gen_usage(data)
                total_in += in_t
                total_out += out_t
                total_tok += tot_t
                text = _extract_text(data)
                mv = _parse_move_from_text(text, legal, is_othello)
                if mv is not None:
                    conf = _parse_confidence(text)
                    latency_ms = (time.perf_counter() - t0) * 1000.0
                    return MoveDecision(
                        move=mv,
                        probabilities={mv: 1.0},
                        confidence=conf,
                        latency_ms=round(latency_ms, 2),
                        input_tokens=total_in,
                        output_tokens=total_out,
                        total_tokens=total_tok,
                        retries=http_retries + illegal_attempts,
                        illegal_attempts=illegal_attempts,
                        extra={"mode": f"generate_{self.difficulty}", "attempts": attempt + 1},
                    )
                illegal_attempts += 1
                feedback = (
                    f"\n\nYour previous reply ({text[:120]!r}) did not contain a legal move. "
                    f"You MUST choose exactly one of: {', '.join(legal)}"
                )
            except Exception as exc:
                last_err = f"{type(exc).__name__}: {exc}"
                break

        # Fallback to deterministic first legal move (or random on easy)
        fallback_move = self.rng.choice(legal) if self.difficulty == "easy" else legal[0]
        latency_ms = (time.perf_counter() - t0) * 1000.0
        return MoveDecision(
            move=fallback_move,
            probabilities={fallback_move: 1.0},
            confidence=None,
            latency_ms=round(latency_ms, 2),
            input_tokens=total_in,
            output_tokens=total_out,
            total_tokens=total_tok,
            retries=http_retries + illegal_attempts,
            illegal_attempts=illegal_attempts,
            fallback_used=True,
            error=last_err or f"Exhausted {self.max_illegal_retries + 1} attempts without a legal move.",
            extra={"mode": "illegal_fallback"},
        )
