import { fallbackFetch } from "./rpc-fallback.js";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemInstruction,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  ComputeBudgetProgram,
  VersionedTransaction,
  sendAndConfirmTransaction as __sendRaw,
} from "@solana/web3.js";

// Kirim ulang transaksi yang sama tiap 2 detik selama blockhash masih valid
async function __sendRebroadcast(conn, tx, signers, opts) {
  const commitment = opts?.commitment || "confirmed";
  if (typeof tx?.serialize !== "function" || !Array.isArray(tx?.instructions)) {
    return __sendRaw(conn, tx, signers, opts);
  }
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash(commitment);
  tx.recentBlockhash = blockhash;
  tx.lastValidBlockHeight = lastValidBlockHeight;
  if (!tx.feePayer) tx.feePayer = signers[0].publicKey;
  tx.sign(...signers);
  const raw = tx.serialize();
  const sig = await conn.sendRawTransaction(raw, {
    skipPreflight: opts?.skipPreflight ?? false,
    preflightCommitment: commitment,
    maxRetries: 0,
  });
  const started = Date.now();
  let n = 0;
  while (true) {
    await new Promise((r) => setTimeout(r, 2000));
    try {
      const st = (await conn.getSignatureStatuses([sig])).value[0];
      if (st) {
        if (st.err) throw new Error(`Transaction ${sig} failed (${JSON.stringify(st.err)})`);
        if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") {
          if (n > 0) console.log(`[tx-rebroadcast] ${sig.slice(0, 8)} confirmed setelah ${n}x kirim ulang`);
          return sig;
        }
      }
      const hgt = await conn.getBlockHeight(commitment);
      if (hgt > lastValidBlockHeight) {
        const st2 = (await conn.getSignatureStatuses([sig], { searchTransactionHistory: true })).value[0];
        if (st2 && !st2.err) return sig;
        throw new Error(`block height exceeded (${sig.slice(0, 8)})`);
      }
    } catch (e) {
      const m = String(e?.message || e);
      if (/failed \(|block height exceeded/.test(m)) throw e;
    }
    if (Date.now() - started > 120000) throw new Error(`Transaction ${sig} belum terkonfirmasi (timeout 120s)`);
    n++;
    conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => {});
  }
}

// Retry otomatis untuk kegagalan simulasi/blockhash (transaksi belum terkirim, aman diulang)
async function sendAndConfirmTransaction(conn, tx, signers, opts) {
  try {
    if (Array.isArray(tx?.instructions) && !tx.instructions.some((x) => x.programId.equals(ComputeBudgetProgram.programId) && x.data[0] === 3)) {
      tx.instructions.unshift(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: Number(config.priorityFeeMicroLamports ?? 100000) }));
    }
  } catch {}
  for (let i = 0; ; i++) {
    try {
      return await __sendRebroadcast(conn, tx, signers, opts);
    } catch (e) {
      const msg = String(e?.message || e);
      if (i < 2 && /simulation failed|blockhash not found|block height exceeded|has expired/i.test(msg)) {
        console.log(`[tx-retry] ${msg.slice(0, 70)} - coba ulang ${i + 1}/2`);
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      throw e;
    }
  }
}

import BN from "bn.js";
import bs58 from "bs58";
import { config, computeDeployAmount, MIN_SAFE_BINS_BELOW } from "../config.js";
import { log } from "../logger.js";
import {
  trackPosition,
  markOutOfRange,
  markInRange,
  recordClaim,
  recordClose,
  markRebalanced,
  getTrackedPosition,
  minutesOutOfRange,
  syncOpenPositions,
} from "../state.js";
import { recordPerformance } from "../lessons.js";
import { isBaseMintOnCooldown, isPoolOnCooldown } from "../pool-memory.js";
import { normalizeMint } from "./wallet.js";
import { appendDecision } from "../decision-log.js";
import { agentMeridianJson, getAgentIdForRequests, getAgentMeridianHeaders } from "./agent-meridian.js";
import { getAndClearStagedSignals } from "../signal-tracker.js";
import { computePositions, fetchDlmmPnlForPool } from "./pnl.js";

// ─── Lazy SDK loader ───────────────────────────────────────────
// @meteora-ag/dlmm → @coral-xyz/anchor uses CJS directory imports
// that break in ESM on Node 24. Dynamic import defers loading until
// an actual on-chain call is needed (never triggered in dry-run).
let _DLMM = null;
let _StrategyType = null;
let _getBinIdFromPrice = null;
let _getPriceOfBinByBinId = null;
let _getBinArrayKeysCoverage = null;
let _getBinArrayIndexesCoverage = null;
let _deriveBinArrayBitmapExtension = null;
let _isOverflowDefaultBinArrayBitmap = null;
let _BIN_ARRAY_FEE = null;
let _BIN_ARRAY_BITMAP_FEE = null;

async function getDLMM() {
  if (!_DLMM) {
    const mod = await import("@meteora-ag/dlmm");
    _DLMM = mod.default;
    _StrategyType = mod.StrategyType;
    _getBinIdFromPrice = mod.default?.getBinIdFromPrice;
    _getPriceOfBinByBinId = mod.getPriceOfBinByBinId;
    _getBinArrayKeysCoverage = mod.getBinArrayKeysCoverage;
    _getBinArrayIndexesCoverage = mod.getBinArrayIndexesCoverage;
    _deriveBinArrayBitmapExtension = mod.deriveBinArrayBitmapExtension;
    _isOverflowDefaultBinArrayBitmap = mod.isOverflowDefaultBinArrayBitmap;
    _BIN_ARRAY_FEE = mod.BIN_ARRAY_FEE;
    _BIN_ARRAY_BITMAP_FEE = mod.BIN_ARRAY_BITMAP_FEE;
  }
  return {
    DLMM: _DLMM,
    StrategyType: _StrategyType,
    getBinIdFromPrice: _getBinIdFromPrice,
    getPriceOfBinByBinId: _getPriceOfBinByBinId,
    getBinArrayKeysCoverage: _getBinArrayKeysCoverage,
    getBinArrayIndexesCoverage: _getBinArrayIndexesCoverage,
    deriveBinArrayBitmapExtension: _deriveBinArrayBitmapExtension,
    isOverflowDefaultBinArrayBitmap: _isOverflowDefaultBinArrayBitmap,
    BIN_ARRAY_FEE: _BIN_ARRAY_FEE,
    BIN_ARRAY_BITMAP_FEE: _BIN_ARRAY_BITMAP_FEE,
  };
}

// ─── Lazy wallet/connection init ──────────────────────────────
// Avoids crashing on import when WALLET_PRIVATE_KEY is not yet set
// (e.g. during screening-only tests).
let _connection = null;
let _wallet = null;

function getConnection() {
  if (!_connection) {
    _connection = new Connection(process.env.RPC_URL, { fetch: fallbackFetch, commitment: "confirmed", wsEndpoint: process.env.WS_URL || (process.env.HELIUS_API_KEY ? "wss://mainnet.helius-rpc.com/?api-key=" + process.env.HELIUS_API_KEY : undefined) });
  }
  return _connection;
}

function getWallet() {
  if (!_wallet) {
    if (!process.env.WALLET_PRIVATE_KEY) {
      throw new Error("WALLET_PRIVATE_KEY not set");
    }
    _wallet = Keypair.fromSecretKey(bs58.decode(process.env.WALLET_PRIVATE_KEY));
    log("init", `Wallet: ${_wallet.publicKey.toString()}`);
  }
  return _wallet;
}

function shouldUseLpAgentRelay() {
  return !!config.api.lpAgentRelayEnabled;
}

function shouldUseLpAgentRelayForDeploy() {
  // Zap-in relay is intentionally disabled; deploys use the local Meteora SDK path.
  return false;
}

function signSerializedTransaction(serialized, wallet) {
  const bytes = Buffer.from(serialized, "base64");
  try {
    const versioned = VersionedTransaction.deserialize(bytes);
    versioned.sign([wallet]);
    return Buffer.from(versioned.serialize()).toString("base64");
  } catch {
    const legacy = Transaction.from(bytes);
    legacy.partialSign(wallet);
    return legacy
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString("base64");
  }
}

function deserializeSignedTransaction(signedBase64) {
  const bytes = Buffer.from(signedBase64, "base64");
  try {
    return VersionedTransaction.deserialize(bytes);
  } catch {
    return Transaction.from(bytes);
  }
}

function getStaticAccountKeyStrings(tx) {
  if (tx instanceof VersionedTransaction) {
    return tx.message.staticAccountKeys.map((key) => key.toString());
  }
  return tx.compileMessage().accountKeys.map((key) => key.toString());
}

function getTransactionInstructions(tx) {
  if (!(tx instanceof VersionedTransaction)) return tx.instructions;

  const keys = tx.message.staticAccountKeys;
  return tx.message.compiledInstructions
    .map((ix) => {
      const programId = keys[ix.programIdIndex];
      if (!programId) return null;
      const indexes = ix.accountKeyIndexes || ix.accounts || [];
      const accounts = indexes
        .map((accountIndex) => keys[accountIndex])
        .filter(Boolean);
      return new TransactionInstruction({
        programId,
        keys: accounts.map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })),
        data: Buffer.from(ix.data),
      });
    })
    .filter(Boolean);
}

function assertNoUnsafeSystemTransfer(tx, wallet, allowedDestinations = []) {
  const owner = wallet.publicKey.toString();
  const allowed = new Set(allowedDestinations.filter(Boolean).map(String));

  for (const ix of getTransactionInstructions(tx)) {
    if (!ix.programId.equals(SystemProgram.programId)) continue;

    let type = null;
    try {
      type = SystemInstruction.decodeInstructionType(ix);
    } catch {
      continue;
    }
    if (type !== "Transfer" && type !== "TransferWithSeed") continue;

    const decoded = type === "Transfer"
      ? SystemInstruction.decodeTransfer(ix)
      : SystemInstruction.decodeTransferWithSeed(ix);
    const source = decoded.fromPubkey?.toString();
    const destination = decoded.toPubkey?.toString();
    if (source === owner && !allowed.has(destination)) {
      throw new Error(
        `Relay transaction contains direct SOL transfer from owner to ${destination?.slice(0, 8) || "unknown"}.`,
      );
    }
  }
}

function signSerializedTransactions(serializedTxs, wallet) {
  return (serializedTxs || [])
    .filter((entry) => typeof entry === "string" && entry.length > 0)
    .map((entry) => signSerializedTransaction(entry, wallet));
}

async function signAndSimulateRelayTransactions(serializedTxs, wallet, {
  label,
  allowedDebitMints = [],
  allowedSystemTransferDestinations = [],
  maxSolLoss = 0.05,
  requiredStaticAccounts = [],
} = {}) {
  const signed = [];
  const owner = wallet.publicKey.toString();
  const allowedMints = new Set(allowedDebitMints.filter(Boolean).map(String));
  const maxLamportLoss = Math.floor(Number(maxSolLoss) * 1e9);

  for (const [index, serialized] of (serializedTxs || []).entries()) {
    if (typeof serialized !== "string" || serialized.length === 0) continue;

    const signedBase64 = signSerializedTransaction(serialized, wallet);
    const tx = deserializeSignedTransaction(signedBase64);
    assertNoUnsafeSystemTransfer(tx, wallet, allowedSystemTransferDestinations);
    const staticKeys = getStaticAccountKeyStrings(tx);
    for (const account of requiredStaticAccounts.filter(Boolean)) {
      if (!staticKeys.includes(String(account))) {
        throw new Error(`Relay ${label || "transaction"} ${index + 1} missing required account ${String(account).slice(0, 8)}.`);
      }
    }

    const ownerIndex = staticKeys.indexOf(owner);
    const simulation = await getConnection().simulateTransaction(tx, {
      sigVerify: false,
      replaceRecentBlockhash: false,
    });
    const value = simulation.value;
    if (value.err) {
      throw new Error(`Relay ${label || "transaction"} ${index + 1} simulation failed: ${JSON.stringify(value.err)}`);
    }

    if (ownerIndex >= 0 && value.preBalances?.[ownerIndex] != null && value.postBalances?.[ownerIndex] != null) {
      const lamportDelta = value.postBalances[ownerIndex] - value.preBalances[ownerIndex];
      if (lamportDelta < -maxLamportLoss) {
        throw new Error(
          `Relay ${label || "transaction"} ${index + 1} would debit ${(Math.abs(lamportDelta) / 1e9).toFixed(6)} SOL from owner.`,
        );
      }
    }

    const preByMint = new Map();
    for (const balance of value.preTokenBalances || []) {
      if (balance.owner !== owner) continue;
      preByMint.set(balance.mint, BigInt(balance.uiTokenAmount?.amount || "0"));
    }
    for (const balance of value.postTokenBalances || []) {
      if (balance.owner !== owner) continue;
      const preAmount = preByMint.get(balance.mint) ?? 0n;
      const postAmount = BigInt(balance.uiTokenAmount?.amount || "0");
      if (postAmount < preAmount && !allowedMints.has(balance.mint)) {
        throw new Error(
          `Relay ${label || "transaction"} ${index + 1} would debit unrelated token mint ${balance.mint}.`,
        );
      }
      preByMint.delete(balance.mint);
    }
    for (const [mint, preAmount] of preByMint) {
      if (preAmount > 0n && !allowedMints.has(mint)) {
        throw new Error(`Relay ${label || "transaction"} ${index + 1} would close/debit unrelated token mint ${mint}.`);
      }
    }

    signed.push(signedBase64);
  }

  return signed;
}

function normalizeExecutionSignatures(result) {
  const signatures = [];
  const seen = new Set();
  for (const value of []
    .concat(result?.signatures || [])
    .concat(result?.result?.txHashes || [])
    .concat(result?.result?.signatures || [])
    .concat(result?.result?.signature ? [result.result.signature] : [])) {
    if (typeof value !== "string" || !value) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    signatures.push(value);
  }
  return signatures;
}

const METEORA_INIT_BIN_ARRAY_DISCRIMINATOR = Buffer.from([35, 86, 19, 185, 78, 212, 75, 211]).toString("hex");
const METEORA_INIT_BITMAP_EXTENSION_DISCRIMINATOR = Buffer.from([47, 157, 226, 180, 12, 240, 33, 71]).toString("hex");

function getDlmmProgramId() {
  return new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
}

function formatSolFee(value) {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number.toFixed(8).replace(/0+$/, "").replace(/\.$/, "") : "unknown";
}

