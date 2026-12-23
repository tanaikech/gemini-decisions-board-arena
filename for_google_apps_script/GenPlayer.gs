/**
 * Standard Gemini generateContent client and Hybrid Router for Google Apps Script V8.
 *
 * Implements:
 * - GEN_CONFIG & GenPlayer: standard generateContent API for gemini-4-hydrogen,
 *   gemini-4-helium, and gemini-4-neon (with paired hard thinkingBudget/maxOutputTokens,
 *   structured JSON parsing, illegal-move feedback retries, and HTTP backoff).
 * - HYBRID_CONFIG & HybridPlayer: uncertainty-gated router that runs fast
 *   gemini-decision-2 first and escalates to a gemini-4-* reasoning model only when
 *   the probability margin (top1 - top2) is below HYBRID_CONFIG.marginThreshold (0.15).
 *
 * Dependencies: OthelloEngine global (OthelloEngine.gs) and DecisionsPlayer global
 * (DecisionsPlayer.gs, used by HybridPlayer). No ES module imports.
 */

/* global OthelloEngine, DecisionsPlayer, PropertiesService, UrlFetchApp, Utilities */

/**
 * Configuration and pricing constants for standard Gemini generateContent models.
 */
var GEN_CONFIG = {
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta/models',
  apiKeyProperty: 'GEMINI_API_KEY',
  models: [
    'gemini-4-hydrogen',
    'gemini-4-helium',
    'gemini-4-neon',
  ],
  pricingPer1M: {
    'gemini-4-hydrogen': { input: 1.50, output: 7.50 },
    'gemini-4-helium': { input: 1.50, output: 7.50, note: 'UNVERIFIED placeholder' },
    'gemini-4-neon': { input: 3.00, output: 15.00 },
  },
  // Paired so midgame reasoning does not truncate under hard difficulty.
  hardThinkingBudget: 1024,
  hardMaxOutputTokens: 4096,
  maxIllegalRetries: 3,
  maxHttpRetries: 3,
  retryStatusCodes: [429, 500, 502, 503, 504],
  topCandidatesCount: 5,
};

/**
 * Configuration for the uncertainty-gated Hybrid Router.
 */
var HYBRID_CONFIG = {
  gateModel: 'gemini-decision-2',
  gateDifficulty: 'normal',
  marginThreshold: 0.15,
  routes: {
    'hybrid:d2->hydrogen': 'gemini-4-hydrogen',
    'hybrid:d2->helium': 'gemini-4-helium',
    'hybrid:d2->neon': 'gemini-4-neon',
  },
  models: [
    'hybrid:d2->hydrogen',
    'hybrid:d2->helium',
    'hybrid:d2->neon',
  ],
};

/**
 * Standard Gemini generateContent player for 8x8 Othello in Google Apps Script V8.
 */
