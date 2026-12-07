import { config } from "../config.js";
import { log } from "../logger.js";
import { agentMeridianJson, getAgentMeridianHeaders } from "./agent-meridian.js";
import { safeNumber } from "../utils/number.js";

const DEFAULT_INTERVALS = ["5_MINUTE"];
const DEFAULT_CANDLES = 298;

function normalizeIntervals(intervals) {
  const list = Array.isArray(intervals) ? intervals : DEFAULT_INTERVALS;
  return list
    .map((value) => String(value || "").trim().toUpperCase())
    .filter((value) => value === "3_MINUTE" || value === "5_MINUTE" || value === "15_MINUTE");
}

const EMA_PRESETS = new Set(["ema_break", "ema21_break"]);
const COMBO_PRESETS = new Set(["ema_supertrend", "ema21_supertrend"]);
const ST_BREAKDOWN_PRESETS = new Set(["supertrend_breakdown", "supertrend_down"]);
function presetLabel(preset, side) {
  if (preset === "rsi_only") return side === "entry" ? "RSI oversold" : "RSI overbought";
  if (preset === "ema21_rsi") return side === "entry" ? "breakdown EMA21 + RSI oversold" : "breakout EMA21 + RSI overbought";
  if (preset === "ema21_supertrend_rsi") return side === "entry" ? "breakdown EMA21 + Supertrend + RSI oversold" : "breakout EMA21 + Supertrend + RSI overbought";
  if (ST_BREAKDOWN_PRESETS.has(preset)) return side === "entry" ? "breakdown Supertrend" : "breakout Supertrend";
  if (!EMA_PRESETS.has(preset) && !COMBO_PRESETS.has(preset)) return preset;
  const raw = side === "entry" ? (config.indicators.emaBreakDirection ?? "down") : (config.indicators.emaExitDirection ?? "up");
  const word = String(raw).toLowerCase() === "up" ? "breakout" : "breakdown";
  return `${word} EMA${Number(config.indicators.emaLength ?? 21)}${COMBO_PRESETS.has(preset) ? " + Supertrend" : ""}`;
}
const GECKO_BASE = "https://api.geckoterminal.com/api/v2/networks/solana/pools";
let _geckoChain = Promise.resolve();
const _geckoCache = new Map();
async function geckoFetchJson(url) {
  const hit = _geckoCache.get(url);
  if (hit && Date.now() - hit.t < 90000) return hit.v;
  try {
    const v = await _geckoFetchJsonRaw(url);
    _geckoCache.set(url, { v, t: Date.now() });
    if (_geckoCache.size > 300) _geckoCache.delete(_geckoCache.keys().next().value);
    return v;
  } catch (e) {
    if (hit && Date.now() - hit.t < 300000) return hit.v;
    throw e;
  }
}
function _geckoFetchJsonRaw(url) {
  const run = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const res = await fetch(url, { headers: { accept: "application/json" }, signal: controller.signal });
        if (res.status === 429 && attempt < 2) { await new Promise((r) => setTimeout(r, 5000)); continue; }
        if (!res.ok) throw new Error(`GeckoTerminal ${res.status}`);
        return await res.json();
      } finally { clearTimeout(timer); }
    }
    throw new Error("GeckoTerminal 429");
  };
  const pr = _geckoChain.then(run, run);
  const gap = () => new Promise((r) => setTimeout(r, 2100));
  _geckoChain = pr.then(gap, gap);
  return pr;
}