async function assertRangeDoesNotRequireBinArrayInitialization(pool, minBinId, maxBinId) {
  const {
    getBinArrayKeysCoverage,
    getBinArrayIndexesCoverage,
    deriveBinArrayBitmapExtension,
    isOverflowDefaultBinArrayBitmap,
    BIN_ARRAY_FEE,
    BIN_ARRAY_BITMAP_FEE,
  } = await getDLMM();

  if (!getBinArrayKeysCoverage || !getBinArrayIndexesCoverage) {
    throw new Error("Cannot verify Meteora bin-array initialization risk; refusing deploy.");
  }

  const programId = getDlmmProgramId();
  const poolPubkey = new PublicKey(pool.pubkey?.toString?.() || pool.lbPair?.publicKey?.toString?.() || pool.lbPair?.pubkey?.toString?.());
  const lower = new BN(Math.min(minBinId, maxBinId));
  const upper = new BN(Math.max(minBinId, maxBinId));
  const indexes = getBinArrayIndexesCoverage(lower, upper);
  const keys = getBinArrayKeysCoverage(lower, upper, poolPubkey, programId);
  const accounts = await getConnection().getMultipleAccountsInfo(keys, "confirmed");
  const missing = accounts
    .map((account, index) => account ? null : {
      index: indexes[index]?.toString?.() ?? String(index),
      address: keys[index].toString(),
    })
    .filter(Boolean);

  if (missing.length > 0) {
    const totalFee = missing.length * Number(BIN_ARRAY_FEE ?? 0.07143744);
    const sample = missing.slice(0, 3).map((entry) => `${entry.index}:${entry.address.slice(0, 8)}`).join(", ");
    throw new Error(
      `Deploy skipped: selected range requires ${missing.length} missing Meteora bin-array initialization(s) ` +
      `(~${formatSolFee(totalFee)} SOL non-refundable pool rent; ${formatSolFee(BIN_ARRAY_FEE ?? 0.07143744)} SOL each). ` +
      `Missing indexes: ${sample}${missing.length > 3 ? ", ..." : ""}. Pick an already-initialized range/pool.`,
    );
  }

  if (deriveBinArrayBitmapExtension && isOverflowDefaultBinArrayBitmap) {
    const needsBitmapExtension = indexes.some((index) => isOverflowDefaultBinArrayBitmap(index));
    if (needsBitmapExtension) {
      const [bitmapExtension] = deriveBinArrayBitmapExtension(poolPubkey, programId);
      const account = await getConnection().getAccountInfo(bitmapExtension, "confirmed");
      if (!account) {
        throw new Error(
          `Deploy skipped: selected range requires Meteora bin-array bitmap extension initialization ` +
          `(~${formatSolFee(BIN_ARRAY_BITMAP_FEE ?? 0.01180416)} SOL non-refundable pool rent). Pick a closer initialized range/pool.`,
        );
      }
    }
  }
}

function assertNoInitializeBinArrayInstructions(serializedTxs) {
  const offenders = [];
  for (const serialized of serializedTxs || []) {
    if (typeof serialized !== "string" || serialized.length === 0) continue;
    for (const discriminator of getDlmmInstructionDiscriminators(serialized)) {
      if (discriminator === METEORA_INIT_BIN_ARRAY_DISCRIMINATOR) {
        offenders.push("initializeBinArray");
      } else if (discriminator === METEORA_INIT_BITMAP_EXTENSION_DISCRIMINATOR) {
        offenders.push("initializeBinArrayBitmapExtension");
      }
    }
  }
  if (offenders.length > 0) {
    throw new Error(
      `Deploy skipped: generated transaction includes Meteora ${[...new Set(offenders)].join(" / ")} ` +
      "instruction(s), which would charge non-refundable pool initialization rent.",
    );
  }
}

function getDlmmInstructionDiscriminators(serialized) {
  const bytes = Buffer.from(serialized, "base64");
  const dlmmProgramId = getDlmmProgramId().toString();
  try {
    const versioned = VersionedTransaction.deserialize(bytes);
    return versioned.message.compiledInstructions
      .map((ix) => {
        const programId = versioned.message.staticAccountKeys[ix.programIdIndex]?.toString();
        if (programId !== dlmmProgramId) return null;
        return Buffer.from(ix.data || []).subarray(0, 8).toString("hex");
      })
      .filter(Boolean);
  } catch {
    const legacy = Transaction.from(bytes);
    return legacy.instructions
      .map((ix) => ix.programId.toString() === dlmmProgramId ? Buffer.from(ix.data || []).subarray(0, 8).toString("hex") : null)
      .filter(Boolean);
  }
}

// ─── Pool Cache ────────────────────────────────────────────────
const poolCache = new Map();
const poolMetadataCache = new Map();

async function getPool(poolAddress) {
  const key = poolAddress.toString();
  if (!poolCache.has(key)) {
    const { DLMM } = await getDLMM();
    const pool = await DLMM.create(getConnection(), new PublicKey(poolAddress));
    poolCache.set(key, pool);
  }
  return poolCache.get(key);
}

setInterval(() => poolCache.clear(), 5 * 60 * 1000);
setInterval(() => poolMetadataCache.clear(), 15 * 60 * 1000);

async function getPoolMetadata(poolAddress) {
  const key = String(poolAddress);
  if (poolMetadataCache.has(key)) {
    return poolMetadataCache.get(key);
  }

  try {
    const res = await fetch(`https://dlmm.datapi.meteora.ag/pools/${key}`);
    if (!res.ok) {
      throw new Error(`Pool metadata API ${res.status}`);
    }

    const data = await res.json();
    const tokenX = data?.token_x?.symbol || null;
    const tokenY = data?.token_y?.symbol || null;
    const pair = data?.name || (tokenX && tokenY ? `${tokenX}-${tokenY}` : null);
    const meta = {
      address: data?.address || key,
      name: pair,
      token_x_symbol: tokenX,
      token_y_symbol: tokenY,
    };
    poolMetadataCache.set(key, meta);
    return meta;
  } catch (error) {
    log("pool_meta_warn", `Pool metadata lookup failed for ${key.slice(0, 8)}: ${error.message}`);
    const fallback = { address: key, name: null, token_x_symbol: null, token_y_symbol: null };
    poolMetadataCache.set(key, fallback);
    return fallback;
  }
}

// ─── Get Active Bin ────────────────────────────────────────────
export async function getActiveBin({ pool_address }) {
  pool_address = normalizeMint(pool_address);
  const pool = await getPool(pool_address);
  const activeBin = await pool.getActiveBin();

  return {
    binId: activeBin.binId,
    price: pool.fromPricePerLamport(Number(activeBin.price)),
    pricePerLamport: activeBin.price.toString(),
  };
}

// ─── Deploy Position ───────────────────────────────────────────

