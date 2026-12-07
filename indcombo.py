import sys,json,os
def sub(s,a,b,name):
    n=s.count(a)
    if n!=1: sys.exit(f"GAGAL: anchor '{name}' ditemukan {n}x")
    return s.replace(a,b,1)
# 1) preset baru: EMA21 breakdown + Supertrend break down + RSI oversold
p="tools/chart-indicators.js"; s=open(p,encoding="utf-8").read()
if "RSI_COMBO" not in s:
    for need in ("evaluateEmaBreak","computeSupertrend","fetchPoolOhlc","rsi_reversal"):
        if need not in s: sys.exit("GAGAL: "+need+" tidak ada di chart-indicators.js")
    s=sub(s,"function presetLabel(preset, side) {\n",
 'function presetLabel(preset, side) {\n  if (preset === "ema21_supertrend_rsi") return side === "entry" ? "breakdown EMA21 + Supertrend + RSI oversold" : "breakout EMA21 + Supertrend + RSI overbought";\n',"label")
    helper='''const RSI_COMBO = "ema21_supertrend_rsi";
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
'''
    s=sub(s,"export async function confirmIndicatorPreset({",helper+"export async function confirmIndicatorPreset({","helper")
    branch='''if (preset === RSI_COMBO) {
        if (!pool) throw new Error("pool address required for EMA+Supertrend+RSI preset");
        const candles = await fetchPoolOhlc(pool, interval);
        const closes = candles.map((c) => c.c);
        const lookback = Number(config.indicators.emaBreakLookback ?? 3);
        const down = side === "entry" ? String(config.indicators.emaBreakDirection ?? "down").toLowerCase() !== "up" : String(config.indicators.emaExitDirection ?? "up").toLowerCase() === "down";
        const ev = evaluateEmaBreak(side, closes, Number(config.indicators.emaLength ?? 21), lookback, down ? "down" : "up");
        if (ev.confirmed === null) throw new Error(ev.reason);
        const st = computeSupertrend(candles, Number(config.indicators.supertrendPeriod ?? 10), Number(config.indicators.supertrendMultiplier ?? 3), lookback);
        if (!st) throw new Error(`Need more candles for Supertrend, got ${candles.length}`);
        const stOk = down ? (st.direction === "bearish" && st.breakDownRecent) : (st.direction === "bullish" && st.breakUpRecent);
        const rsiLen = Number(config.indicators.rsiLength ?? 2);
        const rsi = computeRsiLocal(closes, rsiLen);
        if (rsi == null) throw new Error(`Need more candles for RSI${rsiLen}`);
        const os = Number(config.indicators.rsiOversold ?? 30), ob = Number(config.indicators.rsiOverbought ?? 80);
        const rsiOk = down ? rsi <= os : rsi >= ob;
        const word = down ? "bearish" : "bullish";
        const stText = stOk ? `Supertrend flipped ${word}` : `belum ada flip Supertrend ${word} (now ${st.direction})`;
        results.push({ interval, ok: true, confirmed: !!ev.confirmed && !!stOk && rsiOk, reason: `${ev.reason}; ${stText}; RSI${rsiLen} ${rsi.toFixed(1)} ${rsiOk ? (down ? "<=" : ">=") : (down ? ">" : "<")} ${down ? os : ob}`, signal: ev.signal, latest: null });
        continue;
      }
      if (COMBO_PRESETS.has(preset)) {'''
    s=sub(s,"if (COMBO_PRESETS.has(preset)) {",branch,"combo")
    s=sub(s,'if (successful.length === 0 && side === "entry" && (EMA_PRESETS.has(preset)','if (successful.length === 0 && side === "entry" && (preset === RSI_COMBO || EMA_PRESETS.has(preset)',"fallback")
    open(p,"w",encoding="utf-8").write(s); print("chart-indicators.js: preset ema21_supertrend_rsi dipasang")
# 2) exit RSI dengan syarat profit
p="config.js"; s=open(p,encoding="utf-8").read()
if "exitOnlyIfProfit" not in s:
    s=sub(s,"exitEnabled: indicatorUserConfig.exitEnabled ?? false,","exitOnlyIfProfit: indicatorUserConfig.exitOnlyIfProfit ?? false,\n    exitMinProfitPct: indicatorUserConfig.exitMinProfitPct ?? 0,\n    exitEnabled: indicatorUserConfig.exitEnabled ?? false,","config")
    open(p,"w",encoding="utf-8").write(s); print("config.js: ok")
p="index.js"; s=open(p,encoding="utf-8").read()
if "__indArmed" not in s:
    a="          if (conf?.enabled && !conf.skipped && conf.confirmed) indicatorExitMap.set(p.position, conf.reason);\n"
    b=("          // Exit indikator dengan syarat profit: sinyal terpasang saat terkonfirmasi, posisi baru ditutup saat PnL > batas.\n"
       "          const _armed = (globalThis.__indArmed ||= new Set());\n"
       "          if (conf?.enabled && !conf.skipped && conf.confirmed) _armed.add(p.position);\n"
       "          const _needProfit = config.indicators.exitOnlyIfProfit === true;\n"
       "          if (_armed.has(p.position) && (!_needProfit || Number(p.pnl_pct) > Number(config.indicators.exitMinProfitPct ?? 0))) {\n"
       "            indicatorExitMap.set(p.position, conf?.confirmed ? conf.reason : \"sinyal exit sebelumnya, kini profit\");\n"
       "            _armed.delete(p.position);\n"
       "          }\n")
    s=sub(s,a,b,"index")
    open(p,"w",encoding="utf-8").write(s); print("index.js: ok")
# 3) pengaturan
u="user-config.json"; c=json.load(open(u))
ci=c.get("chartIndicators") or {}
ci.update({"enabled":True,"entryPreset":"ema21_supertrend_rsi","emaBreakDirection":"down","emaLength":21,"rsiOversold":30,"exitEnabled":True,"exitPreset":"rsi_reversal","rsiOverbought":90,"exitOnlyIfProfit":True,"exitMinProfitPct":0})
c["chartIndicators"]=ci
json.dump(c,open(u,"w"),indent=2)
print("OK chartIndicators:",json.dumps(ci))
