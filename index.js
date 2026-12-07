import { teamText } from "./agents-team.js";
import { startMiniApp } from "./miniapp-server.js";
import "./envcrypt.js";
import cron from "node-cron";
import readline from "readline";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { agentLoop } from "./agent.js";
import { log } from "./logger.js";
import { getMyPositions, closePosition, getActiveBin, rebalancePositionInPlace, flipPositionInPlace } from "./tools/dlmm.js";
import { getWalletBalances } from "./tools/wallet.js";
import { getTopCandidates, degenScore } from "./tools/screening.js";
import { confirmIndicatorPreset } from "./tools/chart-indicators.js";
import { config, reloadScreeningThresholds, computeDeployAmount } from "./config.js";
import { evolveThresholds, getPerformanceSummary } from "./lessons.js";
import { executeTool, registerCronRestarter } from "./tools/executor.js";
import {
  startPolling,
  stopPolling,
  sendMessage,
  sendMessageWithButtons,
  sendHTML,
  sendAsAgent,
  setMiniAppButton,
  editMessage,
  editMessageWithButtons,
  answerCallbackQuery,
  notifyOutOfRange,
  isEnabled as telegramEnabled,
  createLiveMessage,
  replyText,
  replyPhoto,
} from "./telegram.js";
import { generateBriefing } from "./briefing.js";
import { runScheduledPnlReport, maybeRunMissedPnlReport, runPnlReport, computeDaily, computeMonth, todayKey, REPORT_TZ, REPORT_HOUR } from "./pnl-report.js";
import { getLastBriefingDate, setLastBriefingDate, getTrackedPosition, getTrackedPositions, setPositionInstruction, updatePnlAndCheckExits, confirmPeak, registerExitSignal } from "./state.js";
import { getActiveStrategy } from "./strategy-library.js";
import { recordPositionSnapshot, recallForPool, addPoolNote } from "./pool-memory.js";
import { checkSmartWalletsOnPool } from "./smart-wallets.js";
import { getTokenNarrative, getTokenInfo } from "./tools/token.js";
import { stageSignals } from "./signal-tracker.js";
import { getWeightsSummary } from "./signal-weights.js";
import { bootstrapHiveMind, ensureAgentId, getHiveMindPullMode, isHiveMindEnabled, pullHiveMindLessons, pullHiveMindPresets, registerHiveMindAgent, startHiveMindBackgroundSync } from "./hivemind.js";
import { appendDecision } from "./decision-log.js";

import { REPO_ROOT, repoPath } from "./repo-root.js";

const entrypointPath = process.env.pm_exec_path || process.argv[1];
const indexPath = fileURLToPath(import.meta.url);
const isMain = process.env.pm_id != null
  || (entrypointPath ? path.resolve(entrypointPath) === indexPath : false);

if (isMain) {
  log("startup", "DLMM LP Agent starting...");
  log("startup", `Repo: ${REPO_ROOT} | cwd: ${process.cwd()}${process.env.pm_id ? ` | PM2 id: ${process.env.pm_id}` : ""}`);
  if (path.resolve(process.cwd()) !== path.resolve(REPO_ROOT)) {
    log("startup_warn", `process.cwd() differs from repo root — use "npm run pm2:start" (not "pm2 start index.js" from another directory)`);
  }
  log("startup", `Mode: ${process.env.DRY_RUN === "true" ? "DRY RUN" : "LIVE"}`);
  import("./paper.js").catch((e) => console.log("[paper]", e.message));
  log("startup", `Model: ${process.env.LLM_MODEL || "hermes-3-405b"}`);
  ensureAgentId();
  bootstrapHiveMind().catch((error) => log("hivemind_warn", `Bootstrap failed: ${error.message}`));
  startHiveMindBackgroundSync();
}

const TP_PCT = config.management.takeProfitPct;
const DEPLOY = config.management.deployAmountSol;

// ═══════════════════════════════════════════
//  CYCLE TIMERS
// ═══════════════════════════════════════════
const timers = {
  managementLastRun: null,
  screeningLastRun: null,
};

function nextRunIn(lastRun, intervalMin) {
  if (!lastRun) return intervalMin * 60;
  const elapsed = (Date.now() - lastRun) / 1000;
  return Math.max(0, intervalMin * 60 - elapsed);
}

