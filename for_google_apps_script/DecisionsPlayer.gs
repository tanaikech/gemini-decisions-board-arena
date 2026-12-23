/**
 * Direct HTTP client for the Gemini Decisions API (v1beta/decisions) in Google Apps Script V8.
 *
 * Matches the verified protocol in src/ai/decisions_player.py:
 * - Endpoint: POST https://generativelanguage.googleapis.com/v1beta/decisions
 * - Auth header: x-goog-api-key (read exclusively from Script Properties 'GEMINI_API_KEY')
 * - `type: "choice"` uses criteria object `{ [move]: "Place disc at " + move }` (<= 255 options)
 * - `type: "score"` uses a plain string array of 7 rubric descriptions (NOT objects)
 * - Pricing: $0.10 per 1M input tokens ($0.00 output) for gemini-decision-2 / gemini-decision-1
 *
 * Supports:
 * - easy: 1-ply choice, weighted sampling from top 5 candidates (1 API call/move)
 * - normal: 1-ply choice, argmax selection (1 API call/move)
 * - hard: 1-ply choice beam (top 6) -> up to 6 heuristic-narrowed opponent replies each
 *         -> single batched score request (<= 1,000 questions) -> minimax backup (2 API calls/move)
 *
 * Dependencies: OthelloEngine global (OthelloEngine.gs). No ES module imports.
 */

/* global OthelloEngine, PropertiesService, UrlFetchApp, Utilities */

/**
 * 7-level scoring rubric for `type: "score"` questions.
 * IMPORTANT: The Gemini Decisions API requires a plain array of strings here.
 * Passing an array of objects returns HTTP 400 invalid_request.
 */
var SCORE_RUBRIC = [
  'Losing position for the side to move (decisive disadvantage)',
  'Clear disadvantage for the side to move',
  'Slightly worse position for the side to move',
  'Balanced / roughly equal position',
  'Slightly better position for the side to move',
  'Clear advantage for the side to move',
  'Winning position for the side to move (decisive advantage)',
];

/**
 * Shared configuration and pricing constants for the Gemini Decisions API client.
 */
var DECISIONS_CONFIG = {
  endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
  apiKeyProperty: 'GEMINI_API_KEY',
  defaultModelId: 'gemini-decision-2',
  defaultDifficulty: 'normal',
  defaultMaxRetries: 4,
  maxQuestionsPerRequest: 1000,
  maxChoiceOptions: 255,
  hardBeamSize: 6,
  hardOppReplies: 6,
  topCandidatesCount: 5,
  retryableStatusCodes: [429, 500, 502, 503, 504],
  pricingPer1MInput: {
    'gemini-decision-2': 0.10,
    'gemini-decision-1': 0.10,
  },
  scoreRubric: SCORE_RUBRIC,
};

/**
 * Gemini Decisions API player for 8x8 Othello in Google Apps Script V8.
 */
