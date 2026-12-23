/**
 * @fileoverview Main Google Apps Script controller for Othello Arena.
 * Coordinates custom menu actions, installable onEdit triggers, concurrency
 * locking via LockService, persistent state via DocumentProperties, API key
 * management via ScriptProperties, and turn orchestration across OthelloEngine,
 * DecisionsPlayer, and SheetUI.
 *
 * Requires V8 runtime. All companion .gs files share the global scope.
 */

const CONTROLLER_CONFIG = Object.freeze({
  STATE_PROP_KEY: 'OTHELLO_STATE_JSON',
  TOTALS_PROP_KEY: 'OTHELLO_TOTALS_JSON',
  TRIGGER_HANDLER: 'onSheetEdit',
  LOCK_WAIT_MS: 10000,
  AI_DEMO_MAX_STEPS: 60,
  AI_DEMO_MAX_MS: 240000,
  DEFAULT_MODEL_ID: 'gemini-decision-2',
  DEFAULT_DIFFICULTY: 'normal',
  DEFAULT_MODE: 'Human (Black) vs AI (White)',
  MODE_HUMAN_BLACK: 'Human (Black) vs AI (White)',
  MODE_AI_BLACK: 'AI (Black) vs Human (White)',
  MODE_AI_VS_AI: 'AI vs AI (Demo)',
  MODE_HUMAN_VS_HUMAN: 'Human vs Human',
  HUMAN_OPTION: 'Human',
  API_KEY_PROP: 'GEMINI_API_KEY',
  MOVE_MARKERS: ['x', 'X', '1', '●', '○'],
});

/**
 * Adds the custom "Othello Arena" menu when the spreadsheet is opened.
 */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Othello Arena')
    .addItem('Setup / Reset Game Sheet', 'setupGameSheet')
    .addItem('New Game', 'startNewGame')
    .addSeparator()
    .addItem('Install Edit Trigger', 'installTriggers')
    .addItem('Remove Edit Trigger', 'removeTriggers')
    .addSeparator()
    .addItem('Set GEMINI_API_KEY', 'setApiKeyPrompt')
    .addItem('Test Decisions API Connection', 'verifyApiKey')
    .addSeparator()
    .addItem('Play One AI Move (Debug)', 'playOneAiMoveDebug')
    .addToUi();
}

/**
 * Menu handler to create or reset the Othello game sheet and start a fresh game.
 */
function setupGameSheet() {
  const lock = LockService.getScriptLock();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!lock.tryLock(CONTROLLER_CONFIG.LOCK_WAIT_MS)) {
    ss.toast('Another action is in progress. Please try again in a moment.', 'Othello Arena', 5);
    return;
  }
  try {
    const sheet = SheetUI.setupGameSheet();
    if (typeof SheetUI.setContinueAiHighlight === 'function') {
      SheetUI.setContinueAiHighlight(sheet, false);
    }
    startNewGameUnlocked_(sheet, ss, false);
    ss.toast(
      'Game sheet initialized. Install the Edit Trigger if not yet enabled.',
      'Othello Arena',
      6
    );
  } finally {
    lock.releaseLock();
  }
}

/**
 * Starts a new Othello game using the current sheet settings.
 * If the mode is "AI (Black) vs Human (White)", the AI immediately plays
 * Black's opening move. If "AI vs AI (Demo)", plays up to the safe time/step cap.
 */
function startNewGame() {
  const lock = LockService.getScriptLock();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!lock.tryLock(CONTROLLER_CONFIG.LOCK_WAIT_MS)) {
    ss.toast('Busy processing another turn. Please wait a moment.', 'Othello Arena', 5);
    return;
  }
  try {
    const sheet = SheetUI.getOrCreateGameSheet();
    startNewGameUnlocked_(sheet, ss, true);
  } finally {
    lock.releaseLock();
  }
}

/**
 * Installs an idempotent installable onEdit trigger bound to onSheetEdit.
 * Required because simple onEdit triggers cannot call UrlFetchApp.
 */
function installTriggers() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const existing = ScriptApp.getProjectTriggers().some(function (trigger) {
    return (
      trigger.getHandlerFunction() === CONTROLLER_CONFIG.TRIGGER_HANDLER &&
      trigger.getEventType() === ScriptApp.EventType.ON_EDIT
    );
  });

  if (existing) {
    ss.toast('Installable edit trigger is already active.', 'Othello Arena', 5);
    return;
  }

  ScriptApp.newTrigger(CONTROLLER_CONFIG.TRIGGER_HANDLER)
    .forSpreadsheet(ss)
    .onEdit()
    .create();

  ss.toast('Installable edit trigger installed successfully.', 'Othello Arena', 5);
}

/**
 * Removes all installable onEdit triggers bound to onSheetEdit.
 */
function removeTriggers() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let removed = 0;
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (
      trigger.getHandlerFunction() === CONTROLLER_CONFIG.TRIGGER_HANDLER &&
      trigger.getEventType() === ScriptApp.EventType.ON_EDIT
    ) {
      ScriptApp.deleteTrigger(trigger);
      removed += 1;
    }
  });

  const msg =
    removed > 0
      ? 'Removed ' + removed + ' edit trigger(s).'
      : 'No matching edit triggers found.';
  ss.toast(msg, 'Othello Arena', 5);
}