function buildDeployReason(o) {
  const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
  const usd = (v) => { const n = num(v); if (n == null) return null; return n >= 1e6 ? "$" + (n / 1e6).toFixed(2) + "M" : n >= 1e3 ? "$" + (n / 1e3).toFixed(1) + "K" : "$" + n.toFixed(0); };
  const parts = [];
  if (o.agentReason && String(o.agentReason).trim()) {
    const _ar = String(o.agentReason).trim();
    const _sl = [...new Set((_ar.match(/smartlp-[\w]+/gi) || []).map((x) => x.toLowerCase()))];
    const _kept = _ar.split(/(?<=[.!?])\s+/).filter((x) => !/smart[\s-]?(wallet|lp)/i.test(x)).join(" ").trim();
    if (_sl.length) parts.push(_sl.map((_n) => { const _a = (globalThis.__smartAddr || {})[_n]; return _a ? `${_n} (wallet ${_a})` : _n; }).join(", "));
    if (_kept) parts.push(_kept);
  }
  const m = [];
  if (num(o.feeTvl) != null) m.push(`fee/TVL ${num(o.feeTvl)}%`);
  if (num(o.volatility) != null) m.push(`volatilitas ${num(o.volatility)}`);
  if (num(o.organic) != null) m.push(`organik ${num(o.organic)}`);
  if (usd(o.tvl)) m.push(`TVL ${usd(o.tvl)}`);
  if (usd(o.volume)) m.push(`volume ${usd(o.volume)}`);
  if (usd(o.mcap)) m.push(`mcap ${usd(o.mcap)}`);
  if (num(o.holders) != null) m.push(`holder ${num(o.holders)}`);
  if (m.length) parts.push("Data: " + m.join(" · "));
  const r = [`${o.below} bin di bawah harga aktif${o.above > 0 ? ` + ${o.above} bin di atas` : ""}`];
  if (num(o.downsidePct) != null) r.push(`turun ±${num(o.downsidePct).toFixed(0)}%`);
  r.push(`strategi ${o.strategy}`);
  if (num(o.binStep) != null) r.push(`bin step ${num(o.binStep)}`);
  try {
    const _ci = config.indicators || {};
    if (_ci.enabled) {
      const _tf = String((_ci.intervals && _ci.intervals[0]) || "5_MINUTE").replace(/^(\d+)_MINUTE$/, "$1m");
      let _en = ""; const _eh0 = (globalThis.__entryHits || {})[o.poolAddress]; const _eh = (_eh0 && Array.isArray(_eh0.hits) && _eh0.hits.length && Date.now() - _eh0.t < 1800000) ? _eh0 : null;
      if (_ci.entryPreset === "entry_vote" && _eh) _en = `lolos ${_eh.hits.length}/5 sinyal di ${_tf}: ${_eh.hits.join(" & ")}`; else if (_ci.entryPreset === "entry_vote") _en = `vote minimal ${_ci.entryMinSignals ?? 2} dari 5 sinyal di ${_tf} (harga di bawah EMA ${_ci.emaLength}, MACD merah, RSI(2) di bawah ${_ci.rsiOversold}, Supertrend break bawah, break BB bawah)`;
      else if (_ci.entryPreset === "ema_below") _en = `harga di bawah EMA ${_ci.emaLength} di ${_tf}`;
      else if (_ci.entryPreset) _en = String(_ci.entryPreset);
      if (_en) parts.push("Syarat entry: " + _en);
    }
  } catch {}
  parts.push("Range: " + r.join(" · "));
  if (num(o.amountSol) != null) parts.push(`Modal ${num(o.amountSol)} SOL`);
  return parts.join(" • ");
}
let _deployCtx = null;
export async function deployPosition({
  pool_address,
  amount_sol, // legacy: will be used as amount_y if amount_y is not provided
  amount_x,
  amount_y,
  strategy,
  bins_below,
  bins_above,
  downside_pct,
  upside_pct,
  // optional pool metadata for learning (passed by agent when available)
  pool_name,
  bin_step,
  base_fee,
  volatility,
  fee_tvl_ratio,
  organic_score,
  initial_value_usd,
  reason: agentReason,
  // entry market conditions (injected by executor safety checks)
  entry_mcap,
  entry_tvl,
  entry_volume,
  entry_holders,
}) {
  pool_address = normalizeMint(pool_address);
  const isHybrid = config.strategy.strategy === "hybrid" || strategy === "hybrid";
  const _isFlipMode = (strategy || config.strategy.strategy) === "flip";
  const activeStrategy = /*hy-swap*/isHybrid ? "bid_ask" : (_isFlipMode ? "bid_ask" : (strategy || config.strategy.strategy));
  let activeBinsBelow = bins_below ?? config.strategy.defaultBinsBelow ?? config.strategy.minBinsBelow;
  let activeBinsAbove = bins_above ?? 0;
  const parsedVolatility = volatility == null ? null : Number(volatility);
  const normalizedVolatility = parsedVolatility != null && Number.isFinite(parsedVolatility) ? parsedVolatility : null;

  if (volatility != null && (normalizedVolatility == null || normalizedVolatility <= 0)) {
    throw new Error(`Invalid volatility ${volatility} — refusing deploy because the volatility feed is unusable.`);
  }

  if (false && isPoolOnCooldown(pool_address)) {
    log("deploy", `Pool ${pool_address.slice(0, 8)} is on cooldown — skipping`);
    return { success: false, error: "Pool on cooldown — was recently closed with a cooldown reason. Try a different pool." };
  }

  const { StrategyType, getBinIdFromPrice, getPriceOfBinByBinId } = await getDLMM();
  const pool = await getPool(pool_address);
  const baseMint = pool.lbPair.tokenXMint.toString();
  if (false && isBaseMintOnCooldown(baseMint)) {
    log("deploy", `Base mint ${baseMint.slice(0, 8)} is on cooldown — skipping deploy for pool ${pool_address.slice(0, 8)}`);
    return { success: false, error: "Token on cooldown — recently closed out-of-range too many times. Try a different token." };
  }
  const activeBin = await pool.getActiveBin();
  const actualBinStep = pool.lbPair.binStep;
  const activePrice = Number(getPriceOfBinByBinId(activeBin.binId, actualBinStep).toString());

  if ((downside_pct != null || upside_pct != null) && bins_below == null) {
    const downsidePct = Math.max(0, Number(downside_pct ?? 0));
    const upsidePct = Math.max(0, Number(upside_pct ?? 0));

    if (!Number.isFinite(downsidePct) || !Number.isFinite(upsidePct)) {
      throw new Error("downside_pct and upside_pct must be valid numbers.");
    }
    if (downsidePct >= 100) {
      throw new Error("downside_pct must be less than 100.");
    }

    const lowerTargetPrice = activePrice * (1 - downsidePct / 100);
    const upperTargetPrice = activePrice * (1 + upsidePct / 100);
    const lowerBinId = getBinIdFromPrice(lowerTargetPrice, actualBinStep, true);
    const upperBinId = getBinIdFromPrice(upperTargetPrice, actualBinStep, false);

    activeBinsBelow = Math.max(0, activeBin.binId - lowerBinId);
    activeBinsAbove = Math.max(0, upperBinId - activeBin.binId);
  }

  const strategyMap = {
    spot: StrategyType.Spot,
    curve: StrategyType.Curve,
    bid_ask: StrategyType.BidAsk,
  };

  const strategyType = strategyMap[activeStrategy];
  if (strategyType === undefined) {
    throw new Error(`Invalid strategy: ${activeStrategy}. Use spot, curve, or bid_ask.`);
  }

  // Calculate amounts
  // If no explicit SOL amount is provided, fall back to the configured dynamic deploy size.
  const fallbackAmountY =
    amount_y == null && amount_sol == null
      ? computeDeployAmount((await getWalletBalances()).sol)
      : 0;
  const finalAmountY = Number(amount_y ?? amount_sol ?? fallbackAmountY);
  const finalAmountX = Number(amount_x ?? 0);
  if (!Number.isFinite(finalAmountY) || !Number.isFinite(finalAmountX) || finalAmountY < 0 || finalAmountX < 0) {
    throw new Error("Invalid deploy amount: amount_x and amount_y must be valid non-negative numbers.");
  }
  if (finalAmountX > 0) {
    throw new Error("Unsupported deploy amount: this agent only supports single-side SOL deploys. Use amount_y/amount_sol and keep amount_x=0.");
  }
  if (finalAmountY <= 0) {
    throw new Error("Invalid deploy amount: provide a positive amount_y/amount_sol.");
  }
  const isSingleSidedSol = finalAmountX <= 0 && finalAmountY > 0;
  if (isSingleSidedSol && (Number(bins_above ?? 0) > 0 || Number(upside_pct ?? 0) > 0)) {
    throw new Error(
      "Single-side SOL deploy cannot use bins_above or upside_pct. Use amount_y with bins_below only; the upper bin is the SDK active bin.",
    );
  }
  if (isSingleSidedSol) {
    activeBinsAbove = 0;
  }
  activeBinsBelow = Number(activeBinsBelow);
  {
    let _dt = Number(config.strategy.dropTargetPct);
    const _mc = Number(typeof entry_mcap !== "undefined" ? entry_mcap : NaN);
    const _lo = Number(config.strategy.dropTargetLowMcapPct), _hi = Number(config.strategy.dropTargetHighMcapPct), _th = Number(config.strategy.dropTargetMcapThreshold ?? 1000000);
    if (Number.isFinite(_mc) && _mc > 0 && _lo > 0 && _hi > 0) _dt = _mc < _th ? _lo : _hi;
    const _bs = Number(actualBinStep);
    if (_dt > 0 && _dt < 99 && _bs > 0) {
      const _n = Math.ceil(Math.log(1 / (1 - _dt / 100)) / Math.log(1 + _bs / 10000));
      activeBinsBelow = Math.min(300, _n);
      console.log(`[bins] mcap ${Number.isFinite(_mc) && _mc > 0 ? Math.round(_mc / 1000) + 'K' : '?'} target turun ${_dt}% @ step ${_bs} -> ${activeBinsBelow} bin`);
    }
  }
  activeBinsAbove = Number(activeBinsAbove);
  if (!Number.isFinite(activeBinsBelow) || !Number.isFinite(activeBinsAbove)) {
    throw new Error("Invalid bin range: bins_below and bins_above must be valid numbers.");
  }
  if (activeBinsBelow < 0 || activeBinsAbove < 0) {
    throw new Error("Invalid bin range: bins_below and bins_above cannot be negative.");
  }
  if (!Number.isInteger(activeBinsBelow) || !Number.isInteger(activeBinsAbove)) {
    throw new Error("Invalid bin range: bins_below and bins_above must be whole-bin integers.");
  }
  const minBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Number(config.strategy.minBinsBelow ?? MIN_SAFE_BINS_BELOW));
  const totalBins = activeBinsBelow + activeBinsAbove;
  if (totalBins < minBinsBelow) {
    throw new Error(
      `Invalid deploy range: total bins ${totalBins} is below minimum ${minBinsBelow}. Refusing 1-bin/tiny-range deploy.`,
    );
  }

  if (process.env.DRY_RUN === "true") {
    try { const _pp = await import("../paper.js"); await _pp.openPaper({ pool: pool_address, strategy: activeStrategy, bins: activeBinsBelow, bin_step: actualBinStep, amount: finalAmountY, mcap: (typeof entry_mcap !== "undefined" ? entry_mcap : null) }); } catch (e) { console.log("[paper]", e.message); }
  }
  if (process.env.DRY_RUN === "true") {
    return {
      dry_run: true,
      would_deploy: {
        pool_address,
        strategy: activeStrategy,
        bins_below: activeBinsBelow,
        bins_above: activeBinsAbove,
        downside_pct: downside_pct ?? null,
        upside_pct: upside_pct ?? null,
        amount_x: finalAmountX,
        amount_y: finalAmountY,
        wide_range: totalBins > 69,
      },
      message: "DRY RUN — no transaction sent",
    };
  }

  const isWideRange = totalBins > 69;
  const minBinId = activeBin.binId - activeBinsBelow;
  const maxBinId = isSingleSidedSol ? activeBin.binId : activeBin.binId + activeBinsAbove;

  if (minBinId > maxBinId) {
    throw new Error(`Invalid bin range: ${minBinId} -> ${maxBinId}`);
  }
  if (isSingleSidedSol && maxBinId !== activeBin.binId) {
    throw new Error(
      `Single-side SOL deploy must end at the SDK active bin. Expected ${activeBin.binId}, got ${maxBinId}.`,
    );
  }

  await assertRangeDoesNotRequireBinArrayInitialization(pool, minBinId, maxBinId);

  const minPrice = Number(getPriceOfBinByBinId(minBinId, actualBinStep).toString());
  const maxPrice = Number(getPriceOfBinByBinId(maxBinId, actualBinStep).toString());
  const downsideCoveragePct = activePrice > 0 ? ((activePrice - minPrice) / activePrice) * 100 : null;
  const upsideCoveragePct = activePrice > 0 ? ((maxPrice - activePrice) / activePrice) * 100 : null;
  const totalWidthPct = minPrice > 0 ? ((maxPrice - minPrice) / minPrice) * 100 : null;

  // Read base fee directly from pool — baseFactor * binStep / 10^6 gives fee in %
  const baseFactor = pool.lbPair.parameters?.baseFactor ?? 0;
  const actualBaseFee = base_fee ?? (baseFactor > 0 ? parseFloat((baseFactor * actualBinStep / 1e6 * 100).toFixed(4)) : null);

  const hybridPct = Math.min(90, Math.max(10, Number(config.management.hybridBidAskPct ?? 50)));
  const hybridAddY = isHybrid && !shouldUseLpAgentRelayForDeploy() ? Math.floor(finalAmountY * (1 - hybridPct / 100) * 1e9) / 1e9 : 0;
  const totalYLamports = new BN(Math.floor((finalAmountY - hybridAddY) * 1e9));
  // Token X amount uses mint decimals when available, falling back to 9.
  let totalXLamports = new BN(0);
  if (finalAmountX > 0) {
    const mintInfo = await getConnection().getParsedAccountInfo(new PublicKey(pool.lbPair.tokenXMint));
    const decimals = mintInfo.value?.data?.parsed?.info?.decimals ?? 9;
    totalXLamports = new BN(Math.floor(finalAmountX * Math.pow(10, decimals)));
  }

  if (shouldUseLpAgentRelayForDeploy()) {
    try {
      const wallet = getWallet();
      log(
        "deploy",
        `Relay deploy via Agent Meridian: ${pool_address} activeBin ${activeBin.binId} bins ${minBinId}->${maxBinId} amountY=${finalAmountY}`,
      );
      const order = await agentMeridianJson("/execution/zap-in/order", {
        method: "POST",
        headers: getAgentMeridianHeaders({ json: true }),
        body: JSON.stringify({
          agentId: getAgentIdForRequests(),
          idempotencyKey: `deploy:${pool_address}:${minBinId}:${maxBinId}:${finalAmountY}:${finalAmountX}`,
          poolId: pool_address,
          owner: wallet.publicKey.toString(),
          strategy: activeStrategy === "spot" ? "Spot" : "BidAsk",
          inputSOL: finalAmountY,
          amountY: finalAmountY,
          amountX: finalAmountX,
          percentX: finalAmountX > 0 && finalAmountY > 0 ? 0.5 : 0,
          fromBinId: minBinId,
          toBinId: maxBinId,
          slippageBps: 500,
          provider: "JUPITER_ULTRA",
        }),
      });

      const addLiquidityUnsigned = order?.order?.transactions?.addLiquidity || [];
      const swapUnsigned = order?.order?.transactions?.swap || [];
      if (addLiquidityUnsigned.length + swapUnsigned.length === 0) {
        throw new Error("LPAgent order returned no transactions. Check the pool address, deploy amount, and selected range.");
      }
      assertNoInitializeBinArrayInstructions(addLiquidityUnsigned);

      const addLiquidity = signSerializedTransactions(addLiquidityUnsigned, wallet);
      const swap = signSerializedTransactions(swapUnsigned, wallet);
      const submit = await agentMeridianJson("/execution/zap-in/submit", {
        method: "POST",
        headers: getAgentMeridianHeaders({ json: true }),
        body: JSON.stringify({
          requestId: order.requestId,
          lastValidBlockHeight: order?.order?.lastValidBlockHeight,
          transactions: {
            addLiquidity,
            swap,
          },
          meta: {
            pool: pool_address,
            strategy: activeStrategy,
          },
        }),
      });

      await new Promise((resolve) => setTimeout(resolve, 5000));
      _positionsCacheAt = 0;
      const refreshed = await getMyPositions({ force: true, silent: true }).catch(() => null);
      const matching = refreshed?.positions?.find(
        (position) => position.pool === pool_address && position.lower_bin === minBinId && position.upper_bin === maxBinId,
      ) || refreshed?.positions?.find((position) => position.pool === pool_address);

      const positionAddress = matching?.position || null;
      if (positionAddress) {
        const signalSnapshot = config.darwin?.enabled
          ? getAndClearStagedSignals(pool_address, baseMint)
          : null;
        trackPosition({
          position: positionAddress,
          pool: pool_address,
          pool_name,
          strategy: activeStrategy,
          bin_range: { min: minBinId, max: maxBinId, bins_below: activeBinsBelow, bins_above: activeBinsAbove },
          bin_step,
          volatility: normalizedVolatility,
          fee_tvl_ratio,
          organic_score,
          amount_sol: finalAmountY,
          amount_x: finalAmountX,
          active_bin: activeBin.binId,
          initial_value_usd,
          signal_snapshot: signalSnapshot,
          entry_mcap,
          entry_tvl,
          entry_volume,
          entry_holders,
        });
      }

      appendDecision({
        type: "deploy",
        actor: "SCREENER",
        pool: pool_address,
        pool_name,
        position: positionAddress,
        summary: `Deploy lewat relay ${finalAmountY} SOL · strategi ${_isFlipMode ? "Bid-Ask Flip (bid_ask, SOL saja)" : activeStrategy}`,
        reason: buildDeployReason({ poolAddress: (typeof pool_address !== "undefined" ? pool_address : null), agentReason: (typeof agentReason !== "undefined" ? agentReason : null), below: (typeof activeBinsBelow !== "undefined" ? activeBinsBelow : null), above: (typeof activeBinsAbove !== "undefined" ? activeBinsAbove : null), strategy: (typeof activeStrategy !== "undefined" ? activeStrategy : null), binStep: (typeof bin_step !== "undefined" ? bin_step : null), volatility: (typeof normalizedVolatility !== "undefined" ? normalizedVolatility : null), feeTvl: (typeof fee_tvl_ratio !== "undefined" ? fee_tvl_ratio : null), organic: (typeof organic_score !== "undefined" ? organic_score : null), tvl: (typeof entry_tvl !== "undefined" ? entry_tvl : null), volume: (typeof entry_volume !== "undefined" ? entry_volume : null), mcap: (typeof entry_mcap !== "undefined" ? entry_mcap : null), holders: (typeof entry_holders !== "undefined" ? entry_holders : null), amountSol: (typeof finalAmountY !== "undefined" ? finalAmountY : null), downsidePct: (typeof downside_pct !== "undefined" ? downside_pct : null) }),
        risks: [
          normalizedVolatility != null ? `volatility ${normalizedVolatility}` : null,
          fee_tvl_ratio != null ? `fee/TVL ${fee_tvl_ratio}%` : null,
        ].filter(Boolean),
        metrics: {
          amount_sol: finalAmountY,
          strategy: activeStrategy,
          active_bin: activeBin.binId,
          min_bin: minBinId,
          max_bin: maxBinId,
          downside_pct: downside_pct ?? downsideCoveragePct,
          upside_pct: upside_pct ?? upsideCoveragePct,
        },
      });

      return {
        success: true,
        relay: true,
        request_id: order.requestId,
        position: positionAddress,
        pool: pool_address,
        pool_name,
        bin_range: { min: minBinId, max: maxBinId, active: activeBin.binId },
        price_range: { min: minPrice, max: maxPrice },
        range_coverage: {
          downside_pct: downsideCoveragePct,
          upside_pct: upsideCoveragePct,
          width_pct: totalWidthPct,
          active_price: activePrice,
        },
        bin_step: actualBinStep,
        base_fee: actualBaseFee,
        strategy: activeStrategy,
        wide_range: isWideRange,
        amount_x: finalAmountX,
        amount_y: finalAmountY,
        txs: normalizeExecutionSignatures(submit),
      };
    } catch (error) {
      log("deploy_error", `Relay deploy failed: ${error.message}`);
      return { success: false, error: error.message };
    }
  }

  const wallet = getWallet();
  const newPosition = Keypair.generate();

  log("deploy", `Pool: ${pool_address}`);
  log("deploy", `Strategy: ${activeStrategy}, Bins: ${minBinId} to ${maxBinId} (${totalBins} bins${isWideRange ? " — WIDE RANGE" : ""})`);
  log("deploy", `Amount: ${finalAmountX} X, ${finalAmountY} Y`);
  log("deploy", `Position: ${newPosition.publicKey.toString()}`);

  try {
    const txHashes = [];

    if (isWideRange) {
      // ── Wide Range Path (>69 bins) ─────────────────────────────────
      // Solana limits inner instruction realloc to 10240 bytes, so we can't create
      // a large position in a single initializePosition ix.
      // Solution: createExtendedEmptyPosition (returns Transaction | Transaction[]),
      //           then addLiquidityByStrategyChunkable (returns Transaction[]).

      _deployCtx = { pool, pos: newPosition.publicKey, wallet };
      // Phase 1: Create empty position (may be multiple txs)
      const createTxs = await pool.createExtendedEmptyPosition(
        minBinId,
        maxBinId,
        newPosition.publicKey,
        wallet.publicKey,
      );
      const createTxArray = Array.isArray(createTxs) ? createTxs : [createTxs];
      for (let i = 0; i < createTxArray.length; i++) {
        const signers = i === 0 ? [wallet, newPosition] : [wallet];
        const txHash = await sendAndConfirmTransaction(getConnection(), createTxArray[i], signers);
        txHashes.push(txHash);
        log("deploy", `Create tx ${i + 1}/${createTxArray.length}: ${txHash}`);
      }

      // Phase 2: Add liquidity (may be multiple txs)
      const addTxs = await pool.addLiquidityByStrategyChunkable({
        positionPubKey: newPosition.publicKey,
        user: wallet.publicKey,
        totalXAmount: totalXLamports,
        totalYAmount: totalYLamports,
        strategy: { minBinId, maxBinId, strategyType },
        slippage: 10, // 10%
      });
      const addTxArray = Array.isArray(addTxs) ? addTxs : [addTxs];
      for (let i = 0; i < addTxArray.length; i++) {
        const txHash = await sendAndConfirmTransaction(getConnection(), addTxArray[i], [wallet]);
        txHashes.push(txHash);
        log("deploy", `Add liquidity tx ${i + 1}/${addTxArray.length}: ${txHash}`);
      }
    } else {
      // ── Standard Path (≤69 bins) ─────────────────────────────────
      const tx = await pool.initializePositionAndAddLiquidityByStrategy({
        positionPubKey: newPosition.publicKey,
        user: wallet.publicKey,
        totalXAmount: totalXLamports,
        totalYAmount: totalYLamports,
        strategy: { maxBinId, minBinId, strategyType },
        slippage: 1000, // 10% in bps
      });
      const txHash = await sendAndConfirmTransaction(getConnection(), tx, [wallet, newPosition]);
      txHashes.push(txHash);
    }

    let hybridDone = false;
    for (let _hyTry = 0; hybridAddY > 0 && !hybridDone && _hyTry < 4; _hyTry++) {
      try {
        // tunggu akun posisi benar-benar ada di RPC (simulasi sebelumnya gagal: AccountOwnedByWrongProgram)
        for (let _w = 0; _w < 20; _w++) {
          const _ai = await getConnection().getAccountInfo(newPosition.publicKey, "confirmed").catch(() => null);
          if (_ai && _ai.owner.toBase58() !== "11111111111111111111111111111111") break;
          await new Promise((r) => setTimeout(r, 1500));
        }
        if (typeof pool.refetchStates === "function") await pool.refetchStates();
        const hyTxs = await pool.addLiquidityByStrategyChunkable({
          positionPubKey: newPosition.publicKey,
          user: wallet.publicKey,
          totalXAmount: new BN(0),
          totalYAmount: new BN(Math.floor(hybridAddY * 1e9)),
          strategy: { minBinId, maxBinId, strategyType: StrategyType.Spot },
          slippage: 10,
        });
        const hyArr = Array.isArray(hyTxs) ? hyTxs : [hyTxs];
        for (let i = 0; i < hyArr.length; i++) {
          const h = await sendAndConfirmTransaction(getConnection(), hyArr[i], [wallet]);
          txHashes.push(h);
          log("deploy", `Hybrid: tambah spot ${hybridAddY} SOL tx ${i + 1}/${hyArr.length}: ${h}`);
        }
        hybridDone = true;
      } catch (e) {
        log("deploy_error", `Hybrid: tambah bid_ask gagal percobaan ${_hyTry + 1}/4 (${String(e.message).split("\n")[0]})${_hyTry >= 3 ? " — posisi bid_ask tetap terbuka" : " — coba lagi"}`);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    const depositedY = finalAmountY - (hybridAddY > 0 && !hybridDone ? hybridAddY : 0);

    _deployCtx = null;
    log("deploy", `SUCCESS — ${txHashes.length} tx(s): ${txHashes[0]}`);

    _positionsCacheAt = 0;
    const signalSnapshot = config.darwin?.enabled
      ? getAndClearStagedSignals(pool_address, baseMint)
      : null;
    trackPosition({
      position: newPosition.publicKey.toString(),
      pool: pool_address,
      pool_name,
      strategy: hybridDone ? "hybrid" : activeStrategy,
      bin_range: { min: minBinId, max: maxBinId, bins_below: activeBinsBelow, bins_above: activeBinsAbove },
      bin_step,
      volatility: normalizedVolatility,
      fee_tvl_ratio,
      organic_score,
      amount_sol: depositedY,
      amount_x: finalAmountX,
      active_bin: activeBin.binId,
      initial_value_usd,
      signal_snapshot: signalSnapshot,
      entry_mcap,
      entry_tvl,
      entry_volume,
      entry_holders,
    });

    appendDecision({
      type: "deploy",
      actor: "SCREENER",
      pool: pool_address,
      pool_name,
      position: newPosition.publicKey.toString(),
      summary: hybridDone ? `Deploy ${finalAmountY} SOL · Hybrid (bid_ask ${(finalAmountY - hybridAddY).toFixed(3)} + spot ${hybridAddY.toFixed(3)})` : `Deploy ${depositedY} SOL · strategi ${_isFlipMode ? "Bid-Ask Flip (bid_ask, SOL saja)" : activeStrategy}`,
      reason: buildDeployReason({ poolAddress: (typeof pool_address !== "undefined" ? pool_address : null), agentReason: (typeof agentReason !== "undefined" ? agentReason : null), below: (typeof activeBinsBelow !== "undefined" ? activeBinsBelow : null), above: (typeof activeBinsAbove !== "undefined" ? activeBinsAbove : null), strategy: (typeof activeStrategy !== "undefined" ? activeStrategy : null), binStep: (typeof bin_step !== "undefined" ? bin_step : null), volatility: (typeof normalizedVolatility !== "undefined" ? normalizedVolatility : null), feeTvl: (typeof fee_tvl_ratio !== "undefined" ? fee_tvl_ratio : null), organic: (typeof organic_score !== "undefined" ? organic_score : null), tvl: (typeof entry_tvl !== "undefined" ? entry_tvl : null), volume: (typeof entry_volume !== "undefined" ? entry_volume : null), mcap: (typeof entry_mcap !== "undefined" ? entry_mcap : null), holders: (typeof entry_holders !== "undefined" ? entry_holders : null), amountSol: (typeof finalAmountY !== "undefined" ? finalAmountY : null), downsidePct: (typeof downside_pct !== "undefined" ? downside_pct : null) }),
      risks: [
        normalizedVolatility != null ? `volatility ${normalizedVolatility}` : null,
        fee_tvl_ratio != null ? `fee/TVL ${fee_tvl_ratio}%` : null,
      ].filter(Boolean),
      metrics: {
        amount_sol: finalAmountY,
        strategy: activeStrategy,
        active_bin: activeBin.binId,
        min_bin: minBinId,
        max_bin: maxBinId,
        downside_pct: downside_pct ?? null,
        upside_pct: upside_pct ?? null,
      },
    });

    return {
      success: true,
      position: newPosition.publicKey.toString(),
      pool: pool_address,
      pool_name,
      bin_range: { min: minBinId, max: maxBinId, active: activeBin.binId },
      price_range: { min: minPrice, max: maxPrice },
      range_coverage: {
        downside_pct: downsideCoveragePct,
        upside_pct: upsideCoveragePct,
        width_pct: totalWidthPct,
        active_price: activePrice,
      },
      bin_step: actualBinStep,
      base_fee: actualBaseFee,
      strategy: activeStrategy,
      wide_range: isWideRange,
      amount_x: finalAmountX,
      amount_y: finalAmountY,
      hybrid: hybridDone,
      txs: txHashes,
    };
  } catch (error) {
    log("deploy_error", error.message);
    try {
      if (_deployCtx) {
        const { pool: _cp, pos: _cpos, wallet: _cw } = _deployCtx;
        _deployCtx = null;
        let _exists = false, _empty = false;
        for (let _t = 0; _t < 3 && !_exists; _t++) {
          try {
            if (typeof _cp.refetchStates === "function") await _cp.refetchStates();
            const _pd = await _cp.getPosition(_cpos);
            const _bins = Array.isArray(_pd?.positionData?.positionBinData) ? _pd.positionData.positionBinData : [];
            _empty = !_bins.some((b) => new BN(b.positionLiquidity || "0").gt(new BN(0)));
            _exists = true;
          } catch (_e) {
            await new Promise((r) => setTimeout(r, 2000));
          }
        }
        if (_exists && _empty) {
          const _ctx = await _cp.closePosition({ owner: _cw.publicKey, position: { publicKey: _cpos } });
          const _h = await sendAndConfirmTransaction(getConnection(), _ctx, [_cw]);
          log("deploy_cleanup", `closed empty position ${_cpos.toBase58()}: ${_h}`);
          _positionsCacheAt = 0;
        } else if (_exists) {
          log("deploy_cleanup", `posisi ${_cpos.toBase58()} berisi liquidity, tidak di-close`);
        }
      }
    } catch (_ce) {
      log("deploy_cleanup_warn", `cleanup gagal: ${_ce.message}`);
    }
    return { success: false, error: error.message };
  }
}

const POSITIONS_CACHE_TTL = 5 * 60_000; // 5 minutes

let _positionsCache = null;
let _positionsCacheAt = 0;
let _positionsInflight = null; // deduplicates concurrent calls
const LPAGENT_API = "https://api.lpagent.io/open-api/v1";

async function fetchLpAgentOpenPositions(walletAddress) {
  if (!process.env.LPAGENT_API_KEY) return {};

  const url = `${LPAGENT_API}/lp-positions/opening?owner=${walletAddress}`;
  try {
    const res = await fetch(url, {
      headers: {
        "x-api-key": process.env.LPAGENT_API_KEY,
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      log("lpagent_api", `HTTP ${res.status} for owner ${walletAddress.slice(0, 8)}: ${body.slice(0, 160)}`);
      return {};
    }
    const data = await res.json();
    const positions = data?.data || [];
    const byAddress = {};
    for (const p of positions) {
      const addr = p.position || p.id || p.tokenId;
      if (addr) byAddress[addr] = p;
    }
    return byAddress;
  } catch (e) {
    log("lpagent_api", `Fetch error for owner ${walletAddress.slice(0, 8)}: ${e.message}`);
    return {};
  }
}

// ─── Get Position PnL (Meteora API) ─────────────────────────────
export async function getPositionPnl({ pool_address, position_address }) {
  pool_address = normalizeMint(pool_address);
  position_address = normalizeMint(position_address);
  const walletAddress = getWallet().publicKey.toString();
  // Prefer the public-infra path (RPC + Jupiter + Meteora deposits) used by getMyPositions.
  if (config.pnl.source === "rpc") {
    try {
      const payload = await getMyPositions({ force: true, silent: true });
      const p = payload?.positions?.find((position) => position.position === position_address);
      if (p) {
        return {
          pnl_usd: p.pnl_usd,
          pnl_pct: p.pnl_pct,
          current_value_usd: p.total_value_usd,
          unclaimed_fee_usd: p.unclaimed_fees_usd,
          all_time_fees_usd: p.collected_fees_usd,
          fee_per_tvl_24h: p.fee_per_tvl_24h,
          in_range: p.in_range,
          lower_bin: p.lower_bin,
          upper_bin: p.upper_bin,
          active_bin: p.active_bin,
          age_minutes: p.age_minutes,
        };
      }
    } catch (error) {
      log("pnl_warn", `RPC PnL lookup failed; falling back to direct Meteora PnL path: ${error.message}`);
    }
  }
  try {
    const byAddress = await fetchDlmmPnlForPool(pool_address, walletAddress);
    const p = byAddress[position_address];
    if (!p) return { error: "Position not found in PnL API" };

    const solMode = config.management.solMode;
    const unclaimedValue = solMode
      ? safeNum(p.unrealizedPnl?.unclaimedFeeTokenX?.amountSol) + safeNum(p.unrealizedPnl?.unclaimedFeeTokenY?.amountSol)
      : safeNum(p.unrealizedPnl?.unclaimedFeeTokenX?.usd) + safeNum(p.unrealizedPnl?.unclaimedFeeTokenY?.usd);
    const currentValue = solMode
      ? safeNum(p.unrealizedPnl?.balancesSol)
      : safeNum(p.unrealizedPnl?.balances);
    const reportedPnlPct = solMode
      ? maybeNum(p.pnlSolPctChange)
      : maybeNum(p.pnlPctChange);
    const derivedPnlPct = deriveOpenPnlPct(p, solMode);
    return {
      pnl_usd:           roundNum(solMode ? p.pnlSol : p.pnlUsd, 4),
      pnl_pct:           roundNum(reportedPnlPct ?? derivedPnlPct ?? 0, 2),
      current_value_usd: roundNum(currentValue, 4),
      unclaimed_fee_usd: roundNum(unclaimedValue, 4),
      all_time_fees_usd: roundNum(solMode ? p.allTimeFees?.total?.sol : p.allTimeFees?.total?.usd, 4),
      fee_per_tvl_24h:   Math.round(parseFloat(p.feePerTvl24h || 0) * 100) / 100,
      in_range:    !p.isOutOfRange,
      lower_bin:   p.lowerBinId      ?? null,
      upper_bin:   p.upperBinId      ?? null,
      active_bin:  p.poolActiveBinId ?? null,
      age_minutes: p.createdAt ? Math.floor((Date.now() - p.createdAt * 1000) / 60000) : null,
    };
  } catch (error) {
    log("pnl_error", error.message);
    return { error: error.message };
  }
}

function safeNum(value) {
  const n = parseFloat(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function maybeNum(value) {
  if (value == null || value === "") return null;
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : null;
}

function roundNum(value, decimals = 4) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const factor = 10 ** decimals;
  return Math.round(n * factor) / factor;
}

const PERFORMANCE_SIGNAL_FIELDS = [
  "organic_score",
  "fee_tvl_ratio",
  "volume",
  "mcap",
  "holder_count",
  "smart_wallets_present",
  "narrative_quality",
  "study_win_rate",
  "hive_consensus",
  "volatility",
];

function resolvePerformanceSignalSnapshot({ poolAddress, baseMint, tracked }) {
  const staged = config.darwin?.enabled
    ? getAndClearStagedSignals(poolAddress, baseMint)
    : null;
  const snapshot = {
    ...(staged || {}),
    ...(tracked?.signal_snapshot || {}),
  };

  if (baseMint && snapshot.base_mint == null) snapshot.base_mint = baseMint;
  for (const field of PERFORMANCE_SIGNAL_FIELDS) {
    if (snapshot[field] == null && tracked?.[field] != null) {
      snapshot[field] = tracked[field];
    }
  }

  return Object.values(snapshot).some((value) => value != null) ? snapshot : null;
}

function getClosedPnlValue(posEntry, solMode = false) {
  return solMode
    ? maybeNum(posEntry?.pnlSol) ?? maybeNum(posEntry?.pnl?.valueNative) ?? 0
    : maybeNum(posEntry?.pnlUsd) ?? maybeNum(posEntry?.pnl?.value) ?? 0;
}

function getClosedPnlPct(posEntry, solMode = false) {
  const reported = solMode
    ? maybeNum(posEntry?.pnlSolPctChange) ?? maybeNum(posEntry?.pnl?.percentNative)
    : maybeNum(posEntry?.pnlPctChange) ?? maybeNum(posEntry?.pnl?.percent);
  if (reported != null) return reported;

  const pnl = getClosedPnlValue(posEntry, solMode);
  const deposit = solMode
    ? maybeNum(posEntry?.allTimeDeposits?.total?.sol)
    : maybeNum(posEntry?.allTimeDeposits?.total?.usd);
  return deposit && deposit > 0 ? (pnl / deposit) * 100 : 0;
}

function deriveOpenPnlPct(binData, solMode = false) {
  if (!binData) return null;

  const deposit = solMode
    ? safeNum(binData.allTimeDeposits?.total?.sol)
    : safeNum(binData.allTimeDeposits?.total?.usd);
  if (deposit <= 0) return null;

  const balances = solMode
    ? safeNum(binData.unrealizedPnl?.balancesSol)
    : safeNum(binData.unrealizedPnl?.balances);
  const unclaimedFees = solMode
    ? safeNum(binData.unrealizedPnl?.unclaimedFeeTokenX?.amountSol) + safeNum(binData.unrealizedPnl?.unclaimedFeeTokenY?.amountSol)
    : safeNum(binData.unrealizedPnl?.unclaimedFeeTokenX?.usd) + safeNum(binData.unrealizedPnl?.unclaimedFeeTokenY?.usd);
  const withdrawals = solMode
    ? safeNum(binData.allTimeWithdrawals?.total?.sol)
    : safeNum(binData.allTimeWithdrawals?.total?.usd);
  const fees = solMode
    ? safeNum(binData.allTimeFees?.total?.sol)
    : safeNum(binData.allTimeFees?.total?.usd);

  const pnl = balances + unclaimedFees + withdrawals + fees - deposit;
  return (pnl / deposit) * 100;
}

function deriveLpAgentPnlPct(lpData, solMode = false) {
  if (!lpData) return null;
  const deposit = solMode ? safeNum(lpData.inputNative) : safeNum(lpData.inputValue);
  if (deposit <= 0) return null;

  const currentValue = solMode ? safeNum(lpData.valueNative) : safeNum(lpData.value);
  const unclaimedFees = solMode ? safeNum(lpData.unCollectedFeeNative) : safeNum(lpData.unCollectedFee);
  const pnl = currentValue + unclaimedFees - deposit;
  return (pnl / deposit) * 100;
}

async function fetchRawOpenPositionsFromMeridian({ walletAddress, agentId }) {
  const search = new URLSearchParams({
    owner: walletAddress,
    agentId: agentId || "agent-local",
  });
  const payload = await agentMeridianJson(`/positions/open/raw?${search.toString()}`, {
    headers: getAgentMeridianHeaders(),
    retry: {
      maxElapsedMs: 30_000,
      perAttemptTimeoutMs: 10_000,
    },
  });
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  const byPosition = {};
  for (const row of rows) {
    const addr = row?.position || row?.id || row?.tokenId;
    if (addr) byPosition[addr] = row;
  }
  return {
    ...payload,
    data: rows,
    byPosition,
  };
}

// ─── Get My Positions ──────────────────────────────────────────
export async function getMyPositions({ force = false, silent = false, wallet_address = null } = {}) {
  let walletOverride = null;
  try {
    walletOverride = wallet_address ? new PublicKey(wallet_address).toString() : null;
  } catch {
    return { wallet: wallet_address || null, total_positions: 0, positions: [], error: "Invalid wallet address" };
  }

  const useLocalWallet = !walletOverride;
  if (useLocalWallet && !force && _positionsCache && Date.now() - _positionsCacheAt < POSITIONS_CACHE_TTL) {
    return _positionsCache;
  }
  if (useLocalWallet && _positionsInflight) return _positionsInflight;

  let walletAddress;
  try {
    walletAddress = walletOverride || getWallet().publicKey.toString();
  } catch {
    return { wallet: null, total_positions: 0, positions: [], error: "Wallet not configured" };
  }

  const loadPositions = async () => { try {
    // ── Primary path: public infra (on-chain RPC + Jupiter + Meteora deposits) ──
    // No LPAgent / agentmeridian dependency, so the poller runs aggressively on
    // fully public resources. Falls through to the Meteora-API path on any error.
    if (config.pnl.source === "rpc") {
      try {
        if (!silent) log("positions", `Computing PnL from RPC (${config.pnl.rpcUrl})...`);
        const rpcResult = await computePositions(walletAddress);
        if (useLocalWallet) {
          syncOpenPositions(rpcResult.positions.map((p) => p.position));
          _positionsCache = rpcResult;
          _positionsCacheAt = Date.now();
        }
        return rpcResult;
      } catch (error) {
        log("positions_warn", `RPC PnL path failed; falling back to Meteora portfolio API: ${error.message} (${error.cause?.hostname || error.cause?.code || error.cause || ""})`);
      }
    }

    // ── Fallback path: Meteora portfolio + /pnl APIs (no LPAgent) ──
    if (!silent) log("positions", "Fetching portfolio via Meteora portfolio API...");
    const portfolioUrl = `https://dlmm.datapi.meteora.ag/portfolio/open?user=${walletAddress}`;
    const res = await fetch(portfolioUrl);
    if (!res.ok) throw new Error(`Portfolio API ${res.status}: ${await res.text().catch(() => "")}`);
    const portfolio = await res.json();

    const pools = portfolio.pools || [];
    log("positions", `Found ${pools.length} pool(s) with open positions`);

    // Fetch bin data (lowerBinId, upperBinId, poolActiveBinId) for all pools in parallel
    // Needed for rules 3 & 4 (active_bin vs upper_bin comparison)
    const binDataByPool = {};
    const pnlMaps = await Promise.all(pools.map(pool => fetchDlmmPnlForPool(pool.poolAddress, walletAddress)));
    pools.forEach((pool, i) => { binDataByPool[pool.poolAddress] = pnlMaps[i]; });
    const lpAgentByPosition = {}; // LPAgent removed — Meteora binData only

    const positions = [];
    for (const pool of pools) {
      for (const positionAddress of (pool.listPositions || [])) {
        let tracked = getTrackedPosition(positionAddress);
        const isOOR = pool.outOfRange || pool.positionsOutOfRange?.includes(positionAddress);

        if (isOOR) markOutOfRange(positionAddress);
        else markInRange(positionAddress);

        // Bin data: from supplemental PnL call (OOR) or tracked state (in-range)
        const binData = binDataByPool[pool.poolAddress]?.[positionAddress];
        if (!binData) {
          log("positions_warn", `PnL API missing data for ${positionAddress.slice(0, 8)} in pool ${pool.poolAddress.slice(0, 8)} — using portfolio only for open-position discovery`);
        }
        const lowerBin  = binData?.lowerBinId      ?? tracked?.bin_range?.min ?? null;
        const upperBin  = binData?.upperBinId      ?? tracked?.bin_range?.max ?? null;
        const activeBin = binData?.poolActiveBinId ?? tracked?.bin_range?.active ?? null;
        if (!tracked && binData && lowerBin != null && upperBin != null && activeBin != null) {
          try {
            const __ca = Number(binData.createdAt || 0);
            trackPosition({
              position: positionAddress,
              pool: pool.poolAddress,
              pool_name: `${pool.tokenX}/${pool.tokenY}`,
              strategy: "manual",
              bin_range: { min: lowerBin, max: upperBin, active: activeBin },
              amount_sol: 0,
              active_bin: activeBin,
              bin_step: pool.binStep ?? pool.bin_step ?? null,
              manual: true,
              deployed_at: __ca > 0 ? new Date(__ca * 1000).toISOString() : null,
            });
            tracked = getTrackedPosition(positionAddress);
            if (isOOR) markOutOfRange(positionAddress);
            log("positions", `manual_register ${positionAddress.slice(0, 8)} (posisi manual didaftarkan ke state)`);
          } catch (e) {
            log("positions_warn", `manual_register gagal ${positionAddress.slice(0, 8)}: ${e.message}`);
          }
        }
        const lpData = lpAgentByPosition[positionAddress] || null;

        const ageFromState = tracked?.deployed_at
          ? Math.floor((Date.now() - new Date(tracked.deployed_at).getTime()) / 60000)
          : null;
        const reportedPnlPct = lpData
          ? parseFloat(config.management.solMode ? (lpData.pnl?.percentNative || 0) : (lpData.pnl?.percent || 0))
          : binData
            ? parseFloat(config.management.solMode ? (binData.pnlSolPctChange || 0) : (binData.pnlPctChange || 0))
            : null;
        const derivedPnlPct = lpData
          ? deriveLpAgentPnlPct(lpData, config.management.solMode)
          : binData
            ? deriveOpenPnlPct(binData, config.management.solMode)
            : null;
        const pnlPctDiff = reportedPnlPct != null && derivedPnlPct != null
          ? Math.abs(reportedPnlPct - derivedPnlPct)
          : null;
        // Gate PnL rules ONLY when the tick is genuinely unpriceable (no real number
        // from either method — e.g. missing deposits / data outage). Reported-vs-derived
        // divergence is normal noise on volatile pools, so it is logged but NOT gated —
        // gating on it froze all exits (stop-loss/trailing/close) and stranded positions.
        const pnlPctSuspicious = reportedPnlPct == null && derivedPnlPct == null;
        if (pnlPctSuspicious) {
          log("positions_warn", `Unpriceable pnl_pct for ${positionAddress.slice(0, 8)}: no valid reported/derived value this tick — PnL rules paused`);
        } else if (pnlPctDiff != null && pnlPctDiff > (config.management.pnlSanityMaxDiffPct ?? 5)) {
          // Informational only — does not gate rules.
          log("positions_warn", `pnl_pct divergence for ${positionAddress.slice(0, 8)}: reported=${reportedPnlPct.toFixed(2)} derived=${derivedPnlPct.toFixed(2)} diff=${pnlPctDiff.toFixed(2)} (informational)`);
        }

        positions.push({
          position:           positionAddress,
          pool:               pool.poolAddress,
          pair:               tracked?.pool_name || `${pool.tokenX}/${pool.tokenY}`,
          base_mint:          pool.tokenXMint,
          lower_bin:          lowerBin,
          upper_bin:          upperBin,
          active_bin:         activeBin,
          in_range:           binData ? !binData.isOutOfRange : !isOOR,
          unclaimed_fees_usd: lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.unCollectedFeeNative)
                  : safeNum(lpData.unCollectedFee)
              ) * 10000) / 10000
            : binData
            ? Math.round((
                config.management.solMode
                  ? parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenX?.amountSol || 0) + parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenY?.amountSol || 0)
                  : parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenX?.usd || 0) + parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenY?.usd || 0)
              ) * 10000) / 10000
            : null,
          total_value_usd:    lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.valueNative)
                  : safeNum(lpData.value)
              ) * 10000) / 10000
            : binData
            ? Math.round((
                config.management.solMode
                  ? parseFloat(binData.unrealizedPnl?.balancesSol || 0)
                  : parseFloat(binData.unrealizedPnl?.balances || 0)
              ) * 10000) / 10000
            : null,
          // Always-USD fields for internal accounting and lesson recording.
          total_value_true_usd: lpData
            ? Math.round(safeNum(lpData.value) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(binData.unrealizedPnl?.balances || 0) * 10000) / 10000
            : null,
          collected_fees_usd: lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.collectedFeeNative)
                  : safeNum(lpData.collectedFee)
              ) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(config.management.solMode ? (binData.allTimeFees?.total?.sol || 0) : (binData.allTimeFees?.total?.usd || 0)) * 10000) / 10000
            : null,
          collected_fees_true_usd: lpData
            ? Math.round(safeNum(lpData.collectedFee) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(binData.allTimeFees?.total?.usd || 0) * 10000) / 10000
            : null,
          pnl_usd:            lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.pnl?.valueNative)
                  : safeNum(lpData.pnl?.value)
              ) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(config.management.solMode ? (binData.pnlSol || 0) : (binData.pnlUsd || 0)) * 10000) / 10000
            : null,
          pnl_true_usd:       lpData
            ? Math.round(safeNum(lpData.pnl?.value) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(binData.pnlUsd || 0) * 10000) / 10000
            : null,
          pnl_pct:            (lpData || binData)
            ? Math.round(reportedPnlPct * 100) / 100
            : null,
          pnl_pct_derived:    derivedPnlPct != null ? Math.round(derivedPnlPct * 100) / 100 : null,
          pnl_pct_diff:       pnlPctDiff != null ? Math.round(pnlPctDiff * 100) / 100 : null,
          pnl_pct_suspicious: !!pnlPctSuspicious,
          unclaimed_fees_true_usd: lpData
            ? Math.round(safeNum(lpData.unCollectedFee) * 10000) / 10000
            : binData
            ? Math.round((parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenX?.usd || 0) + parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenY?.usd || 0)) * 10000) / 10000
            : null,
          fee_per_tvl_24h:    binData
            ? Math.round(parseFloat(binData.feePerTvl24h || 0) * 100) / 100
            : null,
          age_minutes:        binData?.createdAt ? Math.floor((Date.now() - binData.createdAt * 1000) / 60000) : ageFromState,
          minutes_out_of_range: minutesOutOfRange(positionAddress),
          instruction:        tracked?.instruction ?? null,
        });
      }
    }

    const result = {
      wallet: walletAddress,
      total_positions: positions.length,
      positions,
      source: "meteora",
    };
    if (useLocalWallet) {
      syncOpenPositions(positions.map(p => p.position));
      _positionsCache = result;
      _positionsCacheAt = Date.now();
    }
    return result;
  } catch (error) {
    log("positions_error", `Portfolio fetch failed: ${error.stack || error.message}`);
    return { wallet: walletAddress, total_positions: 0, positions: [], error: error.message };
  } finally {
    if (useLocalWallet) _positionsInflight = null;
  }
  };

  if (useLocalWallet) {
    _positionsInflight = loadPositions();
    return _positionsInflight;
  }

  return loadPositions();
}

