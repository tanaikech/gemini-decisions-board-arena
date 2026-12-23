#!/usr/bin/env node
/**
 * Verification suite for Google Apps Script Othello (for_google_apps_script/).
 *
 * Loads all 4 .gs files into a single Node vm sandbox with mocked GAS services
 * (PropertiesService, SpreadsheetApp, UrlFetchApp, LockService, ScriptApp,
 * Utilities, Logger) and verifies syntax, engine parity, Decisions API protocol,
 * SheetUI rendering, MainController workflows, secret/privacy hygiene, and
 * README consistency.
 *
 * Run: node for_google_apps_script/tests/verify_gas.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const GAS_DIR = path.resolve(__dirname, '..');
const GS_FILES = [
  'OthelloEngine.gs',
  'DecisionsPlayer.gs',
  'GenPlayer.gs',
  'SheetUI.gs',
  'MainController.gs',
];

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    failures.push({ name, error: err && err.stack ? err.stack : String(err) });
    console.log(`  FAIL  ${name}\n        ${err && err.message ? err.message : err}`);
  }
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

// ---------------------------------------------------------------------------
// Mock GAS Environment Factory
// ---------------------------------------------------------------------------

function createMockProperties() {
  const store = Object.create(null);
  return {
    _store: store,
    getProperty(key) {
      return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null;
    },
    setProperty(key, value) {
      store[key] = String(value);
      return this;
    },
    setProperties(obj, deleteAllOthers) {
      if (deleteAllOthers) {
        for (const k of Object.keys(store)) delete store[k];
      }
      for (const [k, v] of Object.entries(obj)) store[k] = String(v);
      return this;
    },
    deleteProperty(key) {
      delete store[key];
      return this;
    },
    deleteAllProperties() {
      for (const k of Object.keys(store)) delete store[k];
      return this;
    },
    getProperties() {
      return { ...store };
    },
    getKeys() {
      return Object.keys(store);
    },
  };
}

function colLettersToIndex(letters) {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx;
}

function indexToColLetters(col) {
  let n = col;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function parseA1(a1) {
  const clean = String(a1).replace(/\$/g, '').trim();
  const parts = clean.split(':');
  const parseSingle = (s) => {
    const m = s.match(/^([A-Z]+)(\d+)$/i);
    if (!m) throw new Error(`MockRange: invalid A1 notation "${a1}"`);
    return {
      col: colLettersToIndex(m[1].toUpperCase()),
      row: parseInt(m[2], 10),
    };
  };
  const start = parseSingle(parts[0]);
  const end = parts[1] ? parseSingle(parts[1]) : start;
  return {
    row: Math.min(start.row, end.row),
    col: Math.min(start.col, end.col),
    numRows: Math.abs(end.row - start.row) + 1,
    numCols: Math.abs(end.col - start.col) + 1,
  };
}

function createMockSheet(name) {
  const values = new Map();
  const formulas = new Map();
  const backgrounds = new Map();
  const fontColors = new Map();
  const fontWeights = new Map();
  const fontSizes = new Map();
  const numberFormats = new Map();
  const dataValidations = new Map();
  const notes = new Map();
  const hAligns = new Map();
  const vAligns = new Map();
  const wraps = new Map();
  const merges = [];
  let conditionalRules = [];
  const key = (r, c) => `${r},${c}`;

  function makeRange(row, col, numRows, numCols) {
    const r0 = row;
    const c0 = col;
    const nr = numRows || 1;
    const nc = numCols || 1;

    const range = {
      getRow: () => r0,
      getColumn: () => c0,
      getNumRows: () => nr,
      getNumColumns: () => nc,
      getLastRow: () => r0 + nr - 1,
      getLastColumn: () => c0 + nc - 1,
      getSheet: () => sheet,
      getCell: (rowOffset, colOffset) => makeRange(r0 + rowOffset - 1, c0 + colOffset - 1, 1, 1),
      getA1Notation: () => {
        const s = `${indexToColLetters(c0)}${r0}`;
        if (nr === 1 && nc === 1) return s;
        return `${s}:${indexToColLetters(c0 + nc - 1)}${r0 + nr - 1}`;
      },
      getValue: () => (values.has(key(r0, c0)) ? values.get(key(r0, c0)) : ''),
      getValues: () => {
        const out = [];
        for (let r = 0; r < nr; r++) {
          const line = [];
          for (let c = 0; c < nc; c++) {
            const k = key(r0 + r, c0 + c);
            line.push(values.has(k) ? values.get(k) : '');
          }
          out.push(line);
        }
        return out;
      },
      setValue: (v) => {
        if (sheet._strictValidation) {
          const dv = dataValidations.get(key(r0, c0));
          if (dv && dv.type === 'LIST' && dv.allowInvalid === false && Array.isArray(dv.list)) {
            if (!dv.list.includes(v)) {
              throw new Error(`DataValidation violation at ${indexToColLetters(c0)}${r0}: "${v}" not in [${dv.list.join(', ')}]`);
            }
          }
        }
        values.set(key(r0, c0), v);
        if (typeof v === 'string' && v.startsWith('=')) {
          formulas.set(key(r0, c0), v);
        }
        return range;
      },
      setValues: (grid) => {
        for (let r = 0; r < grid.length; r++) {
          for (let c = 0; c < grid[r].length; c++) {
            const k = key(r0 + r, c0 + c);
            values.set(k, grid[r][c]);
            if (typeof grid[r][c] === 'string' && grid[r][c].startsWith('=')) {
              formulas.set(k, grid[r][c]);
            }
          }
        }
        return range;
      },
      getFormula: () => (formulas.has(key(r0, c0)) ? formulas.get(key(r0, c0)) : ''),
      getFormulas: () => {
        const out = [];
        for (let r = 0; r < nr; r++) {
          const line = [];
          for (let c = 0; c < nc; c++) {
            const k = key(r0 + r, c0 + c);
            line.push(formulas.has(k) ? formulas.get(k) : '');
          }
          out.push(line);
        }
        return out;
      },
      setFormula: (f) => {
        formulas.set(key(r0, c0), f);
        values.set(key(r0, c0), f);
        return range;
      },
      setFormulas: (grid) => {
        for (let r = 0; r < grid.length; r++) {
          for (let c = 0; c < grid[r].length; c++) {
            const k = key(r0 + r, c0 + c);
            formulas.set(k, grid[r][c]);
            values.set(k, grid[r][c]);
          }
        }
        return range;
      },
      clearContent: () => {
        for (let r = 0; r < nr; r++) {
          for (let c = 0; c < nc; c++) {
            const k = key(r0 + r, c0 + c);
            values.delete(k);
            formulas.delete(k);
          }
        }
        return range;
      },
      clear: () => {
        for (let r = 0; r < nr; r++) {
          for (let c = 0; c < nc; c++) {
            const k = key(r0 + r, c0 + c);
            values.delete(k);
            formulas.delete(k);
            backgrounds.delete(k);
            fontColors.delete(k);
            dataValidations.delete(k);
            notes.delete(k);
          }
        }
        return range;
      },
      clearFormat: () => range,
      clearDataValidations: () => {
        for (let r = 0; r < nr; r++) {
          for (let c = 0; c < nc; c++) dataValidations.delete(key(r0 + r, c0 + c));
        }
        return range;
      },
      setBackground: (color) => {
        for (let r = 0; r < nr; r++) {
          for (let c = 0; c < nc; c++) backgrounds.set(key(r0 + r, c0 + c), color);
        }
        return range;
      },
      setBackgrounds: (grid) => {
        for (let r = 0; r < grid.length; r++) {
          for (let c = 0; c < grid[r].length; c++) backgrounds.set(key(r0 + r, c0 + c), grid[r][c]);
        }
        return range;
      },
      getBackground: () => backgrounds.get(key(r0, c0)) || '#ffffff',
      setFontColor: (color) => {
        for (let r = 0; r < nr; r++) {
          for (let c = 0; c < nc; c++) fontColors.set(key(r0 + r, c0 + c), color);
        }
        return range;
      },
      setFontColors: (grid) => {
        for (let r = 0; r < grid.length; r++) {
          for (let c = 0; c < grid[r].length; c++) fontColors.set(key(r0 + r, c0 + c), grid[r][c]);
        }
        return range;
      },
      setFontWeight: (w) => {
        for (let r = 0; r < nr; r++) {
          for (let c = 0; c < nc; c++) fontWeights.set(key(r0 + r, c0 + c), w);
        }
        return range;
      },
      setFontWeights: () => range,
      setFontSize: (s) => {
        for (let r = 0; r < nr; r++) {
          for (let c = 0; c < nc; c++) fontSizes.set(key(r0 + r, c0 + c), s);
        }
        return range;
      },
      setFontSizes: (grid) => {
        for (let r = 0; r < grid.length; r++) {
          for (let c = 0; c < grid[r].length; c++) fontSizes.set(key(r0 + r, c0 + c), grid[r][c]);
        }
        return range;
      },
      setFontFamily: () => range,
      setFontStyle: () => range,
      setHorizontalAlignment: (a) => {
        for (let r = 0; r < nr; r++) {
          for (let c = 0; c < nc; c++) hAligns.set(key(r0 + r, c0 + c), a);
        }
        return range;
      },
      setHorizontalAlignments: () => range,
      setVerticalAlignment: (a) => {
        for (let r = 0; r < nr; r++) {
          for (let c = 0; c < nc; c++) vAligns.set(key(r0 + r, c0 + c), a);
        }
        return range;
      },
      setVerticalAlignments: () => range,
      setWrap: (w) => {
        for (let r = 0; r < nr; r++) {
          for (let c = 0; c < nc; c++) wraps.set(key(r0 + r, c0 + c), w);
        }
        return range;
      },
      setWrapStrategy: () => range,
      setBorder: () => range,
      setNumberFormat: (f) => {
        for (let r = 0; r < nr; r++) {
          for (let c = 0; c < nc; c++) numberFormats.set(key(r0 + r, c0 + c), f);
        }
        return range;
      },
      setNumberFormats: (grid) => {
        for (let r = 0; r < grid.length; r++) {
          for (let c = 0; c < grid[r].length; c++) numberFormats.set(key(r0 + r, c0 + c), grid[r][c]);
        }
        return range;
      },
      setDataValidation: (rule) => {
        for (let r = 0; r < nr; r++) {
          for (let c = 0; c < nc; c++) dataValidations.set(key(r0 + r, c0 + c), rule);
        }
        return range;
      },
      insertCheckboxes: (checkedVal, uncheckedVal) => {
        for (let r = 0; r < nr; r++) {
          for (let c = 0; c < nc; c++) {
            const k = key(r0 + r, c0 + c);
            values.set(k, uncheckedVal !== undefined ? uncheckedVal : false);
            dataValidations.set(k, { type: 'CHECKBOX', checkedVal, uncheckedVal });
          }
        }
        return range;
      },
      setNote: (n) => {
        for (let r = 0; r < nr; r++) {
          for (let c = 0; c < nc; c++) notes.set(key(r0 + r, c0 + c), n);
        }
        return range;
      },
      setNotes: (grid) => {
        for (let r = 0; r < grid.length; r++) {
          for (let c = 0; c < grid[r].length; c++) notes.set(key(r0 + r, c0 + c), grid[r][c]);
        }
        return range;
      },
      merge: () => {
        merges.push(range.getA1Notation());
        return range;
      },
      mergeAcross: () => {
        merges.push(range.getA1Notation());
        return range;
      },
      breakApart: () => range,
      isPartOfMerge: () => false,
      getMergedRanges: () => [],
      activate: () => range,
    };
    return range;
  }

  const sheet = {
    _values: values,
    _formulas: formulas,
    _backgrounds: backgrounds,
    _numberFormats: numberFormats,
    _dataValidations: dataValidations,
    _merges: merges,
    _getConditionalRules: () => conditionalRules,
    _clearRulesCalls: 0,
    getName: () => name,
    setName: (n) => { name = n; return sheet; },
    getRange: (a, b, c, d) => {
      if (typeof a === 'string') {
        const p = parseA1(a);
        return makeRange(p.row, p.col, p.numRows, p.numCols);
      }
      return makeRange(a, b, c || 1, d || 1);
    },
    getDataRange: () => makeRange(1, 1, 30, 20),
    getMaxRows: () => 1000,
    getMaxColumns: () => 26,
    setColumnWidth: () => sheet,
    setColumnWidths: () => sheet,
    setRowHeight: () => sheet,
    setRowHeights: () => sheet,
    setHiddenGridlines: () => sheet,
    setTabColor: () => sheet,
    setFrozenRows: () => sheet,
    setFrozenColumns: () => sheet,
    clear: () => {
      values.clear();
      formulas.clear();
      backgrounds.clear();
      fontColors.clear();
      if (!sheet._strictValidation) {
        dataValidations.clear();
      }
      notes.clear();
      merges.length = 0;
      return sheet;
    },
    clearContents: () => {
      values.clear();
      formulas.clear();
      return sheet;
    },
    clearConditionalFormatRules: () => {
      sheet._clearRulesCalls++;
      conditionalRules = [];
      return sheet;
    },
    getConditionalFormatRules: () => conditionalRules.slice(),
    setConditionalFormatRules: (rules) => {
      conditionalRules = rules.slice();
      return sheet;
    },
    autoResizeColumn: () => sheet,
    autoResizeColumns: () => sheet,
    hideRows: () => sheet,
    hideColumns: () => sheet,
    showSheet: () => sheet,
    activate: () => sheet,
    getSheetId: () => 1,
    getParent: () => null,
    deleteRows: () => sheet,
    deleteColumns: () => sheet,
    insertRowsAfter: () => sheet,
    insertColumnsAfter: () => sheet,
    protect: () => ({
      setDescription: () => ({}),
      setWarningOnly: () => ({}),
    }),
  };
  return sheet;
}

function createGasSandbox() {
  const scriptProps = createMockProperties();
  const docProps = createMockProperties();
  const userProps = createMockProperties();
  const sheets = new Map();
  const logs = [];
  const toasts = [];
  const alerts = [];
  const menus = [];
  const triggers = [];
  const sleepCalls = [];
  const fetchCalls = [];
  const eventTimeline = [];
  let flushCount = 0;
  let nextTriggerId = 1;
  let fetchHandler = () => {
    throw new Error('Unexpected UrlFetchApp.fetch call (no mock handler configured)');
  };
  let promptResponse = { button: 'CANCEL', text: '' };

  const lockState = {
    held: false,
    acquireCount: 0,
    releaseCount: 0,
    shouldFailAcquire: false,
  };

  const ui = {
    Button: { OK: 'OK', CANCEL: 'CANCEL', YES: 'YES', NO: 'NO', CLOSE: 'CLOSE' },
    ButtonSet: { OK: 'OK', OK_CANCEL: 'OK_CANCEL', YES_NO: 'YES_NO', YES_NO_CANCEL: 'YES_NO_CANCEL' },
    createMenu(title) {
      const menu = { title, items: [] };
      const builder = {
        addItem(label, fnName) {
          menu.items.push({ type: 'item', label, fnName });
          return builder;
        },
        addSeparator() {
          menu.items.push({ type: 'separator' });
          return builder;
        },
        addToUi() {
          menus.push(menu);
        },
      };
      return builder;
    },
    alert(...args) {
      alerts.push(args.join(' | '));
      return 'OK';
    },
    prompt(...args) {
      return {
        getSelectedButton: () => promptResponse.button,
        getResponseText: () => promptResponse.text,
        _args: args,
      };
    },
  };

  const spreadsheet = {
    getSheetByName(name) {
      return sheets.has(name) ? sheets.get(name) : null;
    },
    insertSheet(name) {
      const s = createMockSheet(name);
      sheets.set(name, s);
      return s;
    },
    getSheets() {
      return Array.from(sheets.values());
    },
    getActiveSheet() {
      return sheets.values().next().value || null;
    },
    getId() {
      return 'mock-spreadsheet-id';
    },
    toast(msg, title, timeout) {
      toasts.push({ msg, title, timeout });
    },
    setActiveSheet(s) {
      return s;
    },
  };

  const makeRuleBuilder = () => {
    const rule = { conditions: [], ranges: [] };
    const b = {
      whenTextEqualTo(v) { rule.conditions.push({ type: 'eq', v }); return b; },
      whenTextContains(v) { rule.conditions.push({ type: 'contains', v }); return b; },
      whenFormulaSatisfied(f) { rule.conditions.push({ type: 'formula', f }); return b; },
      whenCellEmpty() { rule.conditions.push({ type: 'empty' }); return b; },
      whenCellNotEmpty() { rule.conditions.push({ type: 'notEmpty' }); return b; },
      setBackground(c) { rule.bg = c; return b; },
      setFontColor(c) { rule.fg = c; return b; },
      setBold(v) { rule.bold = v; return b; },
      setRanges(rs) { rule.ranges = rs; return b; },
      build() { return rule; },
    };
    return b;
  };

  const makeValidationBuilder = () => {
    const dv = {};
    const b = {
      requireValueInList(list, showDropdown) { dv.type = 'LIST'; dv.list = list; dv.showDropdown = showDropdown; return b; },
      requireCheckbox() { dv.type = 'CHECKBOX'; return b; },
      setAllowInvalid(v) { dv.allowInvalid = v; return b; },
      setHelpText(t) { dv.helpText = t; return b; },
      build() { return dv; },
    };
    return b;
  };

  const sandbox = {
    console: {
      log: (...a) => logs.push(a.map(String).join(' ')),
      warn: (...a) => logs.push(a.map(String).join(' ')),
      error: (...a) => logs.push(a.map(String).join(' ')),
    },
    Logger: {
      log: (...a) => logs.push(a.map(String).join(' ')),
    },
    PropertiesService: {
      getScriptProperties: () => scriptProps,
      getDocumentProperties: () => docProps,
      getUserProperties: () => userProps,
    },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => spreadsheet,
      getActive: () => spreadsheet,
      getUi: () => ui,
      flush: () => {
        flushCount++;
        eventTimeline.push('flush');
      },
      newDataValidation: makeValidationBuilder,
      newConditionalFormatRule: makeRuleBuilder,
      BorderStyle: {
        SOLID: 'SOLID',
        SOLID_MEDIUM: 'SOLID_MEDIUM',
        SOLID_THICK: 'SOLID_THICK',
        DOUBLE: 'DOUBLE',
        DASHED: 'DASHED',
        DOTTED: 'DOTTED',
      },
      WrapStrategy: {
        WRAP: 'WRAP',
        OVERFLOW: 'OVERFLOW',
        CLIP: 'CLIP',
      },
    },
    UrlFetchApp: {
      fetch(url, params) {
        eventTimeline.push('fetch');
        const call = { url, params, parsedBody: null };
        if (params && typeof params.payload === 'string') {
          try {
            call.parsedBody = JSON.parse(params.payload);
          } catch (_) {
            call.parsedBody = null;
          }
        }
        fetchCalls.push(call);
        return fetchHandler(url, params, call);
      },
    },
    LockService: {
      getScriptLock() {
        return {
          tryLock() {
            if (lockState.shouldFailAcquire) return false;
            lockState.held = true;
            lockState.acquireCount++;
            return true;
          },
          waitLock() {
            lockState.held = true;
            lockState.acquireCount++;
          },
          releaseLock() {
            if (lockState.held) {
              lockState.held = false;
              lockState.releaseCount++;
            }
          },
          hasLock: () => lockState.held,
        };
      },
      getDocumentLock() {
        return this.getScriptLock();
      },
    },
    ScriptApp: {
      EventType: { ON_EDIT: 'ON_EDIT', ON_OPEN: 'ON_OPEN', CLOCK: 'CLOCK' },
      getProjectTriggers: () => triggers.slice(),
      deleteTrigger: (t) => {
        const idx = triggers.findIndex((x) => x.getUniqueId() === t.getUniqueId());
        if (idx >= 0) triggers.splice(idx, 1);
      },
      newTrigger(handlerName) {
        const spec = { handlerName, id: `trig_${nextTriggerId++}`, eventType: null, source: null };
        const builder = {
          forSpreadsheet(ss) { spec.source = ss; return builder; },
          onEdit() { spec.eventType = 'ON_EDIT'; return builder; },
          onOpen() { spec.eventType = 'ON_OPEN'; return builder; },
          create() {
            const trig = {
              getHandlerFunction: () => spec.handlerName,
              getEventType: () => spec.eventType,
              getUniqueId: () => spec.id,
            };
            triggers.push(trig);
            return trig;
          },
        };
        return builder;
      },
    },
    Utilities: {
      sleep: (ms) => { sleepCalls.push(ms); },
      formatDate: (d) => new Date(d).toISOString(),
    },
  };

  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);

  for (const file of GS_FILES) {
    const full = path.join(GAS_DIR, file);
    const code = fs.readFileSync(full, 'utf8');
    new vm.Script(code, { filename: file }).runInContext(ctx);
  }

  // In Node's vm, top-level `const`/`let` live in the script lexical scope,
  // not as properties on the sandbox object. Mirror them onto ctx for tests.
  const lexicalExports = vm.runInContext(`({
    OTHELLO_EMPTY: typeof OTHELLO_EMPTY !== 'undefined' ? OTHELLO_EMPTY : undefined,
    OTHELLO_BLACK: typeof OTHELLO_BLACK !== 'undefined' ? OTHELLO_BLACK : undefined,
    OTHELLO_WHITE: typeof OTHELLO_WHITE !== 'undefined' ? OTHELLO_WHITE : undefined,
    OTHELLO_COLUMNS: typeof OTHELLO_COLUMNS !== 'undefined' ? OTHELLO_COLUMNS : undefined,
    OthelloEngine: typeof OthelloEngine !== 'undefined' ? OthelloEngine : undefined,
    SCORE_RUBRIC: typeof SCORE_RUBRIC !== 'undefined' ? SCORE_RUBRIC : undefined,
    DECISIONS_CONFIG: typeof DECISIONS_CONFIG !== 'undefined' ? DECISIONS_CONFIG : undefined,
    DecisionsPlayer: typeof DecisionsPlayer !== 'undefined' ? DecisionsPlayer : undefined,
    GEN_CONFIG: typeof GEN_CONFIG !== 'undefined' ? GEN_CONFIG : undefined,
    HYBRID_CONFIG: typeof HYBRID_CONFIG !== 'undefined' ? HYBRID_CONFIG : undefined,
    GenPlayer: typeof GenPlayer !== 'undefined' ? GenPlayer : undefined,
    HybridPlayer: typeof HybridPlayer !== 'undefined' ? HybridPlayer : undefined,
    SHEET_CONFIG: typeof SHEET_CONFIG !== 'undefined' ? SHEET_CONFIG : undefined,
    SheetUI: typeof SheetUI !== 'undefined' ? SheetUI : undefined,
  })`, ctx);
  Object.assign(ctx, lexicalExports);

  return {
    ctx,
    scriptProps,
    docProps,
    sheets,
    spreadsheet,
    logs,
    toasts,
    alerts,
    menus,
    triggers,
    sleepCalls,
    fetchCalls,
    eventTimeline,
    lockState,
    getFlushCount: () => flushCount,
    setFetchHandler: (fn) => { fetchHandler = fn; },
    setPromptResponse: (button, text) => { promptResponse = { button, text }; },
    resetRecords: () => {
      logs.length = 0;
      toasts.length = 0;
      alerts.length = 0;
      sleepCalls.length = 0;
      fetchCalls.length = 0;
      eventTimeline.length = 0;
      flushCount = 0;
    },
  };
}

function mockHttpResponse(code, bodyObj) {
  const bodyStr = typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj);
  return {
    getResponseCode: () => code,
    getContentText: () => bodyStr,
    getHeaders: () => ({ 'content-type': 'application/json' }),
  };
}

function makeChoiceResponse(probsObj, inputTokens = 120) {
  const sorted = Object.entries(probsObj).sort((a, b) => b[1] - a[1]);
  const topMove = sorted[0][0];
  return mockHttpResponse(200, {
    answers: {
      best_move: {
        type: 'choice',
        choice: topMove,
        probabilities: probsObj,
      },
    },
    usage: {
      input_tokens: inputTokens,
      output_tokens: 0,
      total_tokens: inputTokens,
    },
  });
}

function makeScoreResponse(scoresMap, inputTokens = 450) {
  const answers = {};
  for (const [k, s] of Object.entries(scoresMap)) {
    answers[k] = {
      type: 'score',
      score: s,
    };
  }
  return mockHttpResponse(200, {
    answers,
    usage: {
      input_tokens: inputTokens,
      output_tokens: 0,
      total_tokens: inputTokens,
    },
  });
}

function makeGenResponse(move, { promptTokens = 200, candidateTokens = 50, thoughtTokens = 100, thoughtText = null, reason = 'Strong positional move' } = {}) {
  const parts = [];
  if (thoughtText) {
    parts.push({ thought: true, text: thoughtText });
  }
  parts.push({ text: JSON.stringify({ move, confidence: 0.85, reason }) });
  return mockHttpResponse(200, {
    candidates: [
      {
        content: {
          parts,
        },
      },
    ],
    usageMetadata: {
      promptTokenCount: promptTokens,
      candidatesTokenCount: candidateTokens,
      thoughtsTokenCount: thoughtTokens,
      totalTokenCount: promptTokens + candidateTokens + thoughtTokens,
    },
  });
}

// ---------------------------------------------------------------------------
// 1. Syntax & V8 Global-Scope Compatibility
// ---------------------------------------------------------------------------
section('1. Syntax & V8 Global-Scope Compatibility');

test('All 5 .gs files exist and have no ES module / CommonJS syntax', () => {
  for (const file of GS_FILES) {
    const full = path.join(GAS_DIR, file);
    assert.ok(fs.existsSync(full), `Missing file: ${file}`);
    const src = fs.readFileSync(full, 'utf8');
    assert.ok(!/^\s*(export|import)\s/m.test(src), `${file} contains ES module import/export`);
    assert.ok(!/\brequire\s*\(/.test(src), `${file} contains CommonJS require()`);
    assert.ok(!/\bmodule\.exports\b/.test(src), `${file} contains module.exports`);
    // Syntax check in isolation
    new vm.Script(src, { filename: file });
  }
});

test('All 5 .gs files load together in a single V8 global scope without duplicate declarations', () => {
  const env = createGasSandbox();
  assert.ok(env.ctx.OthelloEngine, 'OthelloEngine global missing');
  assert.ok(env.ctx.DecisionsPlayer, 'DecisionsPlayer global missing');
  assert.ok(env.ctx.DECISIONS_CONFIG, 'DECISIONS_CONFIG global missing');
  assert.ok(env.ctx.GEN_CONFIG, 'GEN_CONFIG global missing');
  assert.ok(env.ctx.HYBRID_CONFIG, 'HYBRID_CONFIG global missing');
  assert.ok(env.ctx.GenPlayer, 'GenPlayer global missing');
  assert.ok(env.ctx.HybridPlayer, 'HybridPlayer global missing');
  assert.ok(env.ctx.SheetUI, 'SheetUI global missing');
  assert.ok(env.ctx.SHEET_CONFIG, 'SHEET_CONFIG global missing');
  assert.strictEqual(typeof env.ctx.onOpen, 'function', 'onOpen global function missing');
  assert.strictEqual(typeof env.ctx.onSheetEdit, 'function', 'onSheetEdit global function missing');
  assert.strictEqual(typeof env.ctx.installTriggers, 'function', 'installTriggers global function missing');
});

test('appsscript.json is valid V8 manifest with required minimal oauthScopes', () => {
  const p = path.join(GAS_DIR, 'appsscript.json');
  assert.ok(fs.existsSync(p), 'appsscript.json missing');
  const m = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.strictEqual(m.runtimeVersion, 'V8', 'runtimeVersion must be V8');
  assert.ok(Array.isArray(m.oauthScopes), 'oauthScopes must be an array');
  const scopes = m.oauthScopes.join(' ');
  assert.ok(scopes.includes('spreadsheets.currentonly'), 'Missing spreadsheets.currentonly scope');
  assert.ok(scopes.includes('script.external_request'), 'Missing script.external_request scope');
  assert.ok(scopes.includes('script.scriptapp'), 'Missing script.scriptapp scope');
});

test('.clasp.json.example exists and contains no real scriptId', () => {
  const p = path.join(GAS_DIR, '.clasp.json.example');
  assert.ok(fs.existsSync(p), '.clasp.json.example missing');
  const c = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.ok(c.scriptId, 'scriptId placeholder missing');
  assert.ok(!/^[A-Za-z0-9_-]{40,}$/.test(c.scriptId) || /YOUR|EXAMPLE|REPLACE|PLACEHOLDER/i.test(c.scriptId),
    '.clasp.json.example looks like a real scriptId');
});

// ---------------------------------------------------------------------------
// 2. OthelloEngine.gs Parity with src/engine/othello.py
// ---------------------------------------------------------------------------
section('2. OthelloEngine.gs Parity');

test('Global constants match othello.py', () => {
  const { ctx } = createGasSandbox();
  assert.strictEqual(ctx.OTHELLO_EMPTY, 0);
  assert.strictEqual(ctx.OTHELLO_BLACK, 1);
  assert.strictEqual(ctx.OTHELLO_WHITE, -1);
  assert.strictEqual(ctx.OTHELLO_COLUMNS, 'ABCDEFGH');
});

test('newGame initial counts 2/2/60 and exact center placement', () => {
  const { ctx } = createGasSandbox();
  const E = ctx.OthelloEngine;
  const st = E.newGame();
  const counts = E.countDiscs(st.board);
  assert.strictEqual(counts.black, 2);
  assert.strictEqual(counts.white, 2);
  assert.strictEqual(counts.empty, 60);
  assert.strictEqual(st.turn, ctx.OTHELLO_BLACK);
  assert.strictEqual(st.board[3][3], ctx.OTHELLO_WHITE);
  assert.strictEqual(st.board[3][4], ctx.OTHELLO_BLACK);
  assert.strictEqual(st.board[4][3], ctx.OTHELLO_BLACK);
  assert.strictEqual(st.board[4][4], ctx.OTHELLO_WHITE);
});

test('Black opening legal moves are sorted [C4, D3, E6, F5]', () => {
  const { ctx } = createGasSandbox();
  const E = ctx.OthelloEngine;
  const st = E.newGame();
  const legal = Array.from(E.getLegalMoves(st.board, st.turn));
  assert.deepStrictEqual(legal, ['C4', 'D3', 'E6', 'F5']);
});

test('coordToNotation / notationToCoord round-trip for all 64 squares', () => {
  const { ctx } = createGasSandbox();
  const E = ctx.OthelloEngine;
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const not = E.coordToNotation(r, c);
      const rc = E.notationToCoord(not);
      assert.strictEqual(rc.row, r, `row mismatch for ${not}`);
      assert.strictEqual(rc.col, c, `col mismatch for ${not}`);
      // lowercase tolerance
      const rcLow = E.notationToCoord(not.toLowerCase());
      assert.strictEqual(rcLow.row, r);
      assert.strictEqual(rcLow.col, c);
    }
  }
  assert.throws(() => E.coordToNotation(8, 0));
  assert.throws(() => E.notationToCoord('Z9'));
});

test('flipsForMove and applyMove flip correctly and reject illegal moves/PASS', () => {
  const { ctx } = createGasSandbox();
  const E = ctx.OthelloEngine;
  const st = E.newGame();
  const flips = E.flipsForMove(st.board, 2, 3, ctx.OTHELLO_BLACK); // D3
  assert.strictEqual(flips.length, 1);
  assert.strictEqual(flips[0][0], 3);
  assert.strictEqual(flips[0][1], 3);

  // Occupied cell returns empty flips
  assert.strictEqual(E.flipsForMove(st.board, 3, 3, ctx.OTHELLO_BLACK).length, 0);
  // Out-of-bounds returns empty flips
  assert.strictEqual(E.flipsForMove(st.board, -1, 0, ctx.OTHELLO_BLACK).length, 0);

  const res = E.applyMove(st, 'D3');
  assert.strictEqual(res.passed, false);
  const cAfter = E.countDiscs(res.state.board);
  assert.strictEqual(cAfter.black, 4);
  assert.strictEqual(cAfter.white, 1);
  assert.strictEqual(cAfter.empty, 59);
  assert.strictEqual(res.state.turn, ctx.OTHELLO_WHITE);

  // Illegal PASS when legal moves exist
  assert.throws(() => E.applyMove(st, 'PASS'));
  // Illegal move square
  assert.throws(() => E.applyMove(st, 'A1'));
});

test('PASS handling and double-pass game termination', () => {
  const { ctx } = createGasSandbox();
  const E = ctx.OthelloEngine;
  const st = E.newGame();
  // Create a custom board where neither player has a legal move, board not full
  const emptyBoard = Array.from({ length: 8 }, () => Array(8).fill(0));
  emptyBoard[0][0] = ctx.OTHELLO_BLACK;
  emptyBoard[7][7] = ctx.OTHELLO_WHITE;
  st.board = emptyBoard;
  st.turn = ctx.OTHELLO_BLACK;
  st.consecutivePasses = 0;

  assert.strictEqual(E.getLegalMoves(st.board, ctx.OTHELLO_BLACK).length, 0);
  assert.strictEqual(E.getLegalMoves(st.board, ctx.OTHELLO_WHITE).length, 0);

  const r1 = E.applyMove(st, 'PASS');
  assert.strictEqual(r1.passed, true);
  const r2 = E.applyMove(r1.state, 'PASS');
  assert.strictEqual(r2.state.isOver, true);
  assert.strictEqual(r2.state.winner, 'draw');
});

test('Full game simulation terminates cleanly with legal counts summing to 64', () => {
  const { ctx } = createGasSandbox();
  const E = ctx.OthelloEngine;
  let st = E.newGame();
  let guard = 0;
  while (!st.isOver && guard < 120) {
    guard++;
    const legal = E.getLegalMoves(st.board, st.turn);
    const move = legal.length > 0 ? legal[0] : 'PASS';
    const res = E.applyMove(st, move);
    st = res.state;
  }
  assert.strictEqual(st.isOver, true, 'Game did not terminate');
  const c = E.countDiscs(st.board);
  assert.strictEqual(c.black + c.white + c.empty, 64);
  assert.ok(['black', 'white', 'draw'].includes(st.winner), `Invalid winner: ${st.winner}`);
});

test('heuristicEval is deterministic, bounded in [-1, 1], and favors corners', () => {
  const { ctx } = createGasSandbox();
  const E = ctx.OthelloEngine;
  const st = E.newGame();
  const e1 = E.heuristicEval(st.board, ctx.OTHELLO_BLACK);
  const e2 = E.heuristicEval(st.board, ctx.OTHELLO_BLACK);
  assert.strictEqual(e1, e2);
  assert.strictEqual(e1, 0, 'Initial symmetric board eval should be 0');

  const bCorner = E.cloneState(st).board;
  bCorner[0][0] = ctx.OTHELLO_BLACK;
  const eCorner = E.heuristicEval(bCorner, ctx.OTHELLO_BLACK);
  assert.ok(eCorner > 0 && eCorner <= 1.0, `Expected positive bounded eval, got ${eCorner}`);
});

test('serializeState / deserializeState / boardToAscii / renderPrompt work', () => {
  const { ctx } = createGasSandbox();
  const E = ctx.OthelloEngine;
  const st = E.newGame();
  const json = E.serializeState(st);
  const restored = E.deserializeState(json);
  assert.deepStrictEqual(E.countDiscs(restored.board), E.countDiscs(st.board));
  const ascii = E.boardToAscii(st.board);
  assert.ok(ascii.includes('A B C D E F G H'), 'ASCII board missing column header');
  const prompt = E.renderPrompt(st, E.getLegalMoves(st.board, st.turn));
  assert.ok(prompt.includes('C4') && prompt.includes('D3'), 'renderPrompt missing legal moves');
});

// ---------------------------------------------------------------------------
// 3. DecisionsPlayer.gs
// ---------------------------------------------------------------------------
section('3. DecisionsPlayer.gs Protocol & Telemetry');

const FAKE_KEY = 'DUMMY_FAKE_KEY_9988776655_NEVER_LOG_ME';
const EXPECTED_TELEMETRY_FIELDS = [
  'move', 'probabilities', 'topCandidates', 'confidence', 'latencyMs',
  'inputTokens', 'outputTokens', 'totalTokens', 'estimatedCostUsd',
  'apiCalls', 'retries', 'fallbackUsed', 'mode', 'error', 'extra',
];

test('easy & normal make 1 choice call with exact endpoint, x-goog-api-key, object criteria, no key leak', () => {
  const env = createGasSandbox();
  env.scriptProps.setProperty('GEMINI_API_KEY', FAKE_KEY);
  const st = env.ctx.OthelloEngine.newGame();

  for (const difficulty of ['easy', 'normal']) {
    env.resetRecords();
    env.setFetchHandler(() => makeChoiceResponse({ D3: 0.55, C4: 0.25, E6: 0.12, F5: 0.08 }, 150));

    const res = env.ctx.DecisionsPlayer.chooseMove(st, {
      modelId: 'gemini-decision-2',
      difficulty,
      maxRetries: 2,
    });

    assert.strictEqual(env.fetchCalls.length, 1, `${difficulty} should make 1 API call`);
    const call = env.fetchCalls[0];
    assert.strictEqual(call.url, 'https://generativelanguage.googleapis.com/v1beta/decisions');
    assert.strictEqual(call.params.headers['x-goog-api-key'], FAKE_KEY);
    assert.strictEqual(call.params.muteHttpExceptions, true);
    assert.strictEqual(call.parsedBody.model, 'gemini-decision-2');
    const q = call.parsedBody.questions.best_move;
    assert.ok(q, 'questions.best_move must exist');
    assert.strictEqual(q.type, 'choice');
    assert.ok(q.criteria && typeof q.criteria === 'object' && !Array.isArray(q.criteria),
      'choice criteria must be an object');
    assert.deepStrictEqual(Object.keys(q.criteria).sort(), ['C4', 'D3', 'E6', 'F5']);

    // Verify all telemetry contract fields
    for (const f of EXPECTED_TELEMETRY_FIELDS) {
      assert.ok(Object.prototype.hasOwnProperty.call(res, f), `Missing telemetry field: ${f}`);
    }
    assert.ok(['C4', 'D3', 'E6', 'F5'].includes(res.move), `Illegal move returned: ${res.move}`);
    if (difficulty === 'normal') {
      assert.strictEqual(res.move, 'D3', 'normal must choose argmax');
    }
    assert.strictEqual(res.apiCalls, 1);
    assert.strictEqual(res.outputTokens, 0);
    assert.strictEqual(res.fallbackUsed, false);

    // Ensure key never leaks
    assert.ok(!JSON.stringify(res).includes(FAKE_KEY), 'Secret key leaked in return value!');
    assert.ok(!env.logs.join('\n').includes(FAKE_KEY), 'Secret key leaked in logs!');
  }
});

test('hard makes 2 calls: 1 choice + 1 batched score with 7-string array criteria and minimax backup', () => {
  const env = createGasSandbox();
  env.scriptProps.setProperty('GEMINI_API_KEY', FAKE_KEY);
  const st = env.ctx.OthelloEngine.newGame();
  let callNum = 0;

  env.setFetchHandler((url, params, call) => {
    callNum++;
    if (callNum === 1) {
      // 1-ply choice prior favors C4 slightly, but D3 will win minimax score!
      return makeChoiceResponse({ C4: 0.40, D3: 0.30, E6: 0.15, F5: 0.15 }, 100);
    }
    // Verify score request schema strictly (object keyed by question ID)
    const qs = call.parsedBody.questions;
    assert.ok(qs && typeof qs === 'object' && !Array.isArray(qs),
      'questions must be a plain object keyed by question ID');
    const qKeys = Object.keys(qs);
    assert.ok(qKeys.length > 0 && qKeys.length <= 1000,
      `Invalid score question count: ${qKeys.length}`);

    const scoresMap = {};
    for (const qKey of qKeys) {
      const q = qs[qKey];
      assert.strictEqual(q.type, 'score', 'Batched 2nd call questions must be type="score"');
      assert.ok(Array.isArray(q.criteria), 'CRITICAL: score criteria MUST be an array, not an object!');
      assert.strictEqual(q.criteria.length, 7, 'score criteria MUST have length 7');
      for (const item of q.criteria) {
        assert.strictEqual(typeof item, 'string', 'Every element of score criteria must be a string');
      }
      // Give D3 leaves much higher scores than C4/E6/F5 so minimax MUST pick D3
      const text = JSON.stringify(q);
      if (qKey.includes('D3') || text.includes('D3')) {
        scoresMap[qKey] = 0.85;
      } else {
        scoresMap[qKey] = 0.25;
      }
    }
    return makeScoreResponse(scoresMap, 400);
  });

  const res = env.ctx.DecisionsPlayer.chooseMove(st, {
    modelId: 'gemini-decision-2',
    difficulty: 'hard',
    maxRetries: 2,
  });

  assert.strictEqual(env.fetchCalls.length, 2, 'hard must make exactly 2 API calls');
  assert.strictEqual(res.apiCalls, 2);
  assert.strictEqual(res.move, 'D3', 'minimax backup should select D3 over C4 prior');
  assert.strictEqual(res.fallbackUsed, false);
  assert.strictEqual(res.inputTokens, 500);
  assert.strictEqual(res.outputTokens, 0);
  assert.ok(!JSON.stringify(res).includes(FAKE_KEY), 'Secret key leaked in hard result');
});

test('Retry backoff on 429/503 sleeps and succeeds', () => {
  const env = createGasSandbox();
  env.scriptProps.setProperty('GEMINI_API_KEY', FAKE_KEY);
  const st = env.ctx.OthelloEngine.newGame();
  let attempt = 0;

  env.setFetchHandler(() => {
    attempt++;
    if (attempt === 1) return mockHttpResponse(429, { error: 'rate limited' });
    if (attempt === 2) return mockHttpResponse(503, { error: 'unavailable' });
    return makeChoiceResponse({ F5: 0.6, D3: 0.4 }, 110);
  });

  const res = env.ctx.DecisionsPlayer.chooseMove(st, {
    modelId: 'gemini-decision-2',
    difficulty: 'normal',
    maxRetries: 3,
  });

  assert.strictEqual(attempt, 3);
  assert.strictEqual(res.move, 'F5');
  assert.strictEqual(res.retries, 2);
  assert.strictEqual(res.fallbackUsed, false);
  assert.ok(env.sleepCalls.length >= 2, 'Expected Utilities.sleep backoff calls');
});

test('Fallback triggers cleanly on hard API failure without leaking key', () => {
  const env = createGasSandbox();
  env.scriptProps.setProperty('GEMINI_API_KEY', FAKE_KEY);
  const st = env.ctx.OthelloEngine.newGame();

  env.setFetchHandler(() => mockHttpResponse(500, { error: `Internal failure near ${FAKE_KEY}` }));

  const res = env.ctx.DecisionsPlayer.chooseMove(st, {
    modelId: 'gemini-decision-2',
    difficulty: 'normal',
    maxRetries: 1,
  });

  assert.strictEqual(res.fallbackUsed, true);
  assert.ok(['C4', 'D3', 'E6', 'F5'].includes(res.move), 'Fallback must return a legal move');
  assert.ok(!JSON.stringify(res).includes(FAKE_KEY), 'Key leaked in fallback telemetry');
  assert.ok(!env.logs.join('\n').includes(FAKE_KEY), 'Key leaked in logs during failure');
});

test('Missing GEMINI_API_KEY falls back cleanly and testConnection returns ok:false', () => {
  const env = createGasSandbox();
  const st = env.ctx.OthelloEngine.newGame();

  const res = env.ctx.DecisionsPlayer.chooseMove(st, {
    modelId: 'gemini-decision-2',
    difficulty: 'normal',
  });
  assert.strictEqual(res.fallbackUsed, true);
  assert.ok(['C4', 'D3', 'E6', 'F5'].includes(res.move));

  const conn = env.ctx.DecisionsPlayer.testConnection('gemini-decision-2');
  assert.strictEqual(conn.ok, false);
});

// ---------------------------------------------------------------------------
// 3b. GenPlayer.gs & HybridPlayer
// ---------------------------------------------------------------------------
section('3b. GenPlayer.gs & HybridPlayer');

test('GenPlayer calls generateContent endpoint, pairs hard thinkingBudget/maxOutputTokens, ignores thought parts, computes cost', () => {
  const env = createGasSandbox();
  env.scriptProps.setProperty('GEMINI_API_KEY', FAKE_KEY);
  const st = env.ctx.OthelloEngine.newGame();

  for (const modelId of ['gemini-4-hydrogen', 'gemini-4-helium', 'gemini-4-neon']) {
    env.resetRecords();
    env.setFetchHandler(() => makeGenResponse('D3', {
      promptTokens: 1000,
      candidateTokens: 100,
      thoughtTokens: 400,
      thoughtText: '{"move":"A1"} should be ignored!',
    }));

    const res = env.ctx.GenPlayer.chooseMove(st, { modelId, difficulty: 'hard' });
    assert.strictEqual(env.fetchCalls.length, 1);
    const call = env.fetchCalls[0];
    assert.strictEqual(call.url, `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent`);
    assert.strictEqual(call.params.headers['x-goog-api-key'], FAKE_KEY);
    assert.strictEqual(call.parsedBody.generationConfig.maxOutputTokens, 4096);
    assert.deepStrictEqual(call.parsedBody.generationConfig.thinkingConfig, { thinkingBudget: 1024 });

    assert.strictEqual(res.move, 'D3', 'Must ignore thought part and pick final JSON move D3');
    assert.strictEqual(res.inputTokens, 1000);
    assert.strictEqual(res.outputTokens, 500);
    assert.strictEqual(res.totalTokens, 1500);
    assert.strictEqual(res.fallbackUsed, false);

    // Expected cost: neon $3/$15, hydrogen & helium $1.50/$7.50
    const inRate = modelId === 'gemini-4-neon' ? 3.0 : 1.5;
    const outRate = modelId === 'gemini-4-neon' ? 15.0 : 7.5;
    const expectedCost = (1000 / 1e6) * inRate + (500 / 1e6) * outRate;
    assert.ok(Math.abs(res.estimatedCostUsd - expectedCost) < 1e-9,
      `Cost mismatch for ${modelId}: got ${res.estimatedCostUsd}, expected ${expectedCost}`);

    assert.ok(!JSON.stringify(res).includes(FAKE_KEY), 'Key leaked in GenPlayer result');
  }
});

test('GenPlayer retries illegal move and redacts secret key on failure', () => {
  const env = createGasSandbox();
  env.scriptProps.setProperty('GEMINI_API_KEY', FAKE_KEY);
  const st = env.ctx.OthelloEngine.newGame();
  let calls = 0;

  env.setFetchHandler(() => {
    calls++;
    if (calls === 1) return makeGenResponse('A1', { promptTokens: 100, candidateTokens: 20, thoughtTokens: 0 });
    return makeGenResponse('E6', { promptTokens: 120, candidateTokens: 25, thoughtTokens: 0 });
  });

  const res = env.ctx.GenPlayer.chooseMove(st, { modelId: 'gemini-4-hydrogen', difficulty: 'normal' });
  assert.strictEqual(calls, 2);
  assert.strictEqual(res.move, 'E6');
  assert.strictEqual(res.fallbackUsed, false);

  env.resetRecords();
  env.setFetchHandler(() => mockHttpResponse(500, { error: `Bad leak ${FAKE_KEY}` }));
  const failRes = env.ctx.GenPlayer.chooseMove(st, { modelId: 'gemini-4-hydrogen', difficulty: 'normal', maxRetries: 0 });
  assert.strictEqual(failRes.fallbackUsed, true);
  assert.ok(!JSON.stringify(failRes).includes(FAKE_KEY), 'Key leaked in GenPlayer failure result');
  assert.ok(!env.logs.join('\n').includes(FAKE_KEY), 'Key leaked in logs');
});

test('HybridPlayer direct (margin >= 0.15) makes 1 call; escalated (margin < 0.15) makes 2 calls and sums telemetry', () => {
  const env = createGasSandbox();
  env.scriptProps.setProperty('GEMINI_API_KEY', FAKE_KEY);
  const st = env.ctx.OthelloEngine.newGame();

  // Case 1: High confidence (0.60 - 0.20 = 0.40 >= 0.15) => direct, 1 API call
  env.resetRecords();
  env.setFetchHandler(() => makeChoiceResponse({ D3: 0.60, C4: 0.20, E6: 0.12, F5: 0.08 }, 150));
  const directRes = env.ctx.HybridPlayer.chooseMove(st, { modelId: 'hybrid:d2->helium', difficulty: 'hard' });
  assert.strictEqual(env.fetchCalls.length, 1, 'Hybrid direct must make only 1 API call');
  assert.strictEqual(directRes.mode, 'hybrid_direct');
  assert.strictEqual(directRes.extra.escalated, false);
  assert.strictEqual(directRes.move, 'D3');
  assert.strictEqual(directRes.apiCalls, 1);

  // Case 2: Uncertain (0.34 - 0.30 = 0.04 < 0.15) => escalated, 2 API calls
  env.resetRecords();
  env.setFetchHandler((url) => {
    if (url.includes('/v1beta/decisions')) {
      return makeChoiceResponse({ D3: 0.34, C4: 0.30, E6: 0.20, F5: 0.16 }, 150);
    }
    return makeGenResponse('C4', { promptTokens: 300, candidateTokens: 50, thoughtTokens: 150 });
  });
  const escRes = env.ctx.HybridPlayer.chooseMove(st, { modelId: 'hybrid:d2->helium', difficulty: 'hard' });
  assert.strictEqual(env.fetchCalls.length, 2, 'Hybrid escalated must make 2 API calls');
  assert.strictEqual(escRes.mode, 'hybrid_escalated');
  assert.strictEqual(escRes.extra.escalated, true);
  assert.strictEqual(escRes.move, 'C4', 'Escalated move should come from reasoning model');
  assert.strictEqual(escRes.apiCalls, 2);
  assert.strictEqual(escRes.inputTokens, 450, 'inputTokens must sum gate (150) + gen (300)');
  assert.strictEqual(escRes.outputTokens, 200, 'outputTokens must sum gate (0) + gen (200)');
  assert.strictEqual(escRes.topCandidates[0].move, 'D3', 'Decisions topCandidates must be preserved for SPARKLINE');
  const expectedGateCost = (150 / 1e6) * 0.10;
  const expectedGenCost = (300 / 1e6) * 1.50 + (200 / 1e6) * 7.50;
  assert.ok(Math.abs(escRes.estimatedCostUsd - (expectedGateCost + expectedGenCost)) < 1e-9,
    'Hybrid escalated cost must sum gate + fallback costs');
});

// ---------------------------------------------------------------------------
// 4. SheetUI.gs
// ---------------------------------------------------------------------------
section('4. SheetUI.gs Layout & Rendering');

test('setupGameSheet, renderBoard, renderStatus, renderTelemetry (SPARKLINE), readSettings, helpers', () => {
  const env = createGasSandbox();
  const UI = env.ctx.SheetUI;
  const CFG = env.ctx.SHEET_CONFIG;
  const E = env.ctx.OthelloEngine;

  assert.strictEqual(CFG.SHEET_NAME, 'Othello');

  const sheet = UI.setupGameSheet();
  assert.strictEqual(sheet.getName(), 'Othello');
  assert.ok(sheet._clearRulesCalls >= 1, 'Expected clearConditionalFormatRules() call');

  const st = E.newGame();
  const legal = E.getLegalMoves(st.board, st.turn);
  UI.renderBoard(sheet, st, legal, null);

  // Verify board glyphs in B3:I10
  // Row 4, Col D => sheet row 6, col 5 (E6? Wait: B=2, so A=col2, B=3, C=4, D=5, E=6)
  // Row 1 => sheet row 3, so row 4 => sheet row 6
  assert.strictEqual(sheet.getRange('E6').getValue(), '○', 'D4 should be White disc ○ at E6');
  assert.strictEqual(sheet.getRange('F6').getValue(), '●', 'E4 should be Black disc ● at F6');
  assert.strictEqual(sheet.getRange('E7').getValue(), '●', 'D5 should be Black disc ● at E7');
  assert.strictEqual(sheet.getRange('F7').getValue(), '○', 'E5 should be White disc ○ at F7');
  // Legal move hint for D3 (row 3 -> sheet row 5, col D -> sheet col E)
  assert.strictEqual(sheet.getRange('E5').getValue(), '・', 'D3 legal hint ・ should appear at E5');

  UI.renderStatus(sheet, st, 'Your turn (Black).');
  assert.ok(String(sheet.getRange('M8').getValue()).includes('Black'));

  UI.renderTelemetry(sheet, {
    move: 'D3',
    topCandidates: [
      { move: 'D3', prob: 0.55 },
      { move: 'C4', prob: 0.25 },
      { move: 'E6', prob: 0.12 },
      { move: 'F5', prob: 0.08 },
    ],
    latencyMs: 320,
    inputTokens: 150,
    apiCalls: 1,
    mode: 'choice',
    retries: 0,
    fallbackUsed: false,
  }, {
    inputTokens: 150,
    estimatedCostUsd: 0.000015,
    retries: 0,
    fallbacks: 0,
  });

  // Check SPARKLINE formula in N22
  const sparkFormula = sheet.getRange('N22').getFormula() || String(sheet.getRange('N22').getValue());
  assert.ok(sparkFormula.toUpperCase().includes('SPARKLINE'),
    `Expected SPARKLINE formula in N22, got: ${sparkFormula}`);

  // readSettings defaults & new separate Black AI / White AI layout (L2:P6)
  assert.strictEqual(CFG.CELL_MODE, 'M3');
  assert.strictEqual(CFG.CELL_BLACK_MODEL, 'M4');
  assert.strictEqual(CFG.CELL_BLACK_DIFFICULTY, 'O4');
  assert.strictEqual(CFG.CELL_WHITE_MODEL, 'M5');
  assert.strictEqual(CFG.CELL_WHITE_DIFFICULTY, 'O5');
  assert.strictEqual(CFG.CELL_NEW_GAME, 'M6');
  assert.strictEqual(sheet.getRange('L3').getValue(), 'Mode');
  assert.strictEqual(sheet.getRange('L4').getValue(), 'Black');
  assert.strictEqual(sheet.getRange('L5').getValue(), 'White');
  assert.strictEqual(sheet.getRange('L6').getValue(), 'New Game');
  assert.strictEqual(sheet.getRange('N6').getValue(), 'Continue AI');
  assert.strictEqual(String(sheet.getRange('P6').getValue()), 'Resume AI');
  assert.strictEqual(CFG.CELL_CONTINUE_AI, 'O6');
  assert.strictEqual(CFG.CONTINUE_AI_ROW, 6);
  assert.strictEqual(CFG.CONTINUE_AI_COL, 15);
  assert.strictEqual(CFG.CONTINUE_AI_LABEL_CELL, 'N6');
  assert.strictEqual(CFG.CONTINUE_AI_HINT_CELL, 'P6');
  assert.strictEqual(UI.isContinueAiCheckbox(6, 15), true);
  assert.strictEqual(UI.isContinueAiCheckbox(6, 13), false);
  assert.strictEqual(UI.isContinueAiCheckbox(5, 15), false);

  UI.setContinueAiHighlight(sheet, true);
  assert.strictEqual(sheet.getRange('P6').getValue(), 'Check to resume!');
  assert.strictEqual(sheet.getRange('N6').getBackground(), '#fff8e1');
  UI.setContinueAiHighlight(sheet, false);
  assert.strictEqual(sheet.getRange('P6').getValue(), 'Resume AI');

  // Verify all 8 approved model options and NO gemini-3.8-flash
  const expectedModels = [
    'gemini-decision-2', 'gemini-decision-1',
    'gemini-4-hydrogen', 'gemini-4-helium', 'gemini-4-neon',
    'hybrid:d2->hydrogen', 'hybrid:d2->helium', 'hybrid:d2->neon',
  ];
  assert.deepStrictEqual(Array.from(CFG.MODELS), expectedModels, 'SHEET_CONFIG.MODELS mismatch');
  assert.ok(!CFG.MODELS.includes('gemini-3.8-flash'), 'gemini-3.8-flash must NOT be in model dropdown');

  // Verify PLAYER_OPTIONS has 9 options ('Human' + 8 AI models, zero gemini-3.8-flash)
  assert.strictEqual(CFG.HUMAN_OPTION, 'Human');
  assert.deepStrictEqual(Array.from(CFG.PLAYER_OPTIONS), ['Human'].concat(expectedModels));
  assert.ok(CFG.MODES.includes('Human vs Human'), 'MODES must include Human vs Human');

  const settings = UI.readSettings(sheet);
  assert.strictEqual(settings.mode, 'Human (Black) vs AI (White)', 'Default Mode should be Human (Black) vs AI (White)');
  assert.strictEqual(settings.blackModelId, 'Human', 'Default Black player should be Human');
  assert.strictEqual(settings.blackDifficulty, 'hard', 'Default Black difficulty should be hard');
  assert.strictEqual(settings.whiteModelId, 'gemini-decision-2', 'Default White model should be gemini-decision-2');
  assert.strictEqual(settings.whiteDifficulty, 'normal', 'Default White difficulty should be normal');
  assert.strictEqual(settings.modelId, 'gemini-decision-2', 'settings.modelId should fallback to first non-Human model');
  assert.ok(settings.mode, 'readSettings missing mode');

  // Helper checks
  assert.strictEqual(UI.isBoardCell(3, 2), true);   // B3 = A1
  assert.strictEqual(UI.isBoardCell(10, 9), true);  // I10 = H8
  assert.strictEqual(UI.isBoardCell(2, 2), false);  // header
  assert.strictEqual(UI.isBoardCell(11, 2), false); // footer
  assert.strictEqual(UI.isBoardCell(3, 1), false);  // row label
  assert.strictEqual(UI.cellToNotation(3, 2), 'A1');
  assert.strictEqual(UI.cellToNotation(10, 9), 'H8');
  assert.strictEqual(UI.isNewGameCheckbox(6, 13), true); // M6
  assert.strictEqual(UI.isNewGameCheckbox(5, 13), false);

  UI.resetTelemetryPanel(sheet);
});

test('setupGameSheet clears stale strict DataValidation on M3 before writing Mode default', () => {
  const env = createGasSandbox();
  const sheet = env.spreadsheet.insertSheet('Othello');
  sheet._strictValidation = true;

  // Simulate old sheet state: M3 has strict ['gemini-decision-2', 'gemini-decision-1'] rule
  const staleRule = env.ctx.SpreadsheetApp.newDataValidation()
    .requireValueInList(['gemini-decision-2', 'gemini-decision-1'], true)
    .setAllowInvalid(false)
    .build();
  sheet.getRange('M3').setDataValidation(staleRule);

  // Must NOT throw DataValidation violation when rebuilding the sheet
  env.ctx.SheetUI.setupGameSheet();

  assert.strictEqual(
    sheet.getRange('M3').getValue(),
    'Human (Black) vs AI (White)',
    'M3 should hold the default Mode value after setupGameSheet()'
  );
  const newDv = sheet._dataValidations.get('3,13');
  assert.ok(newDv && newDv.type === 'LIST' && newDv.list.includes('AI vs AI (Demo)'),
    'M3 should have the updated Mode DataValidation list');
});

// ---------------------------------------------------------------------------
// 5. MainController.gs
// ---------------------------------------------------------------------------
section('5. MainController.gs Triggers & Edit Flow');

test('onOpen creates Othello Arena menu with expected items', () => {
  const env = createGasSandbox();
  env.ctx.onOpen();
  assert.strictEqual(env.menus.length, 1);
  assert.strictEqual(env.menus[0].title, 'Othello Arena');
  const labels = env.menus[0].items.filter((i) => i.type === 'item').map((i) => i.label);
  assert.ok(labels.some((l) => /Setup/i.test(l)), 'Missing Setup menu item');
  assert.ok(labels.some((l) => /New Game/i.test(l)), 'Missing New Game menu item');
  assert.ok(labels.some((l) => /Install/i.test(l)), 'Missing Install Trigger menu item');
  assert.ok(labels.some((l) => /GEMINI_API_KEY/i.test(l)), 'Missing API key menu item');
});

test('installTriggers is idempotent (no duplicates) and removeTriggers cleans up', () => {
  const env = createGasSandbox();
  env.ctx.installTriggers();
  assert.strictEqual(env.triggers.length, 1);
  env.ctx.installTriggers();
  assert.strictEqual(env.triggers.length, 1, 'installTriggers created duplicate trigger!');
  assert.strictEqual(env.triggers[0].getHandlerFunction(), 'onSheetEdit');
  env.ctx.removeTriggers();
  assert.strictEqual(env.triggers.length, 0);
});

test('onSheetEdit ignores wrong sheet and multi-cell edits', () => {
  const env = createGasSandbox();
  env.ctx.SheetUI.setupGameSheet();
  env.ctx.startNewGame();
  env.resetRecords();

  const wrongSheet = env.spreadsheet.insertSheet('Other');
  env.ctx.onSheetEdit({ range: wrongSheet.getRange('E5'), value: 'x' });
  assert.strictEqual(env.fetchCalls.length, 0);

  const othello = env.spreadsheet.getSheetByName('Othello');
  env.ctx.onSheetEdit({ range: othello.getRange('E5:F6'), value: 'x' });
  assert.strictEqual(env.fetchCalls.length, 0);
  assert.strictEqual(env.lockState.held, false);
});

test('onSheetEdit legal human move calls flush() BEFORE UrlFetchApp.fetch()', () => {
  const env = createGasSandbox();
  env.scriptProps.setProperty('GEMINI_API_KEY', FAKE_KEY);
  const sheet = env.ctx.SheetUI.setupGameSheet();
  env.ctx.startNewGame();
  env.resetRecords();

  env.setFetchHandler(() => makeChoiceResponse({ C3: 0.7, C5: 0.2, E3: 0.1 }, 130));

  // Human (Black) plays D3 => sheet cell E5 (row 5, col 5)
  const range = sheet.getRange('E5');
  range.setValue('x');
  env.ctx.onSheetEdit({ range, value: 'x' });

  assert.strictEqual(env.fetchCalls.length, 1, 'AI should respond with 1 fetch call');
  const firstFlush = env.eventTimeline.indexOf('flush');
  const firstFetch = env.eventTimeline.indexOf('fetch');
  assert.ok(firstFlush >= 0, 'SpreadsheetApp.flush() was never called');
  assert.ok(firstFlush < firstFetch, 'SpreadsheetApp.flush() must be called BEFORE UrlFetchApp.fetch()');
  assert.strictEqual(env.lockState.held, false, 'Lock must be released after turn');
});

test('onSheetEdit rejects illegal human move without calling API', () => {
  const env = createGasSandbox();
  env.scriptProps.setProperty('GEMINI_API_KEY', FAKE_KEY);
  const sheet = env.ctx.SheetUI.setupGameSheet();
  env.ctx.startNewGame();
  env.resetRecords();

  // A1 => sheet cell B3 (illegal opening move)
  const range = sheet.getRange('B3');
  range.setValue('x');
  env.ctx.onSheetEdit({ range, value: 'x' });

  assert.strictEqual(env.fetchCalls.length, 0, 'Illegal move must not trigger AI API call');
  assert.strictEqual(range.getValue(), '', 'Illegal move cell should be restored/cleared');
  assert.strictEqual(env.lockState.held, false);
});

test('onSheetEdit handles New Game checkbox and AI-Black opening move', () => {
  const env = createGasSandbox();
  env.scriptProps.setProperty('GEMINI_API_KEY', FAKE_KEY);
  const sheet = env.ctx.SheetUI.setupGameSheet();
  sheet.getRange('M3').setValue('AI (Black) vs Human (White)');
  sheet.getRange('M4').setValue('gemini-decision-2');
  sheet.getRange('O4').setValue('hard');
  sheet.getRange('M5').setValue('Human');
  env.resetRecords();

  env.setFetchHandler((url, params, call) => {
    const qs = call.parsedBody.questions;
    const qKeys = Object.keys(qs);
    if (qs[qKeys[0]].type === 'choice') {
      return makeChoiceResponse({ D3: 0.6, C4: 0.4 }, 120);
    }
    const scoresMap = {};
    for (const k of qKeys) scoresMap[k] = 0.5;
    return makeScoreResponse(scoresMap, 300);
  });

  const cbRange = sheet.getRange('M6');
  cbRange.setValue(true);
  env.ctx.onSheetEdit({ range: cbRange, value: 'TRUE' });

  assert.strictEqual(cbRange.getValue(), false, 'New Game checkbox should reset to false');
  assert.strictEqual(env.fetchCalls.length, 2, 'AI (Black, default hard) should make 2 calls (choice + score)');
  assert.strictEqual(env.fetchCalls[0].parsedBody.model, 'gemini-decision-2');
  assert.strictEqual(env.lockState.held, false);
});

test('AI vs AI (Demo) uses distinct Black/White model & difficulty (hard 2-call vs normal 1-call)', () => {
  const env = createGasSandbox();
  env.scriptProps.setProperty('GEMINI_API_KEY', FAKE_KEY);
  const sheet = env.ctx.SheetUI.setupGameSheet();

  // Configure mixed matchup: Black = gemini-decision-2 (hard), White = gemini-decision-1 (normal)
  sheet.getRange('M3').setValue('AI vs AI (Demo)');
  sheet.getRange('M4').setValue('gemini-decision-2');
  sheet.getRange('O4').setValue('hard');
  sheet.getRange('M5').setValue('gemini-decision-1');
  sheet.getRange('O5').setValue('normal');
  env.resetRecords();

  // Simulate enough responses for AI vs AI to play through cleanly without hitting errors
  env.setFetchHandler((url, params, call) => {
    const qs = call.parsedBody.questions;
    const qKeys = Object.keys(qs);
    if (qs[qKeys[0]].type === 'choice') {
      const criteria = qs[qKeys[0]].criteria;
      const probs = {};
      const opts = Object.keys(criteria);
      opts.forEach((m, idx) => { probs[m] = idx === 0 ? 0.6 : 0.4 / Math.max(1, opts.length - 1); });
      return makeChoiceResponse(probs, 100);
    }
    const scoresMap = {};
    for (const k of qKeys) scoresMap[k] = 0.55;
    return makeScoreResponse(scoresMap, 300);
  });

  env.ctx.startNewGame();

  // Verify the first 3 API calls correspond to:
  // Turn 1 (Black, hard): call 0 = choice (gemini-decision-2), call 1 = score (gemini-decision-2)
  // Turn 2 (White, normal): call 2 = choice (gemini-decision-1)
  assert.ok(env.fetchCalls.length >= 3, `Expected at least 3 fetch calls in AI vs AI, got ${env.fetchCalls.length}`);

  const c0 = env.fetchCalls[0].parsedBody;
  const c1 = env.fetchCalls[1].parsedBody;
  const c2 = env.fetchCalls[2].parsedBody;

  assert.strictEqual(c0.model, 'gemini-decision-2', 'Black turn call 1 must use gemini-decision-2');
  assert.strictEqual(c0.questions[Object.keys(c0.questions)[0]].type, 'choice');

  assert.strictEqual(c1.model, 'gemini-decision-2', 'Black turn call 2 must use gemini-decision-2');
  assert.strictEqual(c1.questions[Object.keys(c1.questions)[0]].type, 'score');

  assert.strictEqual(c2.model, 'gemini-decision-1', 'White turn call 1 must use gemini-decision-1');
  assert.strictEqual(c2.questions[Object.keys(c2.questions)[0]].type, 'choice');

  assert.strictEqual(env.lockState.held, false);
});

test('MainController routes Decisions, Gen, and Hybrid cleanly in AI vs AI (Demo)', () => {
  const env = createGasSandbox();
  env.scriptProps.setProperty('GEMINI_API_KEY', FAKE_KEY);
  const sheet = env.ctx.SheetUI.setupGameSheet();

  // Black = hybrid:d2->helium (hard), White = gemini-4-neon (normal)
  sheet.getRange('M3').setValue('AI vs AI (Demo)');
  sheet.getRange('M4').setValue('hybrid:d2->helium');
  sheet.getRange('O4').setValue('hard');
  sheet.getRange('M5').setValue('gemini-4-neon');
  sheet.getRange('O5').setValue('normal');
  env.resetRecords();

  env.setFetchHandler((url, params, call) => {
    if (url.includes('/v1beta/decisions')) {
      const qs = call.parsedBody.questions;
      const qKeys = Object.keys(qs);
      const criteria = qs[qKeys[0]].criteria;
      const opts = Object.keys(criteria);
      // Force uncertainty on first gate call so hybrid escalates to helium
      const probs = {};
      opts.forEach((m, i) => {
        probs[m] = i === 0 ? 0.34 : (i === 1 ? 0.30 : 0.36 / Math.max(1, opts.length - 2));
      });
      return makeChoiceResponse(probs, 120);
    }
    const moveMatch = (call.parsedBody.contents[0].parts[0].text || '').match(/Legal moves:\s*([^\n]+)/i);
    const firstLegal = moveMatch ? moveMatch[1].split(',')[0].trim() : 'D3';
    return makeGenResponse(firstLegal, { promptTokens: 200, candidateTokens: 30, thoughtTokens: 50 });
  });

  env.ctx.startNewGame();

  assert.ok(env.fetchCalls.length >= 3, `Expected >= 3 calls, got ${env.fetchCalls.length}`);
  assert.ok(env.fetchCalls[0].url.includes('/v1beta/decisions'), 'Call 0: hybrid gate must hit Decisions API');
  assert.ok(env.fetchCalls[1].url.includes('/models/gemini-4-helium:generateContent'), 'Call 1: escalated hybrid must hit gemini-4-helium');
  assert.ok(env.fetchCalls[2].url.includes('/models/gemini-4-neon:generateContent'), 'Call 2: White turn must hit gemini-4-neon');
  assert.strictEqual(env.lockState.held, false);
});

test('onSheetEdit Continue AI (O6) resumes paused AI vs AI demo and is a no-op toast on human turn / game over', () => {
  const env = createGasSandbox();
  env.scriptProps.setProperty('GEMINI_API_KEY', FAKE_KEY);
  const sheet = env.ctx.SheetUI.setupGameSheet();

  // Setup 1: Human turn -> checking O6 resets to false, makes 0 API calls, shows toast
  env.ctx.startNewGame();
  env.resetRecords();
  const o6 = sheet.getRange('O6');
  o6.setValue(true);
  env.ctx.onSheetEdit({ range: o6, value: 'TRUE' });
  assert.strictEqual(o6.getValue(), false, 'O6 must reset to false on human turn');
  assert.strictEqual(env.fetchCalls.length, 0, 'O6 must not trigger API on human turn');
  assert.ok(env.toasts.some((t) => /No AI turn pending/i.test(t.msg)), 'Expected "No AI turn pending" toast');

  // Setup 2: Paused AI vs AI state saved in DocumentProperties with amber highlight
  sheet.getRange('M3').setValue('AI vs AI (Demo)');
  sheet.getRange('M4').setValue('gemini-decision-2');
  sheet.getRange('O4').setValue('normal');
  sheet.getRange('M5').setValue('gemini-decision-1');
  sheet.getRange('O5').setValue('normal');
  const st = env.ctx.OthelloEngine.newGame();
  env.docProps.setProperty('OTHELLO_STATE_JSON', env.ctx.OthelloEngine.serializeState(st));
  env.ctx.SheetUI.setContinueAiHighlight(sheet, true);
  assert.strictEqual(sheet.getRange('P6').getValue(), 'Check to resume!');
  env.resetRecords();

  env.setFetchHandler((url, params, call) => {
    const qs = call.parsedBody.questions;
    const qKeys = Object.keys(qs);
    const opts = Object.keys(qs[qKeys[0]].criteria);
    const probs = {};
    opts.forEach((m, i) => { probs[m] = i === 0 ? 0.6 : 0.4 / Math.max(1, opts.length - 1); });
    return makeChoiceResponse(probs, 100);
  });

  o6.setValue(true);
  env.ctx.onSheetEdit({ range: o6, value: 'TRUE' });
  assert.strictEqual(o6.getValue(), false, 'O6 must reset to false after resuming AI');
  assert.strictEqual(sheet.getRange('P6').getValue(), 'Resume AI', 'Highlight must clear on resume/finish');
  assert.ok(env.fetchCalls.length >= 1, 'Expected AI calls when resuming paused AI vs AI demo');
  assert.strictEqual(env.lockState.held, false);
});

test('Bidirectional M4/M5 <-> M3 auto-sync across all 4 modes', () => {
  const env = createGasSandbox();
  const sheet = env.ctx.SheetUI.setupGameSheet();
  const m3 = sheet.getRange('M3');
  const m4 = sheet.getRange('M4');
  const m5 = sheet.getRange('M5');

  // M4/M5 -> M3 sync across all 4 combinations
  m4.setValue('gemini-decision-2');
  m5.setValue('gemini-decision-1');
  env.ctx.onSheetEdit({ range: m4, value: 'gemini-decision-2' });
  assert.strictEqual(m3.getValue(), 'AI vs AI (Demo)', 'AI+AI should sync M3 to AI vs AI (Demo)');

  m4.setValue('Human');
  env.ctx.onSheetEdit({ range: m4, value: 'Human' });
  assert.strictEqual(m3.getValue(), 'Human (Black) vs AI (White)', 'Human+AI should sync M3');

  m4.setValue('gemini-4-hydrogen');
  m5.setValue('Human');
  env.ctx.onSheetEdit({ range: m5, value: 'Human' });
  assert.strictEqual(m3.getValue(), 'AI (Black) vs Human (White)', 'AI+Human should sync M3');

  m4.setValue('Human');
  env.ctx.onSheetEdit({ range: m4, value: 'Human' });
  assert.strictEqual(m3.getValue(), 'Human vs Human', 'Human+Human should sync M3');

  // M3 -> M4/M5 reverse sync across all 4 modes
  m3.setValue('AI vs AI (Demo)');
  env.ctx.onSheetEdit({ range: m3, value: 'AI vs AI (Demo)' });
  assert.notStrictEqual(m4.getValue(), 'Human');
  assert.notStrictEqual(m5.getValue(), 'Human');

  m3.setValue('Human (Black) vs AI (White)');
  env.ctx.onSheetEdit({ range: m3, value: 'Human (Black) vs AI (White)' });
  assert.strictEqual(m4.getValue(), 'Human');
  assert.notStrictEqual(m5.getValue(), 'Human');

  m3.setValue('AI (Black) vs Human (White)');
  env.ctx.onSheetEdit({ range: m3, value: 'AI (Black) vs Human (White)' });
  assert.notStrictEqual(m4.getValue(), 'Human');
  assert.strictEqual(m5.getValue(), 'Human');

  m3.setValue('Human vs Human');
  env.ctx.onSheetEdit({ range: m3, value: 'Human vs Human' });
  assert.strictEqual(m4.getValue(), 'Human');
  assert.strictEqual(m5.getValue(), 'Human');
});

test('Human vs Human allows both Black and White moves with 0 API calls; verifyApiKey skips Human', () => {
  const env = createGasSandbox();
  env.scriptProps.setProperty('GEMINI_API_KEY', FAKE_KEY);
  const sheet = env.ctx.SheetUI.setupGameSheet();

  // verifyApiKey() with default M4='Human', M5='gemini-decision-2' should test gemini-decision-2
  env.resetRecords();
  env.setFetchHandler((url, params, call) => {
    assert.strictEqual(url, 'https://generativelanguage.googleapis.com/v1beta/decisions');
    assert.strictEqual(call.parsedBody.model, 'gemini-decision-2');
    return makeChoiceResponse({ A: 1.0 }, 10);
  });
  env.ctx.verifyApiKey();
  assert.strictEqual(env.fetchCalls.length, 1, 'verifyApiKey must test M5 when M4 is Human');

  // Switch to Human vs Human and play Black D3 (E5) then White C3 (D5)
  sheet.getRange('M3').setValue('Human vs Human');
  sheet.getRange('M4').setValue('Human');
  sheet.getRange('M5').setValue('Human');
  env.ctx.startNewGame();
  env.resetRecords();

  const bMove = sheet.getRange('E5'); // D3
  bMove.setValue('x');
  env.ctx.onSheetEdit({ range: bMove, value: 'x' });
  assert.strictEqual(env.fetchCalls.length, 0, 'Black move in Human vs Human must make 0 API calls');

  const wMove = sheet.getRange('D5'); // C3
  wMove.setValue('x');
  env.ctx.onSheetEdit({ range: wMove, value: 'x' });
  assert.strictEqual(env.fetchCalls.length, 0, 'White move in Human vs Human must make 0 API calls');
  assert.strictEqual(env.lockState.held, false);
});

test('Lock is released even when UrlFetchApp.fetch throws an unexpected error', () => {
  const env = createGasSandbox();
  env.scriptProps.setProperty('GEMINI_API_KEY', FAKE_KEY);
  const sheet = env.ctx.SheetUI.setupGameSheet();
  env.ctx.startNewGame();
  env.resetRecords();

  env.setFetchHandler(() => {
    throw new Error('Simulated network crash');
  });

  const range = sheet.getRange('E5');
  range.setValue('x');
  try {
    env.ctx.onSheetEdit({ range, value: 'x' });
  } catch (_) {
    // Even if controller propagates error, lock MUST be released
  }
  assert.strictEqual(env.lockState.held, false, 'Lock leaked after exception!');
});

// ---------------------------------------------------------------------------
// 6. Secret & Privacy Scan
// ---------------------------------------------------------------------------
section('6. Secret & Privacy Scan');

test('Zero real API keys, zero local home paths, or current username in for_google_apps_script/', () => {
  const localUser = process.env.USER || process.env.USERNAME || '';
  const filesToScan = fs.readdirSync(GAS_DIR)
    .filter((f) => fs.statSync(path.join(GAS_DIR, f)).isFile())
    .map((f) => path.join(GAS_DIR, f));

  for (const full of filesToScan) {
    const content = fs.readFileSync(full, 'utf8');
    const rel = path.basename(full);
    assert.ok(!/AIza[0-9A-Za-z_-]{35}/.test(content), `${rel} contains a Google API key pattern!`);
    assert.ok(!/\/(?:home|Users)\/[^/\s]+\//.test(content), `${rel} contains a local home path!`);
    if (localUser && localUser.length >= 3) {
      const userRe = new RegExp(`\\b${localUser.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
      assert.ok(!userRe.test(content), `${rel} contains local username!`);
    }
  }
});

// ---------------------------------------------------------------------------
// 7. README.md Consistency
// ---------------------------------------------------------------------------
section('7. README.md Consistency');

test('README.md matches actual function names, cell addresses, endpoint, and menu labels', () => {
  const readmePath = path.join(GAS_DIR, 'README.md');
  assert.ok(fs.existsSync(readmePath), 'README.md missing');
  const md = fs.readFileSync(readmePath, 'utf8');

  const requiredTokens = [
    'OthelloEngine.gs',
    'DecisionsPlayer.gs',
    'GenPlayer.gs',
    'SheetUI.gs',
    'MainController.gs',
    'appsscript.json',
    'onSheetEdit',
    'DecisionsPlayer.testConnection',
    'Setup / Reset Game Sheet',
    'New Game',
    'Install Edit Trigger',
    'Remove Edit Trigger',
    'Set GEMINI_API_KEY',
    'Test Decisions API Connection',
    'Play One AI Move (Debug)',
    'GEMINI_API_KEY',
    'PropertiesService',
    'LockService',
    'https://generativelanguage.googleapis.com/v1beta/decisions',
    'gemini-4-hydrogen',
    'gemini-4-helium',
    'gemini-4-neon',
    'hybrid:d2->hydrogen',
    'hybrid:d2->helium',
    'hybrid:d2->neon',
    'Hybrid Router',
    'B3:I10',
    'M3',
    'M4',
    'O4',
    'M5',
    'O5',
    'M6',
    'O6',
    'Continue AI',
    'Human vs Human',
    'L22:P26',
    'Othello Arena',
    'SPARKLINE',
  ];

  for (const tok of requiredTokens) {
    assert.ok(md.includes(tok), `README.md missing expected reference: ${tok}`);
  }

  // Also verify root README.md Google Sheets section matches O6, 8 models / GenPlayer, and Hybrid Router
  const rootReadmePath = path.resolve(GAS_DIR, '..', 'README.md');
  assert.ok(fs.existsSync(rootReadmePath), 'Root README.md missing');
  const rootMd = fs.readFileSync(rootReadmePath, 'utf8');
  for (const tok of ['for_google_apps_script/README.md', 'GenPlayer.gs', 'gemini-4-hydrogen', 'gemini-4-helium', 'gemini-4-neon', 'hybrid:d2->', 'O6', 'Continue AI']) {
    assert.ok(rootMd.includes(tok), `Root README.md missing expected reference: ${tok}`);
  }
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log(`\n========================================`);
console.log(`SUMMARY: ${passed} passed, ${failed} failed`);
console.log(`========================================`);

if (failed > 0) {
  process.exit(1);
}
process.exit(0);