/**
 * Prompts the user to enter their GEMINI_API_KEY and stores it securely in
 * ScriptProperties. Never echoes or logs the key value.
 */
function setApiKeyPrompt() {
  const ui = SpreadsheetApp.getUi();
  const response = ui.prompt(
    'Set GEMINI_API_KEY',
    'Enter your Google AI Studio API key.\nIt will be stored in Script Properties (GEMINI_API_KEY) and is never logged or echoed.',
    ui.ButtonSet.OK_CANCEL
  );

  if (response.getSelectedButton() !== ui.Button.OK) {
    return;
  }

  const trimmed = String(response.getResponseText() || '').trim();
  if (!trimmed) {
    ui.alert(
      'API Key Not Saved',
      'The input was empty. Existing key was left unchanged.',
      ui.ButtonSet.OK
    );
    return;
  }

  PropertiesService.getScriptProperties().setProperty(CONTROLLER_CONFIG.API_KEY_PROP, trimmed);
  ui.alert('API Key Saved', 'GEMINI_API_KEY has been saved to Script Properties.', ui.ButtonSet.OK);
}

/**
 * Tests the Gemini Decisions API connection using the currently selected model
 * and displays pass/fail status, latency, and input token count.
 */
function verifyApiKey() {
  const ui = SpreadsheetApp.getUi();
  const sheet = SheetUI.getOrCreateGameSheet();
  const settings = normalizeSettings_(SheetUI.readSettings(sheet));
  const candidates = [settings.blackModelId, settings.whiteModelId];
  let testModelId = CONTROLLER_CONFIG.DEFAULT_MODEL_ID;
  for (let i = 0; i < candidates.length; i += 1) {
    if (candidates[i] && candidates[i] !== CONTROLLER_CONFIG.HUMAN_OPTION) {
      testModelId = candidates[i];
      break;
    }
  }
  let result;
  let labelPrefix = 'Decisions API Connection';

  if (String(testModelId).indexOf('gemini-4-') === 0) {
    labelPrefix = 'GenerateContent API Connection';
    result = GenPlayer.testConnection(testModelId);
  } else if (typeof HybridPlayer !== 'undefined' && HybridPlayer.isHybridModel(testModelId)) {
    labelPrefix = 'Hybrid Gate (Decisions API) Connection';
    result = DecisionsPlayer.testConnection('gemini-decision-2');
  } else {
    result = DecisionsPlayer.testConnection(testModelId);
  }

  if (result && result.ok) {
    ui.alert(
      labelPrefix + ': PASS',
      'Model: ' +
        (result.modelId || testModelId) +
        '\nLatency: ' +
        (result.latencyMs || 0) +
        ' ms' +
        '\nInput Tokens: ' +
        (result.inputTokens || 0),
      ui.ButtonSet.OK
    );
  } else {
    ui.alert(
      labelPrefix + ': FAIL',
      'Model: ' +
        (result && result.modelId ? result.modelId : testModelId) +
        '\nError: ' +
        (result && result.error ? result.error : 'Unknown error'),
      ui.ButtonSet.OK
    );
  }
}

/**
 * Debug menu action that forces the AI to play exactly one move for the
 * current side to move, regardless of the configured Human/AI side mode.
 */
function playOneAiMoveDebug() {
  const lock = LockService.getScriptLock();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!lock.tryLock(CONTROLLER_CONFIG.LOCK_WAIT_MS)) {
    ss.toast('Busy processing another turn. Please wait a moment.', 'Othello Arena', 5);
    return;
  }

  try {
    const sheet = SheetUI.getOrCreateGameSheet();
    const settings = normalizeSettings_(SheetUI.readSettings(sheet));
    let state = loadState_();
    let totals = loadTotals_();

    if (isGameOver_(state)) {
      if (typeof SheetUI.setContinueAiHighlight === 'function') {
        SheetUI.setContinueAiHighlight(sheet, false);
      }
      SheetUI.renderStatus(sheet, state, buildGameOverMessage_(state));
      ss.toast('Game is already over. Start a New Game to play again.', 'Othello Arena', 5);
      return;
    }

    const passInfo = resolveAutoPasses_(state, ss);
    state = passInfo.state;
    if (isGameOver_(state)) {
      saveState_(state);
      SheetUI.renderBoard(sheet, state, [], null);
      SheetUI.renderStatus(sheet, state, buildGameOverMessage_(state));
      return;
    }

    const turnResult = executeSingleAiTurn_(ss, state, totals, settings);
    state = turnResult.state;
    totals = turnResult.totals;

    const afterPass = resolveAutoPasses_(state, ss);
    state = afterPass.state;
    saveState_(state);

    const legal = isGameOver_(state) ? [] : OthelloEngine.getLegalMoves(state.board, state.turn);
    SheetUI.renderBoard(sheet, state, legal, turnResult.lastMoveCoord);
    SheetUI.renderTelemetry(sheet, turnResult.telemetry, totals);

    if (isGameOver_(state)) {
      SheetUI.renderStatus(sheet, state, buildGameOverMessage_(state));
    } else {
      SheetUI.renderStatus(sheet, state, buildTurnStatusMessage_(state, settings.mode, afterPass.note));
    }
  } finally {
    lock.releaseLock();
  }
}

