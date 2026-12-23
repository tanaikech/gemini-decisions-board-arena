(() => {
  const CHESS_UNICODE = {
    K: "\u2654", Q: "\u2655", R: "\u2656", B: "\u2657", N: "\u2658", P: "\u2659",
    k: "\u265a", q: "\u265b", r: "\u265c", b: "\u265d", n: "\u265e", p: "\u265f",
  };

  const state = {
    lang: "en",
    mode: "live", // "live" | "replay"
    config: null,
    // Live
    liveGame: null,
    autoAiTimer: null,
    selectedSquare: null,
    // Replay
    replayData: null,
    replayFilename: null,
    replayIndex: 0, // 0 = initial, 1..N = move i-1
    replayTimer: null,
    baseIntervalMs: 800,
    speed: 1,
  };

  const el = (id) => document.getElementById(id);
  const t = (key) => (window.I18N[state.lang] && window.I18N[state.lang][key]) || key;

  const CUSTOM_MODEL_VALUE = "__custom__";
  const PRESET_MODELS = [
    "human",
    "gemini-decision-2",
    "gemini-decision-1",
    "gemini-3.8-flash",
    "gemini-4-hydrogen",
    "gemini-4-helium",
    "gemini-4-neon",
  ];

  function applyI18n() {
    document.querySelectorAll("[data-i18n]").forEach((node) => {
      const key = node.getAttribute("data-i18n");
      if (key) node.textContent = t(key);
    });
    document.querySelectorAll("[data-i18n-placeholder]").forEach((node) => {
      const key = node.getAttribute("data-i18n-placeholder");
      if (key) node.setAttribute("placeholder", t(key));
    });
    for (const selId of ["p1-model", "p2-model"]) {
      const sel = el(selId);
      if (!sel) continue;
      for (const opt of sel.options) {
        if (opt.value === "human") opt.textContent = t("human");
        else if (opt.value === CUSTOM_MODEL_VALUE) opt.textContent = t("customModelOption");
      }
    }
    el("lang-en").classList.toggle("active", state.lang === "en");
    el("lang-ja").classList.toggle("active", state.lang === "ja");
    el("btn-play").textContent = state.replayTimer ? t("pause") : t("play");
    el("btn-auto-ai").textContent = state.autoAiTimer ? t("stopAuto") : t("autoPlay");
    if (state.config && state.config.export) {
      el("export-format-badge").textContent =
        `${t("exportFormatActive")}: ${String(state.config.export.format || "gif").toUpperCase()}`;
    }
    if (state.mode === "replay") renderReplayFrame();
    else renderLiveFrame();
  }

  function defaultOthelloBoard() {
    const b = Array.from({ length: 8 }, () => Array(8).fill(0));
    b[3][3] = 2; b[3][4] = 1; b[4][3] = 1; b[4][4] = 2;
    return b;
  }

  function normalizeOthelloBoard(raw) {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      if (Array.isArray(raw.matrix)) raw = raw.matrix;
      else if (Array.isArray(raw.board)) raw = raw.board;
    }
    if (!Array.isArray(raw) || raw.length !== 8) return defaultOthelloBoard();
    return raw.map((row) =>
      row.map((cell) => {
        if (cell === 1 || cell === "B" || cell === "b" || cell === "black") return 1;
        if (cell === 2 || cell === -1 || cell === "W" || cell === "w" || cell === "white") return 2;
        return 0;
      })
    );
  }

  function parseFen(fen) {
    const placement = String(fen || "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1").split(" ")[0];
    const board = [];
    for (const rank of placement.split("/")) {
      const row = [];
      for (const ch of rank) {
        if (ch >= "1" && ch <= "8") {
          for (let i = 0; i < Number(ch); i++) row.push(null);
        } else {
          row.push(ch);
        }
      }
      if (row.length === 8) board.push(row);
    }
    return board.length === 8 ? board : parseFen();
  }

  function extractChessBoard(snap) {
    if (typeof snap === "string" && snap.includes("/")) return parseFen(snap);
    if (snap && typeof snap === "object") {
      if (typeof snap.fen === "string") return parseFen(snap.fen);
      if (Array.isArray(snap.board)) return snap.board;
      if (snap.pieces && typeof snap.pieces === "object") {
        const b = Array.from({ length: 8 }, () => Array(8).fill(null));
        for (const [sq, p] of Object.entries(snap.pieces)) {
          if (sq.length === 2) {
            const c = sq.charCodeAt(0) - 97;
            const r = 8 - Number(sq[1]);
            if (r >= 0 && r < 8 && c >= 0 && c < 8) b[r][c] = String(p);
          }
        }
        return b;
      }
    }
    return parseFen();
  }

  function sqName(r, c, gameType = "chess") {
    const rank = gameType === "othello" ? r + 1 : 8 - r;
    return `${"abcdefgh"[c]}${rank}`;
  }

  function parseDestSquare(moveStr) {
    if (!moveStr || typeof moveStr !== "string") return null;
    const s = moveStr.trim().toLowerCase();
    if (s.length >= 4 && s[2] >= "a" && s[2] <= "h" && s[3] >= "1" && s[3] <= "8") return s.slice(2, 4);
    if (s.length === 2 && s[0] >= "a" && s[0] <= "h" && s[1] >= "1" && s[1] <= "8") return s;
    return null;
  }

  function renderBoard(gameType, snapshot, options = {}) {
    const boardEl = el("board");
    boardEl.innerHTML = "";
    boardEl.className = `board ${gameType}`;

    const lastDest = parseDestSquare(options.lastMove);
    const legalSet = new Set((options.legalMoves || []).map((m) => String(m).toLowerCase()));
    const isInteractive = Boolean(options.interactive);

    let c1 = 0, c2 = 0;
    const matrix = gameType === "chess" ? extractChessBoard(snapshot) : normalizeOthelloBoard(snapshot);

    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const sq = sqName(r, c, gameType);
        const cell = document.createElement("div");
        cell.className = `cell ${(r + c) % 2 === 0 ? "light" : "dark"}`;
        if (lastDest === sq) cell.classList.add("last-move");
        if (state.selectedSquare === sq) cell.classList.add("selected");

        if (gameType === "othello") {
          const val = matrix[r][c];
          if (val === 1) {
            c1++;
            const d = document.createElement("div");
            d.className = "disc black";
            cell.appendChild(d);
          } else if (val === 2) {
            c2++;
            const d = document.createElement("div");
            d.className = "disc white";
            cell.appendChild(d);
          }
          if (isInteractive && legalSet.has(sq)) cell.classList.add("legal");
        } else {
          const piece = matrix[r][c];
          if (piece) {
            const isWhite = piece === piece.toUpperCase();
            if (isWhite) c1++; else c2++;
            const span = document.createElement("span");
            span.className = `chess-piece ${isWhite ? "white" : "black"}`;
            span.textContent = CHESS_UNICODE[piece] || piece;
            cell.appendChild(span);
          }
          if (isInteractive && state.selectedSquare) {
            const candidate = `${state.selectedSquare}${sq}`;
            if (legalSet.has(candidate) || legalSet.has(`${candidate}q`)) {
              cell.classList.add("legal");
            }
          }
        }

        if (isInteractive) {
          cell.addEventListener("click", () => handleSquareClick(gameType, sq, legalSet));
        }
        boardEl.appendChild(cell);
      }
    }

    const countsStr = gameType === "othello"
      ? `${t("black")} ${c1} : ${c2} ${t("white")}`
      : `${t("white")} ${c1} : ${c2} ${t("black")}`;
    el("metric-counts").textContent = countsStr;
  }

  function renderTelemetry(moveObj) {
    if (!moveObj) {
      el("metric-move").textContent = "—";
      el("metric-confidence").textContent = "—";
      el("metric-latency").textContent = "—";
      el("metric-tokens").textContent = "—";
      el("metric-retries").textContent = "—";
      el("probs-container").innerHTML = `<div class="status-line">${t("initialPos")}</div>`;
      return;
    }

    const mv = moveObj.move || moveObj.san || moveObj.uci || "—";
    el("metric-move").textContent = mv;

    const conf = moveObj.confidence;
    el("metric-confidence").textContent =
      typeof conf === "number" ? (conf <= 1 ? `${(conf * 100).toFixed(1)}%` : conf.toFixed(2)) : "—";

    const lat = moveObj.latency_ms;
    el("metric-latency").textContent = typeof lat === "number" ? `${Math.round(lat)} ms` : "—";

    const tok = moveObj.total_tokens ?? moveObj.tokens;
    if (tok && typeof tok === "object") {
      const total = tok.total ?? tok.total_tokens ?? Object.values(tok).reduce((a, b) => a + (typeof b === "number" ? b : 0), 0);
      el("metric-tokens").textContent = String(total);
    } else {
      el("metric-tokens").textContent = tok != null ? String(tok) : "—";
    }

    el("metric-retries").textContent = String(moveObj.retries ?? moveObj.retry_count ?? 0);

    const probs = moveObj.probabilities || {};
    const container = el("probs-container");
    const entries = Object.entries(probs)
      .filter(([, v]) => typeof v === "number")
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8);

    if (!entries.length) {
      container.replaceChildren();
      const emptyEl = document.createElement("div");
      emptyEl.className = "status-line";
      emptyEl.textContent = t("noProbs");
      container.appendChild(emptyEl);
      return;
    }

    container.replaceChildren();
    for (const [k, v] of entries) {
      const pct = Math.max(0, Math.min(1, v)) * 100;
      const chosen = String(k).toLowerCase() === String(mv).toLowerCase();

      const row = document.createElement("div");
      row.className = "prob-row";

      const label = document.createElement("span");
      label.className = chosen ? "prob-label chosen" : "prob-label";
      label.textContent = String(k);

      const track = document.createElement("div");
      track.className = "prob-track";

      const fill = document.createElement("div");
      fill.className = chosen ? "prob-fill chosen" : "prob-fill";
      fill.style.width = `${pct.toFixed(1)}%`;
      track.appendChild(fill);

      const pctEl = document.createElement("span");
      pctEl.className = "prob-pct";
      pctEl.textContent = `${pct.toFixed(1)}%`;

      row.appendChild(label);
      row.appendChild(track);
      row.appendChild(pctEl);
      container.appendChild(row);
    }
  }

  function showOverlay(text) {
    const ov = el("final-overlay");
    if (!text) {
      ov.classList.add("hidden");
      ov.textContent = "";
    } else {
      ov.textContent = text;
      ov.classList.remove("hidden");
    }
  }

  function getSelectedModel(slot) {
    const selVal = String(el(`${slot}-model`).value || "");
    if (selVal === CUSTOM_MODEL_VALUE) {
      return String(el(`${slot}-custom-model`).value || "").trim();
    }
    return selVal;
  }

  function syncDifficultyControls() {
    for (const slot of ["p1", "p2"]) {
      const selVal = String(el(`${slot}-model`).value || "");
      const isHuman = selVal.toLowerCase() === "human";
      const isCustom = selVal === CUSTOM_MODEL_VALUE;
      el(`${slot}-diff`).disabled = isHuman;
      el(`${slot}-custom-model`).classList.toggle("hidden", !isCustom);
    }
  }

  function renderLiveFrame() {
    if (!state.liveGame) {
      const gt = el("live-game").value;
      el("board-title").textContent = gt === "chess" ? t("chess") : t("othello");
      el("board-step").textContent = "0 / 0";
      renderBoard(gt, null, { interactive: false });
      renderTelemetry(null);
      showOverlay("");
      el("p1-badge-val").textContent = "—";
      el("p2-badge-val").textContent = "—";
      el("btn-pass").classList.add("hidden");
      return;
    }

    const g = state.liveGame;
    el("board-title").textContent = g.game_type === "chess" ? t("chess") : t("othello");
    el("board-step").textContent = `${g.moves.length}`;
    const p1Label = String(g.p1.model_id).toLowerCase() === "human" ? t("human") : `${g.p1.model_id} (${g.p1.difficulty})`;
    const p2Label = String(g.p2.model_id).toLowerCase() === "human" ? t("human") : `${g.p2.model_id} (${g.p2.difficulty})`;
    el("p1-badge-val").textContent = p1Label;
    el("p2-badge-val").textContent = p2Label;

    const isHumanTurn = !g.is_game_over && String(g.active_player?.model_id || "").toLowerCase() === "human";
    const isPassOnly =
      isHumanTurn &&
      g.game_type === "othello" &&
      Array.isArray(g.legal_moves) &&
      g.legal_moves.length === 1 &&
      String(g.legal_moves[0]).toUpperCase() === "PASS";
    el("btn-pass").classList.toggle("hidden", !isPassOnly);

    const lastMove = g.moves.length ? g.moves[g.moves.length - 1] : null;
    renderBoard(g.game_type, g.board, {
      lastMove: lastMove ? lastMove.move : null,
      legalMoves: isHumanTurn && !isPassOnly ? g.legal_moves : [],
      interactive: isHumanTurn && !isPassOnly,
    });
    renderTelemetry(lastMove);

    if (g.is_game_over) {
      showOverlay(`${t("finalResult")}: ${g.winner || "Draw"} (${g.win_reason || "game_over"})`);
      stopAutoAi();
    } else {
      showOverlay("");
    }

    el("btn-ai-step").disabled = g.is_game_over || isHumanTurn;
    el("btn-auto-ai").disabled = g.is_game_over || (g.p1.model_id === "human" && g.p2.model_id === "human");
  }

  function renderReplayFrame() {
    if (!state.replayData) {
      el("board-title").textContent = t("modeReplay");
      el("board-step").textContent = "0 / 0";
      el("seek-bar").max = 0;
      el("seek-bar").value = 0;
      el("seek-label").textContent = "0 / 0";
      renderBoard("othello", null, { interactive: false });
      renderTelemetry(null);
      showOverlay("");
      return;
    }

    const r = state.replayData;
    const meta = r.metadata || r;
    const gt = String(meta.game_type || meta.game || r.game_type || "othello").toLowerCase().includes("chess")
      ? "chess" : "othello";
    const moves = r.moves || r.history || [];
    const total = moves.length;
    const idx = Math.max(0, Math.min(total, state.replayIndex));
    state.replayIndex = idx;

    const p1 = meta.p1 || meta.player1 || {};
    const p2 = meta.p2 || meta.player2 || {};
    el("p1-badge-val").textContent = `${p1.model_id || p1.model || "P1"} ${p1.difficulty ? `(${p1.difficulty})` : ""}`;
    el("p2-badge-val").textContent = `${p2.model_id || p2.model || "P2"} ${p2.difficulty ? `(${p2.difficulty})` : ""}`;

    el("board-title").textContent = gt === "chess" ? t("chess") : t("othello");
    el("board-step").textContent = `${idx} / ${total}`;
    el("seek-bar").max = total;
    el("seek-bar").value = idx;
    el("seek-label").textContent = `${idx} / ${total}`;

    const moveObj = idx > 0 ? moves[idx - 1] : null;
    const snap = moveObj
      ? (moveObj.board_after || moveObj.board_snapshot || moveObj.board || moveObj.fen)
      : (r.initial_board || r.initial_fen || null);

    renderBoard(gt, snap, { lastMove: moveObj ? (moveObj.move || moveObj.uci) : null, interactive: false });
    renderTelemetry(moveObj);

    if (idx === total && total > 0) {
      const winner = meta.winner || r.winner || "Draw";
      const reason = meta.win_reason || meta.reason || r.win_reason || "game_over";
      showOverlay(`${t("finalResult")}: ${winner} — ${reason}`);
    } else {
      showOverlay("");
    }
  }

  async function handleSquareClick(gameType, sq, legalSet) {
    if (!state.liveGame || state.liveGame.is_game_over) return;
    let moveStr = null;
    if (gameType === "othello") {
      if (legalSet.has(sq)) moveStr = sq;
    } else {
      if (!state.selectedSquare) {
        state.selectedSquare = sq;
        renderLiveFrame();
        return;
      }
      const candidate = `${state.selectedSquare}${sq}`;
      if (legalSet.has(candidate)) moveStr = candidate;
      else if (legalSet.has(`${candidate}q`)) moveStr = `${candidate}q`;
      else {
        state.selectedSquare = sq;
        renderLiveFrame();
        return;
      }
    }
    if (!moveStr) return;
    state.selectedSquare = null;
    const res = await fetch(`/api/games/${state.liveGame.game_id}/move`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ move: moveStr }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      el("status-line").textContent = err.detail || "Move rejected";
      return;
    }
    state.liveGame = await res.json();
    renderLiveFrame();
  }

  async function startGame() {
    stopAutoAi();
    state.selectedSquare = null;
    const p1Model = getSelectedModel("p1");
    const p2Model = getSelectedModel("p2");
    if (!p1Model || !p2Model) {
      el("status-line").textContent = t("customModelRequired");
      return;
    }
    const body = {
      game_type: el("live-game").value,
      p1_model: p1Model,
      p1_difficulty: String(p1Model).toLowerCase() === "human" ? "human" : el("p1-diff").value,
      p2_model: p2Model,
      p2_difficulty: String(p2Model).toLowerCase() === "human" ? "human" : el("p2-diff").value,
    };
    const res = await fetch("/api/games", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      el("status-line").textContent = err.detail || "Failed to start game";
      return;
    }
    state.liveGame = await res.json();
    el("status-line").textContent = t("ready");
    renderLiveFrame();
  }

  async function submitPassMove() {
    if (!state.liveGame || state.liveGame.is_game_over) return;
    const passMove = (state.liveGame.legal_moves && state.liveGame.legal_moves[0]) || "PASS";
    const res = await fetch(`/api/games/${state.liveGame.game_id}/move`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ move: passMove }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      el("status-line").textContent = err.detail || "Pass rejected";
      return;
    }
    state.liveGame = await res.json();
    renderLiveFrame();
  }

  async function aiStep() {
    if (!state.liveGame || state.liveGame.is_game_over) return;
    const res = await fetch(`/api/games/${state.liveGame.game_id}/ai-step`, { method: "POST" });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      el("status-line").textContent = err.detail || "AI move failed";
      stopAutoAi();
      return;
    }
    state.liveGame = await res.json();
    renderLiveFrame();
  }

  function stopAutoAi() {
    if (state.autoAiTimer) {
      clearInterval(state.autoAiTimer);
      state.autoAiTimer = null;
    }
    el("btn-auto-ai").textContent = t("autoPlay");
  }

  function toggleAutoAi() {
    if (state.autoAiTimer) {
      stopAutoAi();
      return;
    }
    el("btn-auto-ai").textContent = t("stopAuto");
    state.autoAiTimer = setInterval(async () => {
      if (!state.liveGame || state.liveGame.is_game_over) {
        stopAutoAi();
        return;
      }
      if (String(state.liveGame.active_player?.model_id || "").toLowerCase() !== "human") {
        await aiStep();
      }
    }, 650);
  }

  function stopReplay() {
    if (state.replayTimer) {
      clearInterval(state.replayTimer);
      state.replayTimer = null;
    }
    el("btn-play").textContent = t("play");
  }

  function startReplay() {
    stopReplay();
    if (!state.replayData) return;
    const moves = state.replayData.moves || state.replayData.history || [];
    if (state.replayIndex >= moves.length) state.replayIndex = 0;
    const ms = Math.max(80, Math.round(state.baseIntervalMs / state.speed));
    el("btn-play").textContent = t("pause");
    state.replayTimer = setInterval(() => {
      if (state.replayIndex >= moves.length) {
        stopReplay();
        return;
      }
      state.replayIndex++;
      renderReplayFrame();
    }, ms);
  }

  function toggleReplay() {
    if (state.replayTimer) stopReplay();
    else startReplay();
  }

  async function loadConfig() {
    const res = await fetch("/api/config");
    if (!res.ok) return;
    const cfg = await res.json();
    state.config = cfg;
    el("api-key-banner").classList.toggle("hidden", Boolean(cfg.api_key_configured));

    const allModels = (cfg.models && Array.isArray(cfg.models.all) && cfg.models.all.length)
      ? cfg.models.all
      : PRESET_MODELS;
    for (const selId of ["p1-model", "p2-model"]) {
      const sel = el(selId);
      sel.innerHTML = "";
      for (const m of allModels) {
        const opt = document.createElement("option");
        opt.value = m;
        opt.textContent = m === "human" ? t("human") : m;
        sel.appendChild(opt);
      }
      const customOpt = document.createElement("option");
      customOpt.value = CUSTOM_MODEL_VALUE;
      customOpt.textContent = t("customModelOption");
      sel.appendChild(customOpt);
    }
    if (allModels.includes("human")) el("p1-model").value = "human";
    if (allModels.includes("gemini-decision-2")) el("p2-model").value = "gemini-decision-2";
    syncDifficultyControls();

    el("export-format-badge").textContent =
      `${t("exportFormatActive")}: ${String(cfg.export?.format || "gif").toUpperCase()}`;
  }

  async function loadReplaysList() {
    const res = await fetch("/api/replays");
    if (!res.ok) return;
    const data = await res.json();
    const sel = el("replay-select");
    sel.innerHTML = `<option value="">— ${t("savedReplays")} —</option>`;
    for (const r of data.replays || []) {
      const opt = document.createElement("option");
      opt.value = r.filename;
      opt.textContent = `${r.filename} (${r.game_type}, ${r.move_count} moves, ${r.winner || "—"})`;
      sel.appendChild(opt);
    }
  }

  async function selectSavedReplay(filename) {
    stopReplay();
    if (!filename) {
      state.replayData = null;
      state.replayFilename = null;
      el("btn-export-video").disabled = true;
      renderReplayFrame();
      return;
    }
    const res = await fetch(`/api/replays/${encodeURIComponent(filename)}`);
    if (!res.ok) return;
    state.replayData = await res.json();
    state.replayFilename = filename;
    state.replayIndex = 0;
    el("btn-export-video").disabled = false;
    el("status-line").textContent = `${t("matchLoaded")}: ${filename}`;
    renderReplayFrame();
  }

  async function exportCurrentReplay() {
    if (!state.replayFilename) return;
    const btn = el("btn-export-video");
    btn.disabled = true;
    btn.textContent = t("exporting");
    try {
      const res = await fetch(`/api/replays/${encodeURIComponent(state.replayFilename)}/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ format: "auto", fps: 2, hold_final: 4 }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        el("status-line").textContent = err.detail || "Export failed";
        return;
      }
      const out = await res.json();
      const statusEl = el("status-line");
      statusEl.replaceChildren();
      statusEl.appendChild(document.createTextNode(`${t("exportDone")}: `));
      const fmtStrong = document.createElement("strong");
      fmtStrong.textContent = String(out.format || "").toUpperCase();
      statusEl.appendChild(fmtStrong);
      const sizeKb = (Number(out.file_size_bytes || 0) / 1024).toFixed(1);
      statusEl.appendChild(
        document.createTextNode(` (${Number(out.frame_count || 0)} frames, ${sizeKb} KB) — `)
      );
      const safeUrl = String(out.download_url || "");
      if (safeUrl.startsWith("/api/exports/")) {
        const link = document.createElement("a");
        link.href = safeUrl;
        link.target = "_blank";
        link.rel = "noopener";
        link.textContent = t("download");
        statusEl.appendChild(link);
      }
    } finally {
      btn.disabled = false;
      btn.textContent = t("exportVideo");
    }
  }

  function setMode(mode) {
    state.mode = mode;
    stopReplay();
    stopAutoAi();
    const isReplay = mode === "replay";
    el("tab-live").classList.toggle("active", !isReplay);
    el("tab-replay").classList.toggle("active", isReplay);
    el("live-controls").classList.toggle("hidden", isReplay);
    el("replay-controls").classList.toggle("hidden", !isReplay);
    el("replay-transport").classList.toggle("hidden", !isReplay);
    if (isReplay) {
      loadReplaysList();
      renderReplayFrame();
    } else {
      renderLiveFrame();
    }
  }

  function bindEvents() {
    el("tab-live").addEventListener("click", () => setMode("live"));
    el("tab-replay").addEventListener("click", () => setMode("replay"));
    el("lang-en").addEventListener("click", () => { state.lang = "en"; applyI18n(); });
    el("lang-ja").addEventListener("click", () => { state.lang = "ja"; applyI18n(); });

    el("p1-model").addEventListener("change", syncDifficultyControls);
    el("p2-model").addEventListener("change", syncDifficultyControls);
    el("btn-start-game").addEventListener("click", startGame);
    el("btn-pass").addEventListener("click", submitPassMove);
    el("btn-ai-step").addEventListener("click", aiStep);
    el("btn-auto-ai").addEventListener("click", toggleAutoAi);
    el("live-game").addEventListener("change", () => { if (!state.liveGame) renderLiveFrame(); });

    el("btn-refresh-replays").addEventListener("click", loadReplaysList);
    el("replay-select").addEventListener("change", (e) => selectSavedReplay(e.target.value));
    el("btn-upload-trigger").addEventListener("click", () => el("replay-file-input").click());
    el("replay-file-input").addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        state.replayData = JSON.parse(text);
        state.replayFilename = null;
        state.replayIndex = 0;
        el("btn-export-video").disabled = true;
        el("status-line").textContent = `${t("matchLoaded")}: ${file.name}`;
        renderReplayFrame();
      } catch {
        el("status-line").textContent = "Invalid JSON file";
      }
    });
    el("btn-export-video").addEventListener("click", exportCurrentReplay);

    el("btn-restart").addEventListener("click", () => { stopReplay(); state.replayIndex = 0; renderReplayFrame(); });
    el("btn-prev").addEventListener("click", () => { stopReplay(); state.replayIndex = Math.max(0, state.replayIndex - 1); renderReplayFrame(); });
    el("btn-next").addEventListener("click", () => {
      stopReplay();
      const total = (state.replayData?.moves || state.replayData?.history || []).length;
      state.replayIndex = Math.min(total, state.replayIndex + 1);
      renderReplayFrame();
    });
    el("btn-play").addEventListener("click", toggleReplay);
    el("seek-bar").addEventListener("input", (e) => {
      stopReplay();
      state.replayIndex = Number(e.target.value);
      renderReplayFrame();
    });

    document.querySelectorAll(".speed-pill").forEach((pill) => {
      pill.addEventListener("click", () => {
        state.speed = Number(pill.dataset.speed || 1);
        document.querySelectorAll(".speed-pill").forEach((p) => p.classList.toggle("active", p === pill));
        if (state.replayTimer) startReplay();
      });
    });

    el("interval-slider").addEventListener("input", (e) => {
      state.baseIntervalMs = Number(e.target.value);
      el("interval-value").textContent = `${state.baseIntervalMs} ms`;
      if (state.replayTimer) startReplay();
    });
  }

  async function init() {
    bindEvents();
    await loadConfig();
    applyI18n();
  }

  init();
})();