// ─── Get Positions for Any Wallet ─────────────────────────────
export async function getWalletPositions({ wallet_address }) {
  try {
    const DLMM_PROGRAM = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");

    const accounts = await getConnection().getProgramAccounts(DLMM_PROGRAM, {
      filters: [{ memcmp: { offset: 40, bytes: new PublicKey(wallet_address).toBase58() } }],
    });

    if (accounts.length === 0) {
      return { wallet: wallet_address, total_positions: 0, positions: [] };
    }

    const raw = accounts.map((acc) => ({
      position: acc.pubkey.toBase58(),
      pool: new PublicKey(acc.account.data.slice(8, 40)).toBase58(),
    }));

    // Enrich with PnL API
    const uniquePools = [...new Set(raw.map((r) => r.pool))];
    const pnlMaps = await Promise.all(uniquePools.map((pool) => fetchDlmmPnlForPool(pool, wallet_address)));
    const pnlByPool = {};
    uniquePools.forEach((pool, i) => { pnlByPool[pool] = pnlMaps[i]; });

    const positions = raw.map((r) => {
      const p = pnlByPool[r.pool]?.[r.position] || null;
      const solMode = config.management.solMode;
      const unclaimedValue = p
        ? solMode
          ? safeNum(p.unrealizedPnl?.unclaimedFeeTokenX?.amountSol) + safeNum(p.unrealizedPnl?.unclaimedFeeTokenY?.amountSol)
          : safeNum(p.unrealizedPnl?.unclaimedFeeTokenX?.usd) + safeNum(p.unrealizedPnl?.unclaimedFeeTokenY?.usd)
        : 0;
      const currentValue = p
        ? solMode
          ? safeNum(p.unrealizedPnl?.balancesSol)
          : safeNum(p.unrealizedPnl?.balances)
        : 0;
      const reportedPnlPct = p
        ? solMode
          ? maybeNum(p.pnlSolPctChange)
          : maybeNum(p.pnlPctChange)
        : null;
      const derivedPnlPct = p ? deriveOpenPnlPct(p, solMode) : null;

      return {
        position:           r.position,
        pool:               r.pool,
        lower_bin:          p?.lowerBinId      ?? null,
        upper_bin:          p?.upperBinId      ?? null,
        active_bin:         p?.poolActiveBinId ?? null,
        in_range:           p ? !p.isOutOfRange : null,
        unclaimed_fees_usd: roundNum(unclaimedValue, 4),
        total_value_usd:    roundNum(currentValue, 4),
        pnl_usd:            roundNum(p ? (solMode ? p.pnlSol : p.pnlUsd) : 0, 4),
        pnl_pct:            roundNum(reportedPnlPct ?? derivedPnlPct ?? 0, 2),
        age_minutes:        p?.createdAt ? Math.floor((Date.now() - p.createdAt * 1000) / 60000) : null,
      };
    });

    return { wallet: wallet_address, total_positions: positions.length, positions };
  } catch (error) {
    log("wallet_positions_error", error.message);
    return { wallet: wallet_address, total_positions: 0, positions: [], error: error.message };
  }
}