/**
 * Installable onEdit trigger handler.
 * Validates the edited sheet and cell range, acquires a ScriptLock, handles
 * the New Game checkbox or human disc placement, flushes the UI immediately,
 * and invokes the Decisions API AI turn loop.
 *
 * @param {GoogleAppsScript.Events.SheetsOnEdit} e - Edit event object.
 */
function onSheetEdit(e) {
  if (!e || !e.range) {
    return;
  }

  const sheet = e.range.getSheet();
  if (!sheet || sheet.getName() !== SHEET_CONFIG.SHEET_NAME) {
    return;
  }

  if (e.range.getNumRows() !== 1 || e.range.getNumColumns() !== 1) {
    return;
  }

  const row = e.range.getRow();
  const col = e.range.getColumn();
  const isNewGame = SheetUI.isNewGameCheckbox(row, col);
  const isContinueAi =
    typeof SheetUI.isContinueAiCheckbox === 'function' && SheetUI.isContinueAiCheckbox(row, col);
  const isModeCell = row === 3 && col === 13;
  const isPlayerCell = (row === 4 || row === 5) && col === 13;
  const isBoard = SheetUI.isBoardCell(row, col);

  if (!isNewGame && !isContinueAi && !isModeCell && !isPlayerCell && !isBoard) {
    return;
  }

  const lock = LockService.getScriptLock();
  const ss = (sheet.getParent && sheet.getParent()) || SpreadsheetApp.getActiveSpreadsheet();
  if (!lock.tryLock(CONTROLLER_CONFIG.LOCK_WAIT_MS)) {
    ss.toast('AI is currently thinking. Please wait before making another edit.', 'Othello Arena', 4);
    return;
  }

  try {
    if (isPlayerCell) {
      syncModeFromPlayers_(sheet, ss);
      return;
    }

    if (isModeCell) {
      syncPlayersFromMode_(sheet, ss);
      return;
    }

    if (isNewGame) {
      const rawVal = e.value !== undefined ? e.value : e.range.getValue();
      if (isChecked_(rawVal)) {
        e.range.setValue(false);
        SpreadsheetApp.flush();
        startNewGameUnlocked_(sheet, ss, true);
      }
      return;
    }

    if (isContinueAi) {
      const rawVal = e.value !== undefined ? e.value : e.range.getValue();
      if (isChecked_(rawVal)) {
        e.range.setValue(false);
        if (typeof SheetUI.setContinueAiHighlight === 'function') {
          SheetUI.setContinueAiHighlight(sheet, false);
        }
        SpreadsheetApp.flush();
        const state = loadState_();
        const totals = loadTotals_();
        const settings = normalizeSettings_(SheetUI.readSettings(sheet));
        if (!isGameOver_(state) && !isHumanTurn_(state.turn, settings.mode)) {
          runAiTurns_(
            sheet,
            ss,
            state,
            totals,
            settings,
            CONTROLLER_CONFIG.AI_DEMO_MAX_STEPS,
            Date.now(),
            getLastMoveCoord_(state)
          );
        } else {
          ss.toast('No AI turn pending.', 'Othello Arena', 4);
        }
      }
      return;
    }

    handleBoardCellEdit_(e, sheet, ss, row, col);
  } finally {
    lock.releaseLock();
  }
}

/**
 * Handles a single-cell edit inside the 8x8 Othello board.
 *
 * @param {GoogleAppsScript.Events.SheetsOnEdit} e - Edit event object.
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet - Game sheet.
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss - Parent spreadsheet.
 * @param {number} row - Edited row index (1-based).
 * @param {number} col - Edited column index (1-based).
 * @private
 */
function handleBoardCellEdit_(e, sheet, ss, row, col) {
  let state = loadState_();
  let totals = loadTotals_();
  const settings = normalizeSettings_(SheetUI.readSettings(sheet));
  const rawVal = e.value !== undefined ? e.value : e.range.getValue();

  if (isGameOver_(state)) {
    SheetUI.renderBoard(sheet, state, [], getLastMoveCoord_(state));
    ss.toast('Game is over. Check New Game or use the menu to play again.', 'Othello Arena', 4);
    return;
  }

  if (!isHumanTurn_(state.turn, settings.mode)) {
    const legal = OthelloEngine.getLegalMoves(state.board, state.turn);
    SheetUI.renderBoard(sheet, state, legal, getLastMoveCoord_(state));
    ss.toast('It is not your turn right now.', 'Othello Arena', 4);
    return;
  }

  if (!isValidMoveInput_(rawVal)) {
    const legal = OthelloEngine.getLegalMoves(state.board, state.turn);
    SheetUI.renderBoard(sheet, state, legal, getLastMoveCoord_(state));
    return;
  }

  const move = SheetUI.cellToNotation(row, col);
  const legalMoves = OthelloEngine.getLegalMoves(state.board, state.turn);
  if (!move || legalMoves.indexOf(move) === -1) {
    SheetUI.renderBoard(sheet, state, legalMoves, getLastMoveCoord_(state));
    ss.toast(
      'Illegal move: ' + (move || 'invalid cell') + '. Choose a cell marked with ・.',
      'Othello Arena',
      4
    );
    return;
  }

  // Apply the legal human move and flush immediately so the player sees their disc.
  const applied = OthelloEngine.applyMove(state, move);
  state = applied.state;
  const humanCoord = OthelloEngine.notationToCoord(move);
  saveState_(state);

  if (isGameOver_(state)) {
    SheetUI.renderBoard(sheet, state, [], humanCoord);
    SheetUI.renderStatus(sheet, state, buildGameOverMessage_(state));
    return;
  }

  SheetUI.renderBoard(sheet, state, [], humanCoord);
  SheetUI.renderStatus(sheet, state, 'AI is thinking...');
  SpreadsheetApp.flush();

  runAiTurns_(
    sheet,
    ss,
    state,
    totals,
    settings,
    CONTROLLER_CONFIG.AI_DEMO_MAX_STEPS,
    Date.now(),
    humanCoord
  );
}

