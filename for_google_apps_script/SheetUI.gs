/**
 * @fileoverview Google Sheets UI renderer and telemetry visualizer for Othello.
 * Runtime: Google Apps Script V8 (no external imports or modules).
 *
 * Sheet layout ("Othello"):
 * - Board grid: B3:I10 (8x8)
 * - Column labels (A-H): B2:I2 and B11:I11
 * - Row labels (1-8): A3:A10 and J3:J10
 * - Sidebar panel (columns L-P):
 *   - L2:P2   Header: Settings & Controls
 *   - L3      "Mode"     | M3:P3 Mode dropdown
 *   - L4      "Black"    | M4:N4 Black Player dropdown | O4:P4 Black Difficulty dropdown
 *   - L5      "White"    | M5:N5 White Player dropdown | O5:P5 White Difficulty dropdown
 *   - L6      "New Game" | M6 Checkbox (false) | N6 "Continue AI" | O6 Checkbox (false) | P6 Hint
 *   - L7:P7   Header: Game Status
 *   - M8      Status message
 *   - M9      Current Turn
 *   - M10     Score
 *   - M11     Move Count
 *   - L13:P13 Header: AI Telemetry
 *   - M14     Last Latency (ms)
 *   - M15     Last Input Tokens
 *   - M16     Last Mode / API Calls
 *   - M17     Cumulative Input Tokens
 *   - M18     Cumulative Est. Cost (USD)
 *   - M19     Total Retries / Fallbacks
 *   - L20:P20 Header: Top 5 Candidate Probabilities
 *   - L21:P21 Subheaders: L21=Move, M21=Prob, N21:P21 merged chart header
 *   - L22:P26 Rank 1-5: move in L, probability in M (0.00%), SPARKLINE bar in merged N:P
 */

const SHEET_CONFIG = {
  SHEET_NAME: 'Othello',

  // Board geometry (1-indexed spreadsheet coordinates)
  BOARD_SIZE: 8,
  BOARD_START_ROW: 3,
  BOARD_END_ROW: 10,
  BOARD_START_COL: 2, // Column B
  BOARD_END_COL: 9,   // Column I
  BOARD_RANGE_A1: 'B3:I10',

  COLUMNS: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'],

  // Disc and hint glyphs
  BLACK_DISC: '●',
  WHITE_DISC: '○',
  LEGAL_GUIDE: '・',
  EMPTY_CELL: '',

  // Sidebar coordinates (columns L-P)
  SIDEBAR_START_COL: 12, // Column L
  SIDEBAR_END_COL: 16,   // Column P

  CELL_MODE: 'M3',
  CELL_BLACK_MODEL: 'M4',
  CELL_BLACK_DIFFICULTY: 'O4',
  CELL_WHITE_MODEL: 'M5',
  CELL_WHITE_DIFFICULTY: 'O5',
  CELL_NEW_GAME: 'M6',
  CELL_CONTINUE_AI: 'O6',
  CONTINUE_AI_ROW: 6,
  CONTINUE_AI_COL: 15, // Column O
  CONTINUE_AI_LABEL_CELL: 'N6',
  CONTINUE_AI_HINT_CELL: 'P6',

  MODE_CELL: 'M3',
  NEW_GAME_CELL: 'M6',
  NEW_GAME_ROW: 6,
  NEW_GAME_COL: 13, // Column M

  STATUS_CELL: 'M8',
  TURN_CELL: 'M9',
  SCORE_CELL: 'M10',
  MOVE_COUNT_CELL: 'M11',

  LATENCY_CELL: 'M14',
  LAST_TOKENS_CELL: 'M15',
  LAST_MODE_CELL: 'M16',
  TOTAL_TOKENS_CELL: 'M17',
  TOTAL_COST_CELL: 'M18',
  TOTAL_RETRIES_CELL: 'M19',

  TOP5_HEADER_ROW: 21,
  TOP5_START_ROW: 22,
  TOP5_COUNT: 5,

  // Dropdown options
  HUMAN_OPTION: 'Human',
  MODELS: [
    'gemini-decision-2',
    'gemini-decision-1',
    'gemini-4-hydrogen',
    'gemini-4-helium',
    'gemini-4-neon',
    'hybrid:d2->hydrogen',
    'hybrid:d2->helium',
    'hybrid:d2->neon',
  ],
  PLAYER_OPTIONS: [], // Populated right below SHEET_CONFIG declaration
  DIFFICULTIES: ['easy', 'normal', 'hard'],
  MODES: [
    'Human (Black) vs AI (White)',
    'AI (Black) vs Human (White)',
    'AI vs AI (Demo)',
    'Human vs Human',
  ],

  // Color palette (classic green felt + crisp slate sidebar)
  COLORS: {
    FELT_DARK: '#2e7d32',
    FELT_LIGHT: '#388e3c',
    BOARD_BORDER: '#1b5e20',
    LAST_MOVE_BG: '#f9a825',
    BLACK_GLYPH: '#0f172a',
    WHITE_GLYPH: '#ffffff',
    GUIDE_GLYPH: '#dcedc8',

    HEADER_BG: '#1e293b',
    HEADER_FG: '#f8fafc',
    SUBHEADER_BG: '#334155',
    SUBHEADER_FG: '#f1f5f9',
    LABEL_BG: '#f1f5f9',
    LABEL_FG: '#1e293b',
    COORD_BG: '#e2e8f0',
    COORD_FG: '#0f172a',
    VALUE_BG: '#ffffff',
    VALUE_FG: '#0f172a',
    BORDER_LIGHT: '#cbd5e1',
    SPARKLINE_BAR: '#1a73e8',
    SHEET_BG: '#f8fafc',
  },
};

SHEET_CONFIG.PLAYER_OPTIONS = [SHEET_CONFIG.HUMAN_OPTION].concat(SHEET_CONFIG.MODELS);