var DecisionsPlayer = {
  /**
   * Choose the next legal move for the current Othello game state.
   *
   * @param {Object} state Game state produced by OthelloEngine.
   * @param {Object=} options Optional settings: { modelId, difficulty, maxRetries }.
   * @return {Object} Move decision and telemetry payload.
   */
  chooseMove: function (state, options) {
    var opts = options || {};
    var modelId = opts.modelId || DECISIONS_CONFIG.defaultModelId;
    var rawDifficulty = String(opts.difficulty || DECISIONS_CONFIG.defaultDifficulty).toLowerCase();
    var difficulty = (rawDifficulty === 'easy' || rawDifficulty === 'normal' || rawDifficulty === 'hard')
      ? rawDifficulty
      : DECISIONS_CONFIG.defaultDifficulty;
    var maxRetries = (opts.maxRetries !== undefined && opts.maxRetries !== null)
      ? Math.max(0, Math.floor(Number(opts.maxRetries)))
      : DECISIONS_CONFIG.defaultMaxRetries;

    var legal = OthelloEngine.getLegalMoves(state.board, state.turn);
    if (!legal || legal.length === 0) {
      return DecisionsPlayer._buildDecision_({
        move: 'PASS',
        probabilities: { PASS: 1.0 },
        confidence: 1.0,
        latencyMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        apiCalls: 0,
        retries: 0,
        fallbackUsed: false,
        mode: 'forced_pass',
        error: null,
        extra: {},
      });
    }

    if (legal.length === 1) {
      var singleProbs = {};
      singleProbs[legal[0]] = 1.0;
      return DecisionsPlayer._buildDecision_({
        move: legal[0],
        probabilities: singleProbs,
        confidence: 1.0,
        latencyMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        apiCalls: 0,
        retries: 0,
        fallbackUsed: false,
        mode: 'forced_single_move',
        error: null,
        extra: {},
      });
    }

    try {
      if (difficulty === 'hard') {
        return DecisionsPlayer._chooseHard2Ply_(state, legal, modelId, maxRetries);
      }
      return DecisionsPlayer._choose1Ply_(state, legal, modelId, difficulty, maxRetries);
    } catch (err) {
      // Deterministic heuristic fallback keeps the sheet game playable on API errors.
      var fallbackMove = DecisionsPlayer._narrowCandidates_(state, legal, 1)[0];
      var fallbackProbs = {};
      fallbackProbs[fallbackMove] = 1.0;
      var errMsg = DecisionsPlayer._formatError_(err, null);

      return DecisionsPlayer._buildDecision_({
        move: fallbackMove,
        probabilities: fallbackProbs,
        confidence: null,
        latencyMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        apiCalls: 0,
        retries: 0,
        fallbackUsed: true,
        mode: 'heuristic_fallback',
        error: errMsg,
        extra: { difficulty: difficulty, modelId: modelId },
      });
    }
  },

  /**
   * Verify API key presence and basic connectivity to v1beta/decisions.
   * Never logs, throws, or returns the API key value.
   *
   * @param {string=} modelId Optional model ID override.
   * @return {{ ok: boolean, latencyMs: number, inputTokens: number, modelId: string, error: (string|null) }}
   */
  testConnection: function (modelId) {
    var targetModel = modelId || DECISIONS_CONFIG.defaultModelId;
    var apiKey = null;
    try {
      apiKey = DecisionsPlayer._getApiKey_();
    } catch (keyErr) {
      return {
        ok: false,
        latencyMs: 0,
        inputTokens: 0,
        modelId: targetModel,
        error: DecisionsPlayer._formatError_(keyErr, null),
      };
    }

    var startMs = Date.now();
    try {
      var questions = {
        ping: {
          type: 'choice',
          instructions: 'Connection check: select option A.',
          criteria: {
            A: 'Option A',
            B: 'Option B',
          },
        },
      };
      var res = DecisionsPlayer._postDecision_(
        targetModel,
        'Gemini Decisions API connectivity test.',
        questions,
        1
      );
      var usage = DecisionsPlayer._extractUsage_(res.data);
      return {
        ok: true,
        latencyMs: Math.round(res.latencyMs * 100) / 100,
        inputTokens: usage.inputTokens,
        modelId: targetModel,
        error: null,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Math.round((Date.now() - startMs) * 100) / 100,
        inputTokens: 0,
        modelId: targetModel,
        error: DecisionsPlayer._formatError_(err, apiKey),
      };
    }
  },

  /**
   * Execute a 1-ply `choice` decision (easy weighted sample or normal argmax).
   *
   * @param {Object} state Current game state.
   * @param {Array<string>} legal Legal move notations.
   * @param {string} modelId Model ID.
   * @param {string} difficulty 'easy' or 'normal'.
   * @param {number} maxRetries Maximum retry attempts on retryable failures.
   * @return {Object} Move decision and telemetry.
   * @private
   */
  _choose1Ply_: function (state, legal, modelId, difficulty, maxRetries) {
    var candidates = (legal.length > DECISIONS_CONFIG.maxChoiceOptions)
      ? DecisionsPlayer._narrowCandidates_(state, legal, DECISIONS_CONFIG.maxChoiceOptions)
      : legal.slice();

    var inputText = OthelloEngine.renderPrompt(state, candidates);
    var turnStr = String(OthelloEngine.playerLabel(state.turn)).toUpperCase();
    var questions = {
      best_move: {
        type: 'choice',
        instructions: 'You are a strong Othello player playing as ' + turnStr
          + '. Choose the single strongest legal move from the options.',
        criteria: DecisionsPlayer._buildChoiceCriteria_(candidates),
      },
    };

    var res = DecisionsPlayer._postDecision_(modelId, inputText, questions, maxRetries);
    var usage = DecisionsPlayer._extractUsage_(res.data);
    var answers = (res.data && res.data.answers) ? res.data.answers : {};
    var ans = answers.best_move || {};
    var probs = DecisionsPlayer._normalizeProbs_(ans.probabilities || {}, candidates);

    var maxProb = null;
    var bestProbMove = candidates[0];
    var bestProbVal = -1;
    var pKeys = Object.keys(probs);
    for (var i = 0; i < pKeys.length; i++) {
      var mv = pKeys[i];
      if (probs[mv] > bestProbVal) {
        bestProbVal = probs[mv];
        bestProbMove = mv;
      }
    }
    if (bestProbVal >= 0) {
      maxProb = bestProbVal;
    }

    var confVal = (ans.confidence !== undefined && ans.confidence !== null)
      ? Number(ans.confidence)
      : maxProb;
    if (confVal !== null && isNaN(confVal)) {
      confVal = maxProb;
    }

    var chosen = ans.choice;
    if (difficulty === 'easy' && pKeys.length > 0) {
      chosen = DecisionsPlayer._weightedSample_(probs, DECISIONS_CONFIG.topCandidatesCount);
    } else if (pKeys.length > 0 && candidates.indexOf(chosen) === -1) {
      chosen = bestProbMove;
    } else if (candidates.indexOf(chosen) === -1) {
      chosen = candidates[0];
    }

    if (pKeys.length === 0) {
      probs = {};
      probs[chosen] = 1.0;
    }

    var mode = (difficulty === 'easy') ? '1ply_easy_sample' : '1ply_choice';
    return DecisionsPlayer._buildDecision_({
      move: chosen,
      probabilities: probs,
      confidence: (confVal !== null) ? Math.round(confVal * 10000) / 10000 : null,
      latencyMs: Math.round(res.latencyMs * 100) / 100,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      estimatedCostUsd: DecisionsPlayer._estimateCostUsd_(modelId, usage.inputTokens),
      apiCalls: 1,
      retries: res.retries,
      fallbackUsed: false,
      mode: mode,
      error: null,
      extra: {},
    });
  },

  /**
   * Execute a 2-ply lookahead decision for `hard` difficulty:
   * 1. 1-ply `choice` call to obtain a candidate prior and select top 6 beam moves.
   * 2. Expand each beam move with up to 6 heuristic-narrowed opponent replies (<= 36 leaves).
   * 3. Single batched `score` request (strictly <= 1,000 questions) with 7-string SCORE_RUBRIC.
   * 4. Minimax worst-reply backup across opponent replies per candidate move.
   *
   * @param {Object} state Current game state.
   * @param {Array<string>} legal Legal move notations.
   * @param {string} modelId Model ID.
   * @param {number} maxRetries Maximum retry attempts on retryable failures.
   * @return {Object} Move decision and telemetry.
   * @private
   */
  _chooseHard2Ply_: function (state, legal, modelId, maxRetries) {
    var t0 = Date.now();
    var first = DecisionsPlayer._choose1Ply_(state, legal, modelId, 'normal', maxRetries);

    var beamSize = Math.min(DECISIONS_CONFIG.hardBeamSize, legal.length);
    var sortedMoves = Object.keys(first.probabilities)
      .sort(function (a, b) {
        return first.probabilities[b] - first.probabilities[a];
      });

    var beam = [];
    for (var i = 0; i < sortedMoves.length && beam.length < beamSize; i++) {
      if (legal.indexOf(sortedMoves[i]) !== -1 && beam.indexOf(sortedMoves[i]) === -1) {
        beam.push(sortedMoves[i]);
      }
    }
    for (var j = 0; j < legal.length && beam.length < beamSize; j++) {
      if (beam.indexOf(legal[j]) === -1) {
        beam.push(legal[j]);
      }
    }

    var myPerspective = state.turn;
    var meStr = String(OthelloEngine.playerLabel(myPerspective)).toUpperCase();
    var leaves = [];
    var immediateTerminal = {};

    for (var b = 0; b < beam.length; b++) {
      var myMove = beam[b];
      var g1 = OthelloEngine.applyMove(OthelloEngine.cloneState(state), myMove).state;

      if (g1.isOver) {
        if (g1.winner === 'draw') {
          immediateTerminal[myMove] = 3.0;
        } else if (
          (g1.winner === 'black' && myPerspective === 1)
          || (g1.winner === 'white' && myPerspective === -1)
        ) {
          immediateTerminal[myMove] = 6.0;
        } else {
          immediateTerminal[myMove] = 0.0;
        }
        continue;
      }

      var oppLegal = OthelloEngine.getLegalMoves(g1.board, g1.turn);
      var oppReplies = (!oppLegal || oppLegal.length === 0)
        ? ['PASS']
        : DecisionsPlayer._narrowCandidates_(g1, oppLegal, DECISIONS_CONFIG.hardOppReplies);

      for (var r = 0; r < oppReplies.length; r++) {
        if (leaves.length >= DECISIONS_CONFIG.maxQuestionsPerRequest) {
          break;
        }
        var oppMove = oppReplies[r];
        var g2 = OthelloEngine.applyMove(OthelloEngine.cloneState(g1), oppMove).state;
        var key = 'm_' + myMove + '_r_' + r;
        var counts = OthelloEngine.countDiscs(g2.board);
        var summary = '[' + key + '] After ' + myMove + ' then opp ' + oppMove
          + ': B=' + counts.black + ', W=' + counts.white + ', empty=' + counts.empty + '.\n'
          + OthelloEngine.boardToAscii(g2.board);
        leaves.push({
          key: key,
          myMove: myMove,
          summary: summary,
        });
      }
    }

    if (leaves.length === 0) {
      var terminalMs = Math.round((Date.now() - t0) * 100) / 100;
      first.latencyMs = terminalMs;
      first.mode = '2ply_terminal_only';
      first.extra = first.extra || {};
      first.extra.beamSize = beam.length;
      first.extra.leafQuestions = 0;
      return first;
    }

    var summaryLines = [];
    var questions = {};
    for (var l = 0; l < leaves.length; l++) {
      var leaf = leaves[l];
      summaryLines.push(leaf.summary);
      questions[leaf.key] = {
        type: 'score',
        instructions: 'How good is position [' + leaf.key + '] for ' + meStr + '?',
        criteria: SCORE_RUBRIC,
      };
    }

    var sharedInput = 'Evaluate each candidate Othello position below from '
      + meStr + "'s perspective.\n\n" + summaryLines.join('\n\n');

    var res2 = DecisionsPlayer._postDecision_(modelId, sharedInput, questions, maxRetries);
    var usage2 = DecisionsPlayer._extractUsage_(res2.data);
    var answers2 = (res2.data && res2.data.answers) ? res2.data.answers : {};

    var moveScoresList = {};
    for (var mIdx = 0; mIdx < beam.length; mIdx++) {
      moveScoresList[beam[mIdx]] = [];
    }
    for (var qIdx = 0; qIdx < leaves.length; qIdx++) {
      var leafItem = leaves[qIdx];
      var leafAns = answers2[leafItem.key] || {};
      if (leafAns.score !== undefined && leafAns.score !== null && !isNaN(Number(leafAns.score))) {
        moveScoresList[leafItem.myMove].push(Number(leafAns.score));
      }
    }

    // Minimax backup: choose the worst opponent reply score for each candidate move.
    var finalScores = {};
    var roundedMinimax = {};
    var bestMove = beam[0];
    var bestScore = -Infinity;
    for (var fIdx = 0; fIdx < beam.length; fIdx++) {
      var cand = beam[fIdx];
      var scoreVal;
      if (immediateTerminal[cand] !== undefined) {
        scoreVal = immediateTerminal[cand];
      } else if (moveScoresList[cand].length > 0) {
        scoreVal = Math.min.apply(null, moveScoresList[cand]);
      } else {
        scoreVal = 3.0;
      }
      finalScores[cand] = scoreVal;
      roundedMinimax[cand] = Math.round(scoreVal * 1000) / 1000;
      if (scoreVal > bestScore) {
        bestScore = scoreVal;
        bestMove = cand;
      }
    }

    var probs = DecisionsPlayer._softmax_(finalScores, 0.8);
    var totalInput = first.inputTokens + usage2.inputTokens;
    var totalOutput = first.outputTokens + usage2.outputTokens;
    var totalTokens = first.totalTokens + usage2.totalTokens;
    var totalMs = Math.round((Date.now() - t0) * 100) / 100;
    var conf = (probs[bestMove] !== undefined) ? probs[bestMove] : first.confidence;

    var priorTop = first.move;
    var priorMax = -1;
    var priorKeys = Object.keys(first.probabilities);
    for (var pIdx = 0; pIdx < priorKeys.length; pIdx++) {
      if (first.probabilities[priorKeys[pIdx]] > priorMax) {
        priorMax = first.probabilities[priorKeys[pIdx]];
        priorTop = priorKeys[pIdx];
      }
    }

    return DecisionsPlayer._buildDecision_({
      move: bestMove,
      probabilities: probs,
      confidence: (conf !== null && conf !== undefined) ? Math.round(conf * 10000) / 10000 : null,
      latencyMs: totalMs,
      inputTokens: totalInput,
      outputTokens: totalOutput,
      totalTokens: totalTokens,
      estimatedCostUsd: DecisionsPlayer._estimateCostUsd_(modelId, totalInput),
      apiCalls: first.apiCalls + 1,
      retries: first.retries + res2.retries,
      fallbackUsed: false,
      mode: '2ply_beam_score',
      error: null,
      extra: {
        beamSize: beam.length,
        leafQuestions: leaves.length,
        minimaxScores: roundedMinimax,
        prior1plyTop: priorTop,
      },
    });
  },

  /**
   * POST a decision payload to v1beta/decisions with exponential backoff and jitter.
   * Enforces question count <= DECISIONS_CONFIG.maxQuestionsPerRequest (1,000).
   *
   * @param {string} modelId Model identifier.
   * @param {string} inputText Prompt text.
   * @param {Object} questions Question dictionary keyed by question ID.
   * @param {number} maxRetries Maximum retry count on transient errors.
   * @return {{ data: Object, latencyMs: number, retries: number }}
   * @private
   */
  _postDecision_: function (modelId, inputText, questions, maxRetries) {
    var apiKey = DecisionsPlayer._getApiKey_();
    var qKeys = Object.keys(questions || {});
    if (qKeys.length === 0) {
      throw new Error('questions object must not be empty.');
    }
    if (qKeys.length > DECISIONS_CONFIG.maxQuestionsPerRequest) {
      throw new Error(
        'Too many questions (' + qKeys.length + ' > ' + DECISIONS_CONFIG.maxQuestionsPerRequest + ').'
      );
    }

    var payload = {
      model: modelId,
      input: inputText,
      questions: questions,
    };
    var fetchOptions = {
      method: 'post',
      contentType: 'application/json',
      headers: {
        'x-goog-api-key': apiKey,
      },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
    };

    var retries = 0;
    var lastError = null;
    var t0 = Date.now();

    for (var attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        var response = UrlFetchApp.fetch(DECISIONS_CONFIG.endpoint, fetchOptions);
        var statusCode = response.getResponseCode();
        var bodyText = response.getContentText() || '';

        if (statusCode >= 200 && statusCode < 300) {
          var parsed = bodyText ? JSON.parse(bodyText) : {};
          return {
            data: parsed,
            latencyMs: Date.now() - t0,
            retries: retries,
          };
        }

        if (
          DECISIONS_CONFIG.retryableStatusCodes.indexOf(statusCode) !== -1
          && attempt < maxRetries
        ) {
          retries += 1;
          var backoffMs = Math.min(16000, Math.pow(2, attempt) * 750 + Math.floor(Math.random() * 250));
          Utilities.sleep(backoffMs);
          continue;
        }

        var detail = DecisionsPlayer._extractHttpErrorDetail_(bodyText, apiKey);
        throw new Error('Decisions API HTTP ' + statusCode + (detail ? ': ' + detail : ''));
      } catch (err) {
        lastError = err;
        var errText = DecisionsPlayer._formatError_(err, apiKey);
        var isHttpError = errText.indexOf('Decisions API HTTP ') === 0;
        if (!isHttpError && attempt < maxRetries) {
          retries += 1;
          var netBackoffMs = Math.min(16000, Math.pow(2, attempt) * 750 + Math.floor(Math.random() * 250));
          Utilities.sleep(netBackoffMs);
          continue;
        }
        throw new Error(errText);
      }
    }

    throw new Error(
      'Decisions API failed after retries: ' + DecisionsPlayer._formatError_(lastError, apiKey)
    );
  },

  /**
   * Read GEMINI_API_KEY exclusively from Script Properties.
   * Never logs, throws, or returns the key value on error.
   *
   * @return {string} Non-empty API key string.
   * @private
   */
  _getApiKey_: function () {
    var key = PropertiesService.getScriptProperties().getProperty(DECISIONS_CONFIG.apiKeyProperty);
    if (!key || !String(key).trim()) {
      throw new Error('GEMINI_API_KEY is not configured in Script Properties.');
    }
    return String(key).trim();
  },

  /**
   * Sanitize error text so the API key can never appear in logs, alerts, or telemetry.
   *
   * @param {*} err Error object or string.
   * @param {(string|null)} apiKey Secret key to redact if present.
   * @return {string}
   * @private
   */
  _formatError_: function (err, apiKey) {
    var msg;
    if (err && typeof err === 'object' && err.message) {
      msg = String(err.message);
    } else if (err !== undefined && err !== null) {
      msg = String(err);
    } else {
      msg = 'Unknown error';
    }
    if (apiKey && msg.indexOf(apiKey) !== -1) {
      msg = msg.split(apiKey).join('[REDACTED]');
    }
    return msg;
  },

  /**
   * Extract a short, sanitized error description from a non-2xx HTTP response body.
   *
   * @param {string} bodyText Raw response body.
   * @param {(string|null)} apiKey Secret key to redact if present.
   * @return {string}
   * @private
   */
  _extractHttpErrorDetail_: function (bodyText, apiKey) {
    if (!bodyText) {
      return '';
    }
    var detail = '';
    try {
      var parsed = JSON.parse(bodyText);
      if (parsed && parsed.error && parsed.error.message) {
        detail = String(parsed.error.message);
      } else if (parsed && parsed.message) {
        detail = String(parsed.message);
      } else {
        detail = String(bodyText).slice(0, 240);
      }
    } catch (_parseErr) {
      detail = String(bodyText).slice(0, 240);
    }
    return DecisionsPlayer._formatError_(detail, apiKey);
  },

  /**
   * Build `type: "choice"` criteria map for Othello moves (max 255 options).
   *
   * @param {Array<string>} legal Legal move notations.
   * @return {Object<string, string>}
   * @private
   */
  _buildChoiceCriteria_: function (legal) {
    var criteria = {};
    var limit = Math.min(legal.length, DECISIONS_CONFIG.maxChoiceOptions);
    for (var i = 0; i < limit; i++) {
      var mv = legal[i];
      criteria[mv] = 'Place disc at ' + mv;
    }
    return criteria;
  },

  /**
   * Deterministically narrow legal moves using OthelloEngine.heuristicEval().
   *
   * @param {Object} state Current game state.
   * @param {Array<string>} legal Legal move notations.
   * @param {number} k Maximum number of moves to keep.
   * @return {Array<string>}
   * @private
   */
  _narrowCandidates_: function (state, legal, k) {
    if (legal.length <= k) {
      return legal.slice();
    }
    var player = state.turn;
    var scored = [];
    for (var i = 0; i < legal.length; i++) {
      var mv = legal[i];
      var nextState = OthelloEngine.applyMove(OthelloEngine.cloneState(state), mv).state;
      var score = OthelloEngine.heuristicEval(nextState.board, player);
      scored.push({ score: score, move: mv });
    }
    scored.sort(function (a, b) {
      return b.score - a.score;
    });
    var result = [];
    for (var j = 0; j < Math.min(k, scored.length); j++) {
      result.push(scored[j].move);
    }
    return result;
  },

  /**
   * Extract token usage fields from a Decisions API response object.
   *
   * @param {Object} respJson Parsed JSON response.
   * @return {{ inputTokens: number, outputTokens: number, totalTokens: number }}
   * @private
   */
  _extractUsage_: function (respJson) {
    var usage = (respJson && (respJson.usage || respJson.usageMetadata)) || {};
    var inTok = Number(
      usage.input_tokens
      || usage.total_input_tokens
      || usage.promptTokenCount
      || usage.inputTokenCount
      || 0
    );
    var outTok = Number(
      usage.output_tokens
      || usage.total_output_tokens
      || usage.candidatesTokenCount
      || usage.outputTokenCount
      || 0
    );
    var totTok = Number(
      usage.total_tokens
      || usage.totalTokenCount
      || (inTok + outTok)
    );
    return {
      inputTokens: Math.max(0, Math.floor(isNaN(inTok) ? 0 : inTok)),
      outputTokens: Math.max(0, Math.floor(isNaN(outTok) ? 0 : outTok)),
      totalTokens: Math.max(0, Math.floor(isNaN(totTok) ? 0 : totTok)),
    };
  },

  /**
   * Estimate USD cost for input tokens (output tokens are $0.00 for Decisions API).
   *
   * @param {string} modelId Model ID.
   * @param {number} inputTokens Input token count.
   * @return {number}
   * @private
   */
  _estimateCostUsd_: function (modelId, inputTokens) {
    var pricing = DECISIONS_CONFIG.pricingPer1MInput;
    var rate = (pricing && pricing[modelId] !== undefined) ? pricing[modelId] : 0.10;
    var cost = (inputTokens / 1000000) * rate;
    return Math.round(cost * 1e8) / 1e8;
  },

  /**
   * Normalize raw probability map over legal candidate moves.
   *
   * @param {Object<string, number>} probs Raw probability map.
   * @param {Array<string>} legal Allowed move notations.
   * @return {Object<string, number>}
   * @private
   */
  _normalizeProbs_: function (probs, legal) {
    var filtered = {};
    var sum = 0;
    for (var i = 0; i < legal.length; i++) {
      var mv = legal[i];
      if (probs && probs[mv] !== undefined && probs[mv] !== null) {
        var val = Math.max(0, Number(probs[mv]));
        if (!isNaN(val)) {
          filtered[mv] = val;
          sum += val;
        }
      }
    }
    if (sum <= 0) {
      return {};
    }
    var normalized = {};
    var keys = Object.keys(filtered);
    for (var j = 0; j < keys.length; j++) {
      normalized[keys[j]] = Math.round((filtered[keys[j]] / sum) * 1e6) / 1e6;
    }
    return normalized;
  },

  /**
   * Convert numeric move scores to probabilities via softmax.
   *
   * @param {Object<string, number>} scores Score map keyed by move.
   * @param {number=} temperature Softmax temperature (default 0.7).
   * @return {Object<string, number>}
   * @private
   */
  _softmax_: function (scores, temperature) {
    var keys = Object.keys(scores || {});
    if (keys.length === 0) {
      return {};
    }
    var temp = Math.max(1e-6, (temperature !== undefined) ? Number(temperature) : 0.7);
    var maxScore = -Infinity;
    for (var i = 0; i < keys.length; i++) {
      if (scores[keys[i]] > maxScore) {
        maxScore = scores[keys[i]];
      }
    }
    var exps = {};
    var sum = 0;
    for (var j = 0; j < keys.length; j++) {
      var e = Math.exp((scores[keys[j]] - maxScore) / temp);
      exps[keys[j]] = e;
      sum += e;
    }
    var result = {};
    for (var k = 0; k < keys.length; k++) {
      result[keys[k]] = Math.round((exps[keys[k]] / sum) * 1e6) / 1e6;
    }
    return result;
  },

  /**
   * Sample a move from the top K candidates weighted by probability.
   *
   * @param {Object<string, number>} probs Normalized probability map.
   * @param {number=} topK Number of top candidates to sample from (default 5).
   * @return {string}
   * @private
   */
  _weightedSample_: function (probs, topK) {
    var k = topK || DECISIONS_CONFIG.topCandidatesCount;
    var items = DecisionsPlayer._topCandidates_(probs, k);
    var total = 0;
    for (var i = 0; i < items.length; i++) {
      total += items[i].prob;
    }
    if (total <= 0) {
      return items[0].move;
    }
    var r = Math.random() * total;
    var acc = 0;
    for (var j = 0; j < items.length; j++) {
      acc += items[j].prob;
      if (r <= acc) {
        return items[j].move;
      }
    }
    return items[items.length - 1].move;
  },

  /**
   * Return top K candidates sorted by probability descending.
   *
   * @param {Object<string, number>} probs Probability map.
   * @param {number=} k Maximum number of candidates (default 5).
   * @return {Array<{ move: string, prob: number }>}
   * @private
   */
  _topCandidates_: function (probs, k) {
    var limit = k || DECISIONS_CONFIG.topCandidatesCount;
    var keys = Object.keys(probs || {});
    var items = [];
    for (var i = 0; i < keys.length; i++) {
      items.push({
        move: keys[i],
        prob: Number(probs[keys[i]]) || 0,
      });
    }
    items.sort(function (a, b) {
      return b.prob - a.prob;
    });
    return items.slice(0, limit);
  },

  /**
   * Assemble a standardized telemetry decision object.
   *
   * @param {Object} params Decision fields.
   * @return {Object}
   * @private
   */
  _buildDecision_: function (params) {
    return {
      move: params.move,
      probabilities: params.probabilities,
      topCandidates: DecisionsPlayer._topCandidates_(
        params.probabilities,
        DECISIONS_CONFIG.topCandidatesCount
      ),
      confidence: params.confidence,
      latencyMs: params.latencyMs,
      inputTokens: params.inputTokens,
      outputTokens: params.outputTokens,
      totalTokens: params.totalTokens,
      estimatedCostUsd: params.estimatedCostUsd,
      apiCalls: params.apiCalls,
      retries: params.retries,
      fallbackUsed: Boolean(params.fallbackUsed),
      mode: params.mode,
      error: params.error || null,
      extra: params.extra || {},
    };
  },
};