// ─── Search Pools by Query ─────────────────────────────────────
export async function searchPools({ query, limit = 10 }) {
  const url = `https://dlmm.datapi.meteora.ag/pools?query=${encodeURIComponent(query)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Pool search API error: ${res.status} ${res.statusText}`);
  const data = await res.json();
  const pools = (Array.isArray(data) ? data : data.data || []).slice(0, limit);
  return {
    query,
    total: pools.length,
    pools: pools.map((p) => ({
      pool: p.address || p.pool_address,
      name: p.name,
      bin_step: p.bin_step ?? p.dlmm_params?.bin_step,
      fee_pct: p.base_fee_percentage ?? p.fee_pct,
      tvl: p.liquidity,
      volume_24h: p.trade_volume_24h,
      token_x: { symbol: p.mint_x_symbol ?? p.token_x?.symbol, mint: p.mint_x ?? p.token_x?.address },
      token_y: { symbol: p.mint_y_symbol ?? p.token_y?.symbol, mint: p.mint_y ?? p.token_y?.address },
    })),
  };
}

// ─── Claim Fees ────────────────────────────────────────────────
export async function claimFees({ position_address }) {
  position_address = normalizeMint(position_address);
  if (process.env.DRY_RUN === "true") {
    return { dry_run: true, would_claim: position_address, message: "DRY RUN — no transaction sent" };
  }

  const tracked = getTrackedPosition(position_address);
  if (tracked?.closed) {
    return { success: false, error: "Position already closed — fees were claimed during close" };
  }

  try {
    log("claim", `Claiming fees for position: ${position_address}`);
    const wallet = getWallet();
    const poolAddress = await lookupPoolForPosition(position_address, wallet.publicKey.toString());
    // Clear cached pool so SDK loads fresh position fee state
    poolCache.delete(poolAddress.toString());
    const pool = await getPool(poolAddress);

    const positionData = await pool.getPosition(new PublicKey(position_address));
    const txs = await pool.claimSwapFee({
      owner: wallet.publicKey,
      position: positionData,
    });

    if (!txs || txs.length === 0) {
      return { success: false, error: "No fees to claim — transaction is empty" };
    }

    const txHashes = [];
    for (const tx of txs) {
      const txHash = await sendAndConfirmTransaction(getConnection(), tx, [wallet]);
      txHashes.push(txHash);
    }
    log("claim", `SUCCESS txs: ${txHashes.join(", ")}`);
    _positionsCacheAt = 0; // invalidate cache after claim
    recordClaim(position_address);

    return { success: true, position: position_address, txs: txHashes, base_mint: pool.lbPair.tokenXMint.toString() };
  } catch (error) {
    log("claim_error", error.message);
    return { success: false, error: error.message };
  }
}