/**
 * Internal New Game implementation assumed to run while holding ScriptLock.
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet - Game sheet.
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss - Parent spreadsheet.
 * @param {boolean} allowAutoAi - Whether AI should immediately move if it plays Black.
 * @private
 */
function startNewGameUnlocked_(sheet, ss, allowAutoAi) {
  const settings = normalizeSettings_(SheetUI.readSettings(sheet));
  const state = OthelloEngine.newGame();
  const totals = createEmptyTotals_();

  saveState_(state);
  saveTotals_(totals);

  if (typeof SheetUI.resetTelemetryPanel === 'function') {
    SheetUI.resetTelemetryPanel(sheet);
  }
  if (typeof SheetUI.setContinueAiHighlight === 'function') {
    SheetUI.setContinueAiHighlight(sheet, false);
  }

  const legalMoves = OthelloEngine.getLegalMoves(state.board, state.turn);
  SheetUI.renderBoard(sheet, state, legalMoves, null);
  SheetUI.renderStatus(sheet, state, buildTurnStatusMessage_(state, settings.mode, ''));

  if (!allowAutoAi) {
    return;
  }

  if (
    settings.mode === CONTROLLER_CONFIG.MODE_AI_BLACK ||
    settings.mode === CONTROLLER_CONFIG.MODE_AI_VS_AI
  ) {
    SheetUI.renderStatus(sheet, state, 'AI is thinking (opening move)...');
    SpreadsheetApp.flush();
    const maxSteps =
      settings.mode === CONTROLLER_CONFIG.MODE_AI_VS_AI
        ? CONTROLLER_CONFIG.AI_DEMO_MAX_STEPS
        : 1;
    runAiTurns_(sheet, ss, state, totals, settings, maxSteps, Date.now(), null);
  }
}

/**
 * Executes consecutive AI turns (handling auto-passes and AI vs AI Demo caps)
 * until it becomes a human turn, the game ends, or safety limits are reached.
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet - Game sheet.
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss - Parent spreadsheet.
 * @param {Object} state - Current game state.
 * @param {Object} totals - Cumulative telemetry totals.
 * @param {Object} settings - Normalized settings ({ modelId, difficulty, mode }).
 * @param {number} maxSteps - Maximum AI moves allowed in this invocation.
 * @param {number} startMs - Epoch timestamp (ms) when execution began.
 * @param {Object|null} lastCoord - Last played coordinate { row, col } or null.
 * @private
 */
