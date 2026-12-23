"""Deterministic 8x8 Othello (Reversi) rules engine."""

from __future__ import annotations

from dataclasses import dataclass
from typing import List, Optional, Tuple

EMPTY = 0
BLACK = 1
WHITE = -1

COLUMNS = "ABCDEFGH"
DIRECTIONS: Tuple[Tuple[int, int], ...] = (
    (-1, -1), (-1, 0), (-1, 1),
    (0, -1),           (0, 1),
    (1, -1),  (1, 0),  (1, 1),
)


def coord_to_notation(row: int, col: int) -> str:
    """Convert 0-indexed (row, col) to standard Othello algebraic notation (e.g. 'D3')."""
    if not (0 <= row < 8 and 0 <= col < 8):
        raise ValueError(f"Invalid coordinate: ({row}, {col})")
    return f"{COLUMNS[col]}{row + 1}"


def notation_to_coord(move: str) -> Tuple[int, int]:
    """Convert standard notation (e.g. 'D3' or 'd3') to 0-indexed (row, col)."""
    s = move.strip().upper()
    if len(s) != 2 or s[0] not in COLUMNS or s[1] not in "12345678":
        raise ValueError(f"Invalid Othello move notation: {move!r}")
    col = COLUMNS.index(s[0])
    row = int(s[1]) - 1
    return row, col


def player_label(player: int) -> str:
    return "black" if player == BLACK else "white"


def board_to_matrix(board: List[List[int]]) -> List[List[int]]:
    """Return a deep copy of the 8x8 board matrix (0=empty, 1=black, -1=white)."""
    return [row[:] for row in board]


def board_to_ascii(board: List[List[int]]) -> str:
    """Render a compact ASCII board for prompts and debugging."""
    symbols = {EMPTY: ".", BLACK: "B", WHITE: "W"}
    lines = ["  A B C D E F G H"]
    for r in range(8):
        row_str = " ".join(symbols[board[r][c]] for c in range(8))
        lines.append(f"{r + 1} {row_str}")
    return "\n".join(lines)