// ─── Close Position ────────────────────────────────────────────
// SOL_STAGE: pasang ulang SOL, state disimpan di sol-pending.json supaya tahan restart
async function _spIO() {
  const fs = await import("node:fs");
  const file = new URL("../sol-pending.json", import.meta.url);
  return {
    read: () => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; } },
    write: (o) => { try { fs.writeFileSync(file, JSON.stringify(o)); } catch { } },
  };
}
async function _solStage({ pool, posKey, wallet, oldLower, type, strategy, position_address, rec }) {
  const io = await _spIO();
  const save = (r) => { const o = io.read(); o[position_address] = r; io.write(o); };
  const clear = () => { const o = io.read(); delete o[position_address]; io.write(o); };
  const sumY = async () => {
    if (typeof pool.refetchStates === "function") await pool.refetchStates();
    const lb = await pool.getPosition(posKey);
    const bins = Array.isArray(lb?.positionData?.positionBinData) ? lb.positionData.positionBinData : [];
    let t = new BN(0);
    for (const b of bins) t = t.add(new BN(b.positionYAmount || "0"));
    return t;
  };
  let r = rec;
  if (!r.removed) {
    const rem = await pool.removeLiquidity({ user: wallet.publicKey, position: posKey, fromBinId: Number(r.from), toBinId: Number(r.to), bps: new BN(10000), shouldClaimAndClose: false });
    for (const t of (Array.isArray(rem) ? rem : [rem])) await sendAndConfirmTransaction(getConnection(), t, [wallet]);
    r = { ...r, removed: true, base: (await sumY()).toString() };
    save(r);
    log("rebalance", `SOL-stage: SOL ditarik dari bin ${r.from}..${r.to}`);
  }
  const need = new BN(r.amount).sub((await sumY()).sub(new BN(r.base)));
  if (need.lte(new BN(0))) { clear(); return `SOL dipasang ulang ${strategy} (sudah terpasang).`; }
  if (typeof pool.refetchStates === "function") await pool.refetchStates();
  const maxY = Number(pool.lbPair.activeId) - 1;
  if (maxY < Number(oldLower)) throw new Error("harga aktif di bawah batas bawah posisi, menunggu harga naik");
  const add = await pool.addLiquidityByStrategyChunkable({ positionPubKey: posKey, user: wallet.publicKey, totalXAmount: new BN(0), totalYAmount: need, strategy: { minBinId: Number(oldLower), maxBinId: maxY, strategyType: type }, slippage: 10 });
  for (const t of (Array.isArray(add) ? add : [add])) await sendAndConfirmTransaction(getConnection(), t, [wallet]);
  clear();
  const note = `SOL ditarik dari bin ${r.from}..${r.to} lalu dipasang ulang ${strategy} di bin ${oldLower}..${maxY}.`;
  log("rebalance", "SOL-stage SUCCESS: " + note);
  return note;
}
async function _rbWalletX(pool, owner) {
  let t = new BN(0);
  try {
    const r = await getConnection().getParsedTokenAccountsByOwner(owner, { mint: pool.lbPair.tokenXMint });
    for (const a of r.value) t = t.add(new BN(a.account.data.parsed.info.tokenAmount.amount));
  } catch (e) { log("rebalance", "gagal baca saldo token wallet: " + e.message); }
  return t;
}
export async function rebalancePositionInPlace({ position_address, strategy = "bid_ask", reason } = {}) {
  position_address = normalizeMint(position_address);
  if (process.env.DRY_RUN === "true") return { dry_run: true, message: "DRY RUN — rebalance tidak dikirim" };
  const tracked = getTrackedPosition(position_address);
  try {
    const wallet = getWallet();
    const { StrategyType } = await getDLMM();
    const type = { spot: StrategyType.Spot, curve: StrategyType.Curve, bid_ask: StrategyType.BidAsk }[strategy];
    if (type === undefined) throw new Error(`strategi tidak valid: ${strategy}`);
    const poolAddress = await lookupPoolForPosition(position_address, wallet.publicKey.toString());
    const pool = await getPool(poolAddress);
    if (typeof pool.refetchStates === "function") await pool.refetchStates();
    const posKey = new PublicKey(position_address);
    const lbPos = await pool.getPosition(posKey);
    const positionData = lbPos?.positionData;
    if (!positionData) throw new Error("data posisi tidak ditemukan");
    const oldLower = positionData.lowerBinId, oldUpper = positionData.upperBinId;
    log("rebalance", `Simulate reshape ${position_address.slice(0, 8)} → ${strategy} (range lama ${oldLower}..${oldUpper})`);
    if (config.management.rebalanceTokenOnly !== false) { // TOKEN_ONLY_RESHAPE
      { // SOL_RESUME
        const _spio = await _spIO();
        const _spr = _spio.read()[position_address];
        if (_spr) {
          log("rebalance", `SOL-resume ${position_address.slice(0, 8)}: lanjut pasang ulang SOL`);
          let _rn;
          try {
            _rn = await _solStage({ pool, posKey, wallet, oldLower, type, strategy, position_address, rec: _spr });
          } catch (e) {
            if (/3007|tidak ditemukan/i.test(e.message)) { const _o = _spio.read(); delete _o[position_address]; _spio.write(_o); }
            throw new Error("SOL belum terpasang: " + e.message);
          }
          _positionsCacheAt = 0;
          appendDecision({ type: "rebalance", actor: "MANAGER", pool: poolAddress, pool_name: tracked?.pool_name || poolAddress.slice(0, 8), position: position_address, summary: `SOL dipasang ulang ${strategy}`, reason: `${reason || "rebalance"} • ${_rn}`, metrics: {} });
          return { success: true, position: position_address, pool: poolAddress, strategy, mode: "sol_resume", old_range: [oldLower, oldUpper], new_lower: Number(oldLower), new_upper: Number(oldUpper), active_bin: Number(pool.lbPair.activeId), txs: [] };
        }
      }
      const _a0 = Number(pool.lbPair.activeId);
      const _bins = Array.isArray(positionData.positionBinData) ? positionData.positionBinData : [];
      const _xb = _bins.filter((b) => Number(b.binId) > _a0 && new BN(b.positionXAmount || "0").gt(new BN(0)));
      const _wX0 = await _rbWalletX(pool, wallet.publicKey);
      const _resume = !_xb.length && _wX0.gt(new BN(10000));
      if (!_xb.length && !_resume) throw new Error("tidak ada token di atas harga aktif untuk di-reshape");
      const _from = _xb.length ? Math.min(..._xb.map((b) => Number(b.binId))) : 0;
      const _to = Number(oldUpper);
      let _x = new BN(0);
      for (const b of _xb) _x = _x.add(new BN(b.positionXAmount));
      log("rebalance", `Token-only: tarik bin ${_from}..${_to} (aktif ${_a0}), token ${_x.toString()} - sisi SOL tidak disentuh`);
      const txHashes = [];
      const rem = !_xb.length ? [] : await pool.removeLiquidity({ user: wallet.publicKey, position: posKey, fromBinId: _from, toBinId: _to, bps: new BN(10000), shouldClaimAndClose: false });
      for (const t of (Array.isArray(rem) ? rem : [rem])) txHashes.push(await sendAndConfirmTransaction(getConnection(), t, [wallet]));
      log("rebalance", `Token ditarik (${txHashes.length} tx), pasang ulang ${strategy}`);
      if (typeof pool.refetchStates === "function") await pool.refetchStates();
      { const _wX1 = await _rbWalletX(pool, wallet.publicKey); if (_wX1.gt(_x)) _x = _wX1; log("rebalance", "Total token dipasang ulang: " + _x.toString()); }
      const _min = Number(pool.lbPair.activeId) + 1;
      if (_min > _to) throw new Error(`harga aktif ${_min - 1} sudah di atas batas atas ${_to}; token ada di wallet, belum dipasang ulang`);
      const addTxs = await pool.addLiquidityByStrategyChunkable({ positionPubKey: posKey, user: wallet.publicKey, totalXAmount: _x, totalYAmount: new BN(0), strategy: { minBinId: _min, maxBinId: _to, strategyType: type }, slippage: 10 });
      for (const t of (Array.isArray(addTxs) ? addTxs : [addTxs])) txHashes.push(await sendAndConfirmTransaction(getConnection(), t, [wallet]));
      log("rebalance", `SUCCESS token-only ${txHashes.length} tx: ${txHashes[txHashes.length - 1]}`);
      let _solNote = "", _solFail = "";
      if (config.management.rebalanceSolAfterToken !== false) { // SOL_AFTER_TOKEN
        try {
          if (typeof pool.refetchStates === "function") await pool.refetchStates();
          const _lb2 = await pool.getPosition(posKey);
          const _bins2 = Array.isArray(_lb2?.positionData?.positionBinData) ? _lb2.positionData.positionBinData : [];
          const _a1 = Number(pool.lbPair.activeId);
          const _yb = _bins2.filter((b) => Number(b.binId) < _a1 && new BN(b.positionYAmount || "0").gt(new BN(0)));
          if (_yb.length && _a1 - 1 >= Number(oldLower)) {
            const _yFrom = Math.min(..._yb.map((b) => Number(b.binId)));
            const _yTo = Math.max(..._yb.map((b) => Number(b.binId)));
            let _y = new BN(0);
            for (const b of _yb) _y = _y.add(new BN(b.positionYAmount));
            const _rec = { from: _yFrom, to: _yTo, amount: _y.toString(), removed: false, base: "0" };
            const _io = await _spIO();
            { const _o = _io.read(); _o[position_address] = _rec; _io.write(_o); }
            log("rebalance", `SOL-after-token: tarik SOL bin ${_yFrom}..${_yTo} (aktif ${_a1}), SOL ${_y.toString()}`);
            try {
              _solNote = await _solStage({ pool, posKey, wallet, oldLower, type, strategy, position_address, rec: _rec });
            } catch (e) {
              _solFail = e.message;
              _solNote = `SOL belum terpasang ulang (${e.message}); dicoba lagi otomatis.`;
              log("rebalance_error", "SOL-after-token: " + e.message);
            }
          } else log("rebalance", "SOL-after-token: dilewati (tidak ada SOL di bawah harga aktif atau harga di bawah batas bawah)");
        } catch (e) { log("rebalance_error", "SOL-after-token gagal: " + e.message); }
      }
      _positionsCacheAt = 0;
      let lower = null, upper = null, active = null;
      try {
        const live = await getMyPositions({ force: true, silent: true });
        const lp = live?.positions?.find((x) => x.position === position_address);
        lower = lp?.lower_bin ?? null; upper = lp?.upper_bin ?? null; active = lp?.active_bin ?? null;
      } catch { }
      markRebalanced(position_address, { strategy, lower, upper, active });
      appendDecision({
        type: "rebalance", actor: "MANAGER", pool: poolAddress,
        pool_name: tracked?.pool_name || poolAddress.slice(0, 8), position: position_address,
        summary: `Reshape token-only ke ${strategy} · bin ${_min}..${_to}`,
        reason: `${reason || "rebalance"} • Token ditarik dari bin ${_from}..${_to} lalu dipasang ulang ${strategy} di bin ${_min}..${_to} (batas atas = entry). ${_solNote || "Sisi SOL tidak disentuh."}`,
        metrics: {},
      });
      if (_solFail) return { success: false, sol_pending: true, error: "token sudah dipasang ulang, SOL belum terpasang: " + _solFail };
      return { success: true, position: position_address, pool: poolAddress, strategy, mode: "token_only", old_range: [oldLower, oldUpper], re_add: [_min, _to], active_bin: active, txs: txHashes };
    }
    // RESHAPE: range tetap (lower..upper tidak berubah), hanya bentuk likuiditas diganti.
    const _sdk = await import("@meteora-ag/dlmm");
    const _act = Number(pool.lbPair.activeId);
    const _minD = new BN(oldLower - _act), _maxD = new BN(oldUpper - _act);
    const _ax = new BN(positionData.totalXAmount).add(new BN(positionData.feeX));
    const _ay = new BN(positionData.totalYAmount).add(new BN(positionData.feeY));
    const _sp = _sdk.buildLiquidityStrategyParameters(_ax, _ay, _minD, _maxD, new BN(pool.lbPair.binStep), false, new BN(_act), _sdk.getLiquidityStrategyParameterBuilder(type));
    const _reshapeSim = true;
    const sim = await pool.simulateRebalancePosition(posKey, positionData, true, true,
      [{ minDeltaId: _minD, maxDeltaId: _maxD, x0: _sp.x0, y0: _sp.y0, deltaX: _sp.deltaX, deltaY: _sp.deltaY, favorXInActiveBin: false }],
      [{ minBinId: new BN(oldLower), maxBinId: new BN(oldUpper), bps: new BN(10000) }]);
    const { initBinArrayInstructions, rebalancePositionInstruction } = await pool.rebalancePosition(sim, new BN(3), wallet.publicKey, 5);
    const budget = ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });
    const _hasCB = (ixs) => ixs.some((i) => i.programId && i.programId.equals(ComputeBudgetProgram.programId));
    const txHashes = [];
    if (initBinArrayInstructions?.length) {
      const tx0 = new Transaction().add(...(_hasCB(initBinArrayInstructions) ? [] : [budget]), ...initBinArrayInstructions);
      txHashes.push(await sendAndConfirmTransaction(getConnection(), tx0, [wallet]));
    }
    const tx1 = new Transaction().add(...(_hasCB(rebalancePositionInstruction) ? [] : [budget]), ...rebalancePositionInstruction);
    txHashes.push(await sendAndConfirmTransaction(getConnection(), tx1, [wallet]));
    log("rebalance", `SUCCESS ${txHashes.length} tx: ${txHashes[txHashes.length - 1]}`);

    _positionsCacheAt = 0;
    let lower = null, upper = null, active = null;
    try {
      const live = await getMyPositions({ force: true, silent: true });
      const lp = live?.positions?.find((x) => x.position === position_address);
      lower = lp?.lower_bin ?? null; upper = lp?.upper_bin ?? null; active = lp?.active_bin ?? null;
    } catch { /* non-blocking */ }
    markRebalanced(position_address, { strategy, lower, upper, active });

    appendDecision({
      type: "rebalance",
      actor: "MANAGER",
      pool: poolAddress,
      pool_name: tracked?.pool_name || poolAddress.slice(0, 8),
      position: position_address,
      summary: `Reshape ke ${strategy}${lower != null ? ` · range ${lower}..${upper}` : ""}`,
      reason: `${reason || "rebalance"} • Range lama ${oldLower}..${oldUpper} → baru ${lower ?? "?"}..${upper ?? "?"} (range tetap, hanya bentuk likuiditas diganti ke ${strategy}) • Semua likuiditas + fee dipakai ulang, tanpa swap dan tanpa menutup posisi.`,
      metrics: {},
    });
    return { success: true, position: position_address, pool: poolAddress, strategy, old_range: [oldLower, oldUpper], new_lower: lower, new_upper: upper, active_bin: active, txs: txHashes };
  } catch (error) {
    let _lg = null;
    try { if (typeof error.getLogs === "function") _lg = await error.getLogs(getConnection()); } catch { /* ignore */ }
    if (!_lg && Array.isArray(error.logs)) _lg = error.logs;
    log("rebalance_error", error.message + (_lg ? "\n" + _lg.slice(-14).join("\n") : ""));
    return { success: false, error: error.message };
  }
}


const _binSnapCache = new Map();
export async function getPositionBinsSnapshot(position_address) {
  const key = String(position_address);
  const hit = _binSnapCache.get(key);
  if (hit && Date.now() - hit.t < 20000) return hit.v;
  const wallet = getWallet();
  const poolAddress = await lookupPoolForPosition(key, wallet.publicKey.toString());
  const pool = await getPool(poolAddress);
  if (typeof pool.refetchStates === "function") await pool.refetchStates();
  const lbPos = await pool.getPosition(new PublicKey(key));
  const pd = lbPos?.positionData;
  if (!pd?.positionBinData) throw new Error("bin data kosong");
  const dx = Number(pool.tokenX?.mint?.decimals ?? 9), dy = Number(pool.tokenY?.mint?.decimals ?? 9);
  const r6 = (n) => Math.round(n * 1e6) / 1e6;
  const bins = pd.positionBinData.map((b) => {
    const y = Number(b.positionYAmount) / 10 ** dy;
    const x = Number(b.positionXAmount) / 10 ** dx;
    const price = Number(b.pricePerToken) || 0;
    return [b.binId, r6(y), r6(x * price)];
  });
  const v = { lower: pd.lowerBinId, upper: pd.upperBinId, bins };
  _binSnapCache.set(key, { t: Date.now(), v });
  return v;
}