function runAiTurns_(sheet, ss, state, totals, settings, maxSteps, startMs, lastCoord) {
  let steps = 0;
  let currentCoord = lastCoord;
  let lastTelemetry = null;

  while (steps < maxSteps) {
    const passInfo = resolveAutoPasses_(state, ss);
    state = passInfo.state;

    if (isGameOver_(state)) {
      saveState_(state);
      if (typeof SheetUI.setContinueAiHighlight === 'function') {
        SheetUI.setContinueAiHighlight(sheet, false);
      }
      SheetUI.renderBoard(sheet, state, [], currentCoord);
      if (lastTelemetry) {
        SheetUI.renderTelemetry(sheet, lastTelemetry, totals);
      }
      SheetUI.renderStatus(sheet, state, buildGameOverMessage_(state));
      return;
    }

    if (isHumanTurn_(state.turn, settings.mode)) {
      saveState_(state);
      if (typeof SheetUI.setContinueAiHighlight === 'function') {
        SheetUI.setContinueAiHighlight(sheet, false);
      }
      const humanLegal = OthelloEngine.getLegalMoves(state.board, state.turn);
      SheetUI.renderBoard(sheet, state, humanLegal, currentCoord);
      if (lastTelemetry) {
        SheetUI.renderTelemetry(sheet, lastTelemetry, totals);
      }
      SheetUI.renderStatus(sheet, state, buildTurnStatusMessage_(state, settings.mode, passInfo.note));
      return;
    }

    if (Date.now() - startMs >= CONTROLLER_CONFIG.AI_DEMO_MAX_MS) {
      saveState_(state);
      const aiLegal = OthelloEngine.getLegalMoves(state.board, state.turn);
      SheetUI.renderBoard(sheet, state, aiLegal, currentCoord);
      if (lastTelemetry) {
        SheetUI.renderTelemetry(sheet, lastTelemetry, totals);
      }
      if (typeof SheetUI.setContinueAiHighlight === 'function') {
        SheetUI.setContinueAiHighlight(sheet, true);
      }
      SheetUI.renderStatus(
        sheet,
        state,
        'Demo paused before 6-min limit. Check "Continue AI" (O6) to resume.'
      );
      ss.toast('AI vs AI Demo paused safely before timeout.', 'Othello Arena', 6);
      return;
    }

    const turnResult = executeSingleAiTurn_(ss, state, totals, settings);
    state = turnResult.state;
    totals = turnResult.totals;
    currentCoord = turnResult.lastMoveCoord;
    lastTelemetry = turnResult.telemetry;
    steps += 1;

    if (settings.mode === CONTROLLER_CONFIG.MODE_AI_VS_AI && !isGameOver_(state)) {
      SheetUI.renderBoard(sheet, state, [], currentCoord);
      SheetUI.renderTelemetry(sheet, lastTelemetry, totals);
      const nextAiCfg = getAiConfigForTurn_(state, settings);
      SheetUI.renderStatus(
        sheet,
        state,
        'AI vs AI Demo: ' +
          turnResult.aiLabel +
          ' played ' +
          turnResult.move +
          ' (move ' +
          getMoveCount_(state) +
          '). Next: ' +
          nextAiCfg.sideLabel +
          ' (' +
          nextAiCfg.modelId +
          ' / ' +
          nextAiCfg.difficulty +
          ')...'
      );
      SpreadsheetApp.flush();
    }
  }

  // Final pass resolution and UI sync after hitting step cap (e.g., AI-Black opening move).
  const finalPass = resolveAutoPasses_(state, ss);
  state = finalPass.state;
  saveState_(state);

  const finalLegal = isGameOver_(state) ? [] : OthelloEngine.getLegalMoves(state.board, state.turn);
  SheetUI.renderBoard(sheet, state, finalLegal, currentCoord);
  if (lastTelemetry) {
    SheetUI.renderTelemetry(sheet, lastTelemetry, totals);
  }

  if (isGameOver_(state)) {
    if (typeof SheetUI.setContinueAiHighlight === 'function') {
      SheetUI.setContinueAiHighlight(sheet, false);
    }
    SheetUI.renderStatus(sheet, state, buildGameOverMessage_(state));
  } else if (settings.mode === CONTROLLER_CONFIG.MODE_AI_VS_AI) {
    if (typeof SheetUI.setContinueAiHighlight === 'function') {
      SheetUI.setContinueAiHighlight(sheet, true);
    }
    SheetUI.renderStatus(
      sheet,
      state,
      'Demo paused before 6-min limit. Check "Continue AI" (O6) to resume.'
    );
  } else {
    if (typeof SheetUI.setContinueAiHighlight === 'function') {
      SheetUI.setContinueAiHighlight(sheet, false);
    }
    SheetUI.renderStatus(sheet, state, buildTurnStatusMessage_(state, settings.mode, finalPass.note));
  }
}

/**
 * Synchronizes M3 (Mode) when the user edits M4 (Black) or M5 (White).
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet - Game sheet.
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss - Parent spreadsheet.
 * @private
 */
function syncModeFromPlayers_(sheet, ss) {
  const m4 = String(sheet.getRange('M4').getValue() || '').trim();
  const m5 = String(sheet.getRange('M5').getValue() || '').trim();
  const currentMode = String(sheet.getRange('M3').getValue() || '').trim();
  const blackIsHuman = m4 === CONTROLLER_CONFIG.HUMAN_OPTION;
  const whiteIsHuman = m5 === CONTROLLER_CONFIG.HUMAN_OPTION;

  let targetMode;
  if (blackIsHuman && whiteIsHuman) {
    targetMode = CONTROLLER_CONFIG.MODE_HUMAN_VS_HUMAN;
  } else if (blackIsHuman) {
    targetMode = CONTROLLER_CONFIG.MODE_HUMAN_BLACK;
  } else if (whiteIsHuman) {
    targetMode = CONTROLLER_CONFIG.MODE_AI_BLACK;
  } else {
    targetMode = CONTROLLER_CONFIG.MODE_AI_VS_AI;
  }

  if (currentMode !== targetMode) {
    sheet.getRange('M3').setValue(targetMode);
  }
  ss.toast('Mode set to "' + targetMode + '".', 'Othello Arena', 4);
}

/**
 * Synchronizes M4 (Black) and M5 (White) when the user edits M3 (Mode).
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet - Game sheet.
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss - Parent spreadsheet.
 * @private
 */
function syncPlayersFromMode_(sheet, ss) {
  const mode = String(sheet.getRange('M3').getValue() || '').trim();
  const m4 = String(sheet.getRange('M4').getValue() || '').trim();
  const m5 = String(sheet.getRange('M5').getValue() || '').trim();
  let nextM4 = m4;
  let nextM5 = m5;

  if (mode === CONTROLLER_CONFIG.MODE_HUMAN_BLACK) {
    nextM4 = CONTROLLER_CONFIG.HUMAN_OPTION;
    if (!m5 || m5 === CONTROLLER_CONFIG.HUMAN_OPTION) {
      nextM5 = 'gemini-decision-2';
    }
  } else if (mode === CONTROLLER_CONFIG.MODE_AI_BLACK) {
    if (!m4 || m4 === CONTROLLER_CONFIG.HUMAN_OPTION) {
      nextM4 = 'gemini-decision-2';
    }
    nextM5 = CONTROLLER_CONFIG.HUMAN_OPTION;
  } else if (mode === CONTROLLER_CONFIG.MODE_AI_VS_AI) {
    if (!m4 || m4 === CONTROLLER_CONFIG.HUMAN_OPTION) {
      nextM4 = 'gemini-decision-2';
    }
    if (!m5 || m5 === CONTROLLER_CONFIG.HUMAN_OPTION) {
      nextM5 = 'gemini-decision-1';
    }
  } else if (mode === CONTROLLER_CONFIG.MODE_HUMAN_VS_HUMAN) {
    nextM4 = CONTROLLER_CONFIG.HUMAN_OPTION;
    nextM5 = CONTROLLER_CONFIG.HUMAN_OPTION;
  } else {
    return;
  }

  if (m4 !== nextM4) {
    sheet.getRange('M4').setValue(nextM4);
  }
  if (m5 !== nextM5) {
    sheet.getRange('M5').setValue(nextM5);
  }
  ss.toast('Players synced: Black=' + nextM4 + ', White=' + nextM5 + '.', 'Othello Arena', 4);
}

