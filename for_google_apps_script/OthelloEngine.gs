/**
 * Deterministic 8x8 Othello (Reversi) rules engine for Google Apps Script (V8).
 * Pure JavaScript with zero SpreadsheetApp or GAS service dependencies.
 * Mirrors src/engine/othello.py.
 */

const OTHELLO_EMPTY = 0;
const OTHELLO_BLACK = 1;
const OTHELLO_WHITE = -1;
const OTHELLO_COLUMNS = 'ABCDEFGH';

const OTHELLO_DIRECTIONS = [
  [-1, -1], [-1, 0], [-1, 1],
  [0, -1],           [0, 1],
  [1, -1],  [1, 0],  [1, 1],
];

const OTHELLO_POSITIONAL_WEIGHTS = [
  [100, -25, 10, 5, 5, 10, -25, 100],
  [-25, -50, -2, -2, -2, -2, -50, -25],
  [10, -2, 1, 1, 1, 1, -2, 10],
  [5, -2, 1, 0, 0, 1, -2, 5],
  [5, -2, 1, 0, 0, 1, -2, 5],
  [10, -2, 1, 1, 1, 1, -2, 10],
  [-25, -50, -2, -2, -2, -2, -50, -25],
  [100, -25, 10, 5, 5, 10, -25, 100],
];