/** Standard EMA: seeded with the SMA of the first `length` closes. Returns an array aligned to closes (null until seeded). */
export function computeEma(closes, length) {
  const out = new Array(closes.length).fill(null);
  if (!Number.isFinite(length) || length < 1 || closes.length < length) return out;
  const k = 2 / (length + 1);
  let ema = closes.slice(0, length).reduce((a, b) => a + b, 0) / length;
  out[length - 1] = ema;
  for (let i = length; i < closes.length; i++) {
    ema = closes[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

/** OHLC candles (oldest -> newest) for a pool. 3m candles are built by merging 1m candles (GeckoTerminal has no 3m). */
const METEORA_DATA = "https://dlmm.datapi.meteora.ag";
async function fetchPoolOhlc(poolAddress, interval) {
  if (interval === "5_MINUTE") {
    try {
      const start = Math.floor(Date.now() / 300000) * 300 - 200 * 300;
      const url = `${METEORA_DATA}/pools/${poolAddress}/ohlcv?timeframe=5m&start_time=${start}`;
      const hit = _geckoCache.get(url);
      let data;
      if (hit && Date.now() - hit.t < 90000) data = hit.v;
      else {
        const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error(`Meteora ${res.status}`);
        data = await res.json();
        _geckoCache.set(url, { v: data, t: Date.now() });
      }
      const rows = (data?.data || [])
        .map((r) => ({ t: Number(r.timestamp), o: Number(r.open), h: Number(r.high), l: Number(r.low), c: Number(r.close) }))
        .filter((r) => [r.t, r.o, r.h, r.l, r.c].every(Number.isFinite))
        .sort((a, b) => a.t - b.t);
      { const _bd = Math.floor(Date.now() / 300000) * 300, _exp = _bd - 300; let _n = 0;
        while (rows.length && rows[rows.length - 1].t < _exp && Date.now() / 1000 < _bd + 12 && _n < 3) {
          _n++; await new Promise((r) => setTimeout(r, 4000));
          try {
            const _r2 = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
            if (!_r2.ok) continue;
            const _d2 = await _r2.json();
            _geckoCache.set(url, { v: _d2, t: Date.now() });
            const _rows2 = (_d2?.data || [])
              .map((r) => ({ t: Number(r.timestamp), o: Number(r.open), h: Number(r.high), l: Number(r.low), c: Number(r.close) }))
              .filter((r) => [r.t, r.o, r.h, r.l, r.c].every(Number.isFinite))
              .sort((a, b) => a.t - b.t);
            if (_rows2.length) { rows.length = 0; rows.push(..._rows2); }
          } catch (e) {}
        }
        const _n0 = rows.length; const _f = [];
        for (let i = 0; i < rows.length; i++) {
          if (i > 0) for (let t = rows[i - 1].t + 300; t < rows[i].t; t += 300) { const pc = rows[i - 1].c; _f.push({ t, o: pc, h: pc, l: pc, c: pc }); }
          _f.push(rows[i]);
        }
        { const last = _f[_f.length - 1]; if (last) for (let t = last.t + 300; t <= _exp; t += 300) _f.push({ t, o: last.c, h: last.c, l: last.c, c: last.c }); }
        rows.length = 0; rows.push(..._f);
        const _fl = rows.length - _n0;
        if (_fl) console.log(`[CHART] candle close ${new Date(_exp * 1000).toISOString()} belum ada di Meteora setelah ${_n}x tunggu (pool ${String(poolAddress).slice(0, 8)})`);
      }
      if (rows.length >= 12) return rows;
    } catch (e) {}
  }
  return _fetchPoolOhlcGecko(poolAddress, interval);
}
async function _fetchPoolOhlcGecko(poolAddress, interval) {
  const is3m = interval === "3_MINUTE";
  const aggregate = is3m ? 1 : interval === "15_MINUTE" ? 15 : 5;
  const limit = is3m ? 600 : 200;
  const url = `${GECKO_BASE}/${poolAddress}/ohlcv/minute?aggregate=${aggregate}&limit=${limit}&currency=usd`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const data = await geckoFetchJson(url);
    const list = data?.data?.attributes?.ohlcv_list;
    if (!Array.isArray(list) || list.length === 0) throw new Error("no candle data");
    const rows = list
      .map((r) => ({ t: Number(r[0]), o: Number(r[1]), h: Number(r[2]), l: Number(r[3]), c: Number(r[4]) }))
      .filter((r) => [r.t, r.o, r.h, r.l, r.c].every(Number.isFinite))
      .sort((a, b) => a.t - b.t);
    return is3m ? mergeCandles(rows, 180) : rows;
  } finally {
    clearTimeout(timer);
  }
}

/** Merge candles into buckets of `seconds` (open=first, high=max, low=min, close=last). */
export function mergeCandles(rows, seconds) {
  const out = [];
  let cur = null;
  for (const r of rows) {
    const bucket = Math.floor(r.t / seconds) * seconds;
    if (!cur || cur.t !== bucket) {
      cur = { t: bucket, o: r.o, h: r.h, l: r.l, c: r.c };
      out.push(cur);
    } else {
      cur.h = Math.max(cur.h, r.h);
      cur.l = Math.min(cur.l, r.l);
      cur.c = r.c;
    }
  }
  return out;
}

/** Standard Supertrend (Wilder ATR). Returns the last two states so a fresh flip can be detected. */
export function computeSupertrend(candles, period = 10, multiplier = 3, lookback = 1) {
  const n = candles.length;
  if (n < period + 2) return null;
  const tr = candles.map((c, i) => i === 0 ? c.h - c.l : Math.max(c.h - c.l, Math.abs(c.h - candles[i - 1].c), Math.abs(c.l - candles[i - 1].c)));
  const atr = new Array(n).fill(null);
  atr[period - 1] = tr.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < n; i++) atr[i] = (atr[i - 1] * (period - 1) + tr[i]) / period;
  let finalUpper = null, finalLower = null, dir = null;
  const states = [];
  for (let i = period - 1; i < n; i++) {
    const mid = (candles[i].h + candles[i].l) / 2;
    const bu = mid + multiplier * atr[i];
    const bl = mid - multiplier * atr[i];
    const prevClose = i > 0 ? candles[i - 1].c : candles[i].c;
    const nu = finalUpper == null || bu < finalUpper || prevClose > finalUpper ? bu : finalUpper;
    const nl = finalLower == null || bl > finalLower || prevClose < finalLower ? bl : finalLower;
    let nd;
    if (dir == null) nd = candles[i].c >= mid ? "bullish" : "bearish";
    else if (dir === "bearish") nd = candles[i].c > nu ? "bullish" : "bearish";
    else nd = candles[i].c < nl ? "bearish" : "bullish";
    finalUpper = nu; finalLower = nl; dir = nd;
    states.push({ direction: nd, value: nd === "bullish" ? nl : nu });
  }
  const last = states[states.length - 1];
  const prev = states[states.length - 2];
  let breakUpRecent = false, breakDownRecent = false;
  for (let i = Math.max(1, states.length - lookback); i < states.length; i++) {
    if (states[i - 1].direction === "bearish" && states[i].direction === "bullish") breakUpRecent = true;
    if (states[i - 1].direction === "bullish" && states[i].direction === "bearish") breakDownRecent = true;
  }
  return {
    value: last.value,
    direction: last.direction,
    breakUp: prev.direction === "bearish" && last.direction === "bullish",
    breakDown: prev.direction === "bullish" && last.direction === "bearish",
    breakUpRecent,
    breakDownRecent,
    close: candles[n - 1].c,
    previousClose: candles[n - 2].c,
  };
}

/** Candle closes (oldest -> newest) for a DLMM pool from GeckoTerminal. */
async function fetchPoolCloses(poolAddress, interval, limit = 150) {
  const aggregate = interval === "15_MINUTE" ? 15 : 5;
  const url = `${GECKO_BASE}/${poolAddress}/ohlcv/minute?aggregate=${aggregate}&limit=${limit}&currency=usd`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const data = await geckoFetchJson(url);
    const list = data?.data?.attributes?.ohlcv_list;
    if (!Array.isArray(list) || list.length === 0) throw new Error("no candle data");
    return list
      .slice()
      .sort((a, b) => Number(a[0]) - Number(b[0]))
      .map((row) => Number(row[4]))
      .filter((v) => Number.isFinite(v));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * EMA break: entry = close crossed ABOVE the EMA within the last `lookback` candles and is still above it.
 * exit = close crossed BELOW the EMA within the last `lookback` candles and is still below it.
 */
export function evaluateEmaBreak(side, closes, length = 21, lookback = 3, direction = "down") {
  const ema = computeEma(closes, length);
  const n = closes.length;
  const lastEma = ema[n - 1];
  if (lastEma == null) {
    return { confirmed: null, reason: `Need at least ${length} candles for EMA${length}, got ${n}`, signal: null };
  }
  const close = closes[n - 1];
  // `direction` is the direction of the EMA cross to detect ("down" = price falls through the EMA, "up" = rises through it).
  const wantDown = direction === "down";
  let crossed = false;
  for (let i = Math.max(1, n - lookback); i < n; i++) {
    if (ema[i] == null || ema[i - 1] == null) continue;
    if (!wantDown && closes[i - 1] < ema[i - 1] && closes[i] >= ema[i]) crossed = true;
    if (wantDown && closes[i - 1] > ema[i - 1] && closes[i] <= ema[i]) crossed = true;
  }
  const stillOn = wantDown ? close <= lastEma : close >= lastEma;
  const confirmed = crossed && stillOn;
  return {
    confirmed,
    reason: confirmed
      ? `Close ${close} broke ${wantDown ? "below" : "above"} EMA${length} ${lastEma.toFixed(10)}`
      : `No fresh ${wantDown ? "downward" : "upward"} EMA${length} break in last ${lookback} candles (close ${close}, EMA ${lastEma.toFixed(10)})`,
    signal: { close, ema: lastEma, length, lookback },
  };
}

function safeNum(value) {
  return safeNumber(value, null);
}

function buildSignalSummary(payload) {
  const latest = payload?.latest || {};
  const candle = latest?.candle || {};
  const previousCandle = latest?.previousCandle || {};
  const rsi = safeNum(latest?.rsi?.value);
  const bollinger = latest?.bollinger || {};
  const supertrend = latest?.supertrend || {};
  const fibonacciLevels = latest?.fibonacci?.levels || {};
  return {
    close: safeNum(candle.close),
    previousClose: safeNum(previousCandle.close),
    rsi,
    lowerBand: safeNum(bollinger.lower),
    middleBand: safeNum(bollinger.middle),
    upperBand: safeNum(bollinger.upper),
    supertrendValue: safeNum(supertrend.value),
    supertrendDirection: String(supertrend.direction || "unknown"),
    supertrendBreakUp: !!latest?.states?.supertrendBreakUp,
    supertrendBreakDown: !!latest?.states?.supertrendBreakDown,
    fib50: safeNum(fibonacciLevels["0.500"]),
    fib618: safeNum(fibonacciLevels["0.618"]),
    fib786: safeNum(fibonacciLevels["0.786"]),
  };
}

function evaluatePreset(side, preset, payload) {
  const summary = buildSignalSummary(payload);
  const oversold = Number(config.indicators.rsiOversold ?? 30);
  const overbought = Number(config.indicators.rsiOverbought ?? 85);
  const close = summary.close;
  const previousClose = summary.previousClose;
  const lowerBand = summary.lowerBand;
  const upperBand = summary.upperBand;
  const rsi = summary.rsi;
  const isBullish = summary.supertrendDirection === "bullish";
  const isBearish = summary.supertrendDirection === "bearish";
  const crossedUp = (level) =>
    level != null &&
    close != null &&
    previousClose != null &&
    previousClose < level &&
    close >= level;
  const crossedDown = (level) =>
    level != null &&
    close != null &&
    previousClose != null &&
    previousClose > level &&
    close <= level;

  switch (preset) {
    case "supertrend_break":
      return side === "entry"
        ? {
            confirmed: summary.supertrendBreakUp || (isBullish && close != null && summary.supertrendValue != null && close >= summary.supertrendValue),
            reason: summary.supertrendBreakUp ? "Supertrend flipped bullish" : "Price is above bullish Supertrend",
            signal: summary,
          }
        : {
            confirmed: summary.supertrendBreakDown || (isBearish && close != null && summary.supertrendValue != null && close <= summary.supertrendValue),
            reason: summary.supertrendBreakDown ? "Supertrend flipped bearish" : "Price is below bearish Supertrend",
            signal: summary,
          };
    case "supertrend_bullish": {
      // Pemulihan: Supertrend sudah/baru berbalik bullish dan harga di atasnya. Cocok sebagai EXIT
      // untuk entry "beli saat turun" (mis. break ke bawah EMA).
      const confirmed = summary.supertrendBreakUp ||
        (isBullish && close != null && summary.supertrendValue != null && close >= summary.supertrendValue);
      return {
        confirmed,
        reason: summary.supertrendBreakUp ? "Supertrend flipped bullish" : "Price is above bullish Supertrend",
        signal: summary,
      };
    }
    case "rsi_reversal":
      return side === "entry"
        ? {
            confirmed: rsi != null && rsi <= oversold,
            reason: `RSI ${rsi ?? "n/a"} <= oversold ${oversold}`,
            signal: summary,
          }
        : {
            confirmed: rsi != null && rsi >= overbought,
            reason: `RSI ${rsi ?? "n/a"} >= overbought ${overbought}`,
            signal: summary,
          };
    case "bollinger_reversion":
      return side === "entry"
        ? {
            confirmed: close != null && lowerBand != null && close <= lowerBand,
            reason: `Close ${close ?? "n/a"} <= lower band ${lowerBand ?? "n/a"}`,
            signal: summary,
          }
        : {
            confirmed: close != null && upperBand != null && close >= upperBand,
            reason: `Close ${close ?? "n/a"} >= upper band ${upperBand ?? "n/a"}`,
            signal: summary,
          };
    case "rsi_plus_supertrend":
      return side === "entry"
        ? {
            confirmed:
              (rsi != null && rsi <= oversold) &&
              (summary.supertrendBreakUp || isBullish),
            reason: `RSI oversold with bullish Supertrend context`,
            signal: summary,
          }
        : {
            confirmed:
              (rsi != null && rsi >= overbought) &&
              (summary.supertrendBreakDown || isBearish),
            reason: `RSI overbought with bearish Supertrend context`,
            signal: summary,
          };
    case "supertrend_or_rsi":
      return side === "entry"
        ? {
            confirmed:
              summary.supertrendBreakUp ||
              (isBullish && close != null && summary.supertrendValue != null && close >= summary.supertrendValue) ||
              (rsi != null && rsi <= oversold),
            reason: "Supertrend bullish confirmation or RSI oversold",
            signal: summary,
          }
        : {
            confirmed:
              summary.supertrendBreakDown ||
              (isBearish && close != null && summary.supertrendValue != null && close <= summary.supertrendValue) ||
              (rsi != null && rsi >= overbought),
            reason: "Supertrend bearish confirmation or RSI overbought",
            signal: summary,
          };
    case "bb_plus_rsi":
      return side === "entry"
        ? {
            confirmed:
              close != null &&
              lowerBand != null &&
              close <= lowerBand &&
              rsi != null &&
              rsi <= oversold,
            reason: "Close at/below lower band with RSI oversold",
            signal: summary,
          }
        : {
            confirmed:
              close != null &&
              upperBand != null &&
              close >= upperBand &&
              rsi != null &&
              rsi >= overbought,
            reason: "Close at/above upper band with RSI overbought",
            signal: summary,
          };
    case "fibo_reclaim":
      return side === "entry"
        ? {
            confirmed:
              crossedUp(summary.fib618) ||
              crossedUp(summary.fib50) ||
              crossedUp(summary.fib786),
            reason: "Price reclaimed a key Fibonacci level",
            signal: summary,
          }
        : {
            confirmed:
              crossedUp(summary.fib618) ||
              crossedUp(summary.fib50),
            reason: "Price reclaimed a key Fibonacci level upward",
            signal: summary,
          };
    case "fibo_reject":
      return side === "entry"
        ? {
            confirmed:
              crossedDown(summary.fib618) ||
              crossedDown(summary.fib50),
            reason: "Price rejected from a key Fibonacci level",
            signal: summary,
          }
        : {
            confirmed:
              crossedDown(summary.fib618) ||
              crossedDown(summary.fib50) ||
              crossedDown(summary.fib786),
            reason: "Price rejected below a key Fibonacci level",
            signal: summary,
          };
    default:
      return {
        confirmed: false,
        reason: `Unknown preset ${preset}`,
        signal: summary,
      };
  }
}

async function fetchChartIndicatorsForMint(
  mint,
  {
    interval,
    candles = config.indicators.candles ?? DEFAULT_CANDLES,
    rsiLength = config.indicators.rsiLength ?? 2,
    refresh = false,
  } = {},
) {
  const normalizedInterval = String(interval || "15_MINUTE").trim().toUpperCase();
  const search = new URLSearchParams({
    interval: normalizedInterval,
    candles: String(candles),
    rsiLength: String(rsiLength),
  });
  if (refresh) search.set("refresh", "1");

  return agentMeridianJson(`/chart-indicators/${mint}?${search.toString()}`, {
    headers: getAgentMeridianHeaders(),
  });
}

const RSI_COMBO = "ema21_supertrend_rsi";
const RSI_EMA = "ema21_rsi";
const RSI_ONLY = "rsi_only";
function computeRsiLocal(closes, length) {
  const n = closes.length;
  if (!Number.isFinite(length) || length < 1 || n < length + 1) return null;
  let gain = 0, loss = 0;
  for (let i = 1; i <= length; i++) { const d = closes[i] - closes[i - 1]; if (d >= 0) gain += d; else loss -= d; }
  gain /= length; loss /= length;
  for (let i = length + 1; i < n; i++) {
    const d = closes[i] - closes[i - 1];
    gain = (gain * (length - 1) + Math.max(d, 0)) / length;
    loss = (loss * (length - 1) + Math.max(-d, 0)) / length;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}
async function _confirmIndicatorPresetBase({
  mint,
  pool,
  side,
  preset = side === "entry" ? config.indicators.entryPreset : config.indicators.exitPreset,
  intervals = config.indicators.intervals,
  refresh = false,
  mcap = null,
} = {}) {
  if (!config.indicators.enabled || !mint || !preset) {
    return { enabled: false, confirmed: true, reason: "Indicators disabled or not configured", intervals: [] };
  }

  let useIntervals = intervals;
  if (side === "entry" && config.indicators.mcapIntervalEnabled && mcap != null) {
    const m = Number(mcap);
    if (Number.isFinite(m) && m > 0) {
      useIntervals = [m < Number(config.indicators.mcapSplitUsd ?? 1000000) ? config.indicators.intervalBelowMcap : config.indicators.intervalAboveMcap];
    }
  }
  const targets = normalizeIntervals(useIntervals);
  if (targets.length === 0) {
    return { enabled: false, confirmed: true, reason: "No indicator intervals configured", intervals: [] };
  }

  const results = [];
  for (const interval of targets) {
    try {
      if (ST_BREAKDOWN_PRESETS.has(preset)) {
        if (!pool) throw new Error("pool address required for Supertrend preset");
        const candles = await fetchPoolOhlc(pool, interval);
        const lookback = Number(config.indicators.emaBreakLookback ?? 1);
        const st = computeSupertrend(candles, Number(config.indicators.supertrendPeriod ?? 10), Number(config.indicators.supertrendMultiplier ?? 3), lookback);
        if (!st) throw new Error(`Need more candles for Supertrend, got ${candles.length}`);
        const confirmed = side === "entry" ? (st.direction === "bearish" && st.breakDownRecent) : (st.direction === "bullish" && st.breakUpRecent);
        const word = side === "entry" ? "bearish" : "bullish";
        results.push({ interval, ok: true, confirmed: !!confirmed, reason: confirmed ? `Supertrend flipped ${word}` : `no fresh Supertrend ${word} flip in last ${lookback} candles (now ${st.direction})`, signal: { value: st.value, direction: st.direction }, latest: null });
        continue;
      }
      if (preset === "ema_below") {
        if (!pool) throw new Error("pool address required for EMA preset");
        const candles = await fetchPoolOhlc(pool, interval);
        const closes = candles.map((c) => c.c);
        const len = Number(config.indicators.emaLength ?? 13);
        if (closes.length < len + 1) throw new Error(`Need more candles for EMA${len}, got ${closes.length}`);
        let ema = closes.slice(0, len).reduce((a, b) => a + b, 0) / len;
        const k = 2 / (len + 1);
        for (let i = len; i < closes.length; i++) ema = closes[i] * k + ema * (1 - k);
        const close = closes[closes.length - 1];
        const below = close < ema;
        results.push({ interval, ok: true, confirmed: below, reason: `close ${close} ${below ? "<" : ">="} EMA${len} ${ema.toPrecision(6)}`, signal: { close, ema, length: len }, latest: null });
        continue;
      }
      if (preset === RSI_COMBO || preset === RSI_EMA || preset === RSI_ONLY) {
        if (!pool) throw new Error("pool address required for EMA+Supertrend+RSI preset");
        const candles = await fetchPoolOhlc(pool, interval);
        const closes = candles.map((c) => c.c);
        const lookback = Number(config.indicators.emaBreakLookback ?? 3);
        const down = side === "entry" ? String(config.indicators.emaBreakDirection ?? "down").toLowerCase() !== "up" : String(config.indicators.emaExitDirection ?? "up").toLowerCase() === "down";
        const ev = preset === RSI_ONLY ? { confirmed: true, reason: "", signal: null } : evaluateEmaBreak(side, closes, Number(config.indicators.emaLength ?? 21), lookback, down ? "down" : "up");
        if (ev.confirmed === null) throw new Error(ev.reason);
        const st = computeSupertrend(candles, Number(config.indicators.supertrendPeriod ?? 10), Number(config.indicators.supertrendMultiplier ?? 3), lookback);
        if (!st) throw new Error(`Need more candles for Supertrend, got ${candles.length}`);
        const stOk = down ? (st.direction === "bearish" && st.breakDownRecent) : (st.direction === "bullish" && st.breakUpRecent);
        const rsiLen = Number(config.indicators.rsiLength ?? 2);
        const rsi = computeRsiLocal(closes, rsiLen);
        if (rsi == null) throw new Error(`Need more candles for RSI${rsiLen}`);
        const os = Number(config.indicators.rsiOversold ?? 30), ob = Number(config.indicators.rsiOverbought ?? 85);
        const rsiOk = down ? rsi <= os : rsi >= ob;
        const word = down ? "bearish" : "bullish";
        const stText = stOk ? `Supertrend flipped ${word}` : `belum ada flip Supertrend ${word} (now ${st.direction})`;
        results.push({ interval, ok: true, confirmed: !!ev.confirmed && (preset === RSI_EMA || preset === RSI_ONLY || !!stOk) && rsiOk, reason: `${preset === RSI_ONLY ? "" : ev.reason + "; "}${preset === RSI_EMA || preset === RSI_ONLY ? "" : stText + "; "}RSI${rsiLen} ${rsi.toFixed(1)} ${rsiOk ? (down ? "<=" : ">=") : (down ? ">" : "<")} ${down ? os : ob}`, signal: ev.signal, latest: null });
        continue;
      }
      if (COMBO_PRESETS.has(preset)) {
        if (!pool) throw new Error("pool address required for EMA+Supertrend preset");
        const candles = await fetchPoolOhlc(pool, interval);
        const emaLength = Number(config.indicators.emaLength ?? 21);
        const lookback = Number(config.indicators.emaBreakLookback ?? 3);
        const rawDirection = side === "entry" ? (config.indicators.emaBreakDirection ?? "down") : (config.indicators.emaExitDirection ?? "up");
        const direction = String(rawDirection).toLowerCase() === "up" ? "up" : "down";
        const ev = evaluateEmaBreak(side, candles.map((c) => c.c), emaLength, lookback, direction);
        if (ev.confirmed === null) throw new Error(ev.reason);
        const st = computeSupertrend(candles, Number(config.indicators.supertrendPeriod ?? 10), Number(config.indicators.supertrendMultiplier ?? 3), lookback);
        if (!st) throw new Error(`Need more candles for Supertrend, got ${candles.length}`);
        const stOk = direction === "down" ? (st.direction === "bearish" && st.breakDownRecent) : (st.direction === "bullish" && st.breakUpRecent);
        const confirmed = !!ev.confirmed && !!stOk;
        const word = direction === "down" ? "bearish" : "bullish";
        const stText = stOk ? `Supertrend flipped ${word}` : `no fresh Supertrend ${word} flip in last ${lookback} candles (now ${st.direction})`;
        results.push({ interval, ok: true, confirmed, reason: `${ev.reason}; ${stText}`, signal: ev.signal, latest: null });
        continue;
      }
      if (interval === "3_MINUTE" && !EMA_PRESETS.has(preset)) {
        // Layanan indikator tidak punya 3m: hitung Supertrend sendiri dari candle 1m yang digabung.
        if (!pool) throw new Error("pool address required for 3m indicator");
        const candles = await fetchPoolOhlc(pool, interval);
        const st = computeSupertrend(
          candles,
          Number(config.indicators.supertrendPeriod ?? 10),
          Number(config.indicators.supertrendMultiplier ?? 3),
        );
        if (!st) throw new Error(`Need more 3m candles for Supertrend, got ${candles.length}`);
        const payload = {
          latest: {
            candle: { close: st.close },
            previousCandle: { close: st.previousClose },
            supertrend: { value: st.value, direction: st.direction },
            states: { supertrendBreakUp: st.breakUp, supertrendBreakDown: st.breakDown },
          },
        };
        const evaluation = evaluatePreset(side, preset, payload);
        results.push({ interval, ok: true, confirmed: !!evaluation.confirmed, reason: evaluation.reason, signal: evaluation.signal, latest: payload.latest });
        continue;
      }
      if (EMA_PRESETS.has(preset)) {
        if (!pool) throw new Error("pool address required for EMA preset");
        const closes = await fetchPoolCloses(pool, interval);
        const emaLength = Number(config.indicators.emaLength ?? 21);
        const lookback = Number(config.indicators.emaBreakLookback ?? 3);
        const rawDirection = side === "entry"
          ? (config.indicators.emaBreakDirection ?? "down")
          : (config.indicators.emaExitDirection ?? "up");
        const direction = String(rawDirection).toLowerCase() === "up" ? "up" : "down";
        const ev = evaluateEmaBreak(side, closes, emaLength, lookback, direction);
        if (ev.confirmed === null) throw new Error(ev.reason);
        results.push({ interval, ok: true, confirmed: !!ev.confirmed, reason: ev.reason, signal: ev.signal, latest: null });
        continue;
      }
      const payload = await fetchChartIndicatorsForMint(mint, { interval, refresh });
      const evaluation = evaluatePreset(side, preset, payload);
      results.push({
        interval,
        ok: true,
        confirmed: !!evaluation.confirmed,
        reason: evaluation.reason,
        signal: evaluation.signal,
        latest: payload?.latest || null,
      });
    } catch (error) {
      log("indicators_warn", `Indicator fetch failed for ${mint.slice(0, 8)} ${interval}: ${error.message}`);
      results.push({
        interval,
        ok: false,
        confirmed: null,
        reason: error.message,
        signal: null,
        latest: null,
      });
    }
  }

  const successful = results.filter((entry) => entry.ok);
  if (successful.length === 0 && side === "entry" && (preset === "ema_below" || preset === RSI_COMBO || preset === RSI_EMA || preset === RSI_ONLY || EMA_PRESETS.has(preset) || COMBO_PRESETS.has(preset) || ST_BREAKDOWN_PRESETS.has(preset))) {
    return {
      enabled: true,
      confirmed: false,
      skipped: false,
      preset,
      side,
      reason: `${presetLabel(preset, side)} tidak bisa dicek (data candle gagal: ${results[0]?.reason || "unknown"})`,
      intervals: results,
    };
  }
  if (successful.length === 0) {
    return {
      enabled: true,
      confirmed: true,
      skipped: true,
      preset,
      side,
      reason: "Indicator API unavailable; falling back to existing logic",
      intervals: results,
    };
  }

  const requireAll = !!config.indicators.requireAllIntervals;
  const confirmed = requireAll
    ? successful.every((entry) => entry.confirmed)
    : successful.some((entry) => entry.confirmed);

  return {
    enabled: true,
    confirmed,
    skipped: false,
    preset,
    side,
    requireAllIntervals: requireAll,
    reason: confirmed
      ? `${presetLabel(preset, side)} terkonfirmasi di ${successful.filter((entry) => entry.confirmed).map((entry) => entry.interval).join(", ")}`
      : `belum ${presetLabel(preset, side)} di ${successful.map((entry) => entry.interval).join(", ")}`,
    intervals: results,
  };
}


// ── exit_vote: tutup kalau >= exitMinSignals dari 4 sinyal (BB atas, MACD hijau, RSI overbought, Supertrend break atas) ──
function _vEma(a, len) {
  const k = 2 / (len + 1); const o = []; let e = null;
  for (let i = 0; i < a.length; i++) {
    if (i < len - 1) { o.push(null); continue; }
    if (e === null) { let s = 0; for (let j = i - len + 1; j <= i; j++) s += a[j]; e = s / len; }
    else e = a[i] * k + e * (1 - k);
    o.push(e);
  }
  return o;
}
function _vBoll(cl, len, mult) {
  if (cl.length < len) return null;
  const w = cl.slice(-len); const m = w.reduce((x, y) => x + y, 0) / len;
  const sd = Math.sqrt(w.reduce((x, y) => x + (y - m) * (y - m), 0) / len);
  return { mid: m, upper: m + mult * sd, lower: m - mult * sd };
}
function _vSupertrendDir(c, period, mult) {
  const n = c.length;
  if (n < period + 3) return null;
  const tr = c.map((x, i) => i === 0 ? x.h - x.l : Math.max(x.h - x.l, Math.abs(x.h - c[i - 1].c), Math.abs(x.l - c[i - 1].c)));
  const atr = new Array(n).fill(null);
  let sum = 0; for (let i = 0; i < period; i++) sum += tr[i];
  atr[period - 1] = sum / period;
  for (let i = period; i < n; i++) atr[i] = (atr[i - 1] * (period - 1) + tr[i]) / period;
  const dir = new Array(n).fill(null); let fu = null, fl = null;
  for (let i = period - 1; i < n; i++) {
    const mid = (c[i].h + c[i].l) / 2;
    const bu = mid + mult * atr[i], bl = mid - mult * atr[i];
    if (fu === null) { fu = bu; fl = bl; dir[i] = c[i].c >= mid ? 1 : -1; continue; }
    const pc = c[i - 1].c, pfu = fu, pfl = fl;
    fu = (bu < pfu || pc > pfu) ? bu : pfu;
    fl = (bl > pfl || pc < pfl) ? bl : pfl;
    dir[i] = dir[i - 1] === -1 ? (c[i].c > pfu ? 1 : -1) : (c[i].c < pfl ? -1 : 1);
  }
  return dir;
}
async function _vPickCandles(pool, interval) {
  const step = interval === "3_MINUTE" ? 180 : interval === "15_MINUTE" ? 900 : 300;
  let candles = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    candles = await fetchPoolOhlc(pool, interval);
    const nowS = Date.now() / 1000;
    const last = candles[candles.length - 1];
    if (!last || last.t + step <= nowS + 3) return candles;
    const prev = candles[candles.length - 2];
    if (prev && Math.abs((last.t - prev.t) - step) < 2) { candles.pop(); return candles; }
    if (attempt < 2) await new Promise((r) => setTimeout(r, 4000));
  }
  console.log(`[vote] candle close ${interval} belum tersedia, pakai candle berjalan`);
  return candles;
}
async function _vExitVote(pool, interval) {
  
  const candles = await _vPickCandles(pool, interval); 
  const cl = candles.map((c) => c.c);
  const n = cl.length;
  const L = Math.max(1, Number(config.indicators.exitVoteLookback ?? 1));
  const minSig = Math.max(1, Number(config.indicators.exitMinSignals ?? 2));
  const hits = [];
  const close = cl[n - 1];
  const bb = _vBoll(cl, Number(config.indicators.bbLength ?? 20), Number(config.indicators.bbMult ?? 2));
  { let _bbHit = false; for (let k = Math.max(0, n - L); k < n; k++) { const _b = _vBoll(cl.slice(0, k + 1), Number(config.indicators.bbLength ?? 20), Number(config.indicators.bbMult ?? 2)); if (_b && cl[k] >= _b.upper) { _bbHit = true; break; } } if (_bbHit) hits.push("BB atas"); }
  const e12 = _vEma(cl, 12), e26 = _vEma(cl, 26);
  const ml = []; for (let i = 25; i < n; i++) ml.push(e12[i] - e26[i]);
  const sg = _vEma(ml, 9);
  const hist = ml.map((v, i) => sg[i] == null ? null : v - sg[i]);
  const hn = hist.length;
  { let _mg = false; for (let k = Math.max(0, hn - L); k < hn; k++) { if (hist[k] != null && hist[k] > 0) { _mg = true; break; } } if (_mg) hits.push("MACD hijau"); }
  const rsi = computeRsiLocal(cl, Number(config.indicators.rsiLength ?? 2));
  const ob = Number(config.indicators.rsiOverbought ?? 85);
  { let _rh = null; for (let k = Math.max(0, n - L); k < n; k++) { const _r = computeRsiLocal(cl.slice(0, k + 1), Number(config.indicators.rsiLength ?? 2)); if (_r != null && _r > ob) _rh = _r; } if (_rh != null) hits.push(`RSI ${_rh.toFixed(1)}`); }
  const dir = _vSupertrendDir(candles, Number(config.indicators.supertrendPeriod ?? 10), Number(config.indicators.supertrendMultiplier ?? 3));
  if (dir && dir[n - 1] === 1) {
    for (let k = n - L; k < n; k++) {
      if (dir[k - 1] === -1 && dir[k] === 1) { hits.push("Supertrend break atas"); break; }
    }
  }
  return { confirmed: hits.length >= minSig, hits, minSig, reason: `exit_vote ${hits.length}/4 (min ${minSig}): ${hits.join(", ") || "tidak ada"}` };
}

async function _vEntryVote(pool, interval) {
  const candles = await _vPickCandles(pool, interval);
  
  const cl = candles.map((c) => c.c);
  const n = cl.length;
  const L = Math.max(1, Number(config.indicators.entryVoteLookback ?? 1));
  const minSig = Math.max(1, Number(config.indicators.entryMinSignals ?? 2));
  const hits = [];
  const close = cl[n - 1];
  const e12 = _vEma(cl, 12), e26 = _vEma(cl, 26);
  const ml = []; for (let i = 25; i < n; i++) ml.push(e12[i] - e26[i]);
  const sg = _vEma(ml, 9);
  const hist = ml.map((v, i) => sg[i] == null ? null : v - sg[i]);
  { let _mr = false; for (let k = Math.max(0, hist.length - L); k < hist.length; k++) { if (hist[k] != null && hist[k] < 0) { _mr = true; break; } } if (_mr) hits.push("MACD merah"); }
  const rsi = computeRsiLocal(cl, Number(config.indicators.rsiLength ?? 2));
  const os = Number(config.indicators.rsiOversold ?? 20);
  { let _ro = null; for (let k = Math.max(0, n - L); k < n; k++) { const _r = computeRsiLocal(cl.slice(0, k + 1), Number(config.indicators.rsiLength ?? 2)); if (_r != null && _r < os) _ro = _r; } if (_ro != null) hits.push(`RSI ${_ro.toFixed(1)}`); }
  const dir = _vSupertrendDir(candles, Number(config.indicators.supertrendPeriod ?? 10), Number(config.indicators.supertrendMultiplier ?? 3));
  if (dir) { for (let k = Math.max(1, n - L); k < n; k++) { if (dir[k - 1] === 1 && dir[k] === -1) { hits.push("Supertrend break bawah"); break; } } }
  const bb = _vBoll(cl, Number(config.indicators.bbLength ?? 20), Number(config.indicators.bbMult ?? 2));
  { const _el = Number(config.indicators.emaLength ?? 18); const _ee = _vEma(cl, _el); let _eh = false; for (let k = Math.max(0, n - L); k < n; k++) { if (_ee[k] != null && cl[k] < _ee[k]) { _eh = true; break; } } if (_eh) hits.push("EMA" + _el + " bawah"); }
  return { confirmed: hits.length >= minSig, hits, minSig, reason: `entry_vote ${hits.length}/4 (min ${minSig}): ${hits.join(", ") || "tidak ada"}` };
}
export async function confirmIndicatorPreset(opts = {}) {
  const side = opts.side;
  const preset = opts.preset ?? (side === "entry" ? config.indicators.entryPreset : config.indicators.exitPreset);
  const _isEV = side === "entry" && preset === "entry_vote";
  const _isXV = side === "exit" && preset === "exit_vote";
  if (!_isEV && !_isXV) return _confirmIndicatorPresetBase(opts);
  if (!config.indicators.enabled) return { enabled: false, confirmed: true, reason: "Indicators disabled", intervals: [] };
  if (!opts.pool) return { enabled: true, skipped: true, confirmed: false, reason: "pool required for exit_vote", intervals: [] };
  const interval = normalizeIntervals(opts.intervals ?? config.indicators.intervals)[0] || "5_MINUTE";
  const r = _isEV ? await _vEntryVote(opts.pool, interval) : await _vExitVote(opts.pool, interval);
  if (_isEV) { globalThis.__entryHits = globalThis.__entryHits || {}; globalThis.__entryHits[opts.pool] = { hits: r.hits, t: Date.now() }; }
  return { enabled: true, confirmed: r.confirmed, reason: r.reason, intervals: [{ interval, confirmed: r.confirmed, reason: r.reason }], signal: { hits: r.hits } };
}
