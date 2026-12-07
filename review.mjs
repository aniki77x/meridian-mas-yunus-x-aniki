import "dotenv/config";
import fs from "node:fs";
const PRINT = process.argv.includes("--print");
const L = JSON.parse(fs.readFileSync("lessons.json", "utf8"));
const rs = String(L.pnl_reset_at || "");
const why = (s) => {
  s = String(s || "");
  if (/take profit/i.test(s)) return "TP";
  if (/stop loss/i.test(s)) return "SL";
  if (/out of range|oor/i.test(s)) return "OOR";
  return "lain";
};
const all = (L.performance || [])
  .filter((x) => x.recorded_at && (!rs || x.recorded_at >= rs))
  .map((x) => ({
    t: new Date(x.recorded_at).getTime(), name: x.pool_name,
    usd: +x.pnl_usd || 0, pct: +x.pnl_pct || 0, why: why(x.close_reason),
    held: +x.minutes_held || 0, vol: +x.volatility || 0,
    ftr: +x.fee_tvl_ratio || 0, org: +x.organic_score || 0, step: x.bin_step,
  }));
const now = Date.now();
const d1 = all.filter((r) => now - r.t < 864e5);
const d7 = all.filter((r) => now - r.t < 6048e5);
const base = d7.length >= 15 ? d7 : all;
const baseLabel = d7.length >= 15 ? "7 hari" : "semua data";
const sum = (a) => ({
  n: a.length, win: a.filter((r) => r.usd > 0).length,
  usd: +a.reduce((s, r) => s + r.usd, 0).toFixed(2),
  pct: +a.reduce((s, r) => s + r.pct, 0).toFixed(2),
});
const grp = (a, f) => {
  const m = {};
  for (const r of a) (m[f(r)] ||= []).push(r);
  return Object.entries(m).map(([k, v]) => {
    const s = sum(v);
    const w = Math.round((100 * s.win) / s.n);
    return `${k}: ${s.n} posisi, win ${w}%, rata-rata ${(s.pct / s.n).toFixed(2)}%, total $${s.usd}`;
  }).join("\n");
};
const bk = (v, c) => {
  for (const [lim, lab] of c) if (v < lim) return lab;
  return c.at(-1)[1];
};
const jam = (r) => String(new Date(r.t + 9 * 36e5).getUTCHours()).padStart(2, "0") + ":00";
const cats = [
  ["volatilitas", (r) => bk(r.vol, [[3, "<3"], [6, "3-6"], [10, "6-10"], [1e9, ">10"]])],
  ["fee/TVL", (r) => bk(r.ftr, [[1, "<1"], [3, "1-3"], [6, "3-6"], [1e9, ">6"]])],
  ["organic", (r) => bk(r.org, [[65, "<65"], [75, "65-75"], [85, "75-85"], [1e9, ">85"]])],
  ["tahan(mnt)", (r) => bk(r.held, [[15, "<15"], [30, "15-30"], [60, "30-60"], [180, "60-180"], [1e9, ">180"]])],
  ["bin step", (r) => String(r.step)],
  ["jam", jam],
];
const segs = [];
for (const [n, f] of cats) {
  const m = {};
  for (const r of base) (m[f(r)] ||= []).push(r);
  for (const [k, v] of Object.entries(m)) {
    const s = sum(v);
    if (s.n >= 8) segs.push({ nama: `${n} ${k}`, n: s.n, win: Math.round((100 * s.win) / s.n), avg: s.pct / s.n });
  }
}
segs.sort((a, b) => b.avg - a.avg);
const s1 = sum(d1), s7 = sum(d7), sa = sum(all);
const wr = (s) => (s.n ? Math.round((100 * s.win) / s.n) : 0);
const pct = (v) => (v >= 0 ? "+" : "") + v.toFixed(2) + "%";
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const tbl = (rows) => {
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  return "<pre>" + esc(rows.map((r) => r.map((c, i) => String(c).padEnd(w[i])).join("  ")).join("\n")) + "</pre>";
};
const segRows = (a) => [["Segmen", "Jml", "Win", "Rata2"], ...a.map((s) => [s.nama, s.n, s.win + "%", pct(s.avg)])];
const best = segs.filter((s) => s.avg > 0).slice(0, 4);
const worst = segs.filter((s) => s.avg <= 0).slice(-4).reverse();
const u = JSON.parse(fs.readFileSync("user-config.json", "utf8"));
const keys = ["stopLossPct", "takeProfitPct", "minVolatility", "maxVolatility", "minOrganic", "minFeeActiveTvlRatio", "minBinStep", "maxBinStep", "minBinsBelow", "maxBinsBelow", "tpAfterTimeoutPct"];
const cur = Object.fromEntries(keys.map((k) => [k, u[k]]));
const segTxt = segs.map((s) => `${s.nama}: ${s.n} posisi, win ${s.win}%, rata-rata ${pct(s.avg)}`).join("\n");
const prompt = [
  "Kamu analis bot LP Meteora. Tulis bahasa Indonesia sangat sederhana, kalimat pendek, tanpa istilah teknis.",
  "Setting sekarang: " + JSON.stringify(cur),
  `Hasil per segmen (${baseLabel}, hanya segmen minimal 8 posisi):\n` + (segTxt || "(belum ada)"),
  "Catatan: posisi TP pasti untung dan SL pasti rugi, jangan jadikan itu temuan.",
  "Balas persis dengan format ini:",
  "RINGKAS: tiga kalimat pendek tentang apa yang untung dan apa yang rugi.",
  "SARAN: satu baris per saran, format nama_setting|nilai_baru|alasan maksimal 8 kata. Maksimal 4 baris. Nama harus dari daftar setting sekarang. Nilai harus masuk akal dibanding nilai sekarang dan didukung data. Kalau data kurang tulis: SARAN: tidak ada",
].join("\n\n");
if (PRINT) { console.log(tbl([["Periode", "Posisi", "Win", "Total"], ["24 jam", s1.n, wr(s1) + "%", pct(s1.pct)]]) + "\n" + segTxt + "\n\nPROMPT " + prompt.length); process.exit(0); }
const ask = async (b, k, m) => {
  const r = await fetch(b.replace(/\/$/, "") + "/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + k, "User-Agent": "OpenAI/JS 4.0.0" },
    body: JSON.stringify({ model: m, temperature: 0.2, max_tokens: 900, messages: [{ role: "user", content: prompt }] }),
    signal: AbortSignal.timeout(90000),
  });
  if (!r.ok) throw new Error("LLM " + r.status);
  return (await r.json()).choices?.[0]?.message?.content || "";
};
let txt = "";
if (process.env.FAKE_LLM) txt = process.env.FAKE_LLM;
else {
  try { txt = await ask(u.llmBaseUrl, u.llmApiKey, u.managementModel || u.llmModel); }
  catch (e) { txt = u.fallbackLlmApiKey ? await ask(u.fallbackLlmBaseUrl, u.fallbackLlmApiKey, u.fallbackLlmModel).catch(() => "") : ""; }
}
const ring = (/RINGKAS:\s*([\s\S]*?)(?=\n\s*SARAN:|$)/i.exec(txt) || [])[1]?.trim() || "Analisis AI belum tersedia.";
const sar = ((/SARAN:\s*([\s\S]*)$/i.exec(txt) || [])[1] || "").split("\n")
  .map((l) => l.replace(/^[-*\d.\s`]+/, "").split("|").map((x) => x.trim().replace(/`/g, "")))
  .filter((p) => p.length >= 3 && keys.includes(p[0]));
