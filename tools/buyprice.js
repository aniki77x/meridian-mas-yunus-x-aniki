const DATAPI = "https://datapi.jup.ag/v1";
const WSOL = "So11111111111111111111111111111111111111112";

async function swaps(wallet, key, pages = 2) {
  let before, out = [];
  for (let i = 0; i < pages; i++) {
    const u = `https://api.helius.xyz/v0/addresses/${wallet}/transactions?api-key=${key}&type=SWAP&limit=100${before ? `&before=${before}` : ""}`;
    const r = await fetch(u);
    if (!r.ok) break;
    const a = await r.json();
    if (!Array.isArray(a) || !a.length) break;
    out.push(...a);
    before = a[a.length - 1].signature;
    if (a.length < 100) break;
  }
  return out;
}

function parseBuy(tx, wallet, mint) {
  const s = tx.events?.swap;
  if (!s) return null;
  const got = (s.tokenOutputs || []).find((t) => t.mint === mint && t.userAccount === wallet);
  if (!got) return null;
  const tokens = Number(got.rawTokenAmount.tokenAmount) / 10 ** got.rawTokenAmount.decimals;
  let sol = 0;
  if (s.nativeInput?.account === wallet) sol = Number(s.nativeInput.amount) / 1e9;
  else {
    const w = (s.tokenInputs || []).find((t) => t.mint === WSOL && t.userAccount === wallet);
    if (w) sol = Number(w.rawTokenAmount.tokenAmount) / 10 ** w.rawTokenAmount.decimals;
  }
  if (!(sol > 0) || !(tokens > 0)) return null;
  return { sol, tokens, ts: tx.timestamp };
}

export async function getTopBuyerAvgPrice({ mint, topN = 10 }) {
  const key = process.env.HELIUS_API_KEY;
  if (!key) throw new Error("HELIUS_API_KEY kosong");
  const hr = await fetch(`${DATAPI}/holders/${mint}?limit=100`);
  if (!hr.ok) throw new Error(`holders ${hr.status}`);
  const hd = await hr.json();
  const list = (Array.isArray(hd) ? hd : hd.holders || [])
    .filter((h) => !(h.tags || []).some((t) => /pool|amm|liquidity|raydium|orca|meteora|cex/i.test(t.name || t.id || "")))
    .slice(0, topN);
  const rows = [];
  let latest = null;
  for (const h of list) {
    const txs = await swaps(h.address, key);
    let sol = 0, tokens = 0;
    for (const tx of txs) {
      const b = parseBuy(tx, h.address, mint);
      if (!b) continue;
      sol += b.sol; tokens += b.tokens;
      if (!latest || b.ts > latest.ts) latest = { ts: b.ts, price: b.sol / b.tokens };
    }
    rows.push({ wallet: h.address, bought_tokens: tokens, spent_sol: sol, avg_sol: tokens > 0 ? sol / tokens : null });
  }
  const withData = rows.filter((r) => r.avg_sol != null);
  const totSol = withData.reduce((s, r) => s + r.spent_sol, 0);
  const totTok = withData.reduce((s, r) => s + r.bought_tokens, 0);
  const avg = totTok > 0 ? totSol / totTok : null;
  let nowPrice = latest?.price ?? null;
  try {
    const [a, b] = await Promise.all([
      fetch(`${DATAPI}/assets/search?query=${mint}`).then((r) => r.json()),
      fetch(`${DATAPI}/assets/search?query=${WSOL}`).then((r) => r.json()),
    ]);
    const tp = (Array.isArray(a) ? a[0] : a)?.usdPrice;
    const sp = (Array.isArray(b) ? b[0] : b)?.usdPrice;
    if (tp && sp) nowPrice = tp / sp;
  } catch {}
  return {
    checked: list.length,
    with_data: withData.length,
    avg_buy_sol: avg,
    price_now_sol: nowPrice,
    ratio: avg && nowPrice ? nowPrice / avg : null,
    rows,
  };
}