function _pnlTxt(v) {
  const n = Number(v) || 0;
  const sol = !!config.management.solMode;
  return `${n >= 0 ? "+" : "-"}${sol ? "" : "$"}${Math.abs(n).toFixed(2)}${sol ? " SOL" : ""}`;
}

export async function flipPositionInPlace({ position_address, reason } = {}) {
  position_address = normalizeMint(position_address);
  if (process.env.DRY_RUN === "true") return { dry_run: true, message: "DRY RUN — flip tidak dikirim" };
  const tracked = getTrackedPosition(position_address);
  try {
    const wallet = getWallet();
    const _sdk = await import("@meteora-ag/dlmm");
    const poolAddress = await lookupPoolForPosition(position_address, wallet.publicKey.toString());
    const pool = await getPool(poolAddress);
    if (typeof pool.refetchStates === "function") await pool.refetchStates();
    const posKey = new PublicKey(position_address);
    const lbPos = await pool.getPosition(posKey);
    const positionData = lbPos?.positionData;
    if (!positionData) throw new Error("data posisi tidak ditemukan");
    const oldLower = positionData.lowerBinId, oldUpper = positionData.upperBinId;
    const width = oldUpper - oldLower + 1;
    const act = Number(pool.lbPair.activeId);
    let minD, maxD, favorX, ax = new BN(0), ay = new BN(0), mode;
    if (act < oldLower) {
      mode = "token saja (sisi jual)"; minD = new BN(0); maxD = new BN(width - 1); favorX = true;
      ax = new BN(positionData.totalXAmount).add(new BN(positionData.feeX));
      if (ax.isZero()) throw new Error("tidak ada token di posisi");
    } else if (act > oldUpper) {
      mode = "SOL saja (sisi beli)"; minD = new BN(-(width - 1)); maxD = new BN(0); favorX = false;
      ay = new BN(positionData.totalYAmount).add(new BN(positionData.feeY));
      if (ay.isZero()) throw new Error("tidak ada SOL di posisi");
    } else throw new Error("posisi masih in range — flip hanya untuk posisi di luar range");
    log("flip", `Simulasi flip ${position_address.slice(0, 8)} → ${mode} (range lama ${oldLower}..${oldUpper}, aktif ${act})`);
    const sp = _sdk.buildLiquidityStrategyParameters(ax, ay, minD, maxD, new BN(pool.lbPair.binStep), favorX, new BN(act), _sdk.getLiquidityStrategyParameterBuilder(_sdk.StrategyType.BidAsk));
    const sim = await pool.simulateRebalancePosition(posKey, positionData, true, true,
      [{ minDeltaId: minD, maxDeltaId: maxD, x0: sp.x0, y0: sp.y0, deltaX: sp.deltaX, deltaY: sp.deltaY, favorXInActiveBin: favorX }],
      [{ minBinId: new BN(oldLower), maxBinId: new BN(oldUpper), bps: new BN(10000) }]);
    const { initBinArrayInstructions, rebalancePositionInstruction } = await pool.rebalancePosition(sim, new BN(3), wallet.publicKey, 5);
    const budget = ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });
    const _hasCB = (ixs) => ixs.some((i) => i.programId && i.programId.equals(ComputeBudgetProgram.programId));
    const txHashes = [];
    if (initBinArrayInstructions?.length) {
      const tx0 = new Transaction().add(...(_hasCB(initBinArrayInstructions) ? [] : [budget]), ...initBinArrayInstructions);
      txHashes.push(await sendAndConfirmTransaction(getConnection(), tx0, [wallet]));
    }
    const tx1 = new Transaction().add(...(_hasCB(rebalancePositionInstruction) ? [] : [budget]), ...rebalancePositionInstruction);
    txHashes.push(await sendAndConfirmTransaction(getConnection(), tx1, [wallet]));
    log("flip", `SUCCESS ${txHashes.length} tx: ${txHashes[txHashes.length - 1]}`);
    _positionsCacheAt = 0;
    let lower = null, upper = null, active = null;
    try {
      const live = await getMyPositions({ force: true, silent: true });
      const lp = live?.positions?.find((x) => x.position === position_address);
      lower = lp?.lower_bin ?? null; upper = lp?.upper_bin ?? null; active = lp?.active_bin ?? null;
    } catch { /* non-blocking */ }
    if (typeof markRebalanced === "function") { try { markRebalanced(position_address, { strategy: "bid_ask", lower, upper, active }); } catch { /* abaikan */ } }
    appendDecision({
      type: "rebalance", actor: "MANAGER", pool: poolAddress,
      pool_name: tracked?.pool_name || poolAddress.slice(0, 8), position: position_address,
      summary: `Flip: likuiditas dipasang ulang ${mode}${lower != null ? ` · range ${lower}..${upper}` : ""}`,
      reason: `${reason || "Flip"}. Likuiditas ditarik lalu dipasang ulang dengan bid_ask ${mode} di posisi yang sama. Range lama ${oldLower}..${oldUpper}, range baru ${lower ?? "?"}..${upper ?? "?"}. Tanpa swap dan posisi tidak ditutup.`,
      metrics: {},
    });
    return { success: true, position: position_address, mode, old_range: [oldLower, oldUpper], new_lower: lower, new_upper: upper, txs: txHashes };
  } catch (error) {
    log("flip_error", error.message);
    if (typeof error.getLogs === "function") { try { log("flip_error", JSON.stringify(await error.getLogs(getConnection()))); } catch { /* abaikan */ } }
    return { success: false, error: error.message };
  }
}