const tgl = new Date(now + 9 * 36e5).toISOString().slice(0, 16).replace("T", " ");
const per = [["Periode", "Posisi", "Win", "Total"], ["24 jam", s1.n, wr(s1) + "%", pct(s1.pct)], ["7 hari", s7.n, wr(s7) + "%", pct(s7.pct)], ["Sejak reset", sa.n, wr(sa) + "%", pct(sa.pct)]];
const out = [`<b>Review Aniki</b> ${tgl} JST`, "<b>Hasil</b>", tbl(per)];
if (best.length) out.push("<b>Paling untung</b>", tbl(segRows(best)));
if (worst.length) out.push("<b>Paling rugi</b>", tbl(segRows(worst)));
out.push("<b>Ringkas</b>", esc(ring), "<b>Saran</b>");
if (sar.length) out.push(tbl([["Setting", "Sekarang", "Saran"], ...sar.map((p) => [p[0], cur[p[0]], p[1]])]), sar.map((p) => "• " + esc(p[0] + ": " + p[2])).join("\n"));
else out.push("Belum ada saran, data belum cukup.");
out.push("<i>Saran hanya usulan, tidak mengubah setting otomatis.</i>");
const msg = out.join("\n");
if (process.env.SHOW_ONLY) { console.log(msg); process.exit(0); }
const chat = String(process.env.TELEGRAM_CHAT_ID || "").split(",")[0].trim();
const api = `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`;
const r = await fetch(api, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: chat, text: msg.slice(0, 4000), parse_mode: "HTML" }) });
if (!r.ok) console.log("Telegram gagal", r.status, (await r.text()).slice(0, 150));
else console.log("review terkirim", msg.length, "karakter");