/**
 * Resolves the AI model, difficulty, and side label for the current side to move.
 *
 * @param {Object} state - Current game state.
 * @param {Object} settings - Normalized settings from SheetUI.readSettings().
 * @returns {{modelId: string, difficulty: string, sideLabel: string}}
 * @private
 */
function getAiConfigForTurn_(state, settings) {
  const isBlack = state && state.turn === OTHELLO_BLACK;
  const sideLabel = isBlack ? 'Black AI' : 'White AI';
  const modelId = isBlack
    ? settings.blackModelId || settings.modelId || CONTROLLER_CONFIG.DEFAULT_MODEL_ID
    : settings.whiteModelId || settings.modelId || CONTROLLER_CONFIG.DEFAULT_MODEL_ID;
  const difficulty = isBlack
    ? settings.blackDifficulty || settings.difficulty || CONTROLLER_CONFIG.DEFAULT_DIFFICULTY
    : settings.whiteDifficulty || settings.difficulty || CONTROLLER_CONFIG.DEFAULT_DIFFICULTY;
  return {
    modelId: modelId,
    difficulty: difficulty,
    sideLabel: sideLabel,
  };
}

/**
 * Routes a turn request to HybridPlayer, DecisionsPlayer, or GenPlayer based on modelId.
 *
 * @param {Object} state - Current game state.
 * @param {{modelId: string, difficulty: string, sideLabel: string}} cfg - Active side AI config.
 * @returns {Object} Telemetry result from the selected player module.
 * @private
 */
function chooseMoveForConfig_(state, cfg) {
  const modelId = String(cfg.modelId || CONTROLLER_CONFIG.DEFAULT_MODEL_ID);
  const opts = {
    modelId: modelId,
    difficulty: cfg.difficulty,
    maxRetries: 3,
  };
  if (typeof HybridPlayer !== 'undefined' && HybridPlayer.isHybridModel(modelId)) {
    return HybridPlayer.chooseMove(state, opts);
  }
  if (modelId.indexOf('gemini-decision-') === 0) {
    return DecisionsPlayer.chooseMove(state, opts);
  }
  return GenPlayer.chooseMove(state, opts);
}

/**
 * Formats the display label shown in M16 telemetry mode and status/toast messages.
 *
 * @param {{modelId: string, difficulty: string, sideLabel: string}} aiCfg - Active side AI config.
 * @param {Object} rawTelemetry - Raw telemetry returned by the player module.
 * @returns {string}
 * @private
 */
function formatAiLabel_(aiCfg, rawTelemetry) {
  if (
    typeof HybridPlayer !== 'undefined' &&
    HybridPlayer.isHybridModel(aiCfg.modelId) &&
    rawTelemetry &&
    rawTelemetry.extra
  ) {
    const extra = rawTelemetry.extra;
    const route = extra.escalated ? 'escalated' : 'direct';
    const dp =
      typeof extra.margin === 'number' && isFinite(extra.margin)
        ? ' dp=' + extra.margin.toFixed(2)
        : '';
    return aiCfg.sideLabel + ' (' + aiCfg.modelId + ' | ' + route + dp + ')';
  }
  return aiCfg.sideLabel + ' (' + aiCfg.modelId + ' / ' + aiCfg.difficulty + ')';
}

/**
 * Calls the appropriate AI player module to pick one move using the active side's
 * configured model and difficulty, updates cumulative telemetry, applies the move,
 * and persists both state and totals.
 *
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss - Parent spreadsheet.
 * @param {Object} state - Current game state.
 * @param {Object} totals - Cumulative telemetry totals.
 * @param {Object} settings - Normalized settings.
 * @returns {{state: Object, totals: Object, telemetry: Object, lastMoveCoord: Object|null, move: string, aiLabel: string}}
 * @private
 */