export async function closePosition({ position_address, reason }) {
  position_address = normalizeMint(position_address);
  if (process.env.DRY_RUN === "true") {
    return { dry_run: true, would_close: position_address, message: "DRY RUN — no transaction sent" };
  }

  const tracked = getTrackedPosition(position_address);
  let closeActiveBin = null;
  try {
    const lp = await getMyPositions({ silent: true });
    closeActiveBin = lp?.positions?.find((x) => x.position === position_address)?.active_bin ?? null;
  } catch { /* non-blocking */ }

  try {
    log("close", `Closing position: ${position_address}`);
    const wallet = getWallet();
    const poolAddress = await lookupPoolForPosition(position_address, wallet.publicKey.toString());
    const poolMeta = await getPoolMetadata(poolAddress);
    if (shouldUseLpAgentRelay()) {
      let relaySubmitted = false;
      try {
      const pool = await getPool(poolAddress);
      const relayAllowedDebitMints = [
        pool.lbPair.tokenXMint.toString(),
        pool.lbPair.tokenYMint.toString(),
        config.tokens.SOL,
      ];
      const livePositions = await getMyPositions({ force: true, silent: true });
      const livePosition = livePositions?.positions?.find((position) => position.position === position_address);
      const closeFromBinId = livePosition?.lower_bin ?? tracked?.bin_range?.min ?? -887272;
      const closeToBinId = livePosition?.upper_bin ?? tracked?.bin_range?.max ?? 887272;
      const closeOutput = "allToken1";

      const order = await agentMeridianJson("/execution/zap-out/order", {
        method: "POST",
        headers: getAgentMeridianHeaders({ json: true }),
        body: JSON.stringify({
          agentId: getAgentIdForRequests(),
          idempotencyKey: `close:${position_address}:10000`,
          positionId: position_address,
          owner: wallet.publicKey.toString(),
          bps: 10000,
          slippageBps: 5000,
          output: closeOutput,
          provider: "OKX",
          type: "meteora",
          fromBinId: closeFromBinId,
          toBinId: closeToBinId,
        }),
      });

      const closeUnsigned = order?.order?.transactions?.close || [];
      const swapUnsigned = order?.order?.transactions?.swap || [];
      if (closeUnsigned.length + swapUnsigned.length === 0) {
        throw new Error("LPAgent close order returned no transactions. Check the position, selected output, and relay order response.");
      }

      const closeSigned = await signAndSimulateRelayTransactions(closeUnsigned, wallet, {
        label: "zap-out close",
        allowedDebitMints: relayAllowedDebitMints,
        maxSolLoss: 0.05,
        requiredStaticAccounts: [wallet.publicKey.toString(), position_address],
      });
      const swapSigned = await signAndSimulateRelayTransactions(swapUnsigned, wallet, {
        label: "zap-out swap",
        allowedDebitMints: relayAllowedDebitMints,
        maxSolLoss: 0.05,
        requiredStaticAccounts: [wallet.publicKey.toString()],
      });

      relaySubmitted = true;
      const submit = await agentMeridianJson("/execution/zap-out/submit", {
        method: "POST",
        headers: getAgentMeridianHeaders({ json: true }),
        body: JSON.stringify({
          requestId: order.requestId,
          lastValidBlockHeight: order?.order?.lastValidBlockHeight,
          transactions: {
            close: closeSigned,
            swap: swapSigned,
          },
        }),
      });

      const claimTxHashes = [];
      const closeTxHashes = normalizeExecutionSignatures(submit);
      const txHashes = [...claimTxHashes, ...closeTxHashes];

      await new Promise((resolve) => setTimeout(resolve, 5000));
      _positionsCacheAt = 0;

      let closedConfirmed = false;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const refreshed = await getMyPositions({ force: true, silent: true });
          const stillOpen = refreshed?.positions?.some((p) => p.position === position_address);
          if (!stillOpen) {
            closedConfirmed = true;
            break;
          }
          log("close_warn", `Relay close still appears open after submit (attempt ${attempt + 1}/4)`);
        } catch (e) {
          log("close_warn", `Relay close verification failed (attempt ${attempt + 1}/4): ${e.message}`);
        }
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 3000));
      }

      if (!closedConfirmed) {
        return {
          success: false,
          error: "Close submit succeeded but position still appears open after verification window",
          position: position_address,
          pool: poolAddress,
          close_txs: closeTxHashes,
          txs: txHashes,
        };
      }

      recordClose(position_address, reason || "agent decision");

      if (tracked && !tracked.manual) {
        const deployedAt = new Date(tracked.deployed_at).getTime();
        const minutesHeld = Math.floor((Date.now() - deployedAt) / 60000);
        let minutesOOR = 0;
        if (tracked.out_of_range_since) {
          minutesOOR = Math.floor((Date.now() - new Date(tracked.out_of_range_since).getTime()) / 60000);
        }

        let pnlUsd = 0;
        let pnlTrueUsd = 0;
        let pnlPct = 0;
        let finalValueUsd = 0;
        let initialUsd = 0;
        let feesUsd = tracked.total_fees_claimed_usd || 0;
        try {
          const closedUrl = `https://dlmm.datapi.meteora.ag/positions/${poolAddress}/pnl?user=${wallet.publicKey.toString()}&status=closed&pageSize=50&page=1`;
          for (let attempt = 0; attempt < 6; attempt++) {
            const res = await fetch(closedUrl);
            if (res.ok) {
              const data = await res.json();
              const posEntry = (data.positions || []).find((entry) => entry.positionAddress === position_address);
              if (posEntry) {
                pnlTrueUsd = safeNum(posEntry.pnlUsd);
                pnlUsd = config.management.solMode ? getClosedPnlValue(posEntry, true) : pnlTrueUsd;
                pnlPct = getClosedPnlPct(posEntry, config.management.solMode);
                finalValueUsd = parseFloat(posEntry.allTimeWithdrawals?.total?.usd || 0);
                initialUsd = parseFloat(posEntry.allTimeDeposits?.total?.usd || 0);
                feesUsd = parseFloat(posEntry.allTimeFees?.total?.usd || 0) || feesUsd;
                break;
              }
            }
            if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 5000));
          }
        } catch (e) {
          log("close_warn", `Relay closed PnL fetch failed: ${e.message}`);
        }

        const closeBaseMint = livePosition?.base_mint || pool.lbPair.tokenXMint.toString();
        const signalSnapshot = resolvePerformanceSignalSnapshot({
          poolAddress,
          baseMint: closeBaseMint,
          tracked,
        });

        let exitMarket = {};
        try {
          const { default: fetch } = await import("node-fetch").catch(() => ({ default: globalThis.fetch }));
          const exitDetail = await fetch(`https://pool-discovery-api.datapi.meteora.ag/pools?page_size=1&filter_by=${encodeURIComponent(`pool_address=${poolAddress}`)}&timeframe=${encodeURIComponent(config.screening?.timeframe || "5m")}`).then(r => r.json()).catch(() => null);
          const ep = exitDetail?.data?.[0];
          if (ep) {
            exitMarket = {
              exit_mcap: parseFloat(ep?.token_x?.market_cap) || null,
              exit_tvl: parseFloat(ep?.tvl ?? ep?.active_tvl) || null,
              exit_volume: parseFloat(ep?.volume) || null,
            };
          }
        } catch { /* non-blocking */ }

        await recordPerformance({
          position: position_address,
          pool: poolAddress,
          pool_name: tracked.pool_name || poolMeta.name || poolAddress.slice(0, 8),
          base_mint: closeBaseMint,
          strategy: tracked.strategy,
          bin_range: tracked.bin_range,
          bin_step: tracked.bin_step || null,
          volatility: tracked.volatility ?? null,
          fee_tvl_ratio: tracked.fee_tvl_ratio || null,
          organic_score: tracked.organic_score || null,
          amount_sol: tracked.amount_sol,
          fees_earned_usd: feesUsd,
          final_value_usd: finalValueUsd,
          initial_value_usd: initialUsd,
          minutes_in_range: minutesHeld - minutesOOR,
          minutes_held: minutesHeld,
          close_reason: reason || "agent decision",
          close_tx: (typeof closeTxHashes !== "undefined" && closeTxHashes?.length ? closeTxHashes[closeTxHashes.length - 1] : null),
          signal_snapshot: signalSnapshot,
          entry_mcap: tracked.entry_mcap ?? null,
          entry_tvl: tracked.entry_tvl ?? null,
          entry_volume: tracked.entry_volume ?? null,
          entry_holders: tracked.entry_holders ?? null,
          ...exitMarket,
        });

        appendDecision({
          type: "close",
          actor: "MANAGER",
          pool: poolAddress,
          pool_name: tracked.pool_name || poolMeta.name || poolAddress.slice(0, 8),
          position: position_address,
          summary: `Relay closed ${_pnlTxt(pnlUsd)} (${pnlPct.toFixed(2)}%)`,
          reason: reason || "agent decision",
          risks: [
            minutesOOR > 0 ? `out of range ${minutesOOR}m` : null,
            tracked.volatility != null ? `volatility ${tracked.volatility}` : null,
          ].filter(Boolean),
          metrics: {
            pnl_usd: pnlUsd,
            pnl_pct: pnlPct,
            fees_usd: feesUsd,
            minutes_held: minutesHeld,
          },
        });

        return {
          success: true,
          relay: true,
          request_id: order.requestId,
          position: position_address,
          pool: poolAddress,
          pool_name: tracked.pool_name || poolMeta.name || null,
          claim_txs: claimTxHashes,
          close_txs: closeTxHashes,
          txs: txHashes,
          pnl_usd: pnlUsd,
          pnl_pct: pnlPct,
          base_mint: closeBaseMint,
        };
      }

      appendDecision({
        type: "close",
        actor: "MANAGER",
        pool: poolAddress,
        pool_name: poolMeta.name || poolAddress.slice(0, 8),
        position: position_address,
        summary: "Relay closed position",
        reason: reason || "agent decision",
        metrics: {},
      });

      return {
        success: true,
        relay: true,
        request_id: order.requestId,
        position: position_address,
        pool: poolAddress,
        pool_name: poolMeta.name || null,
        claim_txs: claimTxHashes,
        close_txs: closeTxHashes,
        txs: txHashes,
        base_mint: livePosition?.base_mint || null,
      };
      } catch (relayError) {
        if (relaySubmitted) throw relayError;
        log("close_warn", `Relay zap-out failed before submit; falling back to local close + Jupiter autoswap: ${relayError.message}`);
      }
    }

    // Clear cached pool so SDK loads fresh position fee state
    poolCache.delete(poolAddress.toString());
    const pool = await getPool(poolAddress);

    const positionPubKey = new PublicKey(position_address);
    const claimTxHashes = [];
    const closeTxHashes = [];

    // ─── Step 1: Claim Fees (to clear account state) ───────────
    const recentlyClaimed = tracked?.last_claim_at && (Date.now() - new Date(tracked.last_claim_at).getTime()) < 60_000;
    try {
      if (recentlyClaimed) {
        log("close", `Step 1: Skipping claim — fees already claimed ${Math.round((Date.now() - new Date(tracked.last_claim_at).getTime()) / 1000)}s ago`);
      } else {
        log("close", `Step 1: Claiming fees for ${position_address}`);
        const positionData = await pool.getPosition(positionPubKey);
        const claimTxs = []; /* __CLOSE_ALL_ONE_STEP: klaim digabung di Step 2 (shouldClaimAndClose) */
        if (claimTxs && claimTxs.length > 0) {
          for (const tx of claimTxs) {
            const claimHash = await sendAndConfirmTransaction(getConnection(), tx, [wallet]);
            claimTxHashes.push(claimHash);
          }
          log("close", `Step 1 OK (claim only): ${claimTxHashes.join(", ")}`);
        }
      }
    } catch (e) {
      log("close_warn", `Step 1 (Claim) failed or nothing to claim: ${e.message}`);
    }

    // ─── Step 2: Remove Liquidity & Close ──────────────────────
    let hasLiquidity = false;
    let closeFromBinId = -887272;
    let closeToBinId = 887272;
    try {
      const positionDataForClose = await pool.getPosition(positionPubKey);
      const processed = positionDataForClose?.positionData;
      if (processed) {
        closeFromBinId = processed.lowerBinId ?? closeFromBinId;
        closeToBinId = processed.upperBinId ?? closeToBinId;
        const bins = Array.isArray(processed.positionBinData) ? processed.positionBinData : [];
        hasLiquidity = bins.some((bin) => new BN(bin.positionLiquidity || "0").gt(new BN(0)));
      }
    } catch (e) {
      log("close_warn", `Could not check liquidity state: ${e.message}`);
    }

    if (hasLiquidity) {
      log("close", `Step 2: Removing liquidity and closing account`);
      const closeTx = await pool.removeLiquidity({
        user: wallet.publicKey,
        position: positionPubKey,
        fromBinId: closeFromBinId,
        toBinId: closeToBinId,
        bps: new BN(10000),
        shouldClaimAndClose: true,
      });

      for (const tx of Array.isArray(closeTx) ? closeTx : [closeTx]) {
        const txHash = await sendAndConfirmTransaction(getConnection(), tx, [wallet]);
        closeTxHashes.push(txHash);
      }
    } else {
      log("close", `Step 2: No position liquidity detected, closing account`);
      const closeTx = await pool.closePosition({
        owner: wallet.publicKey,
        position: { publicKey: positionPubKey },
      });
      const txHash = await sendAndConfirmTransaction(getConnection(), closeTx, [wallet]);
      closeTxHashes.push(txHash);
    }
    const txHashes = [...claimTxHashes, ...closeTxHashes];
    log("close", `Step 2 OK (close only): ${closeTxHashes.join(", ") || "none"}`);
    log("close", `SUCCESS txs: ${txHashes.join(", ")}`);
    // Wait for RPC to reflect withdrawn balances before returning — prevents
    // agent from seeing zero balance when attempting post-close swap
    await new Promise(r => setTimeout(r, 5000));
    _positionsCacheAt = 0;

    let closedConfirmed = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const refreshed = await getMyPositions({ force: true, silent: true });
        const stillOpen = refreshed?.positions?.some((p) => p.position === position_address);
        if (!stillOpen) {
          closedConfirmed = true;
          break;
        }
        log("close_warn", `Position ${position_address} still appears open after close txs (attempt ${attempt + 1}/4)`);
      } catch (e) {
        log("close_warn", `Close verification failed (attempt ${attempt + 1}/4): ${e.message}`);
      }
      if (attempt < 3) await new Promise((r) => setTimeout(r, 3000));
    }

    if (!closedConfirmed) {
      return {
        success: false,
        error: "Close transactions sent but position still appears open after verification window",
        position: position_address,
        pool: poolAddress,
        claim_txs: claimTxHashes,
        close_txs: closeTxHashes,
        txs: txHashes,
      };
    }

    recordClose(position_address, reason || "agent decision");

    // Record performance for learning
    if (tracked && !tracked.manual) {
      const deployedAt = new Date(tracked.deployed_at).getTime();
      const minutesHeld = Math.floor((Date.now() - deployedAt) / 60000);

      let minutesOOR = 0;
      if (tracked.out_of_range_since) {
        minutesOOR = Math.floor((Date.now() - new Date(tracked.out_of_range_since).getTime()) / 60000);
      }

      const shouldRejectClosedPnl = (pct, closeReasonText) => {
        if (!Number.isFinite(pct)) return false;
        const reasonText = String(closeReasonText || "").toLowerCase();
        const stopLossTriggered = reasonText.includes("stop loss");
        // Meteora sometimes briefly reports absurd closed pnl while the record is settling.
        // Trust legitimate stop-loss disasters, but reject obviously unsettled outliers otherwise.
        return !stopLossTriggered && pct <= -90;
      };

      // Fetch closed PnL from API — authoritative source after withdrawal settles
      let pnlUsd = 0;
      let pnlTrueUsd = 0;
      let pnlPct = 0;
      let finalValueUsd = 0;
      let initialUsd = 0;
      let feesUsd = tracked.total_fees_claimed_usd || 0;
      try {
        const closedUrl = `https://dlmm.datapi.meteora.ag/positions/${poolAddress}/pnl?user=${wallet.publicKey.toString()}&status=closed&pageSize=50&page=1`;
        for (let attempt = 0; attempt < 6; attempt++) {
          const res = await fetch(closedUrl);
          if (res.ok) {
            const data = await res.json();
            const posEntry = (data.positions || []).find(p => p.positionAddress === position_address);
            if (posEntry) {
              const nextPnlUsd = safeNum(posEntry.pnlUsd);
              const nextPnlValue = config.management.solMode ? getClosedPnlValue(posEntry, true) : nextPnlUsd;
              const nextPnlPct = getClosedPnlPct(posEntry, config.management.solMode);
              const nextFinalValueUsd = parseFloat(posEntry.allTimeWithdrawals?.total?.usd || 0);
              const nextInitialUsd = parseFloat(posEntry.allTimeDeposits?.total?.usd || 0);
              const nextFeesUsd = parseFloat(posEntry.allTimeFees?.total?.usd || 0) || feesUsd;

              if (shouldRejectClosedPnl(nextPnlPct, reason || tracked?.close_reason)) {
                log("close_warn", `Rejected unsettled closed PnL for ${position_address.slice(0, 8)} on attempt ${attempt + 1}/6: ${nextPnlPct.toFixed(2)}%`);
              } else {
                pnlTrueUsd    = nextPnlUsd;
                pnlUsd        = nextPnlValue;
                pnlPct        = nextPnlPct;
                finalValueUsd = nextFinalValueUsd;
                initialUsd    = nextInitialUsd;
                feesUsd       = nextFeesUsd;
                log("close", `Closed PnL from API: pnl=${pnlUsd.toFixed(2)} ${config.management.solMode ? "SOL" : "USD"} (${pnlPct.toFixed(2)}%), withdrawn=${finalValueUsd.toFixed(2)} USD, deposited=${initialUsd.toFixed(2)} USD`);
                break;
              }
            } else {
              log("close_warn", `Position not found in status=closed response (attempt ${attempt + 1}/6) — may still be settling`);
            }
          }
          if (attempt < 5) await new Promise((r) => setTimeout(r, 5000));
        }
      } catch (e) {
        log("close_warn", `Closed PnL fetch failed: ${e.message}`);
      }
      // Fallback to pre-close cache snapshot if closed API had no data
      if (finalValueUsd === 0) {
        const cachedPos = _positionsCache?.positions?.find(p => p.position === position_address);
        if (cachedPos) {
          pnlTrueUsd    = cachedPos.pnl_true_usd ?? (config.management.solMode ? 0 : cachedPos.pnl_usd) ?? 0;
          pnlUsd        = config.management.solMode ? (cachedPos.pnl_usd ?? 0) : pnlTrueUsd;
          pnlPct        = cachedPos.pnl_pct   ?? 0;
          feesUsd       = (cachedPos.collected_fees_true_usd || 0) + (cachedPos.unclaimed_fees_true_usd || 0);
          initialUsd    = tracked.initial_value_usd || 0;
          if (initialUsd > 0) {
            // Keep fallback internally consistent using USD-only cached metrics.
            finalValueUsd = Math.max(0, initialUsd + pnlTrueUsd - feesUsd);
            if (!config.management.solMode) pnlPct = (pnlTrueUsd / initialUsd) * 100;
          } else {
            finalValueUsd = cachedPos.total_value_true_usd ?? cachedPos.total_value_usd ?? 0;
            initialUsd = Math.max(0, finalValueUsd + feesUsd - pnlTrueUsd);
          }
          log("close_warn", `Using cached pnl fallback because closed API has not settled yet`);
        }
      }

      const closeBaseMint = pool.lbPair.tokenXMint.toString();
      const signalSnapshot = resolvePerformanceSignalSnapshot({
        poolAddress,
        baseMint: closeBaseMint,
        tracked,
      });

      let exitMarket = {};
      try {
        const exitDetail = await fetch(`https://pool-discovery-api.datapi.meteora.ag/pools?page_size=1&filter_by=${encodeURIComponent(`pool_address=${poolAddress}`)}&timeframe=${encodeURIComponent(config.screening?.timeframe || "5m")}`).then(r => r.json()).catch(() => null);
        const ep = exitDetail?.data?.[0];
        if (ep) {
          exitMarket = {
            exit_mcap: parseFloat(ep?.token_x?.market_cap) || null,
            exit_tvl: parseFloat(ep?.tvl ?? ep?.active_tvl) || null,
            exit_volume: parseFloat(ep?.volume) || null,
          };
        }
      } catch { /* non-blocking */ }

      await recordPerformance({
        position: position_address,
        pool: poolAddress,
        pool_name: tracked.pool_name || poolMeta.name || poolAddress.slice(0, 8),
        base_mint: closeBaseMint,
        strategy: tracked.strategy,
        bin_range: tracked.bin_range,
        bin_step: tracked.bin_step || null,
        volatility: tracked.volatility ?? null,
        fee_tvl_ratio: tracked.fee_tvl_ratio || null,
        organic_score: tracked.organic_score || null,
        amount_sol: tracked.amount_sol,
        fees_earned_usd: feesUsd,
        final_value_usd: finalValueUsd,
        initial_value_usd: initialUsd,
        minutes_in_range: minutesHeld - minutesOOR,
        minutes_held: minutesHeld,
        close_reason: reason || "agent decision",
        close_tx: (typeof closeTxHashes !== "undefined" && closeTxHashes?.length ? closeTxHashes[closeTxHashes.length - 1] : null),
        signal_snapshot: signalSnapshot,
        entry_mcap: tracked.entry_mcap ?? null,
        entry_tvl: tracked.entry_tvl ?? null,
        entry_volume: tracked.entry_volume ?? null,
        entry_holders: tracked.entry_holders ?? null,
        ...exitMarket,
      });

      appendDecision({
        type: "close",
        actor: "MANAGER",
        pool: poolAddress,
        pool_name: tracked.pool_name || poolMeta.name || poolAddress.slice(0, 8),
        position: position_address,
        summary: (() => {
          const eb = tracked?.active_bin_at_deploy ?? tracked?.bin_range?.active ?? null;
          const mv = (eb == null || closeActiveBin == null) ? null : Number(closeActiveBin) - Number(eb);
          if (/pump/i.test(String(reason || "")) && mv != null && mv > 0) {
            const bs = Number(tracked?.bin_step);
            const up = bs > 0 ? (Math.pow(1 + bs / 10000, mv) - 1) * 100 : null;
            return `Closed pump · harga naik ${up != null ? "+" + up.toFixed(1) + "% " : ""}(${mv} bin dari entry) · PNL ${_pnlTxt(pnlUsd)}`;
          }
          const base = `Closed ${_pnlTxt(pnlUsd)} (${pnlPct.toFixed(2)}%)`;
          if (mv == null) return base;
          return base + (mv === 0 ? " · harga tidak bergerak dari entry" : ` · harga ${mv > 0 ? "naik" : "turun"} ${Math.abs(mv)} bin dari entry`);
        })(),
        reason: reason || "agent decision",
        risks: [
          minutesOOR > 0 ? `out of range ${minutesOOR}m` : null,
          tracked.volatility != null ? `volatility ${tracked.volatility}` : null,
        ].filter(Boolean),
        metrics: {
          pnl_usd: pnlUsd,
          pnl_pct: pnlPct,
          fees_usd: feesUsd,
          minutes_held: minutesHeld,
        },
      });

      return {
        success: true,
        position: position_address,
        pool: poolAddress,
        pool_name: tracked.pool_name || poolMeta.name || null,
        claim_txs: claimTxHashes,
        close_txs: closeTxHashes,
        txs: txHashes,
        pnl_usd: pnlUsd,
        pnl_pct: pnlPct,
        base_mint: closeBaseMint,
      };
    }

    appendDecision({
      type: "close",
      actor: "MANAGER",
      pool: poolAddress,
      pool_name: poolMeta.name || poolAddress.slice(0, 8),
      position: position_address,
      summary: "Closed position",
      reason: reason || "agent decision",
      metrics: {},
    });

    return {
      success: true,
      position: position_address,
      pool: poolAddress,
      pool_name: poolMeta.name || null,
      claim_txs: claimTxHashes,
      close_txs: closeTxHashes,
      txs: txHashes,
      base_mint: pool.lbPair.tokenXMint.toString(),
    };
  } catch (error) {
    log("close_error", error.message);
    return { success: false, error: error.message };
  }
}

// ─── Helpers ──────────────────────────────────────────────────
async function lookupPoolForPosition(position_address, walletAddress) {
  // Check state registry first (fast path)
  const tracked = getTrackedPosition(position_address);
  if (tracked?.pool) return tracked.pool;

  // Check in-memory positions cache
  const cached = _positionsCache?.positions?.find((p) => p.position === position_address);
  if (cached?.pool) return cached.pool;

  // SDK scan (last resort)
  const { DLMM } = await getDLMM();
  const allPositions = await DLMM.getAllLbPairPositionsByUser(
    getConnection(),
    new PublicKey(walletAddress)
  );

  for (const [lbPairKey, positionData] of Object.entries(allPositions)) {
    for (const pos of positionData.lbPairPositionsData || []) {
      if (pos.publicKey.toString() === position_address) return lbPairKey;
    }
  }

  throw new Error(`Position ${position_address} not found in open positions`);
}