const SheetUI = {
  /**
   * Returns the existing "Othello" sheet or creates it if missing.
   *
   * @return {GoogleAppsScript.Spreadsheet.Sheet}
   */
  getOrCreateGameSheet: function () {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    let sheet = ss.getSheetByName(SHEET_CONFIG.SHEET_NAME);
    if (!sheet) {
      sheet = ss.insertSheet(SHEET_CONFIG.SHEET_NAME);
    }
    return sheet;
  },

  /**
   * Builds and formats the complete Othello game sheet layout, dropdowns,
   * checkbox, conditional formatting rules, and SPARKLINE formulas.
   *
   * @return {GoogleAppsScript.Spreadsheet.Sheet}
   */
  setupGameSheet: function () {
    const sheet = this.getOrCreateGameSheet();
    const C = SHEET_CONFIG.COLORS;

    // Reset sheet content, formatting, merges, data validations, and conditional rules cleanly
    sheet.clearConditionalFormatRules();
    sheet.clear();

    // Ensure enough rows and columns exist
    const minRows = 28;
    const minCols = 17;
    if (sheet.getMaxRows() < minRows) {
      sheet.insertRowsAfter(sheet.getMaxRows(), minRows - sheet.getMaxRows());
    }
    if (sheet.getMaxColumns() < minCols) {
      sheet.insertColumnsAfter(sheet.getMaxColumns(), minCols - sheet.getMaxColumns());
    }

    // `sheet.clear()` does not remove DataValidation rules or merged cells in Google Sheets.
    // Break apart existing merges and clear all validations before rebuilding the layout.
    const fullLayoutRange = sheet.getRange(1, 1, minRows, minCols);
    fullLayoutRange.breakApart();
    fullLayoutRange.clearDataValidations();

    sheet.setHiddenGridlines(true);

    // Subtle canvas background
    fullLayoutRange.setBackground(C.SHEET_BG);

    // Column widths
    sheet.setColumnWidth(1, 34);  // A: row labels
    for (let c = 2; c <= 9; c++) {
      sheet.setColumnWidth(c, 58); // B-I: board squares
    }
    sheet.setColumnWidth(10, 34);  // J: row labels
    sheet.setColumnWidth(11, 22);  // K: spacer
    sheet.setColumnWidth(12, 165); // L: labels / Top-5 move
    sheet.setColumnWidth(13, 195); // M: values / Top-5 prob
    sheet.setColumnWidth(14, 72);  // N: sparkline bar part 1
    sheet.setColumnWidth(15, 72);  // O: sparkline bar part 2
    sheet.setColumnWidth(16, 72);  // P: sparkline bar part 3
    sheet.setColumnWidth(17, 22);  // Q: right margin

    // Row heights
    sheet.setRowHeight(1, 16);
    sheet.setRowHeight(2, 28);
    for (let r = 3; r <= 10; r++) {
      sheet.setRowHeight(r, 56);
    }
    sheet.setRowHeight(11, 28);
    sheet.setRowHeight(12, 14);
    sheet.setRowHeight(13, 28);
    for (let r = 14; r <= 19; r++) {
      sheet.setRowHeight(r, 26);
    }
    sheet.setRowHeight(20, 26);
    sheet.setRowHeight(21, 24);
    for (let r = 22; r <= 26; r++) {
      sheet.setRowHeight(r, 25);
    }
    sheet.setRowHeight(27, 16);

    // Title bar above board
    const titleRange = sheet.getRange('A1:J1');
    titleRange.merge();
    titleRange.setValue('OTHELLO ARENA  ·  GEMINI DECISIONS API');
    titleRange.setBackground(C.HEADER_BG);
    titleRange.setFontColor(C.HEADER_FG);
    titleRange.setFontWeight('bold');
    titleRange.setFontSize(10);
    titleRange.setHorizontalAlignment('center');
    titleRange.setVerticalAlignment('middle');
    sheet.setRowHeight(1, 28);

    // Board coordinate labels: A-H (top and bottom), 1-8 (left and right)
    const colLabels = [SHEET_CONFIG.COLUMNS];
    const topCols = sheet.getRange('B2:I2');
    const bottomCols = sheet.getRange('B11:I11');
    topCols.setValues(colLabels);
    bottomCols.setValues(colLabels);
    this._styleCoordRange(topCols);
    this._styleCoordRange(bottomCols);

    const rowLabels = [];
    for (let i = 1; i <= 8; i++) {
      rowLabels.push([String(i)]);
    }
    const leftRows = sheet.getRange('A3:A10');
    const rightRows = sheet.getRange('J3:J10');
    leftRows.setValues(rowLabels);
    rightRows.setValues(rowLabels);
    this._styleCoordRange(leftRows);
    this._styleCoordRange(rightRows);

    // Corner coordinate caps
    const corners = ['A2', 'J2', 'A11', 'J11'];
    for (let i = 0; i < corners.length; i++) {
      const cap = sheet.getRange(corners[i]);
      cap.setValue('');
      cap.setBackground(C.COORD_BG);
    }

    // Board grid formatting (green felt checkerboard)
    const boardRange = sheet.getRange(SHEET_CONFIG.BOARD_RANGE_A1);
    const backgrounds = [];
    for (let r = 0; r < 8; r++) {
      const rowBg = [];
      for (let c = 0; c < 8; c++) {
        rowBg.push((r + c) % 2 === 0 ? C.FELT_LIGHT : C.FELT_DARK);
      }
      backgrounds.push(rowBg);
    }
    boardRange.setBackgrounds(backgrounds);
    boardRange.setHorizontalAlignment('center');
    boardRange.setVerticalAlignment('middle');
    boardRange.setFontSize(22);
    boardRange.setFontWeight('bold');
    boardRange.setBorder(
      true,
      true,
      true,
      true,
      true,
      true,
      C.BOARD_BORDER,
      SpreadsheetApp.BorderStyle.SOLID
    );
    boardRange.setBorder(
      true,
      true,
      true,
      true,
      false,
      false,
      C.BOARD_BORDER,
      SpreadsheetApp.BorderStyle.SOLID_THICK
    );

    // Conditional formatting for clean glyph colors without overwriting cell background
    this._applyBoardConditionalFormatting(sheet, boardRange);

    // --- Sidebar: Settings & Controls (L2:P6) ---
    this._styleSectionHeader(sheet.getRange('L2:P2'), 'Settings & Controls');

    const playerRule = SpreadsheetApp.newDataValidation()
      .requireValueInList(SHEET_CONFIG.PLAYER_OPTIONS, true)
      .setAllowInvalid(false)
      .build();
    const diffRule = SpreadsheetApp.newDataValidation()
      .requireValueInList(SHEET_CONFIG.DIFFICULTIES, true)
      .setAllowInvalid(false)
      .build();
    const modeRule = SpreadsheetApp.newDataValidation()
      .requireValueInList(SHEET_CONFIG.MODES, true)
      .setAllowInvalid(false)
      .build();

    // Row 3: Mode (L3 | M3:P3)
    this._styleSettingsLabel(sheet.getRange('L3'), 'Mode');
    const modeRange = sheet.getRange('M3:P3');
    modeRange.merge();
    const modeCell = sheet.getRange(SHEET_CONFIG.CELL_MODE);
    modeCell.setDataValidation(modeRule);
    modeCell.setValue(SHEET_CONFIG.MODES[0]);
    modeRange.setBackground(C.VALUE_BG);
    modeRange.setFontColor(C.VALUE_FG);
    modeRange.setFontSize(10);
    modeRange.setHorizontalAlignment('left');
    modeRange.setVerticalAlignment('middle');

    // Row 4: Black (L4 | M4:N4 player | O4:P4 difficulty)
    this._styleSettingsLabel(sheet.getRange('L4'), 'Black');
    const blackModelRange = sheet.getRange('M4:N4');
    blackModelRange.merge();
    const blackModelCell = sheet.getRange(SHEET_CONFIG.CELL_BLACK_MODEL);
    blackModelCell.setDataValidation(playerRule);
    blackModelCell.setValue(SHEET_CONFIG.HUMAN_OPTION);
    blackModelRange.setBackground(C.VALUE_BG);
    blackModelRange.setFontColor(C.VALUE_FG);
    blackModelRange.setFontSize(10);
    blackModelRange.setHorizontalAlignment('left');
    blackModelRange.setVerticalAlignment('middle');

    const blackDiffRange = sheet.getRange('O4:P4');
    blackDiffRange.merge();
    const blackDiffCell = sheet.getRange(SHEET_CONFIG.CELL_BLACK_DIFFICULTY);
    blackDiffCell.setDataValidation(diffRule);
    blackDiffCell.setValue('hard');
    blackDiffRange.setBackground(C.VALUE_BG);
    blackDiffRange.setFontColor(C.VALUE_FG);
    blackDiffRange.setFontSize(10);
    blackDiffRange.setHorizontalAlignment('center');
    blackDiffRange.setVerticalAlignment('middle');

    // Row 5: White (L5 | M5:N5 player | O5:P5 difficulty)
    this._styleSettingsLabel(sheet.getRange('L5'), 'White');
    const whiteModelRange = sheet.getRange('M5:N5');
    whiteModelRange.merge();
    const whiteModelCell = sheet.getRange(SHEET_CONFIG.CELL_WHITE_MODEL);
    whiteModelCell.setDataValidation(playerRule);
    whiteModelCell.setValue('gemini-decision-2');
    whiteModelRange.setBackground(C.VALUE_BG);
    whiteModelRange.setFontColor(C.VALUE_FG);
    whiteModelRange.setFontSize(10);
    whiteModelRange.setHorizontalAlignment('left');
    whiteModelRange.setVerticalAlignment('middle');

    const whiteDiffRange = sheet.getRange('O5:P5');
    whiteDiffRange.merge();
    const whiteDiffCell = sheet.getRange(SHEET_CONFIG.CELL_WHITE_DIFFICULTY);
    whiteDiffCell.setDataValidation(diffRule);
    whiteDiffCell.setValue('normal');
    whiteDiffRange.setBackground(C.VALUE_BG);
    whiteDiffRange.setFontColor(C.VALUE_FG);
    whiteDiffRange.setFontSize(10);
    whiteDiffRange.setHorizontalAlignment('center');
    whiteDiffRange.setVerticalAlignment('middle');

    // Row 6: New Game checkbox (L6 | M6) and Continue AI checkbox (N6 | O6 | P6)
    this._styleSettingsLabel(sheet.getRange('L6'), 'New Game');
    const newGameCell = sheet.getRange(SHEET_CONFIG.CELL_NEW_GAME);
    newGameCell.insertCheckboxes();
    newGameCell.setValue(false);
    newGameCell.setBackground(C.VALUE_BG);
    newGameCell.setHorizontalAlignment('center');
    newGameCell.setVerticalAlignment('middle');

    const continueLabel = sheet.getRange(SHEET_CONFIG.CONTINUE_AI_LABEL_CELL);
    continueLabel.setValue('Continue AI');
    continueLabel.setFontSize(9);
    continueLabel.setHorizontalAlignment('left');
    continueLabel.setVerticalAlignment('middle');

    const continueCell = sheet.getRange(SHEET_CONFIG.CELL_CONTINUE_AI);
    continueCell.insertCheckboxes();
    continueCell.setValue(false);
    continueCell.setHorizontalAlignment('center');
    continueCell.setVerticalAlignment('middle');

    const continueHint = sheet.getRange(SHEET_CONFIG.CONTINUE_AI_HINT_CELL);
    continueHint.setFontSize(8);
    continueHint.setHorizontalAlignment('left');
    continueHint.setVerticalAlignment('middle');

    this.setContinueAiHighlight(sheet, false);

    // Borders for L3:P6
    sheet.getRange('L3:P6').setBorder(
      true,
      true,
      true,
      true,
      true,
      true,
      C.BORDER_LIGHT,
      SpreadsheetApp.BorderStyle.SOLID
    );

    // --- Sidebar: Game Status (L7:P11) ---
    this._styleSectionHeader(sheet.getRange('L7:P7'), 'Game Status');

    const statusRows = [
      ['Status', "Your turn (Black). Type 'x' on a ・ cell."],
      ['Current Turn', 'Black (' + SHEET_CONFIG.BLACK_DISC + ')'],
      ['Score', 'Black 2 : 2 White'],
      ['Move Count', 0],
    ];
    this._writeKeyValueRows(sheet, 8, statusRows);
    sheet.getRange(SHEET_CONFIG.STATUS_CELL).setWrap(true);
    sheet.getRange(SHEET_CONFIG.MOVE_COUNT_CELL).setNumberFormat('0');

    // --- Sidebar: AI Telemetry (L13:P19) ---
    this._styleSectionHeader(sheet.getRange('L13:P13'), 'AI Telemetry');

    const telemetryRows = [
      ['Last Latency (ms)', '-'],
      ['Last Input Tokens', 0],
      ['Last Mode / API Calls', '-'],
      ['Cumulative Input Tokens', 0],
      ['Cumulative Est. Cost (USD)', 0],
      ['Total Retries / Fallbacks', '0 / 0'],
    ];
    this._writeKeyValueRows(sheet, 14, telemetryRows);
    sheet.getRange(SHEET_CONFIG.LAST_TOKENS_CELL).setNumberFormat('#,##0');
    sheet.getRange(SHEET_CONFIG.TOTAL_TOKENS_CELL).setNumberFormat('#,##0');
    sheet.getRange(SHEET_CONFIG.TOTAL_COST_CELL).setNumberFormat('$0.0000');

    // --- Sidebar: Top 5 Candidate Probabilities (L20:P26) ---
    this._styleSectionHeader(sheet.getRange('L20:P20'), 'Top 5 Candidate Probabilities');

    const l21 = sheet.getRange('L21');
    const m21 = sheet.getRange('M21');
    const n21p21 = sheet.getRange('N21:P21');
    n21p21.merge();
    l21.setValue('Move');
    m21.setValue('Prob');
    n21p21.setValue('Probability Bar');

    const subHeaderRange = sheet.getRange('L21:P21');
    subHeaderRange.setBackground(C.SUBHEADER_BG);
    subHeaderRange.setFontColor(C.SUBHEADER_FG);
    subHeaderRange.setFontWeight('bold');
    subHeaderRange.setFontSize(10);
    subHeaderRange.setHorizontalAlignment('center');
    subHeaderRange.setVerticalAlignment('middle');
    subHeaderRange.setBorder(
      true,
      true,
      true,
      true,
      true,
      true,
      C.BORDER_LIGHT,
      SpreadsheetApp.BorderStyle.SOLID
    );

    // Prepare 5 candidate rows (L22:P26) with SPARKLINE bar charts
    for (let i = 0; i < SHEET_CONFIG.TOP5_COUNT; i++) {
      const r = SHEET_CONFIG.TOP5_START_ROW + i;
      const moveCell = sheet.getRange(r, 12); // L
      const probCell = sheet.getRange(r, 13); // M
      const chartRange = sheet.getRange(r, 14, 1, 3); // N:P
      chartRange.merge();

      moveCell.setValue('');
      moveCell.setHorizontalAlignment('center');
      moveCell.setVerticalAlignment('middle');
      moveCell.setFontWeight('bold');

      probCell.setValue(0);
      probCell.setNumberFormat('0.00%');
      probCell.setHorizontalAlignment('right');
      probCell.setVerticalAlignment('middle');

      const sparklineFormula =
        '=SPARKLINE(M' +
        r +
        ',{"charttype","bar";"max",1;"color1","' +
        C.SPARKLINE_BAR +
        '"})';
      chartRange.getCell(1, 1).setFormula(sparklineFormula);
      chartRange.setVerticalAlignment('middle');

      const rowRange = sheet.getRange(r, 12, 1, 5);
      rowRange.setBackground(i % 2 === 0 ? C.VALUE_BG : '#f1f5f9');
      rowRange.setFontColor(C.VALUE_FG);
      rowRange.setFontSize(10);
      rowRange.setBorder(
        true,
        true,
        true,
        true,
        true,
        true,
        C.BORDER_LIGHT,
        SpreadsheetApp.BorderStyle.SOLID
      );
    }

    // Small usage legend directly beneath board (A13:J14)
    const legendRange = sheet.getRange('A13:J14');
    legendRange.merge();
    legendRange.setValue(
      "How to play: Type 'x' (or any marker) on a " +
        SHEET_CONFIG.LEGAL_GUIDE +
        ' cell to place your disc. ' +
        'Black: ' +
        SHEET_CONFIG.BLACK_DISC +
        '   White: ' +
        SHEET_CONFIG.WHITE_DISC +
        '   Legal: ' +
        SHEET_CONFIG.LEGAL_GUIDE +
        '   Last move: amber highlight'
    );
    legendRange.setBackground('#e2e8f0');
    legendRange.setFontColor(C.LABEL_FG);
    legendRange.setFontSize(9);
    legendRange.setHorizontalAlignment('center');
    legendRange.setVerticalAlignment('middle');
    legendRange.setWrap(true);
    legendRange.setBorder(
      true,
      true,
      true,
      true,
      false,
      false,
      C.BORDER_LIGHT,
      SpreadsheetApp.BorderStyle.SOLID
    );

    // Ensure clean starting telemetry state
    this.resetTelemetryPanel(sheet);

    return sheet;
  },

  /**
   * Renders the 8x8 board glyphs, green felt checkerboard, legal move hints,
   * and last move highlight (#f9a825).
   *
   * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet
   * @param {Object} state Game state containing 8x8 `board` matrix
   * @param {string[]=} legalMoves Array of algebraic move notations (e.g. ["D3", "C4"])
   * @param {Object|string|null=} lastMoveCoord Optional `{row, col}`, `[row, col]`, or notation string
   */
  renderBoard: function (sheet, state, legalMoves, lastMoveCoord) {
    const C = SHEET_CONFIG.COLORS;
    const blackVal = typeof OTHELLO_BLACK !== 'undefined' ? OTHELLO_BLACK : 1;
    const whiteVal = typeof OTHELLO_WHITE !== 'undefined' ? OTHELLO_WHITE : -1;

    const board = state && state.board ? state.board : [];
    const legalSet = this._buildLegalCoordSet(legalMoves);
    const lastCoord = this._normalizeLastMoveCoord(lastMoveCoord);

    const values = [];
    const backgrounds = [];
    const fontColors = [];
    const fontSizes = [];
    const fontWeights = [];

    for (let r = 0; r < SHEET_CONFIG.BOARD_SIZE; r++) {
      const rowVals = [];
      const rowBg = [];
      const rowFg = [];
      const rowSizes = [];
      const rowWeights = [];

      const boardRow = board[r] || [];
      for (let c = 0; c < SHEET_CONFIG.BOARD_SIZE; c++) {
        const cellVal = boardRow[c] || 0;
        const isLast = lastCoord !== null && lastCoord.row === r && lastCoord.col === c;
        const key = r + ',' + c;

        let glyph = SHEET_CONFIG.EMPTY_CELL;
        let fg = C.BLACK_GLYPH;
        let size = 22;
        let weight = 'bold';

        if (cellVal === blackVal) {
          glyph = SHEET_CONFIG.BLACK_DISC;
          fg = C.BLACK_GLYPH;
          size = 24;
        } else if (cellVal === whiteVal) {
          glyph = SHEET_CONFIG.WHITE_DISC;
          fg = C.WHITE_GLYPH;
          size = 24;
        } else if (legalSet[key]) {
          glyph = SHEET_CONFIG.LEGAL_GUIDE;
          fg = C.GUIDE_GLYPH;
          size = 14;
        } else {
          glyph = SHEET_CONFIG.EMPTY_CELL;
          fg = C.BLACK_GLYPH;
          size = 22;
        }

        const baseBg = (r + c) % 2 === 0 ? C.FELT_LIGHT : C.FELT_DARK;
        rowVals.push(glyph);
        rowBg.push(isLast ? C.LAST_MOVE_BG : baseBg);
        rowFg.push(fg);
        rowSizes.push(size);
        rowWeights.push(weight);
      }

      values.push(rowVals);
      backgrounds.push(rowBg);
      fontColors.push(rowFg);
      fontSizes.push(rowSizes);
      fontWeights.push(rowWeights);
    }

    const boardRange = sheet.getRange(SHEET_CONFIG.BOARD_RANGE_A1);
    boardRange.setValues(values);
    boardRange.setBackgrounds(backgrounds);
    boardRange.setFontColors(fontColors);
    boardRange.setFontSizes(fontSizes);
    boardRange.setFontWeights(fontWeights);
  },

  /**
   * Updates the Game Status sidebar cells (M8:M11).
   *
   * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet
   * @param {Object} state Game state
   * @param {string=} message Optional status message override
   */
  renderStatus: function (sheet, state, message) {
    const blackVal = typeof OTHELLO_BLACK !== 'undefined' ? OTHELLO_BLACK : 1;
    const isOver = Boolean(state && (state.isOver || state.gameOver));
    const turn = state ? state.turn : blackVal;
    const moveCount = state && typeof state.moveCount === 'number' ? state.moveCount : 0;
    const counts = this._countDiscs(state && state.board ? state.board : []);

    let turnText;
    if (isOver) {
      turnText = 'Game Over';
    } else if (turn === blackVal) {
      turnText = 'Black (' + SHEET_CONFIG.BLACK_DISC + ')';
    } else {
      turnText = 'White (' + SHEET_CONFIG.WHITE_DISC + ')';
    }

    let statusMessage = message;
    if (statusMessage === undefined || statusMessage === null || statusMessage === '') {
      if (isOver) {
        if (counts.black > counts.white) {
          statusMessage = 'Game Over — Black wins!';
        } else if (counts.white > counts.black) {
          statusMessage = 'Game Over — White wins!';
        } else {
          statusMessage = 'Game Over — Draw!';
        }
      } else {
        const turnName = turn === blackVal ? 'Black' : 'White';
        statusMessage =
          'Your turn (' + turnName + "). Type 'x' on a " + SHEET_CONFIG.LEGAL_GUIDE + ' cell.';
      }
    }

    sheet.getRange(SHEET_CONFIG.STATUS_CELL).setValue(String(statusMessage));
    sheet.getRange(SHEET_CONFIG.TURN_CELL).setValue(turnText);
    sheet
      .getRange(SHEET_CONFIG.SCORE_CELL)
      .setValue('Black ' + counts.black + ' : ' + counts.white + ' White');
    sheet.getRange(SHEET_CONFIG.MOVE_COUNT_CELL).setValue(moveCount);
  },

  /**
   * Updates AI Telemetry values (M14:M19) and Top 5 Candidate Probabilities (L22:P26).
   *
   * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet
   * @param {Object=} telemetry Last move telemetry object from DecisionsPlayer
   * @param {Object=} totals Cumulative totals across the game
   */
  renderTelemetry: function (sheet, telemetry, totals) {
    const t = telemetry || {};
    const sum = totals || {};

    const latency = typeof t.latencyMs === 'number' ? Math.round(t.latencyMs) : '-';
    const lastTokens = typeof t.inputTokens === 'number' ? t.inputTokens : 0;
    const apiCalls = typeof t.apiCalls === 'number' ? t.apiCalls : 0;
    const modeLabel = t.mode ? String(t.mode) : '-';
    const callSuffix = apiCalls === 1 ? '1 call' : apiCalls + ' calls';
    const modeSummary = t.fallbackUsed
      ? modeLabel + ' (fallback)'
      : modeLabel === '-' && apiCalls === 0
        ? '-'
        : modeLabel + ' (' + callSuffix + ')';

    const totalTokens = typeof sum.inputTokens === 'number' ? sum.inputTokens : 0;
    const totalCost =
      typeof sum.estimatedCostUsd === 'number'
        ? sum.estimatedCostUsd
        : typeof sum.costUsd === 'number'
          ? sum.costUsd
          : 0;
    const totalRetries = typeof sum.retries === 'number' ? sum.retries : 0;
    const totalFallbacks = typeof sum.fallbacks === 'number' ? sum.fallbacks : 0;

    sheet.getRange(SHEET_CONFIG.LATENCY_CELL).setValue(latency);
    sheet.getRange(SHEET_CONFIG.LAST_TOKENS_CELL).setValue(lastTokens);
    sheet.getRange(SHEET_CONFIG.LAST_MODE_CELL).setValue(modeSummary);
    sheet.getRange(SHEET_CONFIG.TOTAL_TOKENS_CELL).setValue(totalTokens);
    const costCell = sheet.getRange(SHEET_CONFIG.TOTAL_COST_CELL);
    costCell.setValue(totalCost);
    costCell.setNumberFormat('$0.0000');
    sheet
      .getRange(SHEET_CONFIG.TOTAL_RETRIES_CELL)
      .setValue(totalRetries + ' / ' + totalFallbacks);

    // Top 5 Candidate Probabilities (L22:P26)
    const candidates = Array.isArray(t.topCandidates) ? t.topCandidates : [];
    for (let i = 0; i < SHEET_CONFIG.TOP5_COUNT; i++) {
      const r = SHEET_CONFIG.TOP5_START_ROW + i;
      const moveCell = sheet.getRange(r, 12); // L
      const probCell = sheet.getRange(r, 13); // M
      const chartCell = sheet.getRange(r, 14); // N (top-left of merged N:P)

      if (i < candidates.length && candidates[i]) {
        const cand = candidates[i];
        const moveText = cand.move !== undefined && cand.move !== null ? String(cand.move) : '';
        const probVal = typeof cand.prob === 'number' && isFinite(cand.prob) ? cand.prob : 0;
        moveCell.setValue(moveText);
        probCell.setValue(Math.max(0, Math.min(1, probVal)));
      } else {
        moveCell.setValue('');
        probCell.setValue(0);
      }

      probCell.setNumberFormat('0.00%');
      chartCell.setFormula(
        '=SPARKLINE(M' +
          r +
          ',{"charttype","bar";"max",1;"color1","' +
          SHEET_CONFIG.COLORS.SPARKLINE_BAR +
          '"})'
      );
    }
  },

  /**
   * Resets AI Telemetry readouts and Top 5 candidate rows while preserving
   * SPARKLINE formulas in N22:N26.
   *
   * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet
   */
  resetTelemetryPanel: function (sheet) {
    sheet.getRange(SHEET_CONFIG.LATENCY_CELL).setValue('-');
    sheet.getRange(SHEET_CONFIG.LAST_TOKENS_CELL).setValue(0);
    sheet.getRange(SHEET_CONFIG.LAST_MODE_CELL).setValue('-');
    sheet.getRange(SHEET_CONFIG.TOTAL_TOKENS_CELL).setValue(0);
    const costCell = sheet.getRange(SHEET_CONFIG.TOTAL_COST_CELL);
    costCell.setValue(0);
    costCell.setNumberFormat('$0.0000');
    sheet.getRange(SHEET_CONFIG.TOTAL_RETRIES_CELL).setValue('0 / 0');

    for (let i = 0; i < SHEET_CONFIG.TOP5_COUNT; i++) {
      const r = SHEET_CONFIG.TOP5_START_ROW + i;
      sheet.getRange(r, 12).setValue('');
      const probCell = sheet.getRange(r, 13);
      probCell.setValue(0);
      probCell.setNumberFormat('0.00%');
      sheet
        .getRange(r, 14)
        .setFormula(
          '=SPARKLINE(M' +
            r +
            ',{"charttype","bar";"max",1;"color1","' +
            SHEET_CONFIG.COLORS.SPARKLINE_BAR +
            '"})'
        );
    }
  },

  /**
   * Reads user settings from M3:P6 with safe defaults.
   *
   * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet
   * @return {{mode: string, blackModelId: string, blackDifficulty: string, whiteModelId: string, whiteDifficulty: string, modelId: string, difficulty: string, newGame: boolean}}
   */
  readSettings: function (sheet) {
    const rawMode = String(sheet.getRange(SHEET_CONFIG.CELL_MODE).getValue() || '').trim();
    const rawBlackModel = String(
      sheet.getRange(SHEET_CONFIG.CELL_BLACK_MODEL).getValue() || ''
    ).trim();
    const rawBlackDiff = String(
      sheet.getRange(SHEET_CONFIG.CELL_BLACK_DIFFICULTY).getValue() || ''
    )
      .trim()
      .toLowerCase();
    const rawWhiteModel = String(
      sheet.getRange(SHEET_CONFIG.CELL_WHITE_MODEL).getValue() || ''
    ).trim();
    const rawWhiteDiff = String(
      sheet.getRange(SHEET_CONFIG.CELL_WHITE_DIFFICULTY).getValue() || ''
    )
      .trim()
      .toLowerCase();
    const rawNewGame = sheet.getRange(SHEET_CONFIG.CELL_NEW_GAME).getValue();

    const mode =
      SHEET_CONFIG.MODES.indexOf(rawMode) !== -1 ? rawMode : SHEET_CONFIG.MODES[0];
    const blackModelId =
      SHEET_CONFIG.PLAYER_OPTIONS.indexOf(rawBlackModel) !== -1
        ? rawBlackModel
        : SHEET_CONFIG.HUMAN_OPTION;
    const blackDifficulty =
      SHEET_CONFIG.DIFFICULTIES.indexOf(rawBlackDiff) !== -1 ? rawBlackDiff : 'hard';
    const whiteModelId =
      SHEET_CONFIG.PLAYER_OPTIONS.indexOf(rawWhiteModel) !== -1
        ? rawWhiteModel
        : 'gemini-decision-2';
    const whiteDifficulty =
      SHEET_CONFIG.DIFFICULTIES.indexOf(rawWhiteDiff) !== -1 ? rawWhiteDiff : 'normal';
    const newGame = rawNewGame === true || String(rawNewGame).toUpperCase() === 'TRUE';

    const firstAiModel =
      blackModelId !== SHEET_CONFIG.HUMAN_OPTION
        ? blackModelId
        : whiteModelId !== SHEET_CONFIG.HUMAN_OPTION
          ? whiteModelId
          : 'gemini-decision-2';
    const firstAiDifficulty =
      blackModelId !== SHEET_CONFIG.HUMAN_OPTION ? blackDifficulty : whiteDifficulty;

    return {
      mode: mode,
      blackModelId: blackModelId,
      blackDifficulty: blackDifficulty,
      whiteModelId: whiteModelId,
      whiteDifficulty: whiteDifficulty,
      modelId: firstAiModel,
      difficulty: firstAiDifficulty,
      newGame: newGame,
    };
  },

  /**
   * Returns true if the 1-indexed spreadsheet cell lies inside B3:I10.
   *
   * @param {number} row 1-indexed row
   * @param {number} col 1-indexed column
   * @return {boolean}
   */
  isBoardCell: function (row, col) {
    return (
      row >= SHEET_CONFIG.BOARD_START_ROW &&
      row <= SHEET_CONFIG.BOARD_END_ROW &&
      col >= SHEET_CONFIG.BOARD_START_COL &&
      col <= SHEET_CONFIG.BOARD_END_COL
    );
  },

  /**
   * Converts a 1-indexed spreadsheet board cell (B3:I10) to algebraic notation (A1-H8).
   * Returns null if outside the board grid.
   *
   * @param {number} row 1-indexed row
   * @param {number} col 1-indexed column
   * @return {string|null}
   */
  cellToNotation: function (row, col) {
    if (!this.isBoardCell(row, col)) {
      return null;
    }
    const boardCol = col - SHEET_CONFIG.BOARD_START_COL;
    const boardRow = row - SHEET_CONFIG.BOARD_START_ROW;
    return SHEET_CONFIG.COLUMNS[boardCol] + String(boardRow + 1);
  },

  /**
   * Returns true if the 1-indexed spreadsheet cell is the New Game checkbox (M6).
   *
   * @param {number} row 1-indexed row
   * @param {number} col 1-indexed column
   * @return {boolean}
   */
  isNewGameCheckbox: function (row, col) {
    return row === SHEET_CONFIG.NEW_GAME_ROW && col === SHEET_CONFIG.NEW_GAME_COL;
  },

  /**
   * Returns true if the 1-indexed spreadsheet cell is the Continue AI checkbox (O6).
   *
   * @param {number} row 1-indexed row
   * @param {number} col 1-indexed column
   * @return {boolean}
   */
  isContinueAiCheckbox: function (row, col) {
    return row === SHEET_CONFIG.CONTINUE_AI_ROW && col === SHEET_CONFIG.CONTINUE_AI_COL;
  },

  /**
   * Highlights or resets the Continue AI controls (N6:P6) when an AI demo run
   * pauses before the Apps Script execution limit.
   *
   * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet
   * @param {boolean} active True to show amber highlight, false to reset to normal
   */
  setContinueAiHighlight: function (sheet, active) {
    const C = SHEET_CONFIG.COLORS;
    const range = sheet.getRange('N6:P6');
    const labelCell = sheet.getRange(SHEET_CONFIG.CONTINUE_AI_LABEL_CELL);
    const hintCell = sheet.getRange(SHEET_CONFIG.CONTINUE_AI_HINT_CELL);

    if (active) {
      range.setBackground('#fff8e1');
      labelCell.setFontColor('#b45309');
      labelCell.setFontWeight('bold');
      hintCell.setValue('Check to resume!');
      hintCell.setFontColor('#b45309');
      hintCell.setFontWeight('bold');
    } else {
      range.setBackground(C.VALUE_BG);
      labelCell.setBackground(C.LABEL_BG);
      labelCell.setFontColor(C.LABEL_FG);
      labelCell.setFontWeight('bold');
      hintCell.setValue('Resume AI');
      hintCell.setFontColor('#64748b');
      hintCell.setFontWeight('normal');
    }
  },

  // --- Internal helpers ---

  /**
   * Applies clean glyph-color conditional formatting rules on B3:I10.
   * Intentionally leaves background untouched so the green felt checkerboard
   * and amber last-move highlight remain intact.
   *
   * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet
   * @param {GoogleAppsScript.Spreadsheet.Range} boardRange
   */
  _applyBoardConditionalFormatting: function (sheet, boardRange) {
    const C = SHEET_CONFIG.COLORS;
    sheet.clearConditionalFormatRules();

    const rules = [
      SpreadsheetApp.newConditionalFormatRule()
        .whenTextEqualTo(SHEET_CONFIG.BLACK_DISC)
        .setFontColor(C.BLACK_GLYPH)
        .setBold(true)
        .setRanges([boardRange])
        .build(),
      SpreadsheetApp.newConditionalFormatRule()
        .whenTextEqualTo(SHEET_CONFIG.WHITE_DISC)
        .setFontColor(C.WHITE_GLYPH)
        .setBold(true)
        .setRanges([boardRange])
        .build(),
      SpreadsheetApp.newConditionalFormatRule()
        .whenTextEqualTo(SHEET_CONFIG.LEGAL_GUIDE)
        .setFontColor(C.GUIDE_GLYPH)
        .setBold(true)
        .setRanges([boardRange])
        .build(),
    ];

    sheet.setConditionalFormatRules(rules);
  },

  /**
   * Styles a merged sidebar section header banner (L?:P?).
   *
   * @param {GoogleAppsScript.Spreadsheet.Range} range
   * @param {string} title
   */
  _styleSectionHeader: function (range, title) {
    const C = SHEET_CONFIG.COLORS;
    range.merge();
    range.setValue(title);
    range.setBackground(C.HEADER_BG);
    range.setFontColor(C.HEADER_FG);
    range.setFontWeight('bold');
    range.setFontSize(10);
    range.setHorizontalAlignment('left');
    range.setVerticalAlignment('middle');
    range.setBorder(
      true,
      true,
      true,
      true,
      false,
      false,
      C.HEADER_BG,
      SpreadsheetApp.BorderStyle.SOLID
    );
  },

  /**
   * Styles a Settings label cell in column L.
   *
   * @param {GoogleAppsScript.Spreadsheet.Range} cell
   * @param {string} text
   */
  _styleSettingsLabel: function (cell, text) {
    const C = SHEET_CONFIG.COLORS;
    cell.setValue(text);
    cell.setBackground(C.LABEL_BG);
    cell.setFontColor(C.LABEL_FG);
    cell.setFontWeight('bold');
    cell.setFontSize(10);
    cell.setHorizontalAlignment('left');
    cell.setVerticalAlignment('middle');
  },

  /**
   * Styles coordinate label cells (A-H, 1-8).
   *
   * @param {GoogleAppsScript.Spreadsheet.Range} range
   */
  _styleCoordRange: function (range) {
    const C = SHEET_CONFIG.COLORS;
    range.setBackground(C.COORD_BG);
    range.setFontColor(C.COORD_FG);
    range.setFontWeight('bold');
    range.setFontSize(10);
    range.setHorizontalAlignment('center');
    range.setVerticalAlignment('middle');
  },

  /**
   * Writes label (column L) and merged value (columns M:P) rows starting at startRow.
   *
   * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet
   * @param {number} startRow
   * @param {Array<Array<*>>} pairs Array of [label, value] pairs
   */
  _writeKeyValueRows: function (sheet, startRow, pairs) {
    const C = SHEET_CONFIG.COLORS;
    for (let i = 0; i < pairs.length; i++) {
      const r = startRow + i;
      const labelCell = sheet.getRange(r, 12); // L
      const valueRange = sheet.getRange(r, 13, 1, 4); // M:P
      valueRange.merge();

      labelCell.setValue(pairs[i][0]);
      labelCell.setBackground(C.LABEL_BG);
      labelCell.setFontColor(C.LABEL_FG);
      labelCell.setFontWeight('bold');
      labelCell.setFontSize(10);
      labelCell.setHorizontalAlignment('left');
      labelCell.setVerticalAlignment('middle');

      valueRange.getCell(1, 1).setValue(pairs[i][1]);
      valueRange.setBackground(C.VALUE_BG);
      valueRange.setFontColor(C.VALUE_FG);
      valueRange.setFontSize(10);
      valueRange.setHorizontalAlignment('left');
      valueRange.setVerticalAlignment('middle');

      const rowRange = sheet.getRange(r, 12, 1, 5);
      rowRange.setBorder(
        true,
        true,
        true,
        true,
        true,
        true,
        C.BORDER_LIGHT,
        SpreadsheetApp.BorderStyle.SOLID
      );
    }
  },

  /**
   * Builds a lookup set of "row,col" strings (0-indexed) for legal moves.
   *
   * @param {string[]=} legalMoves
   * @return {Object<string, boolean>}
   */
  _buildLegalCoordSet: function (legalMoves) {
    const set = {};
    if (!Array.isArray(legalMoves)) {
      return set;
    }
    for (let i = 0; i < legalMoves.length; i++) {
      const mv = String(legalMoves[i] || '').trim().toUpperCase();
      if (mv === 'PASS' || mv.length !== 2) {
        continue;
      }
      const col = SHEET_CONFIG.COLUMNS.indexOf(mv.charAt(0));
      const row = parseInt(mv.charAt(1), 10) - 1;
      if (col >= 0 && col < 8 && row >= 0 && row < 8) {
        set[row + ',' + col] = true;
      }
    }
    return set;
  },

  /**
   * Normalizes lastMoveCoord from `{row, col}`, `[row, col]`, or notation string.
   *
   * @param {Object|Array<number>|string|null|undefined} coord
   * @return {{row: number, col: number}|null}
   */
  _normalizeLastMoveCoord: function (coord) {
    if (!coord) {
      return null;
    }
    if (typeof coord === 'string') {
      const mv = coord.trim().toUpperCase();
      if (mv === 'PASS' || mv.length !== 2) {
        return null;
      }
      const col = SHEET_CONFIG.COLUMNS.indexOf(mv.charAt(0));
      const row = parseInt(mv.charAt(1), 10) - 1;
      if (col >= 0 && col < 8 && row >= 0 && row < 8) {
        return { row: row, col: col };
      }
      return null;
    }
    if (Array.isArray(coord) && coord.length >= 2) {
      const r = Number(coord[0]);
      const c = Number(coord[1]);
      if (r >= 0 && r < 8 && c >= 0 && c < 8) {
        return { row: r, col: c };
      }
      return null;
    }
    if (typeof coord === 'object' && typeof coord.row === 'number' && typeof coord.col === 'number') {
      if (coord.row >= 0 && coord.row < 8 && coord.col >= 0 && coord.col < 8) {
        return { row: coord.row, col: coord.col };
      }
    }
    return null;
  },

  /**
   * Counts discs on the board (uses OthelloEngine.countDiscs when available).
   *
   * @param {Array<Array<number>>} board
   * @return {{black: number, white: number, empty: number}}
   */
  _countDiscs: function (board) {
    if (typeof OthelloEngine !== 'undefined' && typeof OthelloEngine.countDiscs === 'function') {
      return OthelloEngine.countDiscs(board);
    }
    const blackVal = typeof OTHELLO_BLACK !== 'undefined' ? OTHELLO_BLACK : 1;
    const whiteVal = typeof OTHELLO_WHITE !== 'undefined' ? OTHELLO_WHITE : -1;
    let black = 0;
    let white = 0;
    let empty = 0;
    for (let r = 0; r < SHEET_CONFIG.BOARD_SIZE; r++) {
      const row = board[r] || [];
      for (let c = 0; c < SHEET_CONFIG.BOARD_SIZE; c++) {
        if (row[c] === blackVal) {
          black++;
        } else if (row[c] === whiteVal) {
          white++;
        } else {
          empty++;
        }
      }
    }
    return { black: black, white: white, empty: empty };
  },
};