const OthelloEngine = {
  /**
   * Create a deep copy of an 8x8 board matrix.
   * @param {number[][]} board
   * @return {number[][]}
   */
  cloneBoard(board) {
    return board.map((row) => row.slice());
  },

  /**
   * Create a fresh starting Othello game state.
   * @return {Object}
   */
  newGame() {
    const board = [];
    for (let r = 0; r < 8; r++) {
      const row = [];
      for (let c = 0; c < 8; c++) {
        row.push(OTHELLO_EMPTY);
      }
      board.push(row);
    }
    board[3][3] = OTHELLO_WHITE;
    board[3][4] = OTHELLO_BLACK;
    board[4][3] = OTHELLO_BLACK;
    board[4][4] = OTHELLO_WHITE;

    return {
      board: board,
      turn: OTHELLO_BLACK,
      moveCount: 0,
      consecutivePasses: 0,
      isOver: false,
      winner: null,
      winReason: null,
    };
  },

  /**
   * Deep-clone a game state object.
   * @param {Object} state
   * @return {Object}
   */
  cloneState(state) {
    return {
      board: this.cloneBoard(state.board),
      turn: state.turn,
      moveCount: state.moveCount,
      consecutivePasses: state.consecutivePasses,
      isOver: Boolean(state.isOver),
      winner: state.winner === undefined ? null : state.winner,
      winReason: state.winReason === undefined ? null : state.winReason,
    };
  },

  /**
   * Convert 0-indexed (row, col) to standard algebraic notation (e.g. 'D3').
   * @param {number} row
   * @param {number} col
   * @return {string}
   */
  coordToNotation(row, col) {
    if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || row >= 8 || col < 0 || col >= 8) {
      throw new Error('Invalid coordinate: (' + row + ', ' + col + ')');
    }
    return OTHELLO_COLUMNS[col] + String(row + 1);
  },

  /**
   * Convert standard algebraic notation (e.g. 'D3' or 'd3') to { row, col }.
   * @param {string} move
   * @return {{row: number, col: number}}
   */
  notationToCoord(move) {
    if (typeof move !== 'string') {
      throw new Error('Invalid Othello move notation: ' + String(move));
    }
    const s = move.trim().toUpperCase();
    if (s.length !== 2) {
      throw new Error('Invalid Othello move notation: ' + JSON.stringify(move));
    }
    const col = OTHELLO_COLUMNS.indexOf(s[0]);
    const rowChar = s[1];
    if (col === -1 || '12345678'.indexOf(rowChar) === -1) {
      throw new Error('Invalid Othello move notation: ' + JSON.stringify(move));
    }
    const row = Number(rowChar) - 1;
    return { row: row, col: col };
  },

  /**
   * Return human-readable label for a player integer.
   * @param {number} player
   * @return {string}
   */
  playerLabel(player) {
    return player === OTHELLO_BLACK ? 'black' : 'white';
  },

  /**
   * Return list of opponent disc coordinates [row, col] flipped by placing player's disc at (row, col).
   * @param {number[][]} board
   * @param {number} row
   * @param {number} col
   * @param {number} player
   * @return {number[][]}
   */
  flipsForMove(board, row, col, player) {
    if (row < 0 || row >= 8 || col < 0 || col >= 8) {
      return [];
    }
    if (board[row][col] !== OTHELLO_EMPTY) {
      return [];
    }
    const opp = -player;
    const flips = [];

    for (let i = 0; i < OTHELLO_DIRECTIONS.length; i++) {
      const dr = OTHELLO_DIRECTIONS[i][0];
      const dc = OTHELLO_DIRECTIONS[i][1];
      const line = [];
      let r = row + dr;
      let c = col + dc;

      while (r >= 0 && r < 8 && c >= 0 && c < 8 && board[r][c] === opp) {
        line.push([r, c]);
        r += dr;
        c += dc;
      }

      if (line.length > 0 && r >= 0 && r < 8 && c >= 0 && c < 8 && board[r][c] === player) {
        for (let j = 0; j < line.length; j++) {
          flips.push(line[j]);
        }
      }
    }

    return flips;
  },

  /**
   * Return sorted list of legal move notations for the given player (empty array means PASS).
   * @param {number[][]} board
   * @param {number} player
   * @return {string[]}
   */
  getLegalMoves(board, player) {
    const moves = [];
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        if (board[r][c] === OTHELLO_EMPTY && this.flipsForMove(board, r, c, player).length > 0) {
          moves.push(this.coordToNotation(r, c));
        }
      }
    }
    moves.sort();
    return moves;
  },

  /**
   * Count black, white, and empty squares on the board.
   * @param {number[][]} board
   * @return {{black: number, white: number, empty: number}}
   */
  countDiscs(board) {
    let black = 0;
    let white = 0;
    let empty = 0;
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const v = board[r][c];
        if (v === OTHELLO_BLACK) {
          black++;
        } else if (v === OTHELLO_WHITE) {
          white++;
        } else {
          empty++;
        }
      }
    }
    return { black: black, white: white, empty: empty };
  },

  /**
   * Finalize a finished game state in place (internal helper).
   * @param {Object} state
   */
  _finalize(state) {
    state.isOver = true;
    const counts = this.countDiscs(state.board);
    if (counts.black > counts.white) {
      state.winner = 'black';
    } else if (counts.white > counts.black) {
      state.winner = 'white';
    } else {
      state.winner = 'draw';
    }

    if (counts.black === 0 || counts.white === 0) {
      state.winReason = 'wipeout';
    } else if (counts.empty === 0) {
      state.winReason = state.winner !== 'draw' ? 'board_full' : 'draw_board_full';
    } else {
      state.winReason = state.winner !== 'draw' ? 'double_pass' : 'draw_double_pass';
    }
  },

  /**
   * Apply a move notation (e.g. 'D3') or 'PASS' immutably.
   * Returns { state, flipped, passed }.
   * @param {Object} state
   * @param {string} move
   * @return {{state: Object, flipped: string[], passed: boolean}}
   */
  applyMove(state, move) {
    if (state.isOver) {
      throw new Error('Cannot apply move: game is already over.');
    }
    if (typeof move !== 'string') {
      throw new Error('Invalid move: expected string notation or PASS.');
    }

    const next = this.cloneState(state);
    const norm = move.trim().toUpperCase();
    const legal = this.getLegalMoves(next.board, next.turn);

    if (norm === 'PASS') {
      if (legal.length > 0) {
        throw new Error('Illegal PASS: legal moves exist: ' + legal.join(', '));
      }
      next.consecutivePasses += 1;
      next.moveCount += 1;
      next.turn = -next.turn;
      if (next.consecutivePasses >= 2 || this.countDiscs(next.board).empty === 0) {
        this._finalize(next);
      }
      return { state: next, flipped: [], passed: true };
    }

    if (legal.indexOf(norm) === -1) {
      throw new Error(
        'Illegal Othello move ' + JSON.stringify(move) +
        ' for ' + this.playerLabel(next.turn) +
        '. Legal: ' + legal.join(', ')
      );
    }

    const coord = this.notationToCoord(norm);
    const flips = this.flipsForMove(next.board, coord.row, coord.col, next.turn);
    next.board[coord.row][coord.col] = next.turn;
    for (let i = 0; i < flips.length; i++) {
      next.board[flips[i][0]][flips[i][1]] = next.turn;
    }

    next.consecutivePasses = 0;
    next.moveCount += 1;
    next.turn = -next.turn;

    const counts = this.countDiscs(next.board);
    if (counts.empty === 0 || counts.black === 0 || counts.white === 0) {
      this._finalize(next);
    } else if (
      this.getLegalMoves(next.board, next.turn).length === 0 &&
      this.getLegalMoves(next.board, -next.turn).length === 0
    ) {
      this._finalize(next);
    }

    const flippedNotations = flips.map((pair) => this.coordToNotation(pair[0], pair[1]));
    return { state: next, flipped: flippedNotations, passed: false };
  },

  /**
   * Deterministic positional evaluation in [-1, 1] for tie-breaking, fallback, and beam narrowing.
   * Uses the positional weights table and mobility from src/engine/othello.py, plus disc
   * difference in the endgame (empty <= 12).
   * @param {number[][]} board
   * @param {number} player
   * @return {number}
   */
  heuristicEval(board, player) {
    let score = 0.0;
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        score += OTHELLO_POSITIONAL_WEIGHTS[r][c] * board[r][c] * player;
      }
    }

    const mobSelf = this.getLegalMoves(board, player).length;
    const mobOpp = this.getLegalMoves(board, -player).length;
    score += 3.0 * (mobSelf - mobOpp);

    const counts = this.countDiscs(board);
    if (counts.empty <= 12) {
      const discDiff = (counts.black - counts.white) * player;
      if (counts.empty === 0) {
        if (discDiff > 0) return 1.0;
        if (discDiff < 0) return -1.0;
        return 0.0;
      }
      score += 4.0 * discDiff;
    }

    const normalized = score / 250.0;
    if (normalized > 1.0) return 1.0;
    if (normalized < -1.0) return -1.0;
    return normalized;
  },

  /**
   * Render a compact ASCII board for AI prompts and debugging.
   * @param {number[][]} board
   * @return {string}
   */
  boardToAscii(board) {
    const lines = ['  A B C D E F G H'];
    for (let r = 0; r < 8; r++) {
      const cells = [];
      for (let c = 0; c < 8; c++) {
        const v = board[r][c];
        if (v === OTHELLO_BLACK) {
          cells.push('B');
        } else if (v === OTHELLO_WHITE) {
          cells.push('W');
        } else {
          cells.push('.');
        }
      }
      lines.push(String(r + 1) + ' ' + cells.join(' '));
    }
    return lines.join('\n');
  },

  /**
   * Render a compact state representation suitable for AI prompts.
   * @param {Object} state
   * @param {string[]=} legalMoves
   * @return {string}
   */
  renderPrompt(state, legalMoves) {
    const counts = this.countDiscs(state.board);
    const moves = Array.isArray(legalMoves) ? legalMoves : this.getLegalMoves(state.board, state.turn);
    const turnStr = this.playerLabel(state.turn).toUpperCase();
    const turnSym = state.turn === OTHELLO_BLACK ? 'B' : 'W';
    const legalStr = moves.length > 0 ? moves.join(', ') : 'PASS';

    return [
      'Game: Othello (8x8)',
      'Turn: ' + turnStr + ' (' + turnSym + ')',
      'Discs: Black=' + counts.black + ', White=' + counts.white + ', Empty=' + counts.empty,
      'Board:',
      this.boardToAscii(state.board),
      'Legal moves: ' + legalStr,
    ].join('\n');
  },

  /**
   * Serialize a game state to a JSON string.
   * @param {Object} state
   * @return {string}
   */
  serializeState(state) {
    return JSON.stringify({
      board: this.cloneBoard(state.board),
      turn: state.turn,
      moveCount: state.moveCount,
      consecutivePasses: state.consecutivePasses,
      isOver: Boolean(state.isOver),
      winner: state.winner === undefined ? null : state.winner,
      winReason: state.winReason === undefined ? null : state.winReason,
    });
  },

  /**
   * Deserialize and validate a game state JSON string.
   * @param {string} json
   * @return {Object}
   */
  deserializeState(json) {
    if (typeof json !== 'string' || !json.trim()) {
      throw new Error('Cannot deserialize empty Othello state.');
    }
    const parsed = JSON.parse(json);
    if (!parsed || !Array.isArray(parsed.board) || parsed.board.length !== 8) {
      throw new Error('Invalid serialized Othello board: expected 8 rows.');
    }
    for (let r = 0; r < 8; r++) {
      if (!Array.isArray(parsed.board[r]) || parsed.board[r].length !== 8) {
        throw new Error('Invalid serialized Othello board: row ' + r + ' must have 8 columns.');
      }
      for (let c = 0; c < 8; c++) {
        const v = parsed.board[r][c];
        if (v !== OTHELLO_EMPTY && v !== OTHELLO_BLACK && v !== OTHELLO_WHITE) {
          throw new Error('Invalid board cell value at (' + r + ', ' + c + '): ' + v);
        }
      }
    }
    if (parsed.turn !== OTHELLO_BLACK && parsed.turn !== OTHELLO_WHITE) {
      throw new Error('Invalid serialized turn value: ' + parsed.turn);
    }

    return {
      board: this.cloneBoard(parsed.board),
      turn: parsed.turn,
      moveCount: Number.isInteger(parsed.moveCount) ? parsed.moveCount : 0,
      consecutivePasses: Number.isInteger(parsed.consecutivePasses) ? parsed.consecutivePasses : 0,
      isOver: Boolean(parsed.isOver),
      winner: parsed.winner === undefined ? null : parsed.winner,
      winReason: parsed.winReason === undefined ? null : parsed.winReason,
    };
  },
};
