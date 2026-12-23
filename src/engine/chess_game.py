"""Deterministic Chess engine wrapping python-chess with max-ply adjudication."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Dict, List, Optional

import chess
import chess.pgn

DEFAULT_MAX_PLY = 160

PIECE_VALUES: Dict[int, int] = {
    chess.PAWN: 1,
    chess.KNIGHT: 3,
    chess.BISHOP: 3,
    chess.ROOK: 5,
    chess.QUEEN: 9,
    chess.KING: 0,
}


def board_to_piece_map(board: chess.Board) -> Dict[str, str]:
    """Return mapping of algebraic square -> FEN piece symbol (e.g. {'e1': 'K', 'e8': 'k'})."""
    return {
        chess.square_name(sq): piece.symbol()
        for sq, piece in board.piece_map().items()
    }


def material_counts(board: chess.Board) -> Dict[str, int]:
    """Return material point totals and piece counts for white and black."""
    white_mat = 0
    black_mat = 0
    white_pieces = 0
    black_pieces = 0
    for piece in board.piece_map().values():
        val = PIECE_VALUES[piece.piece_type]
        if piece.color == chess.WHITE:
            white_mat += val
            white_pieces += 1
        else:
            black_mat += val
            black_pieces += 1
    return {
        "white_material": white_mat,
        "black_material": black_mat,
        "white_pieces": white_pieces,
        "black_pieces": black_pieces,
    }


def turn_label(board: chess.Board) -> str:
    return "white" if board.turn == chess.WHITE else "black"


@dataclass
class ChessGame:
    """Mutable Chess game state backed by python-chess."""

    board: chess.Board = field(default_factory=chess.Board)
    max_ply: int = DEFAULT_MAX_PLY
    is_over: bool = False
    winner: Optional[str] = None
    win_reason: Optional[str] = None
    uci_history: List[str] = field(default_factory=list)
    san_history: List[str] = field(default_factory=list)

    @classmethod
    def new_game(cls, max_ply: int = DEFAULT_MAX_PLY) -> "ChessGame":
        return cls(board=chess.Board(), max_ply=max_ply)

    def copy(self) -> "ChessGame":
        return ChessGame(
            board=self.board.copy(stack=True),
            max_ply=self.max_ply,
            is_over=self.is_over,
            winner=self.winner,
            win_reason=self.win_reason,
            uci_history=self.uci_history[:],
            san_history=self.san_history[:],
        )

    @property
    def move_count(self) -> int:
        return len(self.uci_history)

    @property
    def turn(self) -> str:
        return turn_label(self.board)

    def legal_moves(self) -> List[str]:
        """Return sorted list of legal moves in UCI notation."""
        return sorted(m.uci() for m in self.board.legal_moves)

    def legal_moves_san(self) -> List[str]:
        """Return list of legal moves in SAN notation."""
        return sorted(self.board.san(m) for m in self.board.legal_moves)

    def counts(self) -> Dict[str, int]:
        return material_counts(self.board)

    def snapshot(self) -> dict:
        """Return a JSON-serializable board snapshot for replay logging."""
        return {
            "fen": self.board.fen(),
            "pieces": board_to_piece_map(self.board),
            "counts": self.counts(),
            "turn": self.turn,
            "in_check": self.board.is_check(),
            "ply": self.move_count,
        }

    def _parse_move(self, move_str: str) -> chess.Move:
        s = move_str.strip()
        try:
            mv = chess.Move.from_uci(s)
            if mv in self.board.legal_moves:
                return mv
        except ValueError:
            pass
        try:
            mv = self.board.parse_san(s)
            if mv in self.board.legal_moves:
                return mv
        except ValueError:
            pass
        raise ValueError(
            f"Illegal Chess move {move_str!r} for {self.turn}. "
            f"Legal UCI moves ({self.board.legal_moves.count()}): {self.legal_moves()[:15]}"
        )

    def apply_move(self, move_str: str) -> str:
        """Apply a UCI or SAN move. Returns the canonical UCI notation applied."""
        if self.is_over:
            raise ValueError("Cannot apply move: game is already over.")

        mv = self._parse_move(move_str)
        san = self.board.san(mv)
        uci = mv.uci()
        self.board.push(mv)
        self.uci_history.append(uci)
        self.san_history.append(san)
        self._check_termination()
        return uci

    def _check_termination(self) -> None:
        if self.board.is_checkmate():
            self.is_over = True
            # Side to move is checkmated, so previous mover won
            self.winner = "black" if self.board.turn == chess.WHITE else "white"
            self.win_reason = "checkmate"
        elif self.board.is_stalemate():
            self.is_over = True
            self.winner = "draw"
            self.win_reason = "stalemate"
        elif self.board.is_insufficient_material():
            self.is_over = True
            self.winner = "draw"
            self.win_reason = "insufficient_material"
        elif self.board.can_claim_fifty_moves() or self.board.is_fifty_moves():
            self.is_over = True
            self.winner = "draw"
            self.win_reason = "fifty_move_rule"
        elif self.board.can_claim_threefold_repetition() or self.board.is_repetition(3):
            self.is_over = True
            self.winner = "draw"
            self.win_reason = "threefold_repetition"
        elif self.move_count >= self.max_ply:
            self.is_over = True
            mat = self.counts()
            diff = mat["white_material"] - mat["black_material"]
            if diff > 0:
                self.winner = "white"
                self.win_reason = "max_ply_material_advantage"
            elif diff < 0:
                self.winner = "black"
                self.win_reason = "max_ply_material_advantage"
            else:
                self.winner = "draw"
                self.win_reason = "max_ply_draw"

    def to_pgn(
        self,
        white_name: str = "White",
        black_name: str = "Black",
        event: str = "Gemini Decisions API Benchmark",
        date_str: str = "????.??.??",
    ) -> str:
        """Export the game history as standard PGN."""
        game = chess.pgn.Game()
        game.headers["Event"] = event
        game.headers["Date"] = date_str
        game.headers["White"] = white_name
        game.headers["Black"] = black_name
        if self.winner == "white":
            game.headers["Result"] = "1-0"
        elif self.winner == "black":
            game.headers["Result"] = "0-1"
        elif self.winner == "draw":
            game.headers["Result"] = "1/2-1/2"
        else:
            game.headers["Result"] = "*"
        if self.win_reason:
            game.headers["Termination"] = self.win_reason

        node = game
        for uci in self.uci_history:
            node = node.add_variation(chess.Move.from_uci(uci))
        exporter = chess.pgn.StringExporter(headers=True, variations=False, comments=False)
        return game.accept(exporter)

    def render_prompt(self, legal: Optional[List[str]] = None) -> str:
        """Compact state representation suitable for AI prompts."""
        moves = self.legal_moves() if legal is None else legal
        mat = self.counts()
        recent = " ".join(self.san_history[-10:]) if self.san_history else "(start)"
        return (
            f"Game: Chess\n"
            f"Turn: {self.turn.upper()} | Ply: {self.move_count}/{self.max_ply}\n"
            f"In check: {'yes' if self.board.is_check() else 'no'}\n"
            f"Material: White={mat['white_material']}, Black={mat['black_material']}\n"
            f"FEN: {self.board.fen()}\n"
            f"Recent SAN: {recent}\n"
            f"Board:\n{self.board}\n"
            f"Legal UCI moves ({len(moves)}): {', '.join(moves)}"
        )

    def heuristic_eval(self, perspective_white: bool) -> float:
        """Simple material + mobility heuristic in [-1, 1] for beam narrowing/fallback."""
        if self.board.is_checkmate():
            return -1.0 if (self.board.turn == chess.WHITE) == perspective_white else 1.0
        if self.board.is_stalemate() or self.board.is_insufficient_material():
            return 0.0
        mat = self.counts()
        diff = mat["white_material"] - mat["black_material"]
        if not perspective_white:
            diff = -diff
        return max(-1.0, min(1.0, diff / 20.0))
