// Paper trading untuk DRY RUN: posisi virtual, SL/TP/OOR dinilai dari harga pool asli. Tanpa transaksi.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
const D = path.dirname(fileURLToPath(import.meta.url));
const F = path.join(D, "dryrun-trades.json"), UC = path.join(D, "user-config.json");
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const cfg = () => { try { return JSON.parse(fs.readFileSync(UC, "utf8")); } catch { return {}; } };
const load = () => { try { const j = JSON.parse(fs.readFileSync(F, "utf8")); return { open: j.open || [], closed: j.closed || [], cool: j.cool || {} }; } catch { return { open: [], closed: [], cool: {} }; } };
const save = (d) => fs.writeFileSync(F, JSON.stringify(d, null, 1));
async function pair(a) { const r = await fetch("https://dlmm-api.meteora.ag/pair/" + a, { signal: AbortSignal.timeout(8000) }); if (!r.ok) throw new Error("api " + r.status); return r.json(); }
function wts(n, s) { const t = (n * (n + 1)) / 2, w = []; for (let i = 1; i <= n; i++) { const sp = 1 / n, ba = i / t; w.push(s === "spot" ? sp : s === "hybrid" ? 0.5 * sp + 0.5 * ba : ba); } return w; }
export function valueAt(p, price) {
  const r = 1 + p.bin_step / 1e4, pn = price / p.entry_price, w = wts(p.bins, p.strategy); let v = 0;
  for (let i = 1; i <= p.bins; i++) { const pi = Math.pow(r, -i), s = p.amount * w[i - 1]; v += pn >= pi ? s : (s * pn) / pi; }
  return v;
}
export async function openPaper(i) {
  try {
    const u = cfg(), d = load();
    if (d.open.some((p) => p.pool === i.pool)) return;
    if (d.open.length >= num(u.maxPositions, 2)) return;
    if (d.cool[i.pool] && Date.now() - d.cool[i.pool] < num(u.paperCooldownHours, 6) * 36e5) return;
    const a = await pair(i.pool), price = num(a.current_price, 0);
    if (!price) return;
    d.open.push({ id: Date.now().toString(36), pool: i.pool, name: a.name || i.pool.slice(0, 6), strategy: i.strategy || "bid_ask", bins: Math.round(num(i.bins, 69)), bin_step: num(i.bin_step, num(a.bin_step, 100)), amount: num(i.amount, 0.5), entry_price: price, opened_ts: Date.now(), last_ts: Date.now(), fees: 0, mcap: i.mcap ?? null, oor_since: null });
    save(d); console.log("[paper] buka virtual " + (a.name || i.pool) + " bins " + i.bins + " step " + i.bin_step);
  } catch (e) { console.log("[paper] buka gagal:", e.message); }
}
async function tick() {
  if (process.env.DRY_RUN !== "true") return;
  const d = load(); if (!d.open.length) return; const u = cfg(), now = Date.now();
  const SL = num(u.stopLossPct, -10), TP = num(u.takeProfitPct, 10), oorW = num(u.oorWaitMinutes ?? u.outOfRangeWaitMinutes, 5), oorB = num(u.oorBinsToClose ?? u.outOfRangeBinsToClose, 20), mult = num(u.paperFeeMult, 1);
  for (const p of [...d.open]) {
    try {
      const a = await pair(p.pool), price = num(a.current_price, 0); if (!price) continue;
      const lnr = Math.log(1 + p.bin_step / 1e4), pn = price / p.entry_price, x = Math.log(1 / pn) / lnr, dt = (now - p.last_ts) / 864e5; p.last_ts = now;
      const tvl = num(a.liquidity, 0), f24 = num(a.fees_24h, 0);
      if (tvl > 0 && x >= 0 && x <= p.bins) p.fees += p.amount * (f24 / tvl) * dt * mult;
      const val = valueAt(p, price), pnl = ((val + p.fees - p.amount) / p.amount) * 100, held = (now - p.opened_ts) / 6e4;
      p.cur_price = price; p.pnl_pct = pnl; p.min_pnl = Math.min(p.min_pnl ?? 0, pnl); p.max_pnl = Math.max(p.max_pnl ?? 0, pnl);
      if (x < 0) { p.oor_since = p.oor_since || now; } else p.oor_since = null;
      let why = null;
      if (pnl <= SL) why = "SL"; else if (pnl >= TP) why = "TP";
      else if (u.tpTimeoutEnabled && held >= num(u.tpTimeoutMinutes, 60) && pnl >= num(u.tpAfterTimeoutPct, 2)) why = "TP timeout";
      else if (p.oor_since && -x >= oorB && (now - p.oor_since) / 6e4 >= oorW) why = "OOR";
      if (why) {
        d.open = d.open.filter((q) => q.id !== p.id);
        d.closed.push({ ...p, reason: why, closed_ts: now, held_min: Math.round(held), exit_price: price, pnl_sol: (pnl / 100) * p.amount, bins_fallen: Math.round(Math.max(0, x)) });
        d.cool[p.pool] = now; console.log("[paper] tutup " + p.name + " " + why + " " + pnl.toFixed(1) + "%");
      }
    } catch (e) { console.log("[paper] cek gagal " + p.name + ": " + e.message); }
  }
  save(d);
}
export function report() {
  const d = load(), c = d.closed, n = c.length, f = (v) => v.toFixed(2);
  console.log("=== DRY RUN (virtual) === selesai: " + n + " · terbuka: " + d.open.length);
  if (n) {
    const w = c.filter((x) => x.pnl_pct > 0).length, avg = c.reduce((s, x) => s + x.pnl_pct, 0) / n, hold = c.reduce((s, x) => s + x.held_min, 0) / n, tot = c.reduce((s, x) => s + x.pnl_sol, 0);
    console.log("win rate " + Math.round((100 * w) / n) + "% · rata PnL " + f(avg) + "% · total " + f(tot) + " SOL · rata tahan " + Math.round(hold) + " mnt");
    const by = {}; c.forEach((x) => { by[x.reason] = (by[x.reason] || 0) + 1; }); console.log("alasan tutup:", JSON.stringify(by));
    console.log("rata turun saat TP: " + f(c.filter((x) => x.reason.startsWith("TP")).reduce((s, x, _, a) => s + x.bins_fallen / a.length, 0)) + " bin | saat SL: " + f(c.filter((x) => x.reason === "SL").reduce((s, x, _, a) => s + x.bins_fallen / a.length, 0)) + " bin");
    c.slice(-8).forEach((x) => console.log(" " + x.name + " " + x.reason + " " + f(x.pnl_pct) + "% " + x.held_min + "m turun " + x.bins_fallen + " bin"));
  }
  d.open.forEach((p) => console.log(" [buka] " + p.name + " " + f(p.pnl_pct ?? 0) + "%"));
}
if (!process.env.PAPER_REPORT) setInterval(() => tick().catch(() => {}), 6e4);