function formatCountdown(seconds) {
  if (seconds <= 0) return "now";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function buildPrompt() {
  const mgmt = formatCountdown(nextRunIn(timers.managementLastRun, config.schedule.managementIntervalMin));
  const scrn = formatCountdown(nextRunIn(timers.screeningLastRun, config.schedule.screeningIntervalMin));
  return `[manage: ${mgmt} | screen: ${scrn}]\n> `;
}

// ═══════════════════════════════════════════
//  CRON DEFINITIONS
// ═══════════════════════════════════════════
let _cronTasks = [];
let _managementBusy = false; // prevents overlapping management cycles
let _screeningBusy = false;  // prevents overlapping screening cycles
let _screeningLastTriggered = 0; // epoch ms — prevents management from spamming screening
// Exit/peak confirmation is now done by consecutive-tick counting in state.js
// (registerExitSignal / confirmPeak), driven by the 3s RPC poller — no setTimeout rechecks.

/** Strip <think>...</think> reasoning blocks that some models leak into output */
function stripThink(text) {
  if (!text) return text;
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

function sanitizeUntrustedPromptText(text, maxLen = 500) {
  if (!text) return null;
  const cleaned = String(text)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[<>`]/g, "")
    .trim()
    .slice(0, maxLen);
  return cleaned ? JSON.stringify(cleaned) : null;
}

async function runBriefing() {
  log("cron", "Starting morning briefing");
  try {
    const briefing = await generateBriefing();
    if (telegramEnabled()) {
      await sendAsAgent("LAPORAN", briefing, { html: true });
    }
    setLastBriefingDate();
  } catch (error) {
    log("cron_error", `Morning briefing failed: ${error.message}`);
  }
}

/**
 * If the agent restarted after the 1:00 AM UTC cron window,
 * fire the briefing immediately on startup so it's never skipped.
 */
async function maybeRunMissedBriefing() {
  const todayUtc = new Date().toISOString().slice(0, 10);
  const lastSent = getLastBriefingDate();

  if (lastSent === todayUtc) return; // already sent today

  // Only fire if it's past the scheduled time (1:00 AM UTC)
  const nowUtc = new Date();
  const briefingHourUtc = 1;
  if (nowUtc.getUTCHours() < briefingHourUtc) return; // too early, cron will handle it

  log("cron", `Missed briefing detected (last sent: ${lastSent || "never"}) — sending now`);
  await runBriefing();
}

function stopCronJobs() {
  for (const task of _cronTasks) task.stop();
  if (_cronTasks._pnlPollInterval) clearInterval(_cronTasks._pnlPollInterval);
  if (_cronTasks._opportunityPollInterval) clearInterval(_cronTasks._opportunityPollInterval);
  _cronTasks = [];
}

const _rebalFail = new Map();
const _reshapeRef = new Map();
const _rbFc = new Map();
const _rbPending = new Set();
function getRebalanceRule(position, tracked, mc) {
  if (!mc.rebalanceBidAskEnabled || !tracked) return null;
  { const _maxRb = Number(mc.maxReshapeCount ?? 0); if (_maxRb > 0 && (tracked.rebalance_count || 0) >= _maxRb && !_rbPending.has(position.position)) return null; }
  
  if (Date.now() - (_rebalFail.get(position.position) || 0) < 5000) return null;
  const lower = position.lower_bin, active = position.active_bin;
  const start = _reshapeRef.get(position.position) ?? tracked.active_bin_at_deploy ?? tracked.bin_range?.active ?? position.upper_bin;
  if (lower == null || active == null || start == null || start <= lower) return null;
  const usedPct = ((start - active) / (start - lower)) * 100;
  const need = Number(mc.rebalanceBidAskPct ?? 50);
  const __rsb = Number(mc.reshapeAfterBins || 0);
  if (!_rbPending.has(position.position) && (__rsb > 0 ? (start - active) < __rsb : usedPct < need)) return null;
  return {
    action: "REBALANCE",
    rule: "rebalance",
    usedPct,
    reason: `harga turun ${Math.min(100, usedPct).toFixed(0)}% dari range (${start - active} dari ${start - lower} bin) → reshape ke bid_ask`,
  };
}

async function rebalanceToBidAsk(p, act) {
  const res = await rebalancePositionInPlace({ position_address: p.position, strategy: "bid_ask", reason: act.reason }).catch((e) => ({ success: false, error: e.message }));
  if (res?.dry_run) return { ok: true, msg: "DRY RUN — rebalance tidak dikirim" };
  if (res?.success === false || res?.error) {
    _rebalFail.set(p.position, Date.now());
    _rbFc.set(p.position, (_rbFc.get(p.position) || 0) + 1);
    if (/3007|data posisi tidak ditemukan|tidak ada token/i.test(String(res?.error || ""))) { _rbPending.delete(p.position); _reshapeRef.set(p.position, p.active_bin); } else _rbPending.add(p.position);
    return { ok: false, msg: /SOL belum terpasang/.test(String(res?.error || "")) ? `${res.error} (dicoba lagi otomatis tiap 5 detik)` : `${res?.error || "unknown"} (posisi tetap seperti semula, dicoba lagi otomatis)` };
  }
  _reshapeRef.set(p.position, p.active_bin); _rbFc.set(p.position, 0); _rbPending.delete(p.position);
  return { ok: true, msg: `langsung jadi bid_ask · range ${res.old_range?.join("..")} → ${res.new_lower ?? "?"}..${res.new_upper ?? "?"}` };
}

const _bafFile = path.join(path.dirname(indexPath), "baflip-log.json");
try { for (const _k of Object.keys(JSON.parse(fs.readFileSync(new URL("./sol-pending.json", import.meta.url), "utf8")))) _rbPending.add(_k); } catch { /* belum ada */ }
function _bafRead() { try { return JSON.parse(fs.readFileSync(_bafFile, "utf8")); } catch { return []; } }
function _bafCount(pos, hours) { const t = Date.now() - hours * 3600e3; return _bafRead().filter((x) => x.pos === pos && x.ts >= t).length; }
function _bafMark(pos) { try { const a = _bafRead().filter((x) => x.ts >= Date.now() - 24 * 3600e3); a.push({ pos, ts: Date.now() }); fs.writeFileSync(_bafFile, JSON.stringify(a)); } catch { /* abaikan */ } }

function getBidAskFlipRule(p, mc) {
  if (config.strategy.strategy !== "flip") return null;
  const tr = getTrackedPosition(p.position);
  if (tr && String(tr.strategy) !== "bid_ask") return null;
  if (p.lower_bin == null || p.active_bin == null) return null;
  const out = p.lower_bin - p.active_bin;
  if (out < Number(mc.bidAskFlipMinBinsOut ?? 3)) return null;
  if (_bafCount(p.position, 6) >= Number(mc.bidAskFlipMaxPer6h ?? 3)) return null;
  return { action: "BAFLIP", rule: "baflip", reason: `Harga sudah ${out} bin di bawah range dan likuiditas berubah menjadi token, jadi dilakukan flip (token dipasang ulang dengan bid_ask)` };
}

/**
 * Execute the actions decided by the deterministic rules. CLOSE/CLAIM run directly
 * via executeTool (no LLM) — preserving all post-effects (notify, auto-swap,
 * recordPerformance, decision-log, HiveMind). Only INSTRUCTION positions, whose
 * free-text condition JS can't parse, are handed to the MANAGER LLM. Returns a
 * one-line-per-position result string.
 */
async function executeManagementActions(actionPositions, actionMap, { liveMessage = null, cur = "$" } = {}) {
  const lines = [];
  const instructionPositions = [];

  const mechanical = actionPositions.filter(p => actionMap.get(p.position).action !== "INSTRUCTION");
  if (mechanical.length) {
    log("cron", `Management: executing ${mechanical.length} mechanical action(s) — no LLM`);
  }

  for (const p of actionPositions) {
    const act = actionMap.get(p.position);
    if (act.action === "INSTRUCTION") { instructionPositions.push(p); continue; }

    if (act.action === "CLOSE") {
      const reason = act.reason || (act.rule ? `Rule ${act.rule}` : "rule close");
      await liveMessage?.toolStart("close_position");
      const res = await executeTool("close_position", { position_address: p.position, reason }).catch(e => ({ error: e.message }));
      const ok = res?.success !== false && !res?.error && !res?.blocked;
      await liveMessage?.toolFinish("close_position", res, ok);
      lines.push(`${p.pair}: ${ok ? `closed (${reason})` : `close FAILED — ${res?.error || res?.reason || "unknown"}`}`);
    } else if (act.action === "REBALANCE") {
      await liveMessage?.toolStart("rebalance_bid_ask");
      const rb = await rebalanceToBidAsk(p, act);
      await liveMessage?.toolFinish("rebalance_bid_ask", rb, rb.ok);
      lines.push(`${p.pair}: ${rb.ok ? "🔁 reshape" : "reshape GAGAL"} — ${rb.msg}`);
    } else if (act.action === "BAFLIP") {
      await liveMessage?.toolStart("flip_position");
      const fl = await flipPositionInPlace({ position_address: p.position, reason: act.reason }).catch((e) => ({ success: false, error: e.message }));
      const flOk = fl?.success !== false && !fl?.error;
      if (flOk && !fl?.dry_run) _bafMark(p.position);
      await liveMessage?.toolFinish("flip_position", fl, flOk);
      lines.push(`${p.pair}: ${fl?.dry_run ? "DRY RUN — flip tidak dijalankan" : flOk ? `🔄 flip berhasil: ${fl.mode} · range baru ${fl.new_lower ?? "?"}..${fl.new_upper ?? "?"}` : `flip gagal — ${fl?.error || "tidak diketahui"}`}`);
    } else if (act.action === "CLAIM") {
      await liveMessage?.toolStart("claim_fees");
      const res = await executeTool("claim_fees", { position_address: p.position }).catch(e => ({ error: e.message }));
      const ok = res?.success !== false && !res?.error && !res?.blocked;
      await liveMessage?.toolFinish("claim_fees", res, ok);
      lines.push(`${p.pair}: ${ok ? "fees claimed" : `claim FAILED — ${res?.error || res?.reason || "unknown"}`}`);
    }
  }

  // INSTRUCTION positions need the LLM to evaluate the free-text condition.
  if (instructionPositions.length > 0) {
    log("cron", `Management: ${instructionPositions.length} instruction position(s) — invoking LLM [model: ${config.llm.managementModel}]`);
    const actionBlocks = instructionPositions.map((p) => [
      `POSITION: ${p.pair} (${p.position})`,
      `  pool: ${p.pool}`,
      `  pnl_pct: ${p.pnl_pct}% | unclaimed_fees: ${cur}${p.unclaimed_fees_usd} | value: ${cur}${p.total_value_usd} | fee_per_tvl_24h: ${p.fee_per_tvl_24h ?? "?"}%`,
      `  bins: lower=${p.lower_bin} upper=${p.upper_bin} active=${p.active_bin} | oor_minutes: ${p.minutes_out_of_range ?? 0}`,
      `  instruction: "${p.instruction}"`,
    ].join("\n")).join("\n\n");

    const { content } = await agentLoop(`
INSTRUCTION EVALUATION — ${instructionPositions.length} position(s)

${actionBlocks}

For each position, evaluate the instruction condition against the live data:
- If the condition is MET → call close_position (it claims fees internally; do NOT call claim_fees first).
- If NOT met → HOLD, do nothing.

After evaluating, write a brief one-line result per position.
    `, config.llm.maxSteps, [], "MANAGER", config.llm.managementModel, 2048, {
      onToolStart: async ({ name }) => { await liveMessage?.toolStart(name); },
      onToolFinish: async ({ name, result, success }) => { await liveMessage?.toolFinish(name, result, success); },
    });
    if (content) lines.push(content);
  }

  return lines.join("\n");
}

export async function runManagementCycle({ silent = false } = {}) {
  if (_managementBusy) return null;
  _managementBusy = true;
  timers.managementLastRun = Date.now();
  log("cron", "Starting management cycle");
  let mgmtReport = null;
  let positions = [];
  let liveMessage = null;
  const screeningCooldownMs = Math.max(1, Number(config.schedule.screeningIntervalMin) || 15) * 60 * 1000 - 30000;

  try {
    if (!silent && telegramEnabled()) {
      liveMessage = await createLiveMessage("🔄 Management Cycle", "Evaluating positions...");
    }
    const livePositions = await getMyPositions({ force: true }).catch(() => null);
    positions = livePositions?.positions || [];

    if (positions.length === 0) {
      log("cron", "No open positions — triggering screening cycle");
      mgmtReport = "No open positions. Triggering screening cycle.";
      if (Date.now() - _screeningLastTriggered > screeningCooldownMs) runScreeningCycle().catch((e) => log("cron_error", `Triggered screening failed: ${e.message}`));
      return mgmtReport;
    }

    // Snapshot + load pool memory
    const positionData = positions.map((p) => {
      recordPositionSnapshot(p.pool, p);
      return { ...p, recall: recallForPool(p.pool) };
    });

    // JS exit checks. Management is the slow cron backstop: raise peak immediately
    // (confirmTicks=1) and act on detected exits directly. Real-time 2-tick
    // confirmation lives in the fast 3s poller below.
    const exitMap = new Map();
    for (const p of positionData) {
      confirmPeak(p.position, p.pnl_pct, 1);
      const exit = updatePnlAndCheckExits(p.position, p, config.management);
      if (exit) {
        exitMap.set(p.position, exit.reason);
        log("state", `Exit alert for ${p.pair}: ${exit.reason}`);
      }
    }

    // ── Pantau smart LP yang jadi alasan deploy (log saja, tidak menutup posisi) ──
    try {
      const _fs = await import("fs");
      const _url = await import("url");
      const _wf = _url.fileURLToPath(new URL("./smartlp-watch.json", import.meta.url));
      let _w = {};
      try { _w = JSON.parse(_fs.readFileSync(_wf, "utf8")); } catch {}
      const _open = new Set(positionData.map((x) => x.position));
      for (const k of Object.keys(_w)) if (!_open.has(k)) delete _w[k];
      for (const p of positionData) {
        const sw = await checkSmartWalletsOnPool({ pool_address: p.pool }).catch(() => null);
        if (!sw) continue;
        const nowMap = Object.fromEntries((sw.in_pool || []).map((x) => [x.address, x.name || String(x.address).slice(0, 4)]));
        const rec = _w[p.position];
        if (!rec) {
          _w[p.position] = { pool: p.pool, pair: p.pair, wallets: nowMap };
          log("smartlp", `${p.pair}: pantau smart LP [${Object.values(nowMap).join(", ") || "tidak ada"}]`);
          continue;
        }
        const stay = Object.entries(rec.wallets).filter(([a]) => nowMap[a]).map(([, n]) => n);
        const out = Object.entries(rec.wallets).filter(([a]) => !nowMap[a]).map(([, n]) => n);
        rec.notified ||= [];
        const _newOut = Object.entries(rec.wallets).filter(([a, n]) => !nowMap[a] && !rec.notified.includes(a));
        if (_newOut.length > 0) {
          for (const [a] of _newOut) rec.notified.push(a);
          try {
            const _pnl = Number(p.pnl_pct);
            const _aksi = stay.length > 0 ? "masih ada smart LP yang stay, posisi dipertahankan" : (_pnl > 0 && Number(p.pnl_usd) >= Number(config.management.smartLpMinProfitSol ?? 0.01) ? "semua smart LP keluar dan profit >= minimum, posisi ditutup" : "semua smart LP keluar tapi profit belum capai minimum, posisi dibiarkan");
            appendDecision({
              type: "smart_lp",
              actor: "MANAGER",
              pool: p.pool,
              pool_name: p.pair,
              position: p.position,
              summary: `Smart LP keluar dari ${p.pair}`,
              reason: `Smart LP keluar: ${_newOut.map(([, n]) => n).join(", ")}. Masih stay: ${stay.join(", ") || "tidak ada"}. PnL ${Number.isFinite(_pnl) ? _pnl.toFixed(2) + "%" : "?"} -> ${_aksi}`,
            });
          } catch (e) { log("smartlp_error", "kartu: " + e.message); }
        }
        if (stay.length === 0 && out.length > 0 && Number(p.pnl_pct) > 0 && Number(p.pnl_usd) >= Number(config.management.smartLpMinProfitSol ?? 0.01) && !exitMap.has(p.position)) {
          exitMap.set(p.position, `smart LP out (${out.join(", ")}), PnL ${Number.isFinite(Number(p.pnl_pct)) ? Number(p.pnl_pct).toFixed(2) + "%" : "?"}`);
          log("smartlp", `${p.pair}: smart LP out [${out.join(", ")}] -> close (PnL ${Number.isFinite(Number(p.pnl_pct)) ? Number(p.pnl_pct).toFixed(2) + "%" : "?"})`);
        }
        if (stay.length + out.length > 0) {
          log("smartlp", `${p.pair}: masih stay [${stay.join(", ") || "-"}] | sudah out [${out.join(", ") || "-"}]`);
        }
      }
      _fs.writeFileSync(_wf, JSON.stringify(_w, null, 2));
    } catch (e) { log("smartlp_error", e.message); }

    // ── PVP watch: cek rival simbol sama untuk posisi terbuka ──
    try {
      const _PVP_CLOSE = true; // true = close posisi kalau ada rival PVP
      const _pvpSeen = (globalThis.__pvpSeen = globalThis.__pvpSeen || new Map());
      const { checkPvpRival } = await import("./tools/screening.js");
      for (const p of positionData || []) {
        const _sym = String(p.pair || "").split("-")[0];
        const _mint = p.base_mint || p.base?.mint || p.token_x_mint || p.mint || null;
        if (!_sym) continue;
        if (!_mint) {
          if (!_pvpSeen.has("nomint")) { _pvpSeen.set("nomint", 1); log("pvp", `skip: mint tidak ditemukan, keys=${Object.keys(p).join(",")}`); }
          continue;
        }
        const r = await checkPvpRival(_sym, _mint).catch(() => null);
        if (!r) { _pvpSeen.delete(p.position); continue; }
        if (!_pvpSeen.has(p.position)) {
          _pvpSeen.set(p.position, r.mint);
          log("pvp", `${p.pair}: rival PVP ${r.name} (${r.mint.slice(0, 8)}) TVL ${r.tvl}, holders ${r.holders}, fees ${r.fees} SOL${_PVP_CLOSE ? " -> close" : " (log saja)"}`);
        }
        if (_PVP_CLOSE && !exitMap.has(p.position)) exitMap.set(p.position, `PVP rival ${r.name} (${r.mint.slice(0, 8)})`);
      }
    } catch (e) { log("pvp_error", e.message); }

    // ── Stagnant close: N siklus tanpa gerak + profit -> close ──
    try {
      const _scM = config.management || {};
      if (_scM.stagnantCloseEnabled !== false) {
        const _scNeed = Number(_scM.stagnantCycles ?? 3);
        const _scBand = Number(_scM.stagnantMovePct ?? 0.1);
        const _scMap = (globalThis.__stagnantMap = globalThis.__stagnantMap || new Map());
        const _scLive = new Set();
        for (const p of positionData) {
          _scLive.add(p.position);
          const cur = Number(p.pnl_pct);
          if (!Number.isFinite(cur)) continue;
          const s = _scMap.get(p.position);
          if (!s) { _scMap.set(p.position, { anchor: cur, n: 0 }); continue; }
          if (Math.abs(cur - s.anchor) < _scBand) s.n += 1; else { s.anchor = cur; s.n = 0; }
          if (s.n >= _scNeed && cur > 0 && !exitMap.has(p.position)) {
            exitMap.set(p.position, `stagnant ${s.n} siklus, PnL ${cur.toFixed(2)}%`);
            log("stagnant", `${p.pair}: ${s.n} siklus tanpa gerak (<${_scBand}%) & profit -> close (PnL ${cur.toFixed(2)}%)`);
          }
        }
        for (const k of [..._scMap.keys()]) if (!_scLive.has(k)) _scMap.delete(k);
      }
    } catch (e) { log("stagnant_error", e.message); }

    // ── Exit indikator (opsional): tutup posisi saat exitPreset terkonfirmasi ──
    const indicatorExitMap = new Map();
    if (config.indicators.enabled && config.indicators.exitEnabled && config.indicators.exitPreset) {
      await Promise.all(positionData.map(async (p) => {
        try {
          if ((p.age_minutes ?? 999) < 5) return; // jangan keluar di candle yang sama dengan entry
          const conf = await confirmIndicatorPreset({ mint: p.base_mint, pool: p.pool, side: "exit" });
          // Exit indikator dengan syarat profit: sinyal terpasang saat terkonfirmasi, posisi baru ditutup saat PnL > batas.
          const _armed = (globalThis.__indArmed ||= new Set());
          if (conf?.enabled && !conf.skipped && conf.confirmed) _armed.add(p.position);
          const _needProfit = config.indicators.exitOnlyIfProfit === true;
          if (_armed.has(p.position) && (!_needProfit || Number(p.pnl_pct) > Number(config.indicators.exitMinProfitPct ?? 0))) {
            indicatorExitMap.set(p.position, conf?.confirmed ? conf.reason : "sinyal exit sebelumnya, kini profit");
            _armed.delete(p.position);
          }
        } catch (e) {
          log("cron_warn", `Indicator exit check failed for ${p.pair}: ${e.message}`);
        }
      }));
    }

    // ── Deterministic rule checks (no LLM) ──────────────────────────
    // action: CLOSE | CLAIM | STAY | INSTRUCTION (needs LLM)
    const actionMap = new Map();
    for (const p of positionData) {
      // Hard exit — highest priority
      if (exitMap.has(p.position)) {
        actionMap.set(p.position, { action: "CLOSE", rule: "exit", reason: exitMap.get(p.position) });
        continue;
      }
      if (indicatorExitMap.has(p.position)) {
        actionMap.set(p.position, { action: "CLOSE", rule: "indicator", reason: `indicator exit: ${indicatorExitMap.get(p.position)}` });
        continue;
      }
      // Instruction-set — pass to LLM, can't parse in JS
      if (p.instruction) {
        actionMap.set(p.position, { action: "INSTRUCTION" });
        continue;
      }

      const closeRule = getDeterministicCloseRule(p, config.management);
      if (closeRule) {
        if (closeRule.rule === 2) continue; // TP: tunggu 4 tick dari poller
      actionMap.set(p.position, closeRule);
        continue;
      }
      const bafRule = getBidAskFlipRule(p, config.management);
      if (bafRule) {
        actionMap.set(p.position, bafRule);
        continue;
      }
      const rebalRule = getRebalanceRule(p, getTrackedPosition(p.position), config.management);
      if (rebalRule) {
        actionMap.set(p.position, rebalRule);
        continue;
      }
      // Claim rule
      {
      globalThis.__profitStreak ??= new Map();
      const _ps = (p.pnl_pct ?? 0) > 0 ? (globalThis.__profitStreak.get(p.position) ?? 0) + 1 : 0;
      globalThis.__profitStreak.set(p.position, _ps);
      const _need = Number(config.management.claimProfitCycles ?? 2);
      const _feeSol = Number(p.unclaimed_fees_usd ?? 0);
      const _pnlDirect = Number(p.pnl_sol ?? p.pnl_usd);
      const _pnlSol = Number.isFinite(_pnlDirect) ? _pnlDirect : (Number(p.total_value_usd) * Number(p.pnl_pct)) / (100 + Number(p.pnl_pct));
      const _ratio = Number(config.management.claimFeePnlRatio ?? 1);
      if (config.management.autoClaimEnabled !== false && _feeSol >= config.management.minClaimAmount && Number(p.pnl_pct) > 0 && _pnlSol > 0 && _feeSol >= _ratio * _pnlSol) {
        log("cron", `${p.pair}: klaim fee, fee ◎${_feeSol.toFixed(4)} >= PnL ◎${_pnlSol.toFixed(4)} (rasio ${_ratio})`);
        globalThis.__profitStreak.set(p.position, 0);
        actionMap.set(p.position, { action: "CLAIM" });
        continue;
      }
    }
      actionMap.set(p.position, { action: "STAY" });
    }

    // ── Build JS report ──────────────────────────────────────────────
    const totalValue = positionData.reduce((s, p) => s + (p.total_value_usd ?? 0), 0);
    const totalUnclaimed = positionData.reduce((s, p) => s + (p.unclaimed_fees_usd ?? 0), 0);

    const reportLines = positionData.map((p) => {
      const act = actionMap.get(p.position);
      const inRange = p.in_range ? "🟢 IN" : `🔴 OOR ${p.minutes_out_of_range ?? 0}m`;
      const val = config.management.solMode ? `◎${p.total_value_usd ?? "?"}` : `$${p.total_value_usd ?? "?"}`;
      const unclaimed = config.management.solMode ? `◎${p.unclaimed_fees_usd ?? "?"}` : `$${p.unclaimed_fees_usd ?? "?"}`;
      const statusLabel = act.action === "INSTRUCTION" ? "HOLD (instruction)" : act.action;
      let line = `**${p.pair}** | Age: ${p.age_minutes ?? "?"}m | Val: ${val} | Unclaimed: ${unclaimed} | PnL: ${p.pnl_pct ?? "?"}% | Yield: ${p.fee_per_tvl_24h ?? "?"}% | ${inRange} | ${statusLabel}`;
      if (p.instruction) line += `\nNote: "${p.instruction}"`;
      if (act.action === "CLOSE" && act.rule === "exit") line += `\n⚡ Trailing TP: ${act.reason}`;
      if (act.action === "CLOSE" && act.rule && act.rule !== "exit") line += `\nRule ${act.rule}: ${act.reason}`;
      if (act.action === "CLAIM") line += `\n→ Claiming fees`;
      return line;
    });

    const needsAction = [...actionMap.values()].filter(a => a.action !== "STAY");
    const actionSummary = needsAction.length > 0
      ? needsAction.map(a => a.action === "INSTRUCTION" ? "EVAL instruction" : `${a.action}${a.reason ? ` (${a.reason})` : ""}`).join(", ")
      : "no action";

    const cur = config.management.solMode ? "◎" : "$";
    mgmtReport = reportLines.join("\n\n") +
      `\n\nSummary: 💼 ${positions.length} positions | ${cur}${totalValue.toFixed(4)} | fees: ${cur}${totalUnclaimed.toFixed(4)} | ${actionSummary}`;

    // ── Call LLM only if action needed ──────────────────────────────
    const actionPositions = positionData.filter(p => {
      const a = actionMap.get(p.position);
      return a.action !== "STAY";
    });

    if (actionPositions.length > 0) {
      const execReport = await executeManagementActions(actionPositions, actionMap, { liveMessage, cur });
      if (execReport) mgmtReport += `\n\n${execReport}`;
    } else {
      log("cron", "Management: all positions STAY — skipping");
      await liveMessage?.note("No tool actions needed.");
    }

    // Trigger screening after management
    const afterPositions = await getMyPositions({ force: true }).catch(() => null);
    const afterCount = afterPositions?.positions?.length ?? 0;
    if (afterCount < config.risk.maxPositions && Date.now() - _screeningLastTriggered > screeningCooldownMs) {
      log("cron", `Post-management: ${afterCount}/${config.risk.maxPositions} positions — triggering screening`);
      runScreeningCycle().catch((e) => log("cron_error", `Triggered screening failed: ${e.message}`));
    }
  } catch (error) {
    log("cron_error", `Management cycle failed: ${error.message}`);
    mgmtReport = `Management cycle failed: ${error.message}`;
  } finally {
    _managementBusy = false;
    if (!silent && telegramEnabled()) {
      if (mgmtReport) {
        if (liveMessage) await liveMessage.finalize(stripThink(mgmtReport)).catch(() => {});
        else sendAsAgent("POSISI", `Laporan siklus manajemen\n\n${stripThink(mgmtReport)}`).catch(() => { });
      }
      for (const p of positions) {
        if (!p.in_range && p.minutes_out_of_range >= config.management.outOfRangeWaitMinutes) {
          notifyOutOfRange({ pair: p.pair, minutesOOR: p.minutes_out_of_range }).catch(() => { });
        }
      }
    }
  }
  return mgmtReport;
}

export async function runScreeningCycle({ silent = false } = {}) {
  if (_screeningBusy) {
    log("cron", "Screening skipped — previous cycle still running");
    return null;
  }
  _screeningBusy = true; // set immediately — prevents TOCTOU race with concurrent callers
  _screeningLastTriggered = Date.now();

  // Hard guards — don't even run the agent if preconditions aren't met
  let prePositions, preBalance;
  let liveMessage = null;
  let screenReport = null;
  try {
    [prePositions, preBalance] = await Promise.all([getMyPositions({ force: true }), getWalletBalances()]);
    if (prePositions.total_positions >= config.risk.maxPositions) {
      log("cron", `Screening skipped — max positions reached (${prePositions.total_positions}/${config.risk.maxPositions})`);
      screenReport = `Screening skipped — max positions reached (${prePositions.total_positions}/${config.risk.maxPositions}).`;
      appendDecision({
        type: "skip",
        actor: "SCREENER",
        summary: "Screening skipped",
        reason: `Batas posisi tercapai (${prePositions.total_positions}/${config.risk.maxPositions})`,
      });
      _screeningBusy = false;
      return screenReport;
    }
    const minRequired = config.management.deployAmountSol + config.management.gasReserve;
    const isDryRun = process.env.DRY_RUN === "true";
    if (!isDryRun && preBalance.sol < minRequired) {
      log("cron", `Screening skipped — insufficient SOL (${preBalance.sol.toFixed(3)} < ${minRequired} needed for deploy + gas)`);
      screenReport = `Screening skipped — insufficient SOL (${preBalance.sol.toFixed(3)} < ${minRequired} needed for deploy + gas).`;
      appendDecision({
        type: "skip",
        actor: "SCREENER",
        summary: "Screening skipped",
        reason: `Insufficient SOL (${preBalance.sol.toFixed(3)} < ${minRequired})`,
      });
      _screeningBusy = false;
      return screenReport;
    }
  } catch (e) {
    log("cron_error", `Screening pre-check failed: ${e.message}`);
    screenReport = `Screening pre-check failed: ${e.message}`;
    _screeningBusy = false;
    return screenReport;
  }
  if (!silent && telegramEnabled()) {
    liveMessage = await createLiveMessage("🔍 Screening Cycle", "Scanning candidates...");
  }
  timers.screeningLastRun = Date.now();
  log("cron", `Starting screening cycle [model: ${config.llm.screeningModel}]`);
  try {
    // Reuse pre-fetched balance — no extra RPC call needed
    const currentBalance = preBalance;
    const deployAmount = computeDeployAmount(currentBalance.sol);
    log("cron", `Computed deploy amount: ${deployAmount} SOL (wallet: ${currentBalance.sol} SOL)`);

    // Load active strategy
    const activeStrategy = getActiveStrategy();
    const deployStrategy = config.strategy.strategy === "hybrid" ? "spot" : config.strategy.strategy === "flip" ? "bid_ask" : config.strategy.strategy;
    const strategyBlock = `DEPLOY STRATEGY: ${deployStrategy} (from config) | bins_above: 0 (FIXED — never change) | deposit: SOL only (amount_y, amount_x=0)`
      + (config.strategy.strategy === "flip" ? "\nMODE: Bid-Ask Flip. Sebut strategi ini sebagai \"Bid-Ask Flip\" di alasan deploy (jangan hanya \"bid_ask\"). Cara kerjanya: posisi dibuka SOL saja dengan bid_ask; kalau harga turun melewati range dan likuiditas berubah jadi token, token ditarik lalu dipasang ulang dengan bid_ask token saja di posisi yang sama, tanpa menutup posisi." : "")
      + (activeStrategy ? `\nSTRATEGY CONTEXT: ${activeStrategy.name} — entry: ${activeStrategy.entry?.condition || "n/a"} | exit: ${activeStrategy.exit?.notes || "n/a"} | best for: ${activeStrategy.best_for}` : "");

    // Fetch top candidates, then recon each sequentially with a small delay to avoid 429s
    const topCandidates = await getTopCandidates({ limit: 10 }).catch(() => null);
    const candidates = (topCandidates?.candidates || topCandidates?.pools || []).slice(0, 10);
    const earlyFilteredExamples = topCandidates?.filtered_examples || [];

    const allCandidates = [];
    for (const pool of candidates) {
      const mint = pool.base?.mint;
      const [smartWallets, narrative, tokenInfo] = await Promise.allSettled([
        checkSmartWalletsOnPool({ pool_address: pool.pool }),
        mint ? getTokenNarrative({ mint }) : Promise.resolve(null),
        mint ? getTokenInfo({ query: mint }) : Promise.resolve(null),
      ]);
      allCandidates.push({
        pool,
        sw: smartWallets.status === "fulfilled" ? smartWallets.value : null,
        n: narrative.status === "fulfilled" ? narrative.value : null,
        ti: tokenInfo.status === "fulfilled" ? tokenInfo.value?.results?.[0] : null,
        mem: recallForPool(pool.pool),
      });
      await new Promise(r => setTimeout(r, 150)); // avoid 429s
    }

    // Hard filters after token recon — block launchpads and excessive Jupiter bot holders
    const filteredOut = [];
    let passing = allCandidates.filter(({ pool, ti, sw }) => {
      try { globalThis.__smartAddr = globalThis.__smartAddr || {}; for (const _w of (sw?.in_pool || [])) { if (_w && _w.name && _w.address) globalThis.__smartAddr[String(_w.name).toLowerCase()] = _w.address; } } catch {}
    if (config.screening.requireSmartLp !== false && !((sw?.in_pool?.length ?? 0) > 0)) {
        log("screening", `Skipping ${pool.name} - tidak ada smart LP di pool`);
        filteredOut.push({ name: pool.name, reason: "tidak ada smart LP di pool" });
        return false;
      }
      const launchpad = ti?.launchpad ?? null;
      if (launchpad && config.screening.allowedLaunchpads?.length > 0 && !config.screening.allowedLaunchpads.includes(launchpad)) {
        log("screening", `Skipping ${pool.name} — launchpad ${launchpad} not in allow-list`);
        filteredOut.push({ name: pool.name, reason: `launchpad ${launchpad} not in allow-list` });
        return false;
      }
      if (launchpad && config.screening.blockedLaunchpads.includes(launchpad)) {
        log("screening", `Skipping ${pool.name} — blocked launchpad (${launchpad})`);
        filteredOut.push({ name: pool.name, reason: `blocked launchpad (${launchpad})` });
        return false;
      }
      const botPct = ti?.audit?.bot_holders_pct;
      const maxBotHoldersPct = config.screening.maxBotHoldersPct;
      if (botPct != null && maxBotHoldersPct != null && botPct > maxBotHoldersPct) {
        log("screening", `Bot-holder filter: dropped ${pool.name} — bots ${botPct}% > ${maxBotHoldersPct}%`);
        filteredOut.push({ name: pool.name, reason: `bot holders ${botPct}% > ${maxBotHoldersPct}%` });
        return false;
      }
      return true;
    });
    // TOPBUYER_CHECK
    if (config.screening.topBuyerCheckEnabled !== false && passing.length > 0) {
      const _tbKeep = [];
      for (const c of passing) {
        try {
          const _pool = c.pool, _ti = c.ti;
          const _mint = _pool?.base?.mint ?? _pool?.base_mint ?? _pool?.token_x?.address ?? _pool?.token_x_mint ?? _ti?.id ?? _ti?.mint ?? null;
          if (!_mint) { log("screening", `Top buyer: mint ${_pool?.name} tidak ketemu, dilewati`); _tbKeep.push(c); continue; }
          const { getTopBuyerAvgPrice } = await import("./tools/buyprice.js");
          const tb = await getTopBuyerAvgPrice({ mint: _mint, topN: config.screening.topBuyerTopN ?? 10 });
          const minD = config.screening.topBuyerMinWithData ?? 3;
          const maxR = config.screening.topBuyerMaxRatio ?? 1.3;
          if (tb.ratio != null && tb.with_data >= minD) {
            if (tb.ratio > maxR) {
              log("screening", `Top buyer filter: dropped ${_pool?.name} - harga ${tb.ratio.toFixed(2)}x rata2 beli top buyer (${tb.with_data}/${tb.checked} wallet) > ${maxR}x`);
              filteredOut.push({ name: _pool?.name, reason: `top buyer ratio ${tb.ratio.toFixed(2)} > ${maxR}` });
              continue;
            }
            log("screening", `Top buyer OK: ${_pool?.name} ratio ${tb.ratio.toFixed(2)} (${tb.with_data}/${tb.checked} wallet)`);
          } else {
            log("screening", `Top buyer: data kurang ${_pool?.name} (${tb.with_data}/${tb.checked} wallet), dilewati`);
          }
          _tbKeep.push(c);
        } catch (e) {
          log("screening", `Top buyer error ${c.pool?.name}: ${e.message}, dilewati`);
          _tbKeep.push(c);
        }
      }
      passing = _tbKeep;
    }


    if (passing.length === 0) {
      const combined = filteredOut.length > 0 ? filteredOut : earlyFilteredExamples;
      const combinedExamples = combined.slice(0, 3)
        .map((entry) => `- ${entry.name}: ${entry.reason}`)
        .join("\n");
      screenReport = combinedExamples
        ? `No candidates available.\nFiltered examples:\n${combinedExamples}`
        : `No candidates available (all filtered by launchpad / holder-quality rules).`;
      appendDecision({
        type: "no_deploy",
        actor: "SCREENER",
        summary: "No candidates available",
        reason: combinedExamples || "All candidates filtered before deploy",
        rejected: combined.slice(0, 5).map((entry) => `${entry.name}: ${entry.reason}`),
      });
      return screenReport;
    }

    if (passing.length === 1) {
      const skipReason = getLoneCandidateSkipReason(passing[0]);
      if (skipReason) {
        const candidateName = passing[0].pool?.name || "unknown";
        screenReport = [
          "⛔ NO DEPLOY",
          "",
          "Cycle finished with no valid entry.",
          "",
          "BEST LOOKING CANDIDATE",
          candidateName,
          "",
          "WHY SKIPPED",
          `Only one candidate survived filtering, but it was not worth deploying: ${skipReason}.`,
          "",
          "REJECTED",
          `- ${candidateName}: ${skipReason}`,
        ].join("\n");
        appendDecision({
          type: "no_deploy",
          actor: "SCREENER",
          summary: "Single candidate skipped",
          reason: skipReason,
          pool: passing[0].pool?.pool,
          pool_name: candidateName,
        });
        return screenReport;
      }
    }

    // Pre-fetch active_bin for all passing candidates in parallel
    const activeBinResults = await Promise.allSettled(
      passing.map(({ pool }) => getActiveBin({ pool_address: pool.pool }))
    );

    // Build compact candidate blocks
    const candidateBlocks = passing.map(({ pool, sw, n, ti, mem }, i) => {
      const botPct = ti?.audit?.bot_holders_pct ?? "?";
      const top10Pct = ti?.audit?.top_holders_pct ?? "?";
      const feesSol = ti?.global_fees_sol ?? "?";
      const launchpad = ti?.launchpad ?? null;
      const priceChange = ti?.stats_1h?.price_change;
      const netBuyers = ti?.stats_1h?.net_buyers;
      const activeBin = activeBinResults[i]?.status === "fulfilled" ? activeBinResults[i].value?.binId : null;

      const pvpLine = pool.is_pvp
        ? `  pvp: HIGH — rival ${pool.pvp_rival_name || pool.pvp_symbol} (${pool.pvp_rival_mint?.slice(0, 8)}...) has pool ${pool.pvp_rival_pool?.slice(0, 8)}..., tvl=$${pool.pvp_rival_tvl}, holders=${pool.pvp_rival_holders}, fees=${pool.pvp_rival_fees}SOL`
        : null;

      const block = [
        `POOL: ${pool.name} (${pool.pool})`,
        `  metrics: bin_step=${pool.bin_step}, fee_pct=${pool.fee_pct}%, fee_tvl=${pool.fee_active_tvl_ratio}, vol=$${pool.volume_window}, tvl=$${pool.tvl ?? pool.active_tvl}, volatility_${pool.volatility_timeframe || "30m"}=${pool.volatility}, mcap=$${pool.mcap}, organic=${pool.organic_score}${pool.token_age_hours != null ? `, age=${pool.token_age_hours}h` : ""}`,
        `  audit: top10=${top10Pct}%, bots=${botPct}%, fees=${feesSol}SOL${launchpad ? `, launchpad=${launchpad}` : ""}`,
        pvpLine,
        `  smart_wallets: ${sw?.in_pool?.length ?? 0} present${sw?.in_pool?.length ? ` → CONFIDENCE BOOST (${sw.in_pool.map(w => w.name).join(", ")})` : ""}`,
        activeBin != null ? `  active_bin: ${activeBin}` : null,
        priceChange != null ? `  1h: price${priceChange >= 0 ? "+" : ""}${priceChange}%, net_buyers=${netBuyers ?? "?"}` : null,
        n?.narrative ? `  narrative_untrusted: ${sanitizeUntrustedPromptText(n.narrative, 500)}` : `  narrative_untrusted: none`,
        mem ? `  memory_untrusted: ${sanitizeUntrustedPromptText(mem, 500)}` : null,
      ].filter(Boolean).join("\n");

      // Stage signals for Darwinian weighting — captured before LLM decides
      if (config.darwin?.enabled) {
        const baseMint = pool.base?.mint || pool.base_mint || ti?.mint || null;
        stageSignals(pool.pool, {
          base_mint:             baseMint,
          organic_score:         pool.organic_score         ?? null,
          fee_tvl_ratio:         pool.fee_active_tvl_ratio  ?? null,
          volume:                pool.volume_window         ?? null,
          mcap:                  pool.mcap                  ?? null,
          holder_count:          ti?.holders                ?? null,
          smart_wallets_present: (sw?.in_pool?.length ?? 0) > 0,
          narrative_quality:     n?.narrative ? "present" : "absent",
          volatility:            pool.volatility            ?? null,
        });
      }

      return block;
    });

    const weightsSummary = config.darwin?.enabled ? getWeightsSummary() : null;

    let deployAttempted = false;
    let deploySucceeded = false;
    const { content } = await agentLoop(`
SCREENING CYCLE
${strategyBlock}
Positions: ${prePositions.total_positions}/${config.risk.maxPositions} | SOL: ${currentBalance.sol.toFixed(3)} | Deploy: ${deployAmount} SOL

PRE-LOADED CANDIDATES (${passing.length} pools):
${candidateBlocks.join("\n\n")}

STEPS:
1. Decide if any candidate is actually worth deploying. One surviving candidate is not automatically good enough.
2. Pick the best candidate based on narrative quality, smart wallets, and pool metrics.
3. Call deploy_position (active_bin is pre-fetched above — no need to call get_active_bin).
   bins_below = round(${config.strategy.minBinsBelow} + (candidate volatility/5)*(${config.strategy.maxBinsBelow - config.strategy.minBinsBelow})) clamped to [${config.strategy.minBinsBelow},${config.strategy.maxBinsBelow}].
   pass deploy_position.volatility = the candidate volatility value.
   pass deploy_position.reason = alasan deploy rinci dalam Bahasa Indonesia (3-5 kalimat): sebut angka konkret kandidat (fee/TVL, volume, TVL, volatilitas, organic, holder, umur token), kenapa menang dibanding kandidat lain, dan risiko utamanya.
   For single-side SOL deploys, do not invent upside:
   set amount_y only, keep amount_x = 0, keep bins_above = 0, and let the upper bin stay at the active bin.
4. Report in this exact format (no tables, no extra sections):
   🚀 DEPLOYED

   <pool name>
   <pool address>

   ◎ <deploy amount> SOL | <strategy> | bin <active_bin>
   Range: <minPrice> → <maxPrice>
   Range cover: <downside %> downside | <upside %> upside | <total width %> total

   IMPORTANT:
   - Do NOT calculate the range percentages yourself.
   - Use the actual deploy_position tool result:
     range_coverage.downside_pct
     range_coverage.upside_pct
     range_coverage.width_pct

   MARKET
   Fee/TVL: <x>%
   Volume: $<x>
   TVL: $<x>
   Volatility: <x>
   Organic: <x>
   Mcap: $<x>
   Age: <x>h

   AUDIT
   Top10: <x>%
   Bots: <x>%
   Fees paid: <x> SOL
   Smart wallets: <names or none>

   WHY THIS WON
   <3-5 kalimat rinci dalam Bahasa Indonesia: angka konkret yang mendukung, risiko utama, dan kenapa mengalahkan kandidat lain>
5. If no pool qualifies, report in this exact format instead:
   ⛔ NO DEPLOY

   Cycle finished with no valid entry.

   BEST LOOKING CANDIDATE
   <name or none>

   WHY SKIPPED
   <2-4 concise sentences explaining why nothing was good enough>

   REJECTED
   <short flat list of top candidate names and why they were skipped>
IMPORTANT:
- Keep the whole report compact and highly scannable for Telegram.
      `, config.llm.maxSteps, [], "SCREENER", config.llm.screeningModel, 2048, {
        onToolStart: async ({ name }) => {
          if (name === "deploy_position") deployAttempted = true;
          await liveMessage?.toolStart(name);
        },
        onToolFinish: async ({ name, result, success }) => {
          if (name === "deploy_position") {
            deployAttempted = true;
            deploySucceeded = Boolean(success && result?.success !== false && !result?.error && !result?.blocked);
          }
          await liveMessage?.toolFinish(name, result, success);
        },
      });
    screenReport = content;
    if (/⛔\s*NO DEPLOY/i.test(content)) {
      appendDecision({
        type: "no_deploy",
        actor: "SCREENER",
        summary: "LLM chose no deploy",
        reason: stripThink(content).slice(0, 500),
      });
    } else if (!deploySucceeded) {
      appendDecision({
        type: "no_deploy",
        actor: "SCREENER",
        summary: deployAttempted ? "Deploy attempt did not succeed" : "No successful deploy in screening cycle",
        reason: stripThink(content).slice(0, 500),
      });
    }
  } catch (error) {
    log("cron_error", `Screening cycle failed: ${error.message}`);
    screenReport = `Screening cycle failed: ${error.message}`;
  } finally {
    _screeningBusy = false;
    if (!silent && telegramEnabled()) {
      if (screenReport) {
        if (liveMessage) await liveMessage.finalize(stripThink(screenReport)).catch(() => {});
        else sendAsAgent("SCOUT", `Laporan siklus riset\n\n${stripThink(screenReport)}`).catch(() => { });
      }
    }
  }
  return screenReport;
}

export function startCronJobs() {
  stopCronJobs(); // stop any running tasks before (re)starting

  const mgmtTask = cron.schedule(`*/${Math.max(1, config.schedule.managementIntervalMin)} * * * *`, async () => {
    if (_managementBusy) return;
    timers.managementLastRun = Date.now();
    await runManagementCycle();
  });

  const screenTask = cron.schedule(`*/${Math.max(1, config.schedule.screeningIntervalMin)} * * * *`, runScreeningCycle);

  // Sapu token sisa di wallet -> SOL tiap 5 menit (tanpa LLM)
  if (globalThis.__sweepTimer) clearInterval(globalThis.__sweepTimer);
  const __seen = (globalThis.__sweepSeen ||= new Map());
  const __fail = (globalThis.__sweepFail ||= new Map());
  globalThis.__sweepTimer = setInterval(async () => {
    try {
      if (process.env.DRY_RUN === "true" || _managementBusy) return;
      const { getWalletBalances, swapToken } = await import("./tools/wallet.js");
      const b = await getWalletBalances();
      if (!b || b.error) return;
      const skip = new Set([config.tokens.SOL, config.tokens.USDC, config.tokens.USDT].filter(Boolean));
      const now = Date.now();
      const present = new Set();
      for (const t of b.tokens || []) {
        if (!t.mint || skip.has(t.mint) || !(t.balance > 0)) continue;
        present.add(t.mint);
        if (!__seen.has(t.mint)) { __seen.set(t.mint, now); continue; }
        if (now - __seen.get(t.mint) < 4 * 60e3) continue;
        if (now - (__fail.get(t.mint) || 0) < 3600e3) continue;
        const r = await swapToken({ input_mint: t.mint, output_mint: "SOL", amount: t.balance });
        const ok = r && r.success !== false && !r.error && (r.tx || r.amount_out);
        if (ok) { __seen.delete(t.mint); log("sweep", `Swap ${t.mint.slice(0, 8)} -> SOL OK`); }
        else { __fail.set(t.mint, now); log("sweep", `Swap ${t.mint.slice(0, 8)} gagal: ${r?.error || r?.reason || "?"}`); }
      }
      for (const m of [...__seen.keys()]) if (!present.has(m)) __seen.delete(m);
    } catch (e) { log("sweep_warn", e.message); }
  }, 5 * 60e3);

  const healthTask = cron.schedule(`0 * * * *`, async () => {
    if (_managementBusy) return;
    _managementBusy = true;
    log("cron", "Starting health check");
    try {
      await agentLoop(`
HEALTH CHECK

Summarize the current portfolio health, total fees earned, and performance of all open positions. Recommend any high-level adjustments if needed.
      `, config.llm.maxSteps, [], "MANAGER");
    } catch (error) {
      log("cron_error", `Health check failed: ${error.message}`);
    } finally {
      _managementBusy = false;
    }
  });

  // Morning Briefing at 8:00 AM UTC+7 (1:00 AM UTC)
  const briefingTask = cron.schedule(`0 1 * * *`, async () => {
    await runBriefing();
  }, { timezone: 'UTC' });

  // Every 6h — catch up if briefing was missed (agent restart, crash, etc.)
  const briefingWatchdog = cron.schedule(`0 */6 * * *`, async () => {
    await maybeRunMissedBriefing();
  }, { timezone: 'UTC' });

  // Laporan PnL harian + kalender bulanan (gambar) — default jam 08:00 WIB. Matikan: PNL_REPORT_ENABLED=false
  const pnlReportOn = String(process.env.PNL_REPORT_ENABLED ?? "true").toLowerCase() !== "false";
  const pnlReportTask = pnlReportOn
    ? cron.schedule(`0 ${REPORT_HOUR} * * *`, () => { runScheduledPnlReport(); }, { timezone: REPORT_TZ })
    : null;
  const pnlReportWatchdog = pnlReportOn
    ? cron.schedule(`15 */3 * * *`, () => { maybeRunMissedPnlReport(); }, { timezone: REPORT_TZ })
    : null;

  // Kartu PnL 30 hari (gambar) — tiap 00:00 UTC
  const pnlChartTask = cron.schedule(`0 0 * * *`, () => { sendPnlChart(null).catch((e) => log("pnl_chart_error", String(e.message || e))); }, { timezone: "UTC" });

  // Fast PnL poller — the real-time exit path between management cycles, no LLM.
  // Runs on public infra (RPC + Jupiter + Meteora deposits) so it can poll aggressively.
  // Exits require `confirmTicks` consecutive confirming polls (registerExitSignal) so a
  // single noisy tick can't close a position; confirmed exits close DIRECTLY here (no
  // management-interval cooldown gate that used to swallow rule hits).
  const pnlPollMs = Math.max(1, Number(config.pnl.pollIntervalSec ?? 3)) * 1000;
  const confirmTicks = Math.max(1, Number(config.pnl.confirmTicks ?? 2));
  let _pnlPollBusy = false;
  const pnlPollInterval = setInterval(async () => {
    if (_managementBusy || _pnlPollBusy) return;
    if (getTrackedPositions(true).length === 0) return;
    _pnlPollBusy = true;
    try {
      const result = await getMyPositions({ force: true, silent: true }).catch(() => null);
      if (!result?.positions?.length) return;
      for (const p of result.positions) {
        confirmPeak(p.position, p.pnl_pct, confirmTicks);

        // Detect an exit signal this tick (rule-based exits, then deterministic close rules).
        const exit = updatePnlAndCheckExits(p.position, p, config.management);
        const closeRule = exit ? null : getDeterministicCloseRule(p, config.management);
        let signal = null, reason = null, rule = "exit", _rbRule = null;
        if (exit) { signal = exit.action; reason = exit.reason; }
        else if (closeRule) { signal = `RULE_${closeRule.rule}`; reason = closeRule.reason; rule = closeRule.rule; }
        else { const _rb = getRebalanceRule(p, getTrackedPosition(p.position), config.management); if (_rb) { signal = "RULE_rebalance"; reason = _rb.reason; rule = "rebalance"; _rbRule = _rb; } }

        const __slUsd = Number(config.management.stopLossUsd ?? 0);
        const __pUsd2 = Number(p.pnl_true_usd ?? p.pnl_usd);
        if (__slUsd < 0 && !p.pnl_pct_suspicious && Number.isFinite(__pUsd2) && __pUsd2 <= __slUsd) {
          signal = "SL_USD"; reason = `stop loss $${__pUsd2.toFixed(2)} <= $${__slUsd}`; rule = 1; _rbRule = null;
        }
        const __slSol = Number(config.management.stopLossSol ?? 0);
        const __pSol = Number(p.pnl_usd);
        if (config.management.solMode && __slSol < 0 && !p.pnl_pct_suspicious && Number.isFinite(__pSol) && __pSol <= __slSol) {
          signal = "SL_SOL"; reason = `stop loss ${__pSol.toFixed(4)} SOL <= ${__slSol} SOL`; rule = 1; _rbRule = null;
        }
        // Require N consecutive confirming ticks before acting.
        const { fire } = registerExitSignal(p.position, signal, _rbRule ? 1 : confirmTicks);
        if (!signal || !fire) continue;

        log("state", `[PnL poll] ${signal} confirmed (${confirmTicks} ticks): ${p.pair} — ${reason} — closing directly`);
        // Hold the management lock so the cron cycle can't double-act on this position.
        _managementBusy = true;
        try {
          const actMap = new Map([[p.position, _rbRule ? _rbRule : { action: "CLOSE", rule, reason }]]);
          const rpt = await executeManagementActions([p], actMap, {});
          log("state", `[PnL poll] ${p.pair}: ${rpt || "closed"}`);
        } catch (e) {
          log("cron_error", `Poll-triggered close failed: ${e.message}`);
        } finally {
          _managementBusy = false;
        }
        break; // one action per tick
      }
    } finally {
      _pnlPollBusy = false;
    }
  }, pnlPollMs);

  // Opportunity poller — catches strong pools between the (slow) screening cycles.
  // Reuses the getTopCandidates pipeline (discovery + holder audit + filters + score);
  // when the best candidate clears the score pre-gate it triggers the existing screening
  // deploy decision (runScreeningCycle), which re-checks guards and forces the deploy LLM.
  let opportunityPollInterval = null;
  if (config.opportunity.enabled) {
    const oppMs = Math.max(15, Number(config.opportunity.pollIntervalSec ?? 45)) * 1000;
    const oppCooldownMs = Math.max(5, Number(config.schedule.screeningIntervalMin) || 10) * 60 * 1000; // don't re-trigger the deploy LLM more than every 5m
    let _opportunityPollBusy = false;
    opportunityPollInterval = setInterval(async () => {
      if (_screeningBusy || _managementBusy || _opportunityPollBusy) return;
      if (Date.now() - _screeningLastTriggered < oppCooldownMs) return;
      _opportunityPollBusy = true;
      try {
        const [positions, balance] = await Promise.all([
          getMyPositions({ force: true, silent: true }).catch(() => null),
          getWalletBalances().catch(() => null),
        ]);
        if (!positions || (positions.total_positions ?? 0) >= config.risk.maxPositions) return;
        const minRequired = config.management.deployAmountSol + config.management.gasReserve;
        if (process.env.DRY_RUN !== "true" && (!balance || balance.sol < minRequired)) return;

        const top = await getTopCandidates({ limit: config.opportunity.limit }).catch(() => null);
        const candidates = (top?.candidates || []).slice().sort((a, b) => degenScore(b, config.opportunity) - degenScore(a, config.opportunity));
        if (!candidates.length) return;

        const minScore = config.opportunity.minScore;
        const bonus = Number(config.opportunity.smartWalletScoreBonus ?? 0);
        const floor = minScore - bonus; // lowest degen that could qualify, only WITH a smart wallet

        // A pool qualifies if degen >= minScore, OR it's borderline (floor..minScore) AND a
        // tracked smart wallet sits on it (checkSmartWalletsOnPool, on-chain positions of our
        // tracked KOL list). The smart-wallet lookup runs only for borderline pools to keep
        // the 45s poll cheap.
        let trigger = null;
        for (const c of candidates) {
          const s = degenScore(c, config.opportunity);
          if (s < floor) break; // sorted desc — nothing below can qualify either
          if (s >= minScore) { trigger = { c, s, smart: [] }; break; }
          if (bonus <= 0) continue; // borderline but smart-wallet rescue disabled
          const smart = (await checkSmartWalletsOnPool({ pool_address: c.pool }).catch(() => null))?.in_pool || [];
          if (smart.length > 0) { trigger = { c, s, smart }; break; }
        }
        if (!trigger) return;

        const smartTag = trigger.smart.length
          ? ` + smart wallet [${trigger.smart.map((w) => w.name || w.address?.slice(0, 4)).join(", ")}] (bar lowered ${minScore}→${floor})`
          : "";
        log("cron", `[Opportunity] ${trigger.c.name} degen ${trigger.s.toFixed(1)} >= ${trigger.smart.length ? floor : minScore}${smartTag} — triggering screening deploy decision`);
        runScreeningCycle({ silent: true }).catch((e) => log("cron_error", `Opportunity-triggered screening failed: ${e.message}`));
      } catch (e) {
        log("cron_error", `Opportunity poll failed: ${e.message}`);
      } finally {
        _opportunityPollBusy = false;
      }
    }, oppMs);
  }

  _cronTasks = [mgmtTask, screenTask, healthTask, briefingTask, briefingWatchdog, pnlReportTask, pnlReportWatchdog, pnlChartTask].filter(Boolean);
  // Store interval refs so stopCronJobs can clear them
  _cronTasks._pnlPollInterval = pnlPollInterval;
  _cronTasks._opportunityPollInterval = opportunityPollInterval;
  log("cron", `Cycles started — management every ${config.schedule.managementIntervalMin}m, screening every ${config.schedule.screeningIntervalMin}m${config.opportunity.enabled ? `, opportunity poll every ${config.opportunity.pollIntervalSec}s` : ""}`);
}

// ═══════════════════════════════════════════
//  GRACEFUL SHUTDOWN
// ═══════════════════════════════════════════
let _shuttingDown = false;

function withTimeout(promise, ms) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function shutdown(signal) {
  if (_shuttingDown) {
    log("shutdown", `Received ${signal} while shutdown is already in progress.`);
    return;
  }
  _shuttingDown = true;

  log("shutdown", `Received ${signal}. Shutting down...`);
  stopPolling();
  stopCronJobs();

  const positions = await withTimeout(
    getMyPositions({ force: true, silent: true }).catch((error) => {
      log("shutdown", `Position snapshot failed during shutdown: ${error.message}`);
      return null;
    }),
    5000
  );
  if (positions) {
    log("shutdown", `Open positions at shutdown: ${positions.total_positions}`);
  } else {
    log("shutdown", "Open position snapshot skipped during shutdown timeout");
  }
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

// ═══════════════════════════════════════════
//  FORMAT CANDIDATES TABLE
// ═══════════════════════════════════════════
function formatCandidates(candidates) {
  if (!candidates.length) return "  No eligible pools found right now.";

  const lines = candidates.map((p, i) => {
    const name = (p.name || "unknown").padEnd(20);
    const ftvl = `${p.fee_active_tvl_ratio ?? p.fee_tvl_ratio}%`.padStart(8);
    const vol = `$${((p.volume_window || 0) / 1000).toFixed(1)}k`.padStart(8);
    const active = `${p.active_pct}%`.padStart(6);
    const org = String(p.organic_score).padStart(4);
    return `  [${i + 1}]  ${name}  fee/aTVL:${ftvl}  vol:${vol}  in-range:${active}  organic:${org}`;
  });

  return [
    "  #   pool                  fee/aTVL     vol    in-range  organic",
    "  " + "─".repeat(68),
    ...lines,
  ].join("\n");
}

function getDeterministicCloseRule(position, managementConfig) {
  const tracked = getTrackedPosition(position.position);
  const pnlSuspect = (() => {
    // Couldn't-price-this-tick flag (e.g. Jupiter outage) — never act on PnL rules.
    if (position.pnl_pct_suspicious) return true;
    if (position.pnl_pct == null) return false;
    if (position.pnl_pct > -90) return false;
    /* __inRangeGuard: -90% mustahil selama bin aktif masih di dalam range */
    {
      const _ub = Number(position.upper_bin), _lb = Number(position.lower_bin), _ab = Number(position.active_bin);
      if (Number.isFinite(_ub) && Number.isFinite(_lb) && Number.isFinite(_ab) && _ab >= _lb && _ab <= _ub) {
        log("cron_warn", `Suspect PnL for ${position.pair}: ${position.pnl_pct}% but price still in range - skipping PnL rules`);
        return true;
      }
    }
    if (tracked?.amount_sol && (position.total_value_usd ?? 0) > 0.01) {
      log("cron_warn", `Suspect PnL for ${position.pair}: ${position.pnl_pct}% but position still has value — skipping PnL rules`);
      return true;
    }
    return false;
  })();

  /* __PRICEDROP: tutup jika harga turun jauh dari harga deploy */
  if (!pnlSuspect && managementConfig.priceDropStopPct) {
    const __tp = getTrackedPosition(position.position);
    const __a0 = __tp?.active_bin_at_deploy;
    const __a1 = position.active_bin;
    const __st = Number(__tp?.bin_step ?? position.bin_step ?? 100);
    if (__a0 != null && __a1 != null) {
      const __drop = (Math.pow(1 + __st / 10000, Number(__a1) - Number(__a0)) - 1) * 100;
      if (__drop <= -Math.abs(Number(managementConfig.priceDropStopPct))) {
        return { action: "CLOSE", rule: 1, reason: `price drop stop: harga ${__drop.toFixed(1)}% dari deploy` };
      }
    }
  }
  /* __RECOVERY: sempat turun dalam lalu pulih -> keluar */
  if (!pnlSuspect && position.pnl_pct != null) {
    const __lows = (globalThis.__pnlLows ||= new Map());
    const __cur = Number(position.pnl_pct);
    const __low = Math.min(__lows.get(position.position) ?? __cur, __cur);
    __lows.set(position.position, __low);
    const __trig = Number(managementConfig.recoveryTriggerPct ?? -6);
    const __back = Number(managementConfig.recoveryExitPct ?? -2);
    if (managementConfig.recoveryExitEnabled !== false && __low <= __trig && __cur >= __back) {
      return { action: "CLOSE", rule: 1, reason: `recovery exit: sempat ${__low.toFixed(1)}% lalu pulih ke ${__cur.toFixed(1)}%` };
    }
  }
  if (!pnlSuspect && position.pnl_pct != null && position.pnl_pct <= managementConfig.stopLossPct) {
    return { action: "CLOSE", rule: 1, reason: "stop loss" };
  }
  const tpAge = position.age_minutes ?? (tracked?.deployed_at ? Math.floor((Date.now() - new Date(tracked.deployed_at).getTime()) / 60000) : null);
  if (managementConfig.tpFeeEnabled !== false && managementConfig.solMode) { const _tpP = Number(position.pnl_usd), _tpF = Number(position.unclaimed_fees_usd || 0) + Number(position.collected_fees_usd || 0); if (Number.isFinite(_tpP) && _tpP >= Number(managementConfig.tpFeeMinPnlSol ?? 0.01) && _tpP > _tpF) return { action: "CLOSE", rule: 2, reason: `take profit PnL > fee (PnL ◎${_tpP.toFixed(4)} > fee ◎${_tpF.toFixed(4)})` }; }
  const tpTimedOut = !!managementConfig.tpTimeoutEnabled && (tpAge != null && tpAge >= Number(managementConfig.tpTimeoutMinutes ?? 60));
  const tpTarget = tpTimedOut ? Math.min(Number(managementConfig.tpAfterTimeoutPct ?? 1), managementConfig.takeProfitPct) : managementConfig.takeProfitPct;
  if (!pnlSuspect && position.pnl_pct != null && position.pnl_pct >= tpTarget) {
    return { action: "CLOSE", rule: 2, reason: tpTimedOut && tpTarget < managementConfig.takeProfitPct ? `take profit (setelah timeout, target turun ke ${tpTarget}%, pnl ${Number(position.pnl_pct).toFixed(2)}%)` : "take profit" };
  }
  if (
    position.active_bin != null &&
    position.upper_bin != null &&
    position.active_bin > position.upper_bin + _oorBins(position, typeof tracked !== "undefined" ? tracked : null, managementConfig, "up")
  ) {
    return { action: "CLOSE", rule: 3, reason: "pumped far above range" };
  }
  if (
    position.active_bin != null &&
    position.upper_bin != null &&
    position.active_bin > position.upper_bin &&
    (position.minutes_out_of_range ?? 0) >= managementConfig.outOfRangeWaitMinutes
  ) {
    return { action: "CLOSE", rule: 4, reason: "OOR" };
  }

  /* __BELOW_RANGE: cermin rule 3 dan rule 4 untuk sisi bawah range */
  if (
    position.active_bin != null &&
    position.lower_bin != null &&
    position.active_bin < position.lower_bin - _oorBins(position, typeof tracked !== "undefined" ? tracked : null, managementConfig, "down")
  ) {
    return { action: "CLOSE", rule: 3, reason: "dumped far below range" };
  }
  if (
    position.active_bin != null &&
    position.lower_bin != null &&
    position.active_bin < position.lower_bin &&
    (position.minutes_out_of_range ?? 0) >= managementConfig.outOfRangeWaitMinutes
  ) {
    return { action: "CLOSE", rule: 4, reason: "OOR bawah" };
  }
  {
    const _minAge = Number(managementConfig.minAgeBeforeYieldCheck ?? 60);
    const _sus = Number(managementConfig.lowYieldSustainMin ?? 60);
    const _key = position.position ?? position.position_address ?? position.pair;
    const _low = position.fee_per_tvl_24h != null && position.fee_per_tvl_24h < managementConfig.minFeePerTvl24h && (position.age_minutes ?? 0) >= _minAge;
    globalThis.__lowYieldSince ??= new Map();
    if (!_low) {
      globalThis.__lowYieldSince.delete(_key);
    } else {
      const _t = globalThis.__lowYieldSince.get(_key) ?? Date.now();
      globalThis.__lowYieldSince.set(_key, _t);
      if (_sus <= 0 || Date.now() - _t >= _sus * 60000) return { action: "CLOSE", rule: 5, reason: "low yield" };
    }
  }
  return null;
}

// ═══════════════════════════════════════════
//  INTERACTIVE REPL
// ═══════════════════════════════════════════
const isTTY = process.stdin.isTTY;
let cronStarted = false;
let busy = false;
const _telegramQueue = []; // queued messages received while agent was busy
const sessionHistory = []; // persists conversation across REPL turns
const MAX_HISTORY = 20;    // keep last 20 messages (10 exchanges)
let _ttyInterface = null;
let _latestCandidates = [];
let _latestCandidatesAt = null;

function setLatestCandidates(candidates = []) {
  _latestCandidates = Array.isArray(candidates) ? candidates : [];
  _latestCandidatesAt = new Date().toISOString();
}

function getLatestCandidatesMeta() {
  return {
    candidates: _latestCandidates,
    count: _latestCandidates.length,
    updatedAt: _latestCandidatesAt,
  };
}

function describeLatestCandidates(limit = 5) {
  if (!_latestCandidates.length) return "No cached candidates yet. Run /screen first.";
  const lines = _latestCandidates.slice(0, limit).map((pool, i) => {
    const feeTvl = pool.fee_active_tvl_ratio ?? pool.fee_tvl_ratio ?? "?";
    const vol = pool.volume_window ?? pool.volume_24h ?? "?";
    const active = pool.active_pct ?? "?";
    const organic = pool.organic_score ?? "?";
    return `${i + 1}. ${pool.name} | fee/aTVL ${feeTvl}% | vol $${vol} | in-range ${active}% | organic ${organic}`;
  });
  const age = _latestCandidatesAt ? new Date(_latestCandidatesAt).toLocaleString("en-US", { hour12: false }) : "unknown";
  return `Latest candidates (${_latestCandidates.length}) — updated ${age}\n\n${lines.join("\n")}`;
}

function formatWalletStatus(wallet, positions) {
  const deployAmount = computeDeployAmount(wallet.sol);
  const hive = isHiveMindEnabled() ? "on" : "off";
  return [
    `Wallet: ${wallet.sol} SOL ($${wallet.sol_usd})`,
    `SOL price: $${wallet.sol_price}`,
    `Open positions: ${positions.total_positions}/${config.risk.maxPositions}`,
    `Next deploy amount: ${deployAmount} SOL`,
    `Dry run: ${process.env.DRY_RUN === "true" ? "yes" : "no"}`,
    `HiveMind: ${hive}`,
  ].join("\n");
}

function formatConfigSnapshot() {
  return [
    "Config snapshot",
    "",
    `Strategy: ${config.strategy.strategy} | binsBelow: ${config.strategy.minBinsBelow}-${config.strategy.maxBinsBelow} | default ${config.strategy.defaultBinsBelow}`,
    `Deploy: ${config.management.deployAmountSol} SOL | gasReserve: ${config.management.gasReserve} | maxPositions: ${config.risk.maxPositions}`,
    `Stop loss: ${config.management.stopLossPct}% | take profit: ${config.management.takeProfitPct}%`,
    `Trailing: ${config.management.trailingTakeProfit ? "on" : "off"} | trigger ${config.management.trailingTriggerPct}% | drop ${config.management.trailingDropPct}%`,
    `OOR: ${config.management.outOfRangeWaitMinutes}m | cooldown ${config.management.oorCooldownTriggerCount}x / ${config.management.oorCooldownHours}h`,
    `Repeat deploy cooldown: ${config.management.repeatDeployCooldownEnabled ? "on" : "off"} | ${config.management.repeatDeployCooldownTriggerCount}x / ${config.management.repeatDeployCooldownHours}h | min fee earned ${config.management.repeatDeployCooldownMinFeeEarnedPct}% | ${config.management.repeatDeployCooldownScope}`,
    `Yield floor: ${config.management.minFeePerTvl24h}% | min age ${config.management.minAgeBeforeYieldCheck}m`,
    `Screening: ${config.screening.category} / ${config.screening.timeframe} | TVL ${config.screening.minTvl}-${config.screening.maxTvl}`,
    `Intervals: manage ${config.schedule.managementIntervalMin}m | screen ${config.schedule.screeningIntervalMin}m`,
    `HiveMind: ${isHiveMindEnabled() ? "enabled" : "disabled"}${config.hiveMind.agentId ? ` | ${config.hiveMind.agentId}` : ""}`,
  ].join("\n");
}

function parseConfigValue(raw) {
  const value = String(raw ?? "").trim();
  if (!value.length) return "";
  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === "true";
  if (/^null$/i.test(value)) return null;
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  if ((value.startsWith("[") && value.endsWith("]")) || (value.startsWith("{") && value.endsWith("}"))) {
    return JSON.parse(value);
  }
  return value;
}

function settingValue(key) {
  const values = {
    solMode: config.management.solMode,
    lpAgentRelayEnabled: config.api.lpAgentRelayEnabled,
    chartIndicatorsEnabled: config.indicators.enabled,
    trailingTakeProfit: config.management.trailingTakeProfit,
    useDiscordSignals: config.screening.useDiscordSignals,
    blockPvpSymbols: config.screening.blockPvpSymbols,
    strategy: config.strategy.strategy,
    minBinsBelow: config.strategy.minBinsBelow,
    maxBinsBelow: config.strategy.maxBinsBelow,
    defaultBinsBelow: config.strategy.defaultBinsBelow,
    deployAmountSol: config.management.deployAmountSol,
    gasReserve: config.management.gasReserve,
    maxPositions: config.risk.maxPositions,
    maxDeployAmount: config.risk.maxDeployAmount,
    takeProfitPct: config.management.takeProfitPct,
    stopLossPct: config.management.stopLossPct,
    trailingTriggerPct: config.management.trailingTriggerPct,
    trailingDropPct: config.management.trailingDropPct,
    repeatDeployCooldownEnabled: config.management.repeatDeployCooldownEnabled,
    repeatDeployCooldownTriggerCount: config.management.repeatDeployCooldownTriggerCount,
    repeatDeployCooldownHours: config.management.repeatDeployCooldownHours,
    repeatDeployCooldownMinFeeEarnedPct: config.management.repeatDeployCooldownMinFeeEarnedPct,
    managementIntervalMin: config.schedule.managementIntervalMin,
    screeningIntervalMin: config.schedule.screeningIntervalMin,
    indicatorEntryPreset: config.indicators.entryPreset,
    indicatorExitPreset: config.indicators.exitPreset,
    rsiLength: config.indicators.rsiLength,
    indicatorIntervals: config.indicators.intervals,
    requireAllIntervals: config.indicators.requireAllIntervals,
  };
  return values[key];
}

function fmtSettingValue(value) {
  if (Array.isArray(value)) return value.join(",");
  if (typeof value === "boolean") return value ? "on" : "off";
  return String(value);
}

function settingButton(label, data) {
  return { text: label, callback_data: data };
}

function toggleButton(key, label) {
  return settingButton(`${label}: ${fmtSettingValue(settingValue(key))}`, `cfg:toggle:${key}`);
}

function stepButtons(key, label, step, { digits = 2 } = {}) {
  const value = Number(settingValue(key));
  const shown = Number.isFinite(value) ? value.toFixed(digits).replace(/\.?0+$/, "") : "?";
  return [
    settingButton(`- ${label}`, `cfg:step:${key}:${-step}`),
    settingButton(`${label}: ${shown}`, `cfg:noop`),
    settingButton(`+ ${label}`, `cfg:step:${key}:${step}`),
  ];
}

function renderSettingsMenu(page = "main") {
  const title = page === "main" ? "Settings menu" : `Settings: ${page}`;
  const summary = [
    title,
    "",
    `Mode: ${config.management.solMode ? "SOL" : "USD"} | Relay: ${config.api.lpAgentRelayEnabled ? "on" : "off"}`,
    `Strategy: ${config.strategy.strategy} | bins ${config.strategy.minBinsBelow}-${config.strategy.maxBinsBelow} | deploy ${config.management.deployAmountSol} SOL`,
    `TP/SL: ${config.management.takeProfitPct}% / ${config.management.stopLossPct}% | trailing ${config.management.trailingTakeProfit ? "on" : "off"}`,
    `Indicators: ${config.indicators.enabled ? "on" : "off"} | entry ${config.indicators.entryPreset} | ${fmtSettingValue(config.indicators.intervals)}`,
  ].join("\n");

  const nav = [
    [
      settingButton("Main", "cfg:page:main"),
      settingButton("Risk", "cfg:page:risk"),
      settingButton("Screen", "cfg:page:screen"),
      settingButton("Indicators", "cfg:page:indicators"),
    ],
  ];

  const footer = [
    [
      settingButton("Refresh", `cfg:page:${page}`),
      settingButton("Close", "cfg:close"),
    ],
  ];

  let rows;
  if (page === "risk") {
    rows = [
      stepButtons("deployAmountSol", "Deploy", 0.1),
      stepButtons("gasReserve", "Gas", 0.05),
      stepButtons("maxPositions", "Max pos", 1, { digits: 0 }),
      stepButtons("maxDeployAmount", "Max SOL", 1, { digits: 0 }),
      stepButtons("takeProfitPct", "TP %", 1, { digits: 0 }),
      stepButtons("stopLossPct", "SL %", 5, { digits: 0 }),
      [toggleButton("trailingTakeProfit", "Trailing TP")],
      stepButtons("trailingTriggerPct", "Trail trigger", 0.5, { digits: 1 }),
      stepButtons("trailingDropPct", "Trail drop", 0.5, { digits: 1 }),
      [toggleButton("repeatDeployCooldownEnabled", "Repeat cooldown")],
      stepButtons("repeatDeployCooldownTriggerCount", "Repeat count", 1, { digits: 0 }),
      stepButtons("repeatDeployCooldownHours", "Repeat hrs", 1, { digits: 0 }),
      stepButtons("repeatDeployCooldownMinFeeEarnedPct", "Fee earned %", 0.1, { digits: 1 }),
    ];
  } else if (page === "screen") {
    rows = [
      [toggleButton("useDiscordSignals", "Discord signals"), toggleButton("blockPvpSymbols", "PVP hard block")],
      [
        settingButton(`Strategy: spot`, "cfg:set:strategy:spot"),
        settingButton(`Strategy: bid_ask`, "cfg:set:strategy:bid_ask"),
      ],
      stepButtons("minBinsBelow", "Min bins", 1, { digits: 0 }),
      stepButtons("maxBinsBelow", "Max bins", 1, { digits: 0 }),
      stepButtons("defaultBinsBelow", "Default bins", 1, { digits: 0 }),
      stepButtons("managementIntervalMin", "Manage min", 1, { digits: 0 }),
      stepButtons("screeningIntervalMin", "Screen min", 5, { digits: 0 }),
    ];
  } else if (page === "indicators") {
    rows = [
      [toggleButton("chartIndicatorsEnabled", "Chart indicators"), toggleButton("requireAllIntervals", "Require all TF")],
      [
        settingButton("TF: 5m", "cfg:set:indicatorIntervals:5_MINUTE"),
        settingButton("TF: 15m", "cfg:set:indicatorIntervals:15_MINUTE"),
        settingButton("TF: both", "cfg:set:indicatorIntervals:both"),
      ],
      [
        settingButton("Entry: ST", "cfg:set:indicatorEntryPreset:supertrend_break"),
        settingButton("Entry: RSI", "cfg:set:indicatorEntryPreset:rsi_reversal"),
        settingButton("Entry: ST/RSI", "cfg:set:indicatorEntryPreset:supertrend_or_rsi"),
      ],
      [
        settingButton("Exit: ST", "cfg:set:indicatorExitPreset:supertrend_break"),
        settingButton("Exit: RSI", "cfg:set:indicatorExitPreset:rsi_reversal"),
        settingButton("Exit: BB+RSI", "cfg:set:indicatorExitPreset:bb_plus_rsi"),
      ],
      stepButtons("rsiLength", "RSI len", 1, { digits: 0 }),
    ];
  } else {
    rows = [
      [toggleButton("solMode", "SOL mode"), toggleButton("lpAgentRelayEnabled", "LPAgent relay")],
      [toggleButton("chartIndicatorsEnabled", "Chart indicators"), toggleButton("trailingTakeProfit", "Trailing TP")],
      [
        settingButton("Risk / deploy", "cfg:page:risk"),
        settingButton("Screening", "cfg:page:screen"),
      ],
      [
        settingButton("Indicators", "cfg:page:indicators"),
        settingButton("Show config", "cfg:show"),
      ],
    ];
  }

  return { text: summary, keyboard: [...nav, ...rows, ...footer] };
}

async function showSettingsMenu({ messageId = null, page = "main" } = {}) {
  const menu = renderSettingsMenu(page);
  if (messageId) {
    await editMessageWithButtons(menu.text, messageId, menu.keyboard);
  } else {
    await sendMessageWithButtons(menu.text, menu.keyboard);
  }
}

function normalizeMenuValue(key, raw) {
  if (key === "indicatorIntervals") {
    if (raw === "both") return ["5_MINUTE", "15_MINUTE"];
    return [raw];
  }
  return parseConfigValue(raw);
}

async function applySettingsMenuCallback(msg) {
  const data = msg.callbackData || msg.text || "";
  const parts = data.split(":");
  const action = parts[1];
  let page = "main";

  if (action === "noop") {
    await answerCallbackQuery(msg.callbackQueryId);
    return;
  }
  if (action === "close") {
    await answerCallbackQuery(msg.callbackQueryId, "Closed");
    await editMessage("Settings menu closed.", msg.messageId);
    return;
  }
  if (action === "show") {
    await answerCallbackQuery(msg.callbackQueryId);
    await editMessageWithButtons(formatConfigSnapshot(), msg.messageId, [[settingButton("Back", "cfg:page:main")]]);
    return;
  }
  if (action === "page") {
    page = parts[2] || "main";
    await answerCallbackQuery(msg.callbackQueryId);
    await showSettingsMenu({ messageId: msg.messageId, page });
    return;
  }

  const key = parts[2];
  let value;
  if (action === "toggle") {
    value = !Boolean(settingValue(key));
  } else if (action === "step") {
    const current = Number(settingValue(key));
    const delta = Number(parts[3]);
    if (!Number.isFinite(current) || !Number.isFinite(delta)) {
      await answerCallbackQuery(msg.callbackQueryId, "Invalid setting");
      return;
    }
    value = Number((current + delta).toFixed(4));
    if (key === "maxPositions") value = Math.max(1, Math.round(value));
    if (key === "rsiLength") value = Math.max(2, Math.round(value));
    if (key === "repeatDeployCooldownTriggerCount") value = Math.max(1, Math.round(value));
    if (key === "repeatDeployCooldownHours") value = Math.max(0, Math.round(value));
    if (key === "repeatDeployCooldownMinFeeEarnedPct") value = Math.max(0, value);
    if (["minBinsBelow", "maxBinsBelow", "defaultBinsBelow"].includes(key)) value = Math.max(35, Math.round(value));
    if (["deployAmountSol", "gasReserve", "maxDeployAmount"].includes(key)) value = Math.max(0, value);
  } else if (action === "set") {
    value = normalizeMenuValue(key, parts.slice(3).join(":"));
  } else {
    await answerCallbackQuery(msg.callbackQueryId, "Unknown action");
    return;
  }

  const result = await executeTool("update_config", {
    changes: { [key]: value },
    reason: "Telegram settings menu",
  });
  if (!result?.success) {
    await answerCallbackQuery(msg.callbackQueryId, "Config update failed");
    return;
  }
  page = key.startsWith("indicator") || key === "chartIndicatorsEnabled" || key === "rsiLength" || key === "requireAllIntervals"
    ? "indicators"
    : ["useDiscordSignals", "blockPvpSymbols", "strategy", "minBinsBelow", "maxBinsBelow", "defaultBinsBelow", "managementIntervalMin", "screeningIntervalMin"].includes(key)
      ? "screen"
      : "risk";
  await answerCallbackQuery(msg.callbackQueryId, `Updated ${key}`);
  await showSettingsMenu({ messageId: msg.messageId, page });
}

function formatHelpText() {
  return [
    "Telegram commands",
    "",
    "/help — show commands",
    "/status — wallet + positions snapshot",
    "/wallet — wallet, deploy amount, HiveMind status",
    "/positions — list open positions",
    "/pool <n> — detailed info for one open position",
    "/close <n> — close one position by index",
    "/closeall — close all open positions",
    "/set <n> <note> — set note/instruction on position",
    "/config — show important runtime config",
    "/settings — button menu for common config",
    "/setcfg <key> <value> — update persisted config",
    "/screen — refresh deterministic candidate list",
    "/candidates — show latest cached candidates",
    "/deploy <n> — deploy candidate by cached index",
    "/briefing — morning briefing",
    "/hive — HiveMind sync status",
    "/hive pull — manual HiveMind pull now",
    "/pause — stop cron cycles",
    "/resume — start cron cycles again",
    "/stop — shut down agent",
  ].join("\n");
}

async function runDeterministicScreen(limit = 5) {
  const top = await getTopCandidates({ limit });
  const candidates = (top?.candidates || top?.pools || []).slice(0, limit);
  setLatestCandidates(candidates);
  if (candidates.length > 0) {
    const lines = candidates.map((pool, i) => {
      const feeTvl = pool.fee_active_tvl_ratio ?? pool.fee_tvl_ratio ?? "?";
      const vol = pool.volume_window ?? pool.volume_24h ?? "?";
      return `${i + 1}. ${pool.name} | ${pool.pool}\n   fee/aTVL ${feeTvl}% | vol $${vol} | organic ${pool.organic_score ?? "?"}`;
    });
    return `Top candidates (${candidates.length})\n\n${lines.join("\n")}`;
  }
  const examples = (top?.filtered_examples || []).slice(0, 3)
    .map((entry) => `- ${entry.name}: ${entry.reason}`)
    .join("\n");
  return examples
    ? `No candidates available.\nFiltered examples:\n${examples}`
    : "No candidates available right now.";
}

async function deployLatestCandidate(index) {
  const candidate = _latestCandidates[index];
  if (!candidate) {
    throw new Error("Invalid candidate index. Run /screen first.");
  }
  if (_latestCandidates.length === 1) {
    const mint = candidate.base?.mint || candidate.base_mint || null;
    const [smartWallets, narrative, tokenInfo] = await Promise.allSettled([
      checkSmartWalletsOnPool({ pool_address: candidate.pool }),
      mint ? getTokenNarrative({ mint }) : Promise.resolve(null),
      mint ? getTokenInfo({ query: mint }) : Promise.resolve(null),
    ]);
    const context = {
      pool: candidate,
      sw: smartWallets.status === "fulfilled" ? smartWallets.value : null,
      n: narrative.status === "fulfilled" ? narrative.value : null,
      ti: tokenInfo.status === "fulfilled" ? tokenInfo.value?.results?.[0] : null,
    };
    const skipReason = getLoneCandidateSkipReason(context);
    if (skipReason) {
      appendDecision({
        type: "no_deploy",
        actor: "SCREENER",
        summary: "Single cached candidate skipped",
        reason: skipReason,
        pool: candidate.pool,
        pool_name: candidate.name,
      });
      throw new Error(`NO DEPLOY: only cached candidate ${candidate.name} is not worth deploying — ${skipReason}`);
    }
  }
  const deployAmount = computeDeployAmount((await getWalletBalances()).sol);
  const binsBelow = computeBinsBelow(candidate.volatility);
  const result = await executeTool("deploy_position", {
    pool_address: candidate.pool,
    amount_y: deployAmount,
    strategy: config.strategy.strategy,
    bins_below: binsBelow,
    bins_above: 0,
    pool_name: candidate.name,
    base_mint: candidate.base?.mint || candidate.base_mint || null,
    bin_step: candidate.bin_step,
    base_fee: candidate.base_fee,
    volatility: candidate.volatility,
    fee_tvl_ratio: candidate.fee_active_tvl_ratio ?? candidate.fee_tvl_ratio,
    organic_score: candidate.organic_score,
    initial_value_usd: candidate.tvl ?? candidate.active_tvl ?? null,
  });
  if (result?.success === false || result?.error) {
    throw new Error(result.error || "Deploy failed");
  }
  return { result, candidate, deployAmount, binsBelow };
}

function appendHistory(userMsg, assistantMsg) {
  sessionHistory.push({ role: "user", content: userMsg });
  sessionHistory.push({ role: "assistant", content: assistantMsg });
  // Trim to last MAX_HISTORY messages
  if (sessionHistory.length > MAX_HISTORY) {
    sessionHistory.splice(0, sessionHistory.length - MAX_HISTORY);
  }
}

function refreshPrompt() {
  if (!_ttyInterface) return;
  _ttyInterface.setPrompt(buildPrompt());
  _ttyInterface.prompt(true);
}

async function drainTelegramQueue() {
  while (_telegramQueue.length > 0 && !_managementBusy && !_screeningBusy && !busy) {
    const queued = _telegramQueue.shift();
    await telegramHandler(queued);
  }
}

// ───────────── /start, /positions, /recap (balasan langsung, tahan mode senyap) ─────────────
const START_BANNER_PATH = path.join(path.dirname(indexPath), "assets", "start-banner.jpg");

const START_CAPTION = [
  '<b>Meridian</b> is an autonomous Solana DLMM LP agent for <a href="https://x.com/MeteoraAG">@MeteoraAG</a>.',
  "It screens pools, opens positions, manages fees/PnL, closes, learns from past trades.",
].join("\n");

function startKeyboard() {
  const rows = [];
  const url = String(process.env.MINIAPP_URL || "").trim();
  if (url.startsWith("https://")) rows.push([{ text: "🚀 Open Miniapp", web_app: { url } }]);
  rows.push([
    { text: "📊 Posisi", callback_data: "start:positions" },
    { text: "💰 Recap", callback_data: "start:recap" },
    { text: "💹 PNL", callback_data: "start:pnl" },
  ]);
  return rows;
}

async function sendStartMessage(chatId) {
  let banner = null;
  try { banner = fs.readFileSync(START_BANNER_PATH); } catch { /* banner opsional */ }
  if (banner) {
    const ok = await replyPhoto(chatId, banner, START_CAPTION, startKeyboard());
    if (ok) return;
  }
  await replyText(chatId, START_CAPTION, startKeyboard());
}

const cur$ = () => (config.management.solMode ? "◎" : "$");
const signed = (n, d = 2) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return "?";
  return `${v >= 0 ? "+" : "-"}${Math.abs(v).toFixed(d)}`;
};
const htmlEsc = (t) => String(t ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function sendPositionsMessage(chatId) {
  const { positions, total_positions } = await getMyPositions({ force: true });
  if (!total_positions) {
    await replyText(chatId, "📊 <b>Open Positions</b>\n\nNo open positions right now.", startKeyboard());
    return;
  }
  const c = cur$();
  const lines = positions.map((p, i) => {
    const age = p.age_minutes != null ? `${p.age_minutes}m` : "?";
    const range = p.in_range ? "🟢 in range" : `🔴 OOR ${p.minutes_out_of_range ?? 0}m`;
    return [
      `<b>${i + 1}. ${htmlEsc(p.pair)}</b>  ${range}`,
      `   Value ${c}${p.total_value_usd} · PnL ${c === "$" ? "$" : "◎"}${signed(p.pnl_usd, 4)}`,
      `   Fees ${c}${p.unclaimed_fees_usd} · Age ${age}`,
    ].join("\n");
  });
  const closeRows = positions.map((p, i) => [{ text: `❌ Close ${i + 1}. ${p.pair}`, callback_data: `start:cl:${p.position}` }]);
  await replyText(chatId, `📊 <b>Open Positions (${total_positions})</b>\n\n${lines.join("\n\n")}`, [...closeRows, ...startKeyboard()]);
}

async function sendCloseConfirm(chatId, position) {
  const { positions } = await getMyPositions({ force: true });
  const p = (positions || []).find((x) => x.position === position);
  if (!p) { await replyText(chatId, "Posisi tidak ditemukan (mungkin sudah tertutup).", startKeyboard()); return; }
  const c = cur$();
  await replyText(chatId,
    `⚠️ <b>Close paksa ${htmlEsc(p.pair)}?</b>\n\nNilai ${c}${p.total_value_usd} · PnL ${c === "$" ? "$" : "◎"}${signed(p.pnl_usd, 4)}\nPosisi ditutup, lalu token otomatis di-swap ke SOL.`,
    [[{ text: "✅ Ya, close + swap SOL", callback_data: `start:clyes:${position}` }], [{ text: "↩️ Batal", callback_data: "start:positions" }]]);
}

const _manualClosing = new Set();
async function runManualClose(chatId, position) {
  if (_manualClosing.has(position)) { await replyText(chatId, "Close untuk posisi ini sedang berjalan, tunggu sebentar."); return; }
  _manualClosing.add(position);
  try {
    await replyText(chatId, "⏳ Menutup posisi lalu swap ke SOL...");
    const res = await executeTool("close_position", { position_address: position, reason: "Manual close (tombol Telegram)" });
    if (res?.dry_run) { await replyText(chatId, "🧪 DRY RUN aktif, tidak ada transaksi dikirim.", startKeyboard()); return; }
    const ok = res && res.success !== false && !res.error && !res.blocked;
    if (!ok) { await replyText(chatId, `❌ Close gagal: ${htmlEsc(res?.error || res?.reason || "unknown")}`, startKeyboard()); return; }
    const c = config.management.solMode ? "◎" : "$";
    const swap = res.auto_swapped ? `✅ Sudah di-swap ke SOL${res.sol_received ? ` (${res.sol_received} SOL)` : ""}` : "⚠️ Swap ke SOL belum terkonfirmasi, cek wallet";
    await replyText(chatId, `✅ <b>${htmlEsc(res.pair || "Posisi")}</b> ditutup\nPnL ${c}${res.pnl_usd ?? "?"}${res.pnl_pct != null ? ` (${res.pnl_pct}%)` : ""}\n${swap}`, startKeyboard());
  } catch (e) {
    await replyText(chatId, `❌ Error: ${htmlEsc(e.message)}`).catch(() => {});
  } finally { _manualClosing.delete(position); }
}

async function sendRecapMessage(chatId) {
  const key = todayKey();
  const [y, mo, dd] = key.split("-").map(Number);
  const [daily, month, live] = await Promise.all([
    computeDaily(key),
    computeMonth(y, mo, dd),
    getMyPositions({ force: true }).catch(() => ({ positions: [], total_positions: 0 })),
  ]);
  const c = cur$();
  const ps = live.positions || [];
  const sum = (f) => ps.reduce((a, p) => a + (Number(p[f]) || 0), 0);
  const unreal = sum("pnl_usd");
  const fees = sum("unclaimed_fees_usd");
  const value = sum("total_value_usd");
  const f3 = (v) => signed(v, 3);
  const now = new Date().toLocaleTimeString("id-ID", { timeZone: REPORT_TZ, hour: "2-digit", minute: "2-digit" });
  const text = [
    `💰 <b>Live Recap</b> · ${key} ${now}`,
    "━━━━━━━━━━━━━━━━━━",
    "",
    `<b>Realized today</b>`,
    `${f3(daily.pnl_sol)} SOL (${signed(daily.pnl_usd)} USD) · ${daily.closed} closed`,
    "",
    `<b>Open now (${ps.length})</b>`,
    `Value ${c}${value.toFixed(2)}`,
    `Unrealized PnL ${c}${signed(unreal, 4)}`,
    `Unclaimed fees ${c}${fees.toFixed(4)}`,
    "",
    `<b>This month</b>`,
    `${f3(month.total_sol)} SOL (${signed(month.total_usd)} USD) realized`,
    "",
    "<i>Realized = closed positions only. Open positions are updated live.</i>",
  ].join("\n");
  await replyText(chatId, text, startKeyboard());
}

async function sendClosedPnlMessage(chatId, offset = 0) {
  let data;
  try { data = JSON.parse(fs.readFileSync(repoPath("lessons.json"), "utf8")); } catch { data = { performance: [] }; }
  const all = [...(data.performance || [])].sort((a, b) => String(b.recorded_at).localeCompare(String(a.recorded_at)));
  const PAGE = 10, c = cur$();
  const money = (v) => { const n = Number(v) || 0; return `${n >= 0 ? "+" : "-"}${c}${Math.abs(n).toFixed(2)}`; };
  const rows = startKeyboard();
  if (!all.length) {
    await replyText(chatId, "💹 <b>PNL — Posisi Closed</b>\n\nBelum ada posisi yang ditutup.", rows);
    return;
  }
  const slice = all.slice(offset, offset + PAGE);
  const dur = (m) => (m == null ? "?" : m >= 60 ? `${Math.floor(m / 60)}j ${m % 60}m` : `${m}m`);
  const when = (iso) => new Date(iso).toLocaleString("id-ID", { timeZone: REPORT_TZ, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
  const lines = slice.map((x, i) => [
    `${offset + i + 1}. ${x.pnl_usd >= 0 ? "🟢" : "🔴"} <b>${htmlEsc(x.pool_name || String(x.pool || "?").slice(0, 8))}</b>  ${money(x.pnl_usd)} (${signed(x.pnl_pct)}%)`,
    `   ${htmlEsc(String(x.close_reason || "-").slice(0, 60))} · ⏱ ${dur(x.minutes_held)} · fee ${c}${Number(x.fees_earned_usd || 0).toFixed(2)}`,
    `   🕒 ${when(x.recorded_at)}`,
  ].join("\n"));
  const resetAt = data.pnl_reset_at || null;
  const base = resetAt ? all.filter((x) => String(x.recorded_at || "") >= resetAt) : all;
  const total = base.reduce((a, x) => a + (Number(x.pnl_usd) || 0), 0);
  const wins = base.filter((x) => x.pnl_usd > 0).length;
  const wr = base.length ? Math.round((wins / base.length) * 100) : 0;
  const text = [
    `💹 <b>PNL — Posisi Closed</b> (${offset + 1}–${offset + slice.length} dari ${all.length})`,
    "━━━━━━━━━━━━━━━━━━",
    "",
    lines.join("\n\n"),
    "",
    `<b>Total ${resetAt ? "sejak reset" : "semua"}:</b> ${money(total)} · ${base.length} posisi · win ${wr}%`,
    "",
    "<i>Tekan nomor di bawah untuk kartu PNL / replay per posisi.</i>",
  ].join("\n");
  const numRows = [];
  slice.forEach((x, i) => {
    if (!x.position) return;
    if (i % 5 === 0) numRows.push([]);
    numRows[numRows.length - 1].push({ text: `${offset + i + 1}`, callback_data: `start:pnlp:${x.position}` });
  });
  const rowsWithNum = [...numRows, ...rows];
  const kb = offset + PAGE < all.length ? [[{ text: `⬇️ Lebih lama (${offset + PAGE + 1}–${Math.min(all.length, offset + PAGE * 2)})`, callback_data: `start:pnl:${offset + PAGE}` }], ...rowsWithNum] : rowsWithNum;
  await replyText(chatId, text, kb);
}

async function sendPnlChart(chatId) {
  const os = await import("os");
  const cp = await import("child_process");
  const { promisify } = await import("util");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pnlchart-"));
  try {
    const outFile = path.join(tmp, "chart.png");
    const r = await promisify(cp.execFile)(process.env.PNL_PYTHON || "python3", [repoPath("pnl-report/aniki_chart.py"), outFile], { timeout: 60_000 });
    const m = /trades (\d+) total (-?[\d.]+)/.exec(String(r.stdout || ""));
    const trades = m ? Number(m[1]) : 0, net = m ? Number(m[2]) : 0;
    const img = fs.readFileSync(outFile);
    const cap = `${net >= 0 ? "🟢" : "🔴"} <b>ANIKI</b> — PnL 30 hari terakhir\nNet <b>${net >= 0 ? "+" : "-"}$${Math.abs(net).toFixed(2)}</b> · ${trades} posisi`;
    if (chatId) await replyPhoto(chatId, img, cap, startKeyboard());
    else await sendReportPhoto(img, cap);
  } catch (e) {
    log("pnl_chart_error", String(e.message || e).slice(0, 200));
    if (chatId) await sendPnlCard(chatId);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function sendPnlCard(chatId) {
  let data;
  try { data = JSON.parse(fs.readFileSync(repoPath("lessons.json"), "utf8")); } catch { data = { performance: [] }; }
  const resetAt = data.pnl_reset_at || null;
  const all = data.performance || [];
  const base = resetAt ? all.filter((x) => String(x.recorded_at || "") >= resetAt) : all;
  if (!base.length) {
    await replyText(chatId, "🖼 <b>Kartu PNL</b>\n\nBelum ada posisi closed untuk dibuatkan kartu.", startKeyboard());
    return;
  }
  const wins = base.filter((x) => Number(x.pnl_usd) > 0), losses = base.filter((x) => Number(x.pnl_usd) < 0);
  const sum = (arr) => arr.reduce((a, x) => a + (Number(x.pnl_usd) || 0), 0);
  const nameOf = (x) => x.pool_name || String(x.pool || "?").slice(0, 8);
  const best = wins.length ? wins.reduce((m, x) => (x.pnl_usd > m.pnl_usd ? x : m)) : null;
  const worst = losses.length ? losses.reduce((m, x) => (x.pnl_usd < m.pnl_usd ? x : m)) : null;
  const net = sum(base);
  const payload = {
    cur: cur$(),
    wins: wins.length, losses: losses.length,
    win_usd: sum(wins), loss_usd: sum(losses), net,
    best: best ? { name: nameOf(best), usd: best.pnl_usd } : null,
    worst: worst ? { name: nameOf(worst), usd: worst.pnl_usd } : null,
    total: base.length,
    winrate: Math.round((wins.length / base.length) * 100),
    period: resetAt ? "SEJAK RESET" : "SEMUA WAKTU",
  };
  const os = await import("os");
  const cp = await import("child_process");
  const { promisify } = await import("util");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pnlcard-"));
  try {
    const inFile = path.join(tmp, "data.json"), outFile = path.join(tmp, "card.jpg");
    fs.writeFileSync(inFile, JSON.stringify(payload));
    await promisify(cp.execFile)(process.env.PNL_PYTHON || "python3", [repoPath("pnl-report/aniki_card.py"), inFile, outFile], { timeout: 60_000 });
    const img = fs.readFileSync(outFile);
    const c = cur$();
    const cap = `${net >= 0 ? "🟢" : "🔴"} <b>DLMM Scalping Aniki</b> — Daily PnL\nNet <b>${net >= 0 ? "+" : "-"}${c}${Math.abs(net).toFixed(2)}</b> · ${payload.total} posisi · win ${payload.winrate}%`;
    const ok = await replyPhoto(chatId, img, cap, startKeyboard());
    if (!ok) await replyText(chatId, "Gagal mengirim gambar (cek log telegram_error).", startKeyboard());
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const _closeTxCache = new Map();
async function resolveCloseTx(position) {
  if (_closeTxCache.has(position)) return _closeTxCache.get(position);
  try {
    const rpc = process.env.RPC_URL;
    if (!rpc) return null;
    const res = await fetch(rpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSignaturesForAddress", params: [position, { limit: 20 }] }),
      signal: AbortSignal.timeout(12_000),
    });
    const j = await res.json();
    const list = Array.isArray(j?.result) ? j.result : [];
    const ok = list.find((x) => !x.err);
    const sig = ok?.signature || null;
    if (sig) _closeTxCache.set(position, sig);
    return sig;
  } catch { return null; }
}

function findClosedByPosition(pos) {
  let data;
  try { data = JSON.parse(fs.readFileSync(repoPath("lessons.json"), "utf8")); } catch { return null; }
  return (data.performance || []).find((x) => x.position === pos) || null;
}

function closedPosKeyboard(x) {
  const rows = [[
    { text: "🖼 PNL Picture", callback_data: `start:pnlpic:${x.position}` },
    { text: "🎬 Replay (Metlex)", url: "https://www.metlex.io/pnl-cards" },
  ], [{ text: "⬅️ Daftar closed", callback_data: "start:pnl" }]];
  return rows;
}

async function sendClosedPosDetail(chatId, pos) {
  const x = findClosedByPosition(pos);
  if (!x) { await replyText(chatId, "Posisi tidak ditemukan di riwayat.", startKeyboard()); return; }
  const c = cur$();
  const money = (v) => { const n = Number(v) || 0; return `${n >= 0 ? "+" : "-"}${c}${Math.abs(n).toFixed(2)}`; };
  const dur = (m) => (m == null ? "?" : m >= 60 ? `${Math.floor(m / 60)}j ${m % 60}m` : `${m}m`);
  const when = new Date(x.recorded_at).toLocaleString("id-ID", { timeZone: REPORT_TZ, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
  const txSig = (await resolveCloseTx(x.position)) || null;
  const link = txSig ? `https://solscan.io/tx/${txSig}` : `https://solscan.io/account/${x.position}`;
  const text = [
    `${x.pnl_usd >= 0 ? "🟢" : "🔴"} <b>${htmlEsc(x.pool_name || String(x.pool || "?").slice(0, 8))}</b> — ${money(x.pnl_usd)} (${signed(x.pnl_pct)}%)`,
    `${htmlEsc(String(x.close_reason || "-").slice(0, 80))}`,
    `⏱ ${dur(x.minutes_held)} · fee ${c}${Number(x.fees_earned_usd || 0).toFixed(2)} · 🕒 ${when}`,
    "",
    txSig ? "<b>ID transaksi close</b> (tekan untuk menyalin, lalu tempel di Metlex):" : "<b>ID transaksi close tidak ditemukan</b> dari RPC. Coba lagi sebentar lagi.",
    ...(txSig ? [`<code>${txSig}</code>`] : []),
    "",
    "<i>Replay: buka Metlex lewat tombol, lalu tempel link di atas pada kolom transaksi.</i>",
  ].join("\n");
  await replyText(chatId, text, closedPosKeyboard(x));
}

async function sendClosedPosPicture(chatId, pos) {
  const x = findClosedByPosition(pos);
  if (!x) { await replyText(chatId, "Posisi tidak ditemukan di riwayat.", startKeyboard()); return; }
  const pnl = Number(x.pnl_usd) || 0;
  const name = x.pool_name || String(x.pool || "?").slice(0, 8);
  const payload = {
    cur: cur$(),
    wins: pnl > 0 ? 1 : 0, losses: pnl < 0 ? 1 : 0,
    win_usd: pnl > 0 ? pnl : 0, loss_usd: pnl < 0 ? pnl : 0, net: pnl,
    best: pnl > 0 ? { name, usd: pnl } : null,
    worst: pnl < 0 ? { name, usd: pnl } : null,
    total: 1, winrate: pnl > 0 ? 100 : 0,
    label: name,
    subtitle: `${String(x.close_reason || "closed").toUpperCase().slice(0, 36)}  •  ${x.minutes_held ?? "?"} MENIT  •  PNL ${signed(x.pnl_pct)}%`,
  };
  const os = await import("os");
  const cp = await import("child_process");
  const { promisify } = await import("util");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pnlpos-"));
  try {
    const inFile = path.join(tmp, "data.json"), outFile = path.join(tmp, "card.jpg");
    fs.writeFileSync(inFile, JSON.stringify(payload));
    await promisify(cp.execFile)(process.env.PNL_PYTHON || "python3", [repoPath("pnl-report/aniki_card.py"), inFile, outFile], { timeout: 60_000 });
    const c = cur$();
    const cap = `${pnl >= 0 ? "🟢" : "🔴"} <b>${htmlEsc(name)}</b> ${pnl >= 0 ? "+" : "-"}${c}${Math.abs(pnl).toFixed(2)} (${signed(x.pnl_pct)}%)`;
    const ok = await replyPhoto(chatId, fs.readFileSync(outFile), cap, closedPosKeyboard(x));
    if (!ok) await replyText(chatId, "Gagal mengirim gambar (cek log telegram_error).", closedPosKeyboard(x));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function handleMenuCommand(msg, text) {
  const chatId = msg?.chat?.id;
  if (!chatId) return false;
  const cmd = text.split(/[\s@]/)[0];
  const isCb = !!msg.isCallback;
  const ack = () => (isCb ? answerCallbackQuery(msg.callbackQueryId).catch(() => {}) : null);
  try {
    if (cmd === "/start") { await sendStartMessage(chatId); return true; }
    if (cmd === "/positions" || text === "start:positions") { await ack(); await sendPositionsMessage(chatId); return true; }
    if (text.startsWith("start:clyes:")) { await ack(); await runManualClose(chatId, text.slice("start:clyes:".length)); return true; }
    if (text.startsWith("start:cl:")) { await ack(); await sendCloseConfirm(chatId, text.slice("start:cl:".length)); return true; }
    if (cmd === "/recap" || text === "start:recap") { await ack(); await sendRecapMessage(chatId); return true; }
    if (text.startsWith("start:pnlpic:")) { await ack(); await sendClosedPosPicture(chatId, text.slice("start:pnlpic:".length)); return true; }
    if (text.startsWith("start:pnlp:")) { await ack(); await sendClosedPosDetail(chatId, text.slice("start:pnlp:".length)); return true; }
    if (cmd === "/pnlcard" || text === "start:pnlimg") { await ack(); await sendPnlChart(chatId); return true; }
    if (cmd === "/closed" || cmd === "/pnlclosed" || text.startsWith("start:pnl")) {
      await ack();
      const off = Math.max(0, parseInt(text.split(":")[2], 10) || 0);
      await sendClosedPnlMessage(chatId, off);
      return true;
    }
  } catch (e) {
    await replyText(chatId, `Error: ${htmlEsc(e.message)}`).catch(() => {});
    return true;
  }
  return false;
}

async function telegramHandler(msg) {
  const text = msg?.text?.trim();
  if (!text) return;
  if (msg?.isCallback && text.startsWith("cfg:")) {
    try {
      await applySettingsMenuCallback(msg);
    } catch (e) {
      await answerCallbackQuery(msg.callbackQueryId, e.message).catch(() => {});
    }
    return;
  }
  if (await handleMenuCommand(msg, text)) return;
  if (text === "/settings" || text === "/menu" || text === "/configmenu") {
    await showSettingsMenu().catch((e) => sendMessage(`Settings error: ${e.message}`).catch(() => {}));
    return;
  }
  if (_managementBusy || _screeningBusy || busy) {
    if (_telegramQueue.length < 5) {
      _telegramQueue.push(msg);
      sendMessage(`⏳ Queued (${_telegramQueue.length} in queue): "${text.slice(0, 60)}"`).catch(() => {});
    } else {
      sendMessage("Queue is full (5 messages). Wait for the agent to finish.").catch(() => {});
    }
    return;
  }

  if (text === "/briefing") {
    try {
      const briefing = await generateBriefing();
      await sendHTML(briefing);
    } catch (e) {
      await sendMessage(`Error: ${e.message}`).catch(() => {});
    }
    return;
  }

  if (text === "/pnl" || text.startsWith("/pnl ")) {
    // /pnl → kirim laporan kemarin sekarang juga; /pnl 2026-10-10 → tanggal tertentu
    const arg = text.split(/\s+/)[1];
    if (arg && !/^\d{4}-\d{2}-\d{2}$/.test(arg)) {
      await sendMessage("Format: /pnl atau /pnl YYYY-MM-DD").catch(() => {});
      return;
    }
    try {
      await runPnlReport(arg ? { key: arg } : {});
    } catch (e) {
      await sendMessage(`Error: ${e.message}`).catch(() => {});
    }
    return;
  }

  if (text === "/tim" || text === "/team") {
    await sendHTML(teamText()).catch(() => {});
    return;
  }

  if (text === "/help") {
    await sendMessage(formatHelpText()).catch(() => {});
    return;
  }

  if (text === "/wallet" || text === "/status") {
    try {
      const [wallet, positions] = await Promise.all([getWalletBalances(), getMyPositions({ force: true })]);
      const suffix = text === "/status" && positions.total_positions
        ? `\n\nUse /positions for the numbered list.`
        : "";
      await sendMessage(`${formatWalletStatus(wallet, positions)}${suffix}`).catch(() => {});
    } catch (e) {
      await sendMessage(`Error: ${e.message}`).catch(() => {});
    }
    return;
  }

  if (text === "/config") {
    await sendMessage(formatConfigSnapshot()).catch(() => {});
    return;
  }

  const poolMatch = text.match(/^\/pool\s+(\d+)$/i);
  if (poolMatch) {
    try {
      const idx = parseInt(poolMatch[1]) - 1;
      const { positions } = await getMyPositions({ force: true });
      if (idx < 0 || idx >= positions.length) { await sendMessage("Invalid number. Use /positions first."); return; }
      const pos = positions[idx];
      await sendMessage([
        `${idx + 1}. ${pos.pair}`,
        `Pool: ${pos.pool}`,
        `Position: ${pos.position}`,
        `Range: ${pos.lower_bin} → ${pos.upper_bin} | active ${pos.active_bin}`,
        `PnL: ${pos.pnl_pct ?? "?"}% | fees: ${config.management.solMode ? "◎" : "$"}${pos.unclaimed_fees_usd ?? "?"}`,
        `Value: ${config.management.solMode ? "◎" : "$"}${pos.total_value_usd ?? "?"}`,
        `Age: ${pos.age_minutes ?? "?"}m | ${pos.in_range ? "IN RANGE" : `OOR ${pos.minutes_out_of_range ?? 0}m`}`,
        pos.instruction ? `Note: ${pos.instruction}` : null,
      ].filter(Boolean).join("\n"));
    } catch (e) {
      await sendMessage(`Error: ${e.message}`).catch(() => {});
    }
    return;
  }

  const closeMatch = text.match(/^\/close\s+(\d+)$/i);
  if (closeMatch) {
    try {
      const idx = parseInt(closeMatch[1]) - 1;
      const { positions } = await getMyPositions({ force: true });
      if (idx < 0 || idx >= positions.length) { await sendMessage("Invalid number. Use /positions first."); return; }
      const pos = positions[idx];
      await sendMessage(`Closing ${pos.pair}...`);
      const result = await closePosition({ position_address: pos.position });
      try { if (result && result.success !== false) globalThis.__tradeNotify?.("close_position", { position_address: pos.position, reason: result?.reason || result?.close_reason || "auto close" }, result); } catch {}
      if (result.success) {
        const closeTxs = result.close_txs?.length ? result.close_txs : result.txs;
        const claimNote = result.claim_txs?.length ? `\nClaim txs: ${result.claim_txs.join(", ")}` : "";
        await sendMessage(`✅ Closed ${pos.pair}\nPnL: ${config.management.solMode ? "◎" : "$"}${result.pnl_usd ?? "?"} | close txs: ${closeTxs?.join(", ") || "n/a"}${claimNote}`);
      } else {
        await sendMessage(`❌ Close failed: ${JSON.stringify(result)}`);
      }
    } catch (e) { await sendMessage(`Error: ${e.message}`).catch(() => {}); }
    return;
  }

  if (text === "/closeall") {
    try {
      const { positions } = await getMyPositions({ force: true });
      if (!positions.length) { await sendMessage("No open positions."); return; }
      await sendMessage(`Closing ${positions.length} position(s)...`);
      const results = [];
      for (const pos of positions) {
        try {
          const result = await closePosition({ position_address: pos.position });
      try { if (result && result.success !== false) globalThis.__tradeNotify?.("close_position", { position_address: pos.position, reason: result?.reason || result?.close_reason || "auto close" }, result); } catch {}
          results.push(`${pos.pair}: ${result.success ? "closed" : `failed (${result.error || "unknown"})`}`);
        } catch (error) {
          results.push(`${pos.pair}: failed (${error.message})`);
        }
      }
      await sendMessage(`Close-all finished.\n\n${results.join("\n")}`).catch(() => {});
    } catch (e) {
      await sendMessage(`Error: ${e.message}`).catch(() => {});
    }
    return;
  }

  const setMatch = text.match(/^\/set\s+(\d+)\s+(.+)$/i);
  if (setMatch) {
    try {
      const idx = parseInt(setMatch[1]) - 1;
      const note = setMatch[2].trim();
      const { positions } = await getMyPositions({ force: true });
      if (idx < 0 || idx >= positions.length) { await sendMessage("Invalid number. Use /positions first."); return; }
      const pos = positions[idx];
      setPositionInstruction(pos.position, note);
      await sendMessage(`✅ Note set for ${pos.pair}:\n"${note}"`);
    } catch (e) { await sendMessage(`Error: ${e.message}`).catch(() => {}); }
    return;
  }

  const setCfgMatch = text.match(/^\/setcfg\s+([A-Za-z0-9_]+)\s+(.+)$/i);
  if (setCfgMatch) {
    try {
      const key = setCfgMatch[1];
      const value = parseConfigValue(setCfgMatch[2]);
      const result = await executeTool("update_config", {
        changes: { [key]: value },
        reason: "Telegram slash command /setcfg",
      });
      if (!result?.success) {
        await sendMessage(`Config update failed.\nUnknown: ${(result?.unknown || []).join(", ") || "none"}`).catch(() => {});
        return;
      }
      await sendMessage(`✅ Updated ${key} = ${JSON.stringify(value)}`).catch(() => {});
    } catch (e) {
      await sendMessage(`Error: ${e.message}`).catch(() => {});
    }
    return;
  }

  if (text === "/screen") {
    try {
      await sendMessage(await runDeterministicScreen(5)).catch(() => {});
    } catch (e) {
      await sendMessage(`Error: ${e.message}`).catch(() => {});
    }
    return;
  }

  if (text === "/candidates") {
    await sendMessage(describeLatestCandidates(5)).catch(() => {});
    return;
  }

  const deployMatch = text.match(/^\/deploy\s+(\d+)$/i);
  if (deployMatch) {
    try {
      const idx = parseInt(deployMatch[1]) - 1;
      const { candidate, result, deployAmount, binsBelow } = await deployLatestCandidate(idx);
      const coverage = result.range_coverage
        ? `Range: ${fmtPct(result.range_coverage.downside_pct)} downside | ${fmtPct(result.range_coverage.upside_pct)} upside`
        : `Strategy: ${config.strategy.strategy} | binsBelow: ${binsBelow}`;
      await sendMessage([
        `✅ Deployed ${candidate.name}`,
        `Pool: ${candidate.pool}`,
        `Amount: ${deployAmount} SOL`,
        coverage,
        `Position: ${result.position || "n/a"}`,
        result.txs?.length ? `Tx: ${result.txs[0]}` : null,
      ].filter(Boolean).join("\n")).catch(() => {});
    } catch (e) {
      await sendMessage(`Error: ${e.message}`).catch(() => {});
    }
    return;
  }

  if (text === "/pause") {
    stopCronJobs();
    cronStarted = false;
    await sendMessage("⏸ Paused autonomous cycles. Telegram control still works. Use /resume to start again.").catch(() => {});
    return;
  }

  if (text === "/resume") {
    if (!cronStarted) {
      cronStarted = true;
      timers.managementLastRun = Date.now();
      timers.screeningLastRun = Date.now();
      startCronJobs();
      await sendMessage("▶️ Autonomous cycles resumed.").catch(() => {});
    } else {
      await sendMessage("Autonomous cycles are already running.").catch(() => {});
    }
    return;
  }

  if (text === "/hive" || text === "/hive pull") {
    try {
      const enabled = isHiveMindEnabled();
      const agentId = ensureAgentId();
      if (!enabled) {
        await sendMessage(`HiveMind: disabled\nAgent ID: ${agentId}\nSet hiveMindApiKey to connect.`).catch(() => {});
        return;
      }
      const isManualPull = text === "/hive pull";
      const pullMode = getHiveMindPullMode();
      const [registerResult, lessons, presets] = await Promise.all([
        registerHiveMindAgent({ reason: isManualPull ? "telegram_pull" : "telegram_status" }),
        (pullMode === "auto" || isManualPull) ? pullHiveMindLessons(12) : Promise.resolve(null),
        (pullMode === "auto" || isManualPull) ? pullHiveMindPresets() : Promise.resolve(null),
      ]);
      await sendMessage([
        "HiveMind: enabled",
        `Agent ID: ${agentId}`,
        `URL: ${config.hiveMind.url}`,
        `Pull mode: ${pullMode}`,
        `Register: ${registerResult ? "ok" : "warn"}`,
        `Shared lessons: ${Array.isArray(lessons) ? lessons.length : (pullMode === "manual" ? "manual" : 0)}`,
        `Presets: ${Array.isArray(presets) ? presets.length : (pullMode === "manual" ? "manual" : 0)}`,
        isManualPull ? "Manual pull: completed" : null,
      ].join("\n")).catch(() => {});
    } catch (e) {
      await sendMessage(`HiveMind error: ${e.message}`).catch(() => {});
    }
    return;
  }

  busy = true;
  let liveMessage = null;
  try {
    log("telegram", `Incoming: ${text}`);
    const hasCloseIntent = /\bclose\b|\bsell\b|\bexit\b|\bwithdraw\b/i.test(text);
    const isDeployRequest = !hasCloseIntent && /\bdeploy\b|\bopen position\b|\blp into\b|\badd liquidity\b/i.test(text);
    const agentRole = isDeployRequest ? "SCREENER" : "GENERAL";
    const agentModel = agentRole === "SCREENER" ? config.llm.screeningModel : config.llm.generalModel;
    liveMessage = await createLiveMessage("🤖 Live Update", `Request: ${text.slice(0, 240)}`);
    const { content } = await agentLoop(text, config.llm.maxSteps, sessionHistory, agentRole, agentModel, null, {
      interactive: true,
      onToolStart: async ({ name }) => { await liveMessage?.toolStart(name); },
      onToolFinish: async ({ name, result, success }) => { await liveMessage?.toolFinish(name, result, success); },
    });
    appendHistory(text, content);
    if (liveMessage) await liveMessage.finalize(stripThink(content));
    else await sendAsAgent(isDeployRequest ? "SCOUT" : "LAPORAN", stripThink(content));
  } catch (e) {
    if (liveMessage) await liveMessage.fail(e.message).catch(() => {});
    else await sendMessage(`Error: ${e.message}`).catch(() => {});
  } finally {
    busy = false;
    refreshPrompt();
    drainTelegramQueue().catch(() => {});
  }
}

function fmtPct(value) {
  const n = Number(value);
  return Number.isFinite(n) ? `${n.toFixed(2)}%` : "?";
}

function getLoneCandidateSkipReason({ pool, sw, n, ti } = {}) {
  if (!pool) return "missing candidate data";
  const tokenInfo = ti || {};
  const hasNarrative = !!n?.narrative;
  // Degen Score is the conviction signal for a solo deploy. Smart wallet is NO LONGER a
  // gate here — it's a confidence boost surfaced to the LLM, not a requirement.
  const degen = degenScore(pool, config.opportunity);
  const degenStrong = degen >= (config.screening.loneCandidateMinDegen ?? 50);
  const globalFeesSol = Number(tokenInfo.global_fees_sol ?? pool.gmgn_total_fee_sol);
  const top10Pct = Number(tokenInfo.audit?.top_holders_pct ?? pool.gmgn_token_info_top10_pct ?? pool.gmgn_top10_holder_pct);
  const botPct = Number(tokenInfo.audit?.bot_holders_pct ?? pool.gmgn_bot_degen_pct);

  // Hard fundamental gates — no override.
  if (Number.isFinite(globalFeesSol) && globalFeesSol < config.screening.minTokenFeesSol) {
    return `token fees ${globalFeesSol} SOL below minimum ${config.screening.minTokenFeesSol} SOL`;
  }
  if (Number.isFinite(top10Pct) && top10Pct > config.screening.maxTop10Pct) {
    return `top10 concentration ${top10Pct}% above maximum ${config.screening.maxTop10Pct}%`;
  }
  if (Number.isFinite(botPct) && botPct > config.screening.maxBotHoldersPct) {
    return `bot holders ${botPct}% above maximum ${config.screening.maxBotHoldersPct}%`;
  }

  // PVP conflict needs strong conviction (degen) to deploy solo.
  if (pool.is_pvp && !degenStrong) {
    return `PVP symbol conflict without strong degen conviction (degen ${degen.toFixed(1)} < ${config.screening.loneCandidateMinDegen ?? 50})`;
  }
  // Conviction: a solo deploy needs a narrative OR a strong degen score.
  if (!hasNarrative && !degenStrong) {
    return `only candidate has no narrative and weak degen score (${degen.toFixed(1)} < ${config.screening.loneCandidateMinDegen ?? 50})`;
  }
  return null;
}

function computeBinsBelow(volatility) {
  const parsedVolatility = Number(volatility);
  if (!Number.isFinite(parsedVolatility) || parsedVolatility <= 0) {
    throw new Error(`Invalid volatility ${volatility ?? "unknown"} — refusing volatility-scaled deploy.`);
  }
  const lo = config.strategy.minBinsBelow;
  const hi = config.strategy.maxBinsBelow;
  return Math.max(lo, Math.min(hi, Math.round(lo + (parsedVolatility / 5) * (hi - lo))));
}

// Register restarter — when update_config changes intervals, running cron jobs get replaced
registerCronRestarter(() => { if (cronStarted) startCronJobs(); });

if (isMain && isTTY) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: buildPrompt(),
  });
  _ttyInterface = rl;

  // Update prompt countdown every 10 seconds
  setInterval(() => {
    if (!busy) {
      rl.setPrompt(buildPrompt());
      rl.prompt(true); // true = preserve current line
    }
  }, 10_000);

  function launchCron() {
    if (!cronStarted) {
      cronStarted = true;
      // Seed timers so countdown starts from now
      timers.managementLastRun = Date.now();
      timers.screeningLastRun = Date.now();
      startCronJobs();
      console.log("Autonomous cycles are now running.\n");
      rl.setPrompt(buildPrompt());
      rl.prompt(true);
    }
  }

  async function runBusy(fn) {
    if (busy) { console.log("Agent is busy, please wait..."); rl.prompt(); return; }
    busy = true; rl.pause();
    try { await fn(); }
    catch (e) { console.error(`Error: ${e.message}`); }
    finally { busy = false; rl.setPrompt(buildPrompt()); rl.resume(); rl.prompt(); }
  }

  // ── Startup: show wallet + top candidates ──
  console.log(`
╔═══════════════════════════════════════════╗
║         DLMM LP Agent — Ready             ║
╚═══════════════════════════════════════════╝
`);

  console.log("Fetching wallet and top pool candidates...\n");

  busy = true;
  try {
    const [wallet, positions, { candidates, total_eligible, total_screened }] = await Promise.all([
      getWalletBalances(),
      getMyPositions({ force: true }),
      getTopCandidates({ limit: 5 }),
    ]);

    setLatestCandidates(candidates);

    console.log(`Wallet:    ${wallet.sol} SOL  ($${wallet.sol_usd})  |  SOL price: $${wallet.sol_price}`);
    console.log(`Positions: ${positions.total_positions} open\n`);

    if (positions.total_positions > 0) {
      console.log("Open positions:");
      for (const p of positions.positions) {
        const status = p.in_range ? "in-range ✓" : "OUT OF RANGE ⚠";
        console.log(`  ${p.pair.padEnd(16)} ${status}  fees: $${p.unclaimed_fees_usd}`);
      }
      console.log();
    }

    console.log(`Top pools (${total_eligible} eligible from ${total_screened} screened):\n`);
    console.log(formatCandidates(candidates));

  } catch (e) {
    console.error(`Startup fetch failed: ${e.message}`);
  } finally {
    busy = false;
  }

  // Always start autonomous cycles on launch
  launchCron();
  maybeRunMissedBriefing().catch(() => { });

  startPolling(telegramHandler);

  startMiniApp({ getStatus: () => ({ SCOUT: { busy: _screeningBusy }, POSISI: { busy: _managementBusy } }) });
  setMiniAppButton(process.env.MINIAPP_URL).catch(() => { });

  console.log(`
Commands:
  1 / 2 / 3 ...  Deploy ${DEPLOY} SOL into that pool
  auto           Let the agent pick and deploy automatically
  /status        Refresh wallet + positions
  /candidates    Refresh top pool list
  /briefing      Show morning briefing (last 24h)
  /learn         Study top LPers from the best current pool and save lessons
  /learn <addr>  Study top LPers from a specific pool address
  /thresholds    Show current screening thresholds + performance stats
  /evolve        Manually trigger threshold evolution from performance data
  /stop          Shut down
`);

  rl.prompt();

  rl.on("line", async (line) => {
    const input = line.trim();
    if (!input) { rl.prompt(); return; }

    // ── Number pick: deploy into pool N ─────
    const pick = parseInt(input);
    const latest = getLatestCandidatesMeta().candidates;
    if (!isNaN(pick) && pick >= 1 && pick <= latest.length) {
      await runBusy(async () => {
        const pool = latest[pick - 1];
        console.log(`\nDeploying ${DEPLOY} SOL into ${pool.name}...\n`);
        const { content: reply } = await agentLoop(
          `Deploy ${DEPLOY} SOL into pool ${pool.pool} (${pool.name}). Call get_active_bin first then deploy_position. Report result.`,
          config.llm.maxSteps,
          [],
          "SCREENER"
        );
        console.log(`\n${reply}\n`);
        launchCron();
      });
      return;
    }

    // ── auto: agent picks and deploys ───────
    if (input.toLowerCase() === "auto") {
      await runBusy(async () => {
        console.log("\nAgent is picking and deploying...\n");
        const { content: reply } = await agentLoop(
          `get_top_candidates and deploy only if a candidate is clearly worth it. If there is only one weak candidate, report NO DEPLOY. For a valid deploy, use amount_y=${DEPLOY}, amount_x=0, bins_above=0, and bins_below from positive volatility. Execute now, don't ask.`,
          config.llm.maxSteps,
          [],
          "SCREENER"
        );
        console.log(`\n${reply}\n`);
        launchCron();
      });
      return;
    }

    // ── go: start cron without deploying ────
    if (input.toLowerCase() === "go") {
      launchCron();
      rl.prompt();
      return;
    }

    // ── Slash commands ───────────────────────
    if (input === "/stop") { await shutdown("user command"); return; }

    if (input === "/status") {
      await runBusy(async () => {
        const [wallet, positions] = await Promise.all([getWalletBalances(), getMyPositions({ force: true })]);
        console.log(`\nWallet: ${wallet.sol} SOL  ($${wallet.sol_usd})`);
        console.log(`Positions: ${positions.total_positions}`);
        for (const p of positions.positions) {
          const status = p.in_range ? "in-range ✓" : "OUT OF RANGE ⚠";
          console.log(`  ${p.pair.padEnd(16)} ${status}  fees: ${config.management.solMode ? "◎" : "$"}${p.unclaimed_fees_usd}`);
        }
        console.log();
      });
      return;
    }

    if (input === "/briefing") {
      await runBusy(async () => {
        const briefing = await generateBriefing();
        console.log(`\n${briefing.replace(/<[^>]*>/g, "")}\n`);
      });
      return;
    }

    if (input === "/candidates") {
      await runBusy(async () => {
        const { candidates, total_eligible, total_screened } = await getTopCandidates({ limit: 5 });
        setLatestCandidates(candidates);
        console.log(`\nTop pools (${total_eligible} eligible from ${total_screened} screened):\n`);
        console.log(formatCandidates(candidates));
        console.log();
      });
      return;
    }

    if (input === "/thresholds") {
      const s = config.screening;
      console.log("\nCurrent screening thresholds:");
      console.log(`  minFeeActiveTvlRatio: ${s.minFeeActiveTvlRatio}`);
      console.log(`  minOrganic:           ${s.minOrganic}`);
      console.log(`  minHolders:           ${s.minHolders}`);
      console.log(`  minTvl:               ${s.minTvl}`);
      console.log(`  maxTvl:               ${s.maxTvl}`);
      console.log(`  minVolume:            ${s.minVolume}`);
      console.log(`  minTokenFeesSol:      ${s.minTokenFeesSol}`);
      console.log(`  maxBotHoldersPct:     ${s.maxBotHoldersPct}`);
      console.log(`  maxTop10Pct:          ${s.maxTop10Pct}`);
      console.log(`  timeframe:            ${s.timeframe}`);
      const perf = getPerformanceSummary();
      if (perf) {
        console.log(`\n  Based on ${perf.total_positions_closed} closed positions`);
        console.log(`  Win rate: ${perf.win_rate_pct}%  |  Avg PnL: ${perf.avg_pnl_pct}%`);
      } else {
        console.log("\n  No closed positions yet — thresholds are preset defaults.");
      }
      console.log();
      rl.prompt();
      return;
    }

    if (input.startsWith("/learn")) {
      await runBusy(async () => {
        const parts = input.split(" ");
        const poolArg = parts[1] || null;

        let poolsToStudy = [];

        if (poolArg) {
          poolsToStudy = [{ pool: poolArg, name: poolArg }];
        } else {
          // Fetch top 10 candidates across all eligible pools
          console.log("\nFetching top pool candidates to study...\n");
          const { candidates } = await getTopCandidates({ limit: 10 });
          if (!candidates.length) {
            console.log("No eligible pools found to study.\n");
            return;
          }
          poolsToStudy = candidates.map((c) => ({ pool: c.pool, name: c.name }));
        }

        console.log(`\nStudying top LPers across ${poolsToStudy.length} pools...\n`);
        for (const p of poolsToStudy) console.log(`  • ${p.name || p.pool}`);
        console.log();

        const poolList = poolsToStudy
          .map((p, i) => `${i + 1}. ${p.name} (${p.pool})`)
          .join("\n");

        const { content: reply } = await agentLoop(
          `Study top LPers across these ${poolsToStudy.length} pools by calling study_top_lpers for each:

${poolList}

For each pool, call study_top_lpers then move to the next. After studying all pools:
1. Identify patterns that appear across multiple pools (hold time, scalping vs holding, win rates).
2. Note pool-specific patterns where behaviour differs significantly.
3. Derive 4-8 concrete, actionable lessons using add_lesson. Prioritize cross-pool patterns — they're more reliable.
4. Summarize what you learned.

Focus on: hold duration, entry/exit timing, what win rates look like, whether scalpers or holders dominate.`,
          config.llm.maxSteps,
          [],
          "GENERAL"
        );
        console.log(`\n${reply}\n`);
      });
      return;
    }

    if (input === "/evolve") {
      await runBusy(async () => {
        const perf = getPerformanceSummary();
        if (!perf || perf.total_positions_closed < 5) {
          const needed = 5 - (perf?.total_positions_closed || 0);
          console.log(`\nNeed at least 5 closed positions to evolve. ${needed} more needed.\n`);
          return;
        }
        const fs = await import("fs");
        const lessonsData = JSON.parse(fs.default.readFileSync(repoPath("lessons.json"), "utf8"));
        const result = evolveThresholds(lessonsData.performance, config);
        if (!result || Object.keys(result.changes).length === 0) {
          console.log("\nNo threshold changes needed — current settings already match performance data.\n");
        } else {
          reloadScreeningThresholds();
          console.log("\nThresholds evolved:");
          for (const [key, val] of Object.entries(result.changes)) {
            console.log(`  ${key}: ${result.rationale[key]}`);
          }
          console.log("\nSaved to user-config.json. Applied immediately.\n");
        }
      });
      return;
    }

    // ── Free-form chat ───────────────────────
    await runBusy(async () => {
      log("user", input);
      const { content } = await agentLoop(input, config.llm.maxSteps, sessionHistory, "GENERAL", config.llm.generalModel, null, { interactive: true });
      appendHistory(input, content);
      console.log(`\n${content}\n`);
    });
  });

  rl.on("close", () => shutdown("stdin closed"));

} else if (isMain) {
  // Non-TTY: start immediately
  log("startup", "Non-TTY mode — starting cron cycles immediately.");
  startCronJobs();
  maybeRunMissedBriefing().catch(() => { });
  startPolling(telegramHandler);
  // Mini App harus ikut jalan di mode non-TTY (PM2), bukan hanya di mode terminal.
  startMiniApp({ getStatus: () => ({ SCOUT: { busy: _screeningBusy }, POSISI: { busy: _managementBusy } }) });
  setMiniAppButton(process.env.MINIAPP_URL).catch(() => { });
  (async () => {
    try {
      await runScreeningCycle({ silent: false });
    } catch (e) {
      log("startup_error", e.message);
    }
  })();
}

function _oorBins(position, tr, mc, dir) {
  const pct = Number(mc.oorClosePct ?? 0);
  if (!(pct > 0 && pct < 100)) return mc.outOfRangeBinsToClose;
  const bs = Number(position.bin_step ?? tr?.bin_step);
  if (!(bs > 0)) return mc.outOfRangeBinsToClose;
  const step = Math.log(1 + bs / 10000);
  const n = dir === "up" ? Math.log(1 + pct / 100) / step : -Math.log(1 - pct / 100) / step;
  return Math.ceil(n);
}