function executeSingleAiTurn_(ss, state, totals, settings) {
  const rawCfg = getAiConfigForTurn_(state, settings);
  const aiCfg =
    rawCfg.modelId === CONTROLLER_CONFIG.HUMAN_OPTION
      ? {
          modelId: CONTROLLER_CONFIG.DEFAULT_MODEL_ID,
          difficulty: rawCfg.difficulty,
          sideLabel: rawCfg.sideLabel,
        }
      : rawCfg;
  const rawTelemetry = chooseMoveForConfig_(state, aiCfg);
  const aiLabel = formatAiLabel_(aiCfg, rawTelemetry);

  const telemetry = Object.assign({}, rawTelemetry, {
    mode: aiLabel,
  });

  const move = telemetry && telemetry.move ? telemetry.move : 'PASS';
  const applied = OthelloEngine.applyMove(state, move);
  const nextState = applied.state;
  const nextTotals = accumulateTotals_(totals, rawTelemetry);
  const lastMoveCoord = move === 'PASS' ? null : OthelloEngine.notationToCoord(move);

  saveState_(nextState);
  saveTotals_(nextTotals);

  if (rawTelemetry && rawTelemetry.fallbackUsed) {
    ss.toast(
      aiLabel + ' used deterministic fallback (' + (rawTelemetry.error || 'API unavailable') + ').',
      'Othello Arena',
      6
    );
  }

  return {
    state: nextState,
    totals: nextTotals,
    telemetry: telemetry,
    lastMoveCoord: lastMoveCoord,
    move: move,
    aiLabel: aiLabel,
  };
}

/**
 * Automatically applies 'PASS' whenever the side to move has no legal moves,
 * stopping when either a legal move exists or the game reaches double-pass end.
 *
 * @param {Object} state - Current game state.
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss - Parent spreadsheet.
 * @returns {{state: Object, note: string}}
 * @private
 */
function resolveAutoPasses_(state, ss) {
  let current = state;
  const notes = [];

  for (let i = 0; i < 2; i += 1) {
    if (isGameOver_(current)) {
      break;
    }
    const legal = OthelloEngine.getLegalMoves(current.board, current.turn);
    if (legal.length > 0) {
      break;
    }
    const skippedLabel = OthelloEngine.playerLabel(current.turn);
    notes.push(skippedLabel + ' had no legal moves and passed.');
    ss.toast(skippedLabel + ' has no legal moves — automatic PASS.', 'Othello Arena', 4);
    current = OthelloEngine.applyMove(current, 'PASS').state;
  }

  return {
    state: current,
    note: notes.join(' '),
  };
}

/**
 * Loads game state from DocumentProperties, returning a new game if absent or corrupted.
 *
 * @returns {Object}
 * @private
 */
function loadState_() {
  const raw = PropertiesService.getDocumentProperties().getProperty(
    CONTROLLER_CONFIG.STATE_PROP_KEY
  );
  if (!raw) {
    const fresh = OthelloEngine.newGame();
    saveState_(fresh);
    return fresh;
  }
  try {
    return OthelloEngine.deserializeState(raw);
  } catch (err) {
    const fresh = OthelloEngine.newGame();
    saveState_(fresh);
    return fresh;
  }
}

/**
 * Persists game state JSON in DocumentProperties.
 *
 * @param {Object} state - Game state object.
 * @private
 */
function saveState_(state) {
  const serialized = OthelloEngine.serializeState(state);
  PropertiesService.getDocumentProperties().setProperty(
    CONTROLLER_CONFIG.STATE_PROP_KEY,
    serialized
  );
}

/**
 * Creates a zeroed cumulative telemetry totals object.
 *
 * @returns {Object}
 * @private
 */
function createEmptyTotals_() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    apiCalls: 0,
    retries: 0,
    fallbacks: 0,
    totalLatencyMs: 0,
    moves: 0,
  };
}

/**
 * Loads cumulative telemetry totals from DocumentProperties.
 *
 * @returns {Object}
 * @private
 */
function loadTotals_() {
  const raw = PropertiesService.getDocumentProperties().getProperty(
    CONTROLLER_CONFIG.TOTALS_PROP_KEY
  );
  if (!raw) {
    return createEmptyTotals_();
  }
  try {
    const parsed = JSON.parse(raw);
    return Object.assign(createEmptyTotals_(), parsed);
  } catch (err) {
    return createEmptyTotals_();
  }
}

/**
 * Persists cumulative telemetry totals JSON in DocumentProperties.
 *
 * @param {Object} totals - Cumulative telemetry object.
 * @private
 */
function saveTotals_(totals) {
  PropertiesService.getDocumentProperties().setProperty(
    CONTROLLER_CONFIG.TOTALS_PROP_KEY,
    JSON.stringify(totals)
  );
}

/**
 * Adds a single AI turn's telemetry into cumulative totals.
 *
 * @param {Object} totals - Existing cumulative totals.
 * @param {Object} telemetry - Result returned by DecisionsPlayer.chooseMove.
 * @returns {Object} Updated totals object.
 * @private
 */
function accumulateTotals_(totals, telemetry) {
  const base = Object.assign(createEmptyTotals_(), totals || {});
  if (!telemetry) {
    return base;
  }
  base.inputTokens += Number(telemetry.inputTokens || 0);
  base.outputTokens += Number(telemetry.outputTokens || 0);
  base.totalTokens += Number(telemetry.totalTokens || 0);
  base.estimatedCostUsd += Number(telemetry.estimatedCostUsd || 0);
  base.apiCalls += Number(telemetry.apiCalls || 0);
  base.retries += Number(telemetry.retries || 0);
  base.fallbacks += telemetry.fallbackUsed ? 1 : 0;
  base.totalLatencyMs += Number(telemetry.latencyMs || 0);
  base.moves += 1;
  return base;
}