var GenPlayer = {
  /**
   * Choose the next legal move for the current Othello game state.
   *
   * @param {Object} state Game state produced by OthelloEngine.
   * @param {Object=} options Optional settings: { modelId, difficulty, maxRetries, extraGuidance }.
   * @return {Object} Move decision and telemetry matching DecisionsPlayer.chooseMove().
   */
  chooseMove: function (state, options) {
    var opts = options || {};
    var modelId = opts.modelId || GEN_CONFIG.models[0];
    var rawDifficulty = String(opts.difficulty || 'normal').toLowerCase();
    var difficulty = (rawDifficulty === 'easy' || rawDifficulty === 'normal' || rawDifficulty === 'hard')
      ? rawDifficulty
      : 'normal';
    var maxHttpRetries = (opts.maxRetries !== undefined && opts.maxRetries !== null)
      ? Math.max(0, Math.floor(Number(opts.maxRetries)))
      : GEN_CONFIG.maxHttpRetries;
    var extraGuidance = opts.extraGuidance ? String(opts.extraGuidance) : '';

    var legal = OthelloEngine.getLegalMoves(state.board, state.turn);
    if (!legal || legal.length === 0) {
      return GenPlayer._buildDecision_({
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
        extra: { modelId: modelId },
      });
    }

    if (legal.length === 1) {
      var singleProbs = {};
      singleProbs[legal[0]] = 1.0;
      return GenPlayer._buildDecision_({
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
        extra: { modelId: modelId },
      });
    }

    var diffCfg = GenPlayer._difficultyConfig_(difficulty);
    var basePrompt = GenPlayer._buildPrompt_(state, legal, diffCfg.guidance, extraGuidance);
    var promptText = basePrompt;

    var totalIn = 0;
    var totalOut = 0;
    var totalTok = 0;
    var totalRetries = 0;
    var apiCalls = 0;
    var illegalAttempts = 0;
    var t0 = Date.now();
    var lastErr = null;
    var maxAttempts = GEN_CONFIG.maxIllegalRetries + 1;

    for (var attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        var res = GenPlayer._postGenerate_(modelId, promptText, diffCfg.generationConfig, maxHttpRetries);
        apiCalls += 1;
        totalRetries += res.retries;

        var usage = GenPlayer._extractUsage_(res.data);
        totalIn += usage.inputTokens;
        totalOut += usage.outputTokens;
        totalTok += usage.totalTokens;

        var text = GenPlayer._extractText_(res.data);
        var move = GenPlayer._parseMove_(text, legal);
        var conf = GenPlayer._parseConfidence_(text);

        if (move !== null) {
          var moveProbs = {};
          moveProbs[move] = 1.0;
          var totalMs = Math.round((Date.now() - t0) * 100) / 100;
          return GenPlayer._buildDecision_({
            move: move,
            probabilities: moveProbs,
            confidence: conf,
            latencyMs: totalMs,
            inputTokens: totalIn,
            outputTokens: totalOut,
            totalTokens: totalTok,
            estimatedCostUsd: GenPlayer._estimateCostUsd_(modelId, totalIn, totalOut),
            apiCalls: apiCalls,
            retries: totalRetries,
            fallbackUsed: false,
            mode: 'generate_content_' + difficulty,
            error: null,
            extra: {
              modelId: modelId,
              difficulty: difficulty,
              illegalAttempts: illegalAttempts,
            },
          });
        }

        illegalAttempts += 1;
        var snippet = text ? String(text).replace(/\s+/g, ' ').slice(0, 120) : '<empty>';
        promptText = basePrompt
          + '\n\nYour previous reply ("' + snippet + '") did not contain a legal move. '
          + 'You MUST pick one exact move from: ' + legal.join(', ') + '. '
          + 'Reply ONLY with JSON: {"move":"<LEGAL_MOVE>","confidence":0.8,"reason":"..."}.';
      } catch (err) {
        lastErr = err;
        break;
      }
    }

    // Deterministic heuristic fallback keeps the sheet game playable on API or parse failures.
    var fallbackMove = GenPlayer._bestHeuristicMove_(state, legal);
    var fallbackProbs = {};
    fallbackProbs[fallbackMove] = 1.0;
    var errMsg = lastErr
      ? GenPlayer._formatError_(lastErr, null)
      : 'Failed to obtain a legal move after ' + maxAttempts + ' attempts.';

    return GenPlayer._buildDecision_({
      move: fallbackMove,
      probabilities: fallbackProbs,
      confidence: null,
      latencyMs: Math.round((Date.now() - t0) * 100) / 100,
      inputTokens: totalIn,
      outputTokens: totalOut,
      totalTokens: totalTok,
      estimatedCostUsd: GenPlayer._estimateCostUsd_(modelId, totalIn, totalOut),
      apiCalls: apiCalls,
      retries: totalRetries,
      fallbackUsed: true,
      mode: 'heuristic_fallback',
      error: errMsg,
      extra: {
        modelId: modelId,
        difficulty: difficulty,
        illegalAttempts: illegalAttempts,
      },
    });
  },

  /**
   * Smoke-test API key presence and generateContent connectivity without leaking the key.
   *
   * @param {string=} modelId Optional model ID override.
   * @return {{ ok: boolean, latencyMs: number, inputTokens: number, modelId: string, error: (string|null) }}
   */
  testConnection: function (modelId) {
    var targetModel = modelId || GEN_CONFIG.models[0];
    var apiKey = null;
    try {
      apiKey = GenPlayer._getApiKey_();
    } catch (keyErr) {
      return {
        ok: false,
        latencyMs: 0,
        inputTokens: 0,
        modelId: targetModel,
        error: GenPlayer._formatError_(keyErr, null),
      };
    }

    var startMs = Date.now();
    try {
      var res = GenPlayer._postGenerate_(
        targetModel,
        'Connectivity check. Reply strictly with JSON: {"ok":true}',
        {
          temperature: 0.0,
          maxOutputTokens: 64,
          responseMimeType: 'application/json',
        },
        1
      );
      var usage = GenPlayer._extractUsage_(res.data);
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
        error: GenPlayer._formatError_(err, apiKey),
      };
    }
  },

  /**
   * Build difficulty-specific guidance and generationConfig.
   *
   * @param {string} difficulty 'easy', 'normal', or 'hard'.
   * @return {{ guidance: string, generationConfig: Object }}
   * @private
   */
  _difficultyConfig_: function (difficulty) {
    if (difficulty === 'easy') {
      return {
        guidance: 'Play a reasonable casual move. Do not overthink.',
        generationConfig: {
          temperature: 1.0,
          maxOutputTokens: 256,
          responseMimeType: 'application/json',
        },
      };
    }
    if (difficulty === 'hard') {
      return {
        guidance: 'Think deeply like a strong Othello player: evaluate corners, X/C-squares, mobility, and opponent replies.',
        generationConfig: {
          temperature: 0.0,
          maxOutputTokens: GEN_CONFIG.hardMaxOutputTokens,
          responseMimeType: 'application/json',
          thinkingConfig: {
            thinkingBudget: GEN_CONFIG.hardThinkingBudget,
          },
        },
      };
    }
    return {
      guidance: 'Play a strong, solid move prioritizing corners and mobility.',
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: 512,
        responseMimeType: 'application/json',
      },
    };
  },

  /**
   * Build the Othello prompt requesting a JSON move response.
   *
   * @param {Object} state Current game state.
   * @param {Array<string>} legal Legal moves.
   * @param {string} guidance Difficulty guidance.
   * @param {string} extraGuidance Optional hybrid router uncertainty guidance.
   * @return {string}
   * @private
   */
  _buildPrompt_: function (state, legal, guidance, extraGuidance) {
    var rendered = OthelloEngine.renderPrompt(state, legal);
    var parts = [
      rendered,
      '',
      guidance,
    ];
    if (extraGuidance) {
      parts.push(extraGuidance);
    }
    parts.push(
      'Return strictly JSON in this format: {"move":"D3","confidence":0.85,"reason":"short reason"}.',
      'The "move" field MUST exactly match one of: ' + legal.join(', ') + '.'
    );
    return parts.join('\n');
  },

  /**
   * POST to v1beta/models/{model}:generateContent with exponential backoff and jitter.
   *
   * @param {string} modelId Model ID.
   * @param {string} promptText Prompt string.
   * @param {Object} generationConfig Gemini generationConfig object.
   * @param {number} maxRetries Maximum HTTP retries on retryable status codes.
   * @return {{ data: Object, latencyMs: number, retries: number }}
   * @private
   */
  _postGenerate_: function (modelId, promptText, generationConfig, maxRetries) {
    var apiKey = GenPlayer._getApiKey_();
    var url = GEN_CONFIG.baseUrl + '/' + encodeURIComponent(modelId) + ':generateContent';
    var payload = {
      contents: [
        {
          role: 'user',
          parts: [{ text: promptText }],
        },
      ],
      generationConfig: generationConfig,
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
        var response = UrlFetchApp.fetch(url, fetchOptions);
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
          GEN_CONFIG.retryStatusCodes.indexOf(statusCode) !== -1
          && attempt < maxRetries
        ) {
          retries += 1;
          var backoffMs = Math.min(16000, Math.pow(2, attempt) * 750 + Math.floor(Math.random() * 250));
          Utilities.sleep(backoffMs);
          continue;
        }

        var detail = GenPlayer._extractHttpErrorDetail_(bodyText, apiKey);
        throw new Error('generateContent HTTP ' + statusCode + (detail ? ': ' + detail : ''));
      } catch (err) {
        lastError = err;
        var errText = GenPlayer._formatError_(err, apiKey);
        var isHttpError = errText.indexOf('generateContent HTTP ') === 0;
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
      'generateContent failed after retries: ' + GenPlayer._formatError_(lastError, apiKey)
    );
  },

  /**
   * Read GEMINI_API_KEY exclusively from Script Properties.
   *
   * @return {string}
   * @private
   */
  _getApiKey_: function () {
    var key = PropertiesService.getScriptProperties().getProperty(GEN_CONFIG.apiKeyProperty);
    if (!key || !String(key).trim()) {
      throw new Error('GEMINI_API_KEY is not configured in Script Properties.');
    }
    return String(key).trim();
  },

  /**
   * Redact the secret key from any error string.
   *
   * @param {*} err Error or string.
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
   * Extract a short sanitized error message from a non-2xx HTTP response body.
   *
   * @param {string} bodyText Response body.
   * @param {(string|null)} apiKey Secret key.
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
    return GenPlayer._formatError_(detail, apiKey);
  },

  /**
   * Extract token usage including thoughtsTokenCount inside outputTokens.
   *
   * @param {Object} respJson Parsed JSON response.
   * @return {{ inputTokens: number, outputTokens: number, totalTokens: number }}
   * @private
   */
  _extractUsage_: function (respJson) {
    var usage = (respJson && respJson.usageMetadata) || {};
    var inTok = Number(usage.promptTokenCount || 0);
    var candTok = Number(usage.candidatesTokenCount || 0);
    var thoughtTok = Number(usage.thoughtsTokenCount || 0);
    var outTok = candTok + thoughtTok;
    var totTok = Number(usage.totalTokenCount || (inTok + outTok));
    return {
      inputTokens: Math.max(0, Math.floor(isNaN(inTok) ? 0 : inTok)),
      outputTokens: Math.max(0, Math.floor(isNaN(outTok) ? 0 : outTok)),
      totalTokens: Math.max(0, Math.floor(isNaN(totTok) ? 0 : totTok)),
    };
  },

  /**
   * Extract non-thought text parts from a generateContent response.
   *
   * @param {Object} respJson Parsed JSON response.
   * @return {string}
   * @private
   */
  _extractText_: function (respJson) {
    var candidates = (respJson && respJson.candidates) || [];
    if (candidates.length === 0) {
      return '';
    }
    var content = candidates[0].content || {};
    var parts = content.parts || [];
    var texts = [];
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (part && part.thought !== true && typeof part.text === 'string') {
        texts.push(part.text);
      }
    }
    return texts.join('\n').trim();
  },

  /**
   * Parse a legal Othello move from JSON text with case-insensitive and token fallbacks.
   *
   * @param {string} text Model output text.
   * @param {Array<string>} legal Legal moves.
   * @return {(string|null)}
   * @private
   */
  _parseMove_: function (text, legal) {
    if (!text) {
      return null;
    }
    var legalMap = {};
    for (var i = 0; i < legal.length; i++) {
      legalMap[legal[i].toLowerCase()] = legal[i];
    }

    var jsonMatch = text.match(/\{[\s\S]*?\}/);
    if (jsonMatch) {
      try {
        var obj = JSON.parse(jsonMatch[0]);
        if (obj && obj.move !== undefined && obj.move !== null) {
          var mv = String(obj.move).trim();
          var upper = mv.toUpperCase();
          if (legal.indexOf(upper) !== -1) {
            return upper;
          }
          if (legalMap[mv.toLowerCase()] !== undefined) {
            return legalMap[mv.toLowerCase()];
          }
        }
      } catch (_jsonErr) {
        // Fall through to token scan.
      }
    }

    var tokens = text.match(/[A-Za-z0-9]+/g) || [];
    for (var j = tokens.length - 1; j >= 0; j--) {
      var tokLower = tokens[j].toLowerCase();
      if (legalMap[tokLower] !== undefined) {
        return legalMap[tokLower];
      }
    }
    return null;
  },

  /**
   * Parse optional confidence score in [0, 1] from JSON output.
   *
   * @param {string} text Model output text.
   * @return {(number|null)}
   * @private
   */
  _parseConfidence_: function (text) {
    if (!text) {
      return null;
    }
    var jsonMatch = text.match(/\{[\s\S]*?\}/);
    if (!jsonMatch) {
      return null;
    }
    try {
      var obj = JSON.parse(jsonMatch[0]);
      if (obj && obj.confidence !== undefined && obj.confidence !== null) {
        var val = Number(obj.confidence);
        if (!isNaN(val) && val >= 0 && val <= 1) {
          return Math.round(val * 10000) / 10000;
        }
      }
    } catch (_jsonErr) {
      return null;
    }
    return null;
  },

  /**
   * Calculate USD cost for input and output tokens.
   *
   * @param {string} modelId Model ID.
   * @param {number} inputTokens Input token count.
   * @param {number} outputTokens Output token count (includes thinking tokens).
   * @return {number}
   * @private
   */
  _estimateCostUsd_: function (modelId, inputTokens, outputTokens) {
    var rateObj = GEN_CONFIG.pricingPer1M[modelId] || { input: 1.50, output: 7.50 };
    var cost = (inputTokens / 1000000) * rateObj.input
      + (outputTokens / 1000000) * rateObj.output;
    return Math.round(cost * 1e8) / 1e8;
  },

  /**
   * Select the highest-scoring legal move using OthelloEngine.heuristicEval().
   *
   * @param {Object} state Current game state.
   * @param {Array<string>} legal Legal moves.
   * @return {string}
   * @private
   */
  _bestHeuristicMove_: function (state, legal) {
    var bestMove = legal[0];
    var bestScore = -Infinity;
    for (var i = 0; i < legal.length; i++) {
      var mv = legal[i];
      var nextState = OthelloEngine.applyMove(OthelloEngine.cloneState(state), mv).state;
      var score = OthelloEngine.heuristicEval(nextState.board, state.turn);
      if (score > bestScore) {
        bestScore = score;
        bestMove = mv;
      }
    }
    return bestMove;
  },

  /**
   * Assemble standardized telemetry object matching DecisionsPlayer.
   *
   * @param {Object} params Decision fields.
   * @return {Object}
   * @private
   */
  _buildDecision_: function (params) {
    var probs = params.probabilities || {};
    var keys = Object.keys(probs);
    var items = [];
    for (var i = 0; i < keys.length; i++) {
      items.push({ move: keys[i], prob: Number(probs[keys[i]]) || 0 });
    }
    items.sort(function (a, b) {
      return b.prob - a.prob;
    });

    return {
      move: params.move,
      probabilities: probs,
      topCandidates: items.slice(0, GEN_CONFIG.topCandidatesCount),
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

/**
 * Uncertainty-gated Hybrid Router pairing fast gemini-decision-2 with a gemini-4-* model.
 */
var HybridPlayer = {
  /**
   * Return true if modelId is a configured hybrid route.
   *
   * @param {string} modelId Model identifier.
   * @return {boolean}
   */
  isHybridModel: function (modelId) {
    return Object.prototype.hasOwnProperty.call(HYBRID_CONFIG.routes, String(modelId || ''));
  },

  /**
   * Return the fallback reasoning model ID for a hybrid route.
   *
   * @param {string} modelId Hybrid route identifier.
   * @return {(string|null)}
   */
  getFallbackModel: function (modelId) {
    var key = String(modelId || '');
    return Object.prototype.hasOwnProperty.call(HYBRID_CONFIG.routes, key)
      ? HYBRID_CONFIG.routes[key]
      : null;
  },

  /**
   * Execute hybrid move selection:
   * 1. Run fast Decisions API gate (gemini-decision-2, normal).
   * 2. Measure margin = top1.prob - top2.prob (1.0 if fewer than 2 candidates).
   * 3. If margin >= threshold (and gate did not fail over), return gate move directly.
   * 4. Otherwise escalate to the mapped gemini-4-* reasoning model, summing cost/tokens/latency
   *    while keeping Decisions API probabilities/topCandidates for SPARKLINE display.
   *
   * @param {Object} state Game state produced by OthelloEngine.
   * @param {Object=} options Optional: { modelId, difficulty, marginThreshold, maxRetries }.
   * @return {Object} Move decision and telemetry matching DecisionsPlayer.chooseMove().
   */
  chooseMove: function (state, options) {
    var opts = options || {};
    var routeId = opts.modelId || HYBRID_CONFIG.models[0];
    var fallbackModel = HybridPlayer.getFallbackModel(routeId) || GEN_CONFIG.models[0];
    var threshold = (opts.marginThreshold !== undefined && opts.marginThreshold !== null)
      ? Number(opts.marginThreshold)
      : HYBRID_CONFIG.marginThreshold;
    var maxRetries = (opts.maxRetries !== undefined && opts.maxRetries !== null)
      ? opts.maxRetries
      : GEN_CONFIG.maxHttpRetries;
    var escalationDifficulty = opts.difficulty || 'hard';

    var legal = OthelloEngine.getLegalMoves(state.board, state.turn);
    if (!legal || legal.length === 0) {
      return GenPlayer._buildDecision_({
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
        extra: { routerMode: 'forced_pass', escalated: false, fallbackModel: fallbackModel },
      });
    }

    if (legal.length === 1) {
      var singleProbs = {};
      singleProbs[legal[0]] = 1.0;
      return GenPlayer._buildDecision_({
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
        extra: { routerMode: 'forced_single_move', escalated: false, fallbackModel: fallbackModel },
      });
    }

    var gateRes = DecisionsPlayer.chooseMove(state, {
      modelId: HYBRID_CONFIG.gateModel,
      difficulty: HYBRID_CONFIG.gateDifficulty,
      maxRetries: maxRetries,
    });

    var top = gateRes.topCandidates || [];
    var margin = (top.length >= 2)
      ? Math.round((Number(top[0].prob) - Number(top[1].prob)) * 1e6) / 1e6
      : 1.0;

    if (!gateRes.fallbackUsed && margin >= threshold) {
      gateRes.mode = 'hybrid_direct';
      gateRes.extra = gateRes.extra || {};
      gateRes.extra.routerMode = 'hybrid_direct';
      gateRes.extra.escalated = false;
      gateRes.extra.margin = margin;
      gateRes.extra.threshold = threshold;
      gateRes.extra.gateMove = gateRes.move;
      gateRes.extra.fallbackModel = fallbackModel;
      gateRes.extra.gateCostUsd = gateRes.estimatedCostUsd;
      gateRes.extra.fallbackCostUsd = 0;
      gateRes.extra.gateLatencyMs = gateRes.latencyMs;
      gateRes.extra.fallbackLatencyMs = 0;
      return gateRes;
    }

    // Uncertain or gate failed: escalate to the mapped reasoning model.
    var summaryPairs = [];
    for (var i = 0; i < Math.min(3, top.length); i++) {
      summaryPairs.push(top[i].move + '=' + Math.round(top[i].prob * 1000) / 10 + '%');
    }
    var extraGuidance = summaryPairs.length > 0
      ? ('The fast Decisions gate was uncertain between top candidates: '
        + summaryPairs.join(', ') + ' (margin=' + margin + ' < ' + threshold + '). '
        + 'Analyze these candidates carefully and choose the strongest legal move.')
      : 'The fast Decisions gate was unavailable. Analyze the board carefully and choose the strongest legal move.';

    var fbRes = GenPlayer.chooseMove(state, {
      modelId: fallbackModel,
      difficulty: escalationDifficulty,
      maxRetries: maxRetries,
      extraGuidance: extraGuidance,
    });

    var combinedCost = Math.round((gateRes.estimatedCostUsd + fbRes.estimatedCostUsd) * 1e8) / 1e8;
    var combinedLatency = Math.round((gateRes.latencyMs + fbRes.latencyMs) * 100) / 100;

    return {
      move: fbRes.move,
      // Keep Decisions API probabilities & topCandidates so SPARKLINE visualizes the near-tie.
      probabilities: gateRes.probabilities,
      topCandidates: gateRes.topCandidates,
      confidence: (fbRes.confidence !== null && fbRes.confidence !== undefined)
        ? fbRes.confidence
        : gateRes.confidence,
      latencyMs: combinedLatency,
      inputTokens: gateRes.inputTokens + fbRes.inputTokens,
      outputTokens: gateRes.outputTokens + fbRes.outputTokens,
      totalTokens: gateRes.totalTokens + fbRes.totalTokens,
      estimatedCostUsd: combinedCost,
      apiCalls: gateRes.apiCalls + fbRes.apiCalls,
      retries: gateRes.retries + fbRes.retries,
      fallbackUsed: Boolean(fbRes.fallbackUsed),
      mode: 'hybrid_escalated',
      error: fbRes.error || gateRes.error || null,
      extra: {
        routerMode: 'hybrid_escalated',
        escalated: true,
        margin: margin,
        threshold: threshold,
        gateMove: gateRes.move,
        fallbackModel: fallbackModel,
        gateCostUsd: gateRes.estimatedCostUsd,
        fallbackCostUsd: fbRes.estimatedCostUsd,
        gateLatencyMs: gateRes.latencyMs,
        fallbackLatencyMs: fbRes.latencyMs,
      },
    };
  },
};