@dataclass
class OthelloGame:
    """Mutable deterministic Othello game state."""

    board: List[List[int]]
    turn: int = BLACK
    move_count: int = 0
    consecutive_passes: int = 0
    is_over: bool = False
    winner: Optional[str] = None
    win_reason: Optional[str] = None

    @classmethod
    def new_game(cls) -> "OthelloGame":
        board = [[EMPTY for _ in range(8)] for _ in range(8)]
        board[3][3] = WHITE
        board[3][4] = BLACK
        board[4][3] = BLACK
        board[4][4] = WHITE
        return cls(board=board, turn=BLACK)

    def copy(self) -> "OthelloGame":
        return OthelloGame(
            board=board_to_matrix(self.board),
            turn=self.turn,
            move_count=self.move_count,
            consecutive_passes=self.consecutive_passes,
            is_over=self.is_over,
            winner=self.winner,
            win_reason=self.win_reason,
        )

    def flips_for_move(self, row: int, col: int, player: Optional[int] = None) -> List[Tuple[int, int]]:
        """Return list of opponent disc coordinates flipped by placing player's disc at (row, col)."""
        if not (0 <= row < 8 and 0 <= col < 8):
            return []
        if self.board[row][col] != EMPTY:
            return []
        p = self.turn if player is None else player
        opp = -p
        flips: List[Tuple[int, int]] = []
        for dr, dc in DIRECTIONS:
            line: List[Tuple[int, int]] = []
            r, c = row + dr, col + dc
            while 0 <= r < 8 and 0 <= c < 8 and self.board[r][c] == opp:
                line.append((r, c))
                r += dr
                c += dc
            if line and 0 <= r < 8 and 0 <= c < 8 and self.board[r][c] == p:
                flips.extend(line)
        return flips

    def legal_moves(self, player: Optional[int] = None) -> List[str]:
        """Return sorted list of legal move notations for player (empty list means pass)."""
        p = self.turn if player is None else player
        moves: List[str] = []
        for r in range(8):
            for c in range(8):
                if self.board[r][c] == EMPTY and self.flips_for_move(r, c, p):
                    moves.append(coord_to_notation(r, c))
        moves.sort()
        return moves

    def counts(self) -> dict[str, int]:
        black = 0
        white = 0
        empty = 0
        for r in range(8):
            for c in range(8):
                v = self.board[r][c]
                if v == BLACK:
                    black += 1
                elif v == WHITE:
                    white += 1
                else:
                    empty += 1
        return {"black": black, "white": white, "empty": empty}

    def snapshot(self) -> dict:
        """Return a JSON-serializable board snapshot for replay logging."""
        return {
            "matrix": board_to_matrix(self.board),
            "counts": self.counts(),
            "turn": player_label(self.turn),
        }

    def apply_move(self, move: str) -> List[str]:
        """Apply a move notation or 'PASS'. Returns list of flipped coordinates as notations."""
        if self.is_over:
            raise ValueError("Cannot apply move: game is already over.")

        norm = move.strip().upper()
        legal = self.legal_moves(self.turn)

        if norm == "PASS":
            if legal:
                raise ValueError(f"Illegal PASS: legal moves exist: {legal}")
            self.consecutive_passes += 1
            self.move_count += 1
            self.turn = -self.turn
            if self.consecutive_passes >= 2 or self.counts()["empty"] == 0:
                self._finalize()
            return []

        if norm not in legal:
            raise ValueError(f"Illegal Othello move {move!r} for {player_label(self.turn)}. Legal: {legal}")

        row, col = notation_to_coord(norm)
        flips = self.flips_for_move(row, col, self.turn)
        self.board[row][col] = self.turn
        for fr, fc in flips:
            self.board[fr][fc] = self.turn

        self.consecutive_passes = 0
        self.move_count += 1
        self.turn = -self.turn

        # Check end conditions: board full or neither player has a legal move
        c = self.counts()
        if c["empty"] == 0 or c["black"] == 0 or c["white"] == 0:
            self._finalize()
        elif not self.legal_moves(self.turn) and not self.legal_moves(-self.turn):
            self._finalize()

        return [coord_to_notation(r, c) for r, c in flips]

    def _finalize(self) -> None:
        self.is_over = True
        c = self.counts()
        if c["black"] > c["white"]:
            self.winner = "black"
        elif c["white"] > c["black"]:
            self.winner = "white"
        else:
            self.winner = "draw"

        if c["black"] == 0 or c["white"] == 0:
            self.win_reason = "wipeout"
        elif c["empty"] == 0:
            self.win_reason = "board_full" if self.winner != "draw" else "draw_board_full"
        else:
            self.win_reason = "double_pass" if self.winner != "draw" else "draw_double_pass"

    def render_prompt(self, legal: Optional[List[str]] = None) -> str:
        """Compact state representation suitable for AI prompts."""
        c = self.counts()
        moves = self.legal_moves() if legal is None else legal
        return (
            f"Game: Othello (8x8)\n"
            f"Turn: {player_label(self.turn).upper()} ({'B' if self.turn == BLACK else 'W'})\n"
            f"Discs: Black={c['black']}, White={c['white']}, Empty={c['empty']}\n"
            f"Board:\n{board_to_ascii(self.board)}\n"
            f"Legal moves: {', '.join(moves) if moves else 'PASS'}"
        )

    def heuristic_eval(self, perspective: int) -> float:
        """Simple deterministic positional evaluation in [-1, 1] for tie-breaking/fallback."""
        weights = (
            (100, -25, 10, 5, 5, 10, -25, 100),
            (-25, -50, -2, -2, -2, -2, -50, -25),
            (10, -2, 1, 1, 1, 1, -2, 10),
            (5, -2, 1, 0, 0, 1, -2, 5),
            (5, -2, 1, 0, 0, 1, -2, 5),
            (10, -2, 1, 1, 1, 1, -2, 10),
            (-25, -50, -2, -2, -2, -2, -50, -25),
            (100, -25, 10, 5, 5, 10, -25, 100),
        )
        score = 0.0
        for r in range(8):
            for c in range(8):
                score += weights[r][c] * self.board[r][c] * perspective
        mob_self = len(self.legal_moves(perspective))
        mob_opp = len(self.legal_moves(-perspective))
        score += 3.0 * (mob_self - mob_opp)
        # Squash smoothly into [-1, 1]
        return max(-1.0, min(1.0, score / 250.0))