/**
 * Normalizes settings read from SheetUI.readSettings().
 * Supports separate Black AI and White AI model/difficulty settings with
 * fallback to legacy single modelId/difficulty fields.
 *
 * @param {Object} raw - Settings object from SheetUI.
 * @returns {{mode: string, blackModelId: string, blackDifficulty: string, whiteModelId: string, whiteDifficulty: string, modelId: string, difficulty: string}}
 * @private
 */
function normalizeSettings_(raw) {
  const settings = raw || {};
  const fallbackModel = settings.modelId || CONTROLLER_CONFIG.DEFAULT_MODEL_ID;
  const fallbackDifficulty = settings.difficulty || CONTROLLER_CONFIG.DEFAULT_DIFFICULTY;
  const blackModelId = settings.blackModelId || fallbackModel;
  const blackDifficulty = settings.blackDifficulty || fallbackDifficulty;
  const whiteModelId = settings.whiteModelId || fallbackModel;
  const whiteDifficulty = settings.whiteDifficulty || fallbackDifficulty;
  return {
    mode: settings.mode || CONTROLLER_CONFIG.DEFAULT_MODE,
    blackModelId: blackModelId,
    blackDifficulty: blackDifficulty,
    whiteModelId: whiteModelId,
    whiteDifficulty: whiteDifficulty,
    modelId: blackModelId,
    difficulty: blackDifficulty,
  };
}

/**
 * Returns true if the specified side is controlled by a human in the given mode.
 *
 * @param {number} turn - OTHELLO_BLACK (1) or OTHELLO_WHITE (-1).
 * @param {string} mode - Configured match mode string.
 * @returns {boolean}
 * @private
 */
function isHumanTurn_(turn, mode) {
  if (mode === CONTROLLER_CONFIG.MODE_HUMAN_VS_HUMAN) {
    return true;
  }
  if (mode === CONTROLLER_CONFIG.MODE_AI_VS_AI) {
    return false;
  }
  if (mode === CONTROLLER_CONFIG.MODE_AI_BLACK) {
    return turn === OTHELLO_WHITE;
  }
  return turn === OTHELLO_BLACK;
}

/**
 * Returns true if a checkbox edit value represents checked state.
 *
 * @param {*} value - Cell edit value.
 * @returns {boolean}
 * @private
 */
function isChecked_(value) {
  return value === true || String(value).trim().toUpperCase() === 'TRUE';
}

/**
 * Returns true if the edited board cell value should be treated as a move placement.
 * Accepts 'x', 'X', '1', '●', '○', or any non-empty marker string.
 *
 * @param {*} value - Cell edit value.
 * @returns {boolean}
 * @private
 */
function isValidMoveInput_(value) {
  if (value === null || value === undefined) {
    return false;
  }
  const text = String(value).trim();
  if (!text) {
    return false;
  }
  return CONTROLLER_CONFIG.MOVE_MARKERS.indexOf(text) !== -1 || text.length > 0;
}

/**
 * Checks whether the Othello state has reached a terminal state.
 *
 * @param {Object} state - Game state object.
 * @returns {boolean}
 * @private
 */
function isGameOver_(state) {
  return Boolean(state && (state.gameOver || state.isOver));
}

/**
 * Extracts move count from state regardless of property naming convention.
 *
 * @param {Object} state - Game state object.
 * @returns {number}
 * @private
 */
function getMoveCount_(state) {
  if (!state) {
    return 0;
  }
  if (typeof state.moveCount === 'number') {
    return state.moveCount;
  }
  if (Array.isArray(state.history)) {
    return state.history.length;
  }
  return 0;
}

/**
 * Resolves the last played board coordinate if stored in state.
 *
 * @param {Object} state - Game state object.
 * @returns {{row: number, col: number}|null}
 * @private
 */
function getLastMoveCoord_(state) {
  if (!state || !state.lastMove || state.lastMove === 'PASS') {
    return null;
  }
  if (typeof state.lastMove === 'object' && typeof state.lastMove.row === 'number') {
    return state.lastMove;
  }
  try {
    return OthelloEngine.notationToCoord(String(state.lastMove));
  } catch (err) {
    return null;
  }
}

/**
 * Formats the status text for an active turn.
 *
 * @param {Object} state - Current game state.
 * @param {string} mode - Match mode string.
 * @param {string} passNote - Optional auto-pass notice.
 * @returns {string}
 * @private
 */
function buildTurnStatusMessage_(state, mode, passNote) {
  const label = OthelloEngine.playerLabel(state.turn);
  const prefix = passNote ? passNote + ' ' : '';
  if (isHumanTurn_(state.turn, mode)) {
    return prefix + 'Your turn (' + label + "). Type 'x' on a ・ cell.";
  }
  return prefix + 'AI turn (' + label + '). Use "Play One AI Move (Debug)" if paused.';
}

/**
 * Formats the final status message when the game is over.
 *
 * @param {Object} state - Terminal game state.
 * @returns {string}
 * @private
 */
function buildGameOverMessage_(state) {
  const counts = OthelloEngine.countDiscs(state.board);
  let outcome = 'Draw!';
  if (counts.black > counts.white) {
    outcome = 'Black (●) wins!';
  } else if (counts.white > counts.black) {
    outcome = 'White (○) wins!';
  }
  return 'Game Over — ' + outcome + ' (' + counts.black + ' : ' + counts.white + ')';
}
