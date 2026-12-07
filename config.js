import fs from "fs";
import { REPO_ROOT, repoPath } from "./repo-root.js";
import { getScreeningDefaultsForTimeframe, normalizeTimeframe, scaleScreeningToTimeframe, TIMEFRAME_SCREENING_SCALES } from "./screening-scales.js";

export { REPO_ROOT, repoPath, getScreeningDefaultsForTimeframe, normalizeTimeframe, scaleScreeningToTimeframe, TIMEFRAME_SCREENING_SCALES };

const USER_CONFIG_PATH = repoPath("user-config.json");
const DEFAULT_HIVEMIND_URL = "https://api.agentmeridian.xyz";
const DEFAULT_AGENT_MERIDIAN_API_URL = "https://api.agentmeridian.xyz/api";
const DEFAULT_AGENT_MERIDIAN_PUBLIC_KEY = "bWVyaWRpYW4taXMtdGhlLWJlc3QtYWdlbnRz";
const DEFAULT_HIVEMIND_API_KEY = DEFAULT_AGENT_MERIDIAN_PUBLIC_KEY;

const u = fs.existsSync(USER_CONFIG_PATH)
  ? JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"))
  : {};
export const MIN_SAFE_BINS_BELOW = 35;

function numericConfig(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

const legacyBinsBelow = numericConfig(u.binsBelow);
const configuredMinBinsBelow = numericConfig(u.minBinsBelow) ?? MIN_SAFE_BINS_BELOW;
const configuredMaxBinsBelow = numericConfig(u.maxBinsBelow)
  ?? (legacyBinsBelow != null ? Math.max(legacyBinsBelow, configuredMinBinsBelow) : 69);
const configuredDefaultBinsBelow = numericConfig(u.defaultBinsBelow) ?? legacyBinsBelow ?? configuredMaxBinsBelow;
const strategyMinBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Math.round(configuredMinBinsBelow));
const strategyMaxBinsBelow = Math.max(strategyMinBinsBelow, Math.round(configuredMaxBinsBelow));
const strategyDefaultBinsBelow = Math.max(
  strategyMinBinsBelow,
  Math.min(strategyMaxBinsBelow, Math.round(configuredDefaultBinsBelow)),
);

// Apply wallet/RPC from user-config if not already in env
if (u.rpcUrl)    process.env.RPC_URL            ||= u.rpcUrl;
if (u.walletKey) process.env.WALLET_PRIVATE_KEY ||= u.walletKey;
if (u.llmModel)  process.env.LLM_MODEL          ||= u.llmModel;
if (u.llmBaseUrl) process.env.LLM_BASE_URL      ||= u.llmBaseUrl;
if (u.llmApiKey)  process.env.LLM_API_KEY       ||= u.llmApiKey;
// Setelan dari Mini App (user-config.json) menang atas .env supaya toggle Dry Run tidak balik sendiri
if (typeof u.dryRun === "boolean") process.env.DRY_RUN = String(u.dryRun);
else if (u.dryRun !== undefined) process.env.DRY_RUN ||= String(u.dryRun);
if (u.publicApiKey) process.env.PUBLIC_API_KEY ||= u.publicApiKey;
if (u.agentMeridianApiUrl) process.env.AGENT_MERIDIAN_API_URL ||= u.agentMeridianApiUrl;

const indicatorUserConfig = u.chartIndicators ?? {};

// Optional standalone GMGN config file (mirrors user-config layering)
const GMGN_CONFIG_PATH = repoPath("gmgn-config.json");
const gmgnUserConfig = fs.existsSync(GMGN_CONFIG_PATH)
  ? JSON.parse(fs.readFileSync(GMGN_CONFIG_PATH, "utf8"))
  : {};
if (gmgnUserConfig.apiKey || u.gmgnApiKey) {
  process.env.GMGN_API_KEY ||= gmgnUserConfig.apiKey || u.gmgnApiKey;
}

function nonEmptyString(...values) {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

export const config = {
  // ─── Risk Limits ─────────────────────────
  risk: {
    maxPositions:    u.maxPositions    ?? 3,
    maxDeployAmount: u.maxDeployAmount ?? 50,
  },

  // ─── Pool Screening Thresholds ───────────
  // ─── Mode (balanced | degen) ────────────────
  mode: u.mode || u.preset || "balanced",

  screening: (() => {
    const isDegen = (u.mode || u.preset) === "degen";
    return {
      excludeHighSupplyConcentration: u.excludeHighSupplyConcentration ?? true,
      minFeeActiveTvlRatio: u.minFeeActiveTvlRatio ?? (isDegen ? 0.03 : 0.05),
      // Filter tambahan (0 = nonaktif)
      minActiveTvl:      u.minActiveTvl      ?? 0,
      minUniqueLps:      u.minUniqueLps      ?? 0,
      minVolatility:     u.minVolatility     ?? 0,
      maxVolatility:     u.maxVolatility     ?? 0,
      minTvl:            u.minTvl            ?? (isDegen ? 3_000 : 10_000),
      maxTvl:            u.maxTvl !== undefined ? u.maxTvl : (isDegen ? 500_000 : 150_000),
      minVolume:         u.minVolume         ?? (isDegen ? 200 : 500),
      minOrganic:        u.minOrganic        ?? (isDegen ? 40 : 60),
      minQuoteOrganic:   u.minQuoteOrganic   ?? (isDegen ? 40 : 60),
      minHolders:        u.minHolders        ?? (isDegen ? 150 : 500),
      minMcap:           u.minMcap           ?? (isDegen ? 40_000 : 150_000),
      smartLpMcapBypass: u.smartLpMcapBypass !== false,
      smartLpMcapFloor: Number(u.smartLpMcapFloor ?? 200000),
      requireSmartLp:    u.requireSmartLp !== false,
      topBuyerCheckEnabled: u.topBuyerCheckEnabled !== false,
      topBuyerMaxRatio: u.topBuyerMaxRatio ?? 1.3,
      topBuyerMinWithData: u.topBuyerMinWithData ?? 3,
      topBuyerTopN: u.topBuyerTopN ?? 10,
      maxMcap:           u.maxMcap           ?? (isDegen ? 50_000_000 : 10_000_000),
      minBinStep:        u.minBinStep        ?? 80,
      maxBinStep:        u.maxBinStep        ?? 125,
      feeGuardEnabled:   u.feeGuardEnabled   ?? true,   // bin step di rentang ini wajib fee minimal
      feeGuardMinBin:    u.feeGuardMinBin    ?? 80,
      feeGuardMaxBin:    u.feeGuardMaxBin    ?? 125,
      feeGuardMinFeePct: u.feeGuardMinFeePct ?? 1,
      feeGuardHighBin: u.feeGuardHighBin ?? 100,
      feeGuardHighFeePct: u.feeGuardHighFeePct ?? 1.5,
      feeGuardLowBin: u.feeGuardLowBin ?? 50,
      feeGuardLowFeePct: u.feeGuardLowFeePct ?? 0.75,
      timeframe:         u.timeframe         ?? (isDegen ? "5m" : "5m"),
      category:          u.category          ?? "trending",
      minTokenFeesSol:   u.minTokenFeesSol   ?? (isDegen ? 5 : 30),
      useDiscordSignals: u.useDiscordSignals ?? false,
      discordSignalMode: u.discordSignalMode ?? "merge",
      avoidPvpSymbols:   u.avoidPvpSymbols   ?? true,
      blockPvpSymbols:   u.blockPvpSymbols   ?? false,
      maxBotHoldersPct:  u.maxBotHoldersPct  ?? (isDegen ? 40 : 30),
      maxTop10Pct:       u.maxTop10Pct       ?? (isDegen ? 70 : 60),
      loneCandidateMinDegen: u.loneCandidateMinDegen ?? (isDegen ? 35 : 50),
      allowedLaunchpads: u.allowedLaunchpads ?? [],
      blockedLaunchpads:  u.blockedLaunchpads  ?? [],
      minTokenAgeHours:   u.minTokenAgeHours   ?? null,
      maxTokenAgeHours:   u.maxTokenAgeHours   ?? null,
    };
  })(),

  // ─── Position Management ────────────────
  management: {
    minClaimAmount:        u.minClaimAmount        ?? 5,
    claimProfitCycles: u.claimProfitCycles ?? 3,
    autoClaimEnabled: u.autoClaimEnabled ?? true,
    autoSwapAfterClaim:    u.autoSwapAfterClaim    ?? false,
    autoSwapRetryAttempts: u.autoSwapRetryAttempts ?? 3,    // retries for base→SOL auto-swap on Jupiter failure
    autoSwapRetryDelayMs:  u.autoSwapRetryDelayMs  ?? 3000, // delay between auto-swap retries
    outOfRangeBinsToClose: u.outOfRangeBinsToClose ?? 10,
    outOfRangeWaitMinutes: u.outOfRangeWaitMinutes ?? 30,
    oorClosePct: Number(u.oorClosePct ?? 0),
    oorCooldownTriggerCount: u.oorCooldownTriggerCount ?? 3,
    oorCooldownHours:       u.oorCooldownHours       ?? 12,
    closeCooldownMinutes: u.closeCooldownMinutes ?? 0,
    repeatDeployCooldownEnabled: u.repeatDeployCooldownEnabled ?? true,
    repeatDeployCooldownTriggerCount: u.repeatDeployCooldownTriggerCount ?? 3,
    repeatDeployCooldownHours: u.repeatDeployCooldownHours ?? 12,
    repeatDeployCooldownScope: u.repeatDeployCooldownScope ?? "token", // pool | token | both
    repeatDeployCooldownMinFeeEarnedPct: u.repeatDeployCooldownMinFeeEarnedPct ?? u.repeatDeployCooldownMinFeeYieldPct ?? 0,
    minVolumeToRebalance:  u.minVolumeToRebalance  ?? 1000,
    rebalanceBidAskEnabled: u.rebalanceBidAskEnabled ?? true,  // turun >= setengah range -> rebalance langsung ke bid_ask
    rebalanceBidAskPct:     u.rebalanceBidAskPct     ?? 50,    // % bin range yang sudah terlewati harga
    maxReshapeCount:        u.maxReshapeCount        ?? 3,    // maks reshape per posisi (0 = tanpa batas)
    tpFeeEnabled:           u.tpFeeEnabled           ?? true,
    tpFeeMinPnlSol:         u.tpFeeMinPnlSol         ?? 0.011,
    reshapeAfterBins: u.reshapeAfterBins ?? 25,
    rebalanceTokenOnly:     u.rebalanceTokenOnly     ?? true,
    rebalanceSolAfterToken: u.rebalanceSolAfterToken ?? true,
    stopLossPct:           u.stopLossPct           ?? u.emergencyPriceDropPct ?? -50,
    stopLossUsd: Number(u.stopLossUsd ?? 0),
    stopLossSol: Number(u.stopLossSol ?? 0),
    takeProfitPct:         u.takeProfitPct         ?? u.takeProfitFeePct ?? 5,
    bidAskFlipMinBinsOut:  u.bidAskFlipMinBinsOut  ?? 3,   // flip setelah harga di bawah range sejauh N bin
    bidAskFlipMaxPer6h:    u.bidAskFlipMaxPer6h    ?? 3,   // batas flip per posisi per 6 jam
    tpTimeoutEnabled:      u.tpTimeoutEnabled      ?? true,  // setelah N menit TP diturunkan
    tpTimeoutMinutes:      u.tpTimeoutMinutes      ?? 30,
    tpAfterTimeoutPct:     u.tpAfterTimeoutPct     ?? 1,
    recoveryExitEnabled: u.recoveryExitEnabled ?? true,
    recoveryTriggerPct: u.recoveryTriggerPct ?? -6,
    recoveryExitPct: u.recoveryExitPct ?? -2,
    priceDropStopPct: u.priceDropStopPct ?? 40,
    minFeePerTvl24h:       u.minFeePerTvl24h       ?? 7,
    minAgeBeforeYieldCheck: u.minAgeBeforeYieldCheck ?? 60,
    lowYieldSustainMin: u.lowYieldSustainMin ?? 60, // minutes before low yield can trigger close
    minSolToOpen:          u.minSolToOpen          ?? 0.55,
    deployAmountSol:       u.deployAmountSol       ?? 0.5,
    gasReserve:            u.gasReserve            ?? 0.2,
    hybridBidAskPct: u.hybridBidAskPct ?? 50,
    positionSizePct:       u.positionSizePct       ?? 0.35,
    // Trailing take-profit
    trailingTakeProfit:    u.trailingTakeProfit    ?? true,
    trailingTriggerPct:    u.trailingTriggerPct    ?? 3,    // activate trailing at X% PnL
    trailingDropPct:       u.trailingDropPct       ?? 1.5,  // close when drops X% from peak
    pnlSanityMaxDiffPct:   u.pnlSanityMaxDiffPct   ?? 5,    // max allowed diff between reported and derived pnl % before ignoring a tick
    // SOL mode — positions, PnL, and balances reported in SOL instead of USD
    solMode:               u.solMode               ?? false,
  },

  // ─── Strategy Mapping ───────────────────
  strategy: {
    strategy:     u.strategy     ?? "bid_ask",
    minBinsBelow: strategyMinBinsBelow,
    maxBinsBelow: strategyMaxBinsBelow,
    defaultBinsBelow: strategyDefaultBinsBelow,
    dropTargetPct: numericConfig(u.dropTargetPct) ?? 0,
    dropTargetLowMcapPct: numericConfig(u.dropTargetLowMcapPct) ?? 0,
    dropTargetHighMcapPct: numericConfig(u.dropTargetHighMcapPct) ?? 0,
    dropTargetMcapThreshold: numericConfig(u.dropTargetMcapThreshold) ?? 1000000,
  },

  // ─── Scheduling ─────────────────────────
  schedule: {
    managementIntervalMin:  u.managementIntervalMin  ?? 10,
    screeningIntervalMin:   u.screeningIntervalMin   ?? 30,
    healthCheckIntervalMin: u.healthCheckIntervalMin ?? 60,
  },

  // ─── LLM Settings ──────────────────────
  llm: {
    temperature: u.temperature ?? 0.373,
    maxTokens:   u.maxTokens   ?? 4096,
    maxSteps:    u.maxSteps    ?? 20,
    managementModel: u.managementModel ?? process.env.LLM_MODEL ?? "openrouter/healer-alpha",
    screeningModel:  u.screeningModel  ?? process.env.LLM_MODEL ?? "openrouter/hunter-alpha",
    generalModel:    u.generalModel    ?? process.env.LLM_MODEL ?? "openrouter/healer-alpha",
  },

  // ─── Darwinian Signal Weighting ───────
  darwin: {
    enabled:        u.darwinEnabled     ?? true,
    windowDays:     u.darwinWindowDays  ?? 60,
    recalcEvery:    u.darwinRecalcEvery ?? 5,    // recalc every N closes
    boostFactor:    u.darwinBoost       ?? 1.05,
    decayFactor:    u.darwinDecay       ?? 0.95,
    weightFloor:    u.darwinFloor       ?? 0.3,
    weightCeiling:  u.darwinCeiling     ?? 2.5,
    minSamples:     u.darwinMinSamples  ?? 10,
  },

  // ─── Common Token Mints ────────────────
  tokens: {
    SOL:  "So11111111111111111111111111111111111111112",
    USDC: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    USDT: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
  },

  // ─── HiveMind ─────────────────────────
  hiveMind: {
    url: nonEmptyString(u.hiveMindUrl, DEFAULT_HIVEMIND_URL),
    apiKey: nonEmptyString(u.hiveMindApiKey, process.env.HIVEMIND_API_KEY, DEFAULT_HIVEMIND_API_KEY),
    agentId: u.agentId ?? null,
    pullMode: u.hiveMindPullMode ?? "auto",
  },

  api: {
    url: nonEmptyString(u.agentMeridianApiUrl, process.env.AGENT_MERIDIAN_API_URL, DEFAULT_AGENT_MERIDIAN_API_URL),
    publicApiKey: nonEmptyString(u.publicApiKey, process.env.PUBLIC_API_KEY, DEFAULT_AGENT_MERIDIAN_PUBLIC_KEY),
    lpAgentRelayEnabled: u.lpAgentRelayEnabled ?? false,
  },

  // ─── PnL fetcher / poller (public infra: RPC + Meteora deposits + Jupiter) ──
  pnl: {
    // Live position value comes from on-chain reads on this RPC.
    // Defaults to the public pump.helius endpoint so the aggressive poller
    // never burns the main RPC_URL or the LPAgent sponsor budget.
    rpcUrl: nonEmptyString(u.pnlRpcUrl, process.env.PNL_RPC_URL, "https://pump.helius-rpc.com"),
    source: nonEmptyString(u.pnlSource, "rpc"), // rpc | meteora (fallback-only)
    pollIntervalSec: Number(u.pnlPollIntervalSec ?? 3),
    depositCacheTtlSec: Number(u.pnlDepositCacheTtlSec ?? 300),
    // Consecutive confirming polls required before a peak is raised or an exit fires.
    // At a 3s poll cadence, 2 ticks ≈ 3-6s — filters single-tick noise without the
    // old fixed 15s setTimeout recheck.
    confirmTicks: Number(u.pnlConfirmTicks ?? 2),
  },

  // ─── Opportunity poller (catches strong pools between screening cycles) ──
  opportunity: {
    enabled: u.opportunityPollEnabled ?? true,
    pollIntervalSec: Number(u.opportunityPollIntervalSec ?? 45),
    limit: Number(u.opportunityPollLimit ?? 10),
    // Pre-gate: only trigger the full deploy decision when the best candidate's
    // Degen Score (0..100) clears this bar — avoids running screening every 45s.
    minScore: Number(u.opportunityMinScore ?? ((u.mode || u.preset) === "degen" ? 28 : 40)),
    // A smart wallet (from the agentmeridian server) sitting on the pool LOWERS the
    // effective minScore by this much — a strong signal nudges a borderline pool through.
    smartWalletScoreBonus: Number(u.opportunitySmartWalletBonus ?? 20),
    // Degen Score targets (each sub-score saturates at its target). Tune to calibrate.
    // Inputs are normalized to a fixed 30m reference window, so these are timeframe-independent.
    targetVolRatio: Number(u.degenTargetVolRatio ?? 20),     // (30m) volume/active_tvl for full trading sub-score
    targetLpCount: Number(u.degenTargetLpCount ?? 40),       // (30m) unique_lps + positions_created for full LP sub-score
    targetFeeRatio: Number(u.degenTargetFeeRatio ?? 0.20),   // (30m) fee/active_tvl for full fee sub-score (tune per timeframe; fees don't normalize as cleanly as volume)
    // active_tvl ($) for full liquidity sub-score. NOT timeframe-scaled. Set near your
    // active-TVL floor (≈ minTvl) so it acts as a dust floor, not a stretch goal — the
    // screening minTvl filter already removes tiny pools.
    targetLiquidity: Number(u.degenTargetLiquidity ?? 20000),
  },

  // ─── GMGN (fee source for minTokenFeesSol gate) ──────────────
  gmgn: {
    apiKey: nonEmptyString(gmgnUserConfig.apiKey, u.gmgnApiKey, process.env.GMGN_API_KEY),
    baseUrl: nonEmptyString(gmgnUserConfig.baseUrl, u.gmgnBaseUrl, "https://openapi.gmgn.ai"),
    requestDelayMs: Number(gmgnUserConfig.requestDelayMs ?? u.gmgnRequestDelayMs ?? 2500),
    maxRetries: Number(gmgnUserConfig.maxRetries ?? u.gmgnMaxRetries ?? 2),
    // gmgn = use GMGN total_fee for global_fees_sol; jupiter = legacy Jupiter fees
    feeSource: nonEmptyString(gmgnUserConfig.feeSource, u.gmgnFeeSource, "gmgn"),
  },

  jupiter: {
    // Internal Jupiter Ultra settings; override by env only, do not expose in user-config.
    apiKey: process.env.JUPITER_API_KEY ?? "",
    referralAccount:
      process.env.JUPITER_REFERRAL_ACCOUNT ??
      "9MzhDUnq3KxecyPzvhguQMMPbooXQ3VAoCMPDnoijwey",
    referralFeeBps: Number(
      process.env.JUPITER_REFERRAL_FEE_BPS ?? 50,
    ),
  },

  indicators: {
    enabled: indicatorUserConfig.enabled ?? false,
    entryPreset: indicatorUserConfig.entryPreset ?? "supertrend_break",
    exitPreset: indicatorUserConfig.exitPreset ?? "supertrend_break",
    rsiLength: indicatorUserConfig.rsiLength ?? 2,
    intervals: Array.isArray(indicatorUserConfig.intervals)
      ? indicatorUserConfig.intervals
      : ["5_MINUTE"],
    candles: indicatorUserConfig.candles ?? 298,
    supertrendPeriod: indicatorUserConfig.supertrendPeriod ?? 10,
    supertrendMultiplier: indicatorUserConfig.supertrendMultiplier ?? 3,
    emaLength: indicatorUserConfig.emaLength ?? 21,
    emaBreakLookback: indicatorUserConfig.emaBreakLookback ?? 3,
    emaExitDirection: indicatorUserConfig.emaExitDirection ?? "up", // arah tembus EMA untuk EXIT (up = harga naik tembus EMA)
    exitOnlyIfProfit: indicatorUserConfig.exitOnlyIfProfit ?? false,
    exitMinProfitPct: indicatorUserConfig.exitMinProfitPct ?? 0,
    exitEnabled: indicatorUserConfig.exitEnabled ?? false, // true = posisi terbuka ditutup saat exitPreset terkonfirmasi
    emaBreakDirection: indicatorUserConfig.emaBreakDirection ?? "down", // down = entry saat tembus ke bawah EMA, up = tembus ke atas
    rsiOversold: indicatorUserConfig.rsiOversold ?? 30,
    rsiOverbought: indicatorUserConfig.rsiOverbought ?? 80,
    requireAllIntervals: indicatorUserConfig.requireAllIntervals ?? false,
    // Timeframe entry menurut mcap: mcap < mcapSplitUsd pakai intervalBelowMcap, selebihnya intervalAboveMcap
    mcapIntervalEnabled: indicatorUserConfig.mcapIntervalEnabled ?? true,
    mcapSplitUsd: indicatorUserConfig.mcapSplitUsd ?? 1000000,
    intervalBelowMcap: indicatorUserConfig.intervalBelowMcap ?? "5_MINUTE",
    intervalAboveMcap: indicatorUserConfig.intervalAboveMcap ?? "15_MINUTE",
  },
};

/**
 * Compute the optimal deploy amount for a given wallet balance.
 * Scales position size with wallet growth (compounding).
 *
 * Formula: clamp(deployable × positionSizePct, floor=deployAmountSol, ceil=maxDeployAmount)
 *
 * Examples (defaults: gasReserve=0.2, positionSizePct=0.35, floor=0.5):
 *   0.8 SOL wallet → 0.6 SOL deploy  (floor)
 *   2.0 SOL wallet → 0.63 SOL deploy
 *   3.0 SOL wallet → 0.98 SOL deploy
 *   4.0 SOL wallet → 1.33 SOL deploy
 */
export function computeDeployAmount(walletSol) {
  const reserve  = config.management.gasReserve      ?? 0.2;
  const pct      = config.management.positionSizePct ?? 0.35;
  const floor    = config.management.deployAmountSol;
  const ceil     = config.risk.maxDeployAmount;
  const deployable = Math.max(0, walletSol - reserve);
  const dynamic    = deployable * pct;
  const result     = floor;
  return parseFloat(result.toFixed(2));
}

/**
 * Reload user-config.json and apply updated screening thresholds to the
 * in-memory config object. Called after threshold evolution so the next
 * agent cycle uses the evolved values without a restart.
 */
export function reloadScreeningThresholds() {
  try {
    if (!fs.existsSync(USER_CONFIG_PATH)) return;
    const fresh = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"));
    const s = config.screening;
    if (fresh.minFeeActiveTvlRatio != null) s.minFeeActiveTvlRatio = fresh.minFeeActiveTvlRatio;
    if (fresh.minTokenFeesSol  != null) s.minTokenFeesSol  = fresh.minTokenFeesSol;
    if (fresh.minActiveTvl     != null) s.minActiveTvl     = fresh.minActiveTvl;
    if (fresh.minUniqueLps     != null) s.minUniqueLps     = fresh.minUniqueLps;
    if (fresh.minVolatility    != null) s.minVolatility    = fresh.minVolatility;
    if (fresh.maxVolatility    != null) s.maxVolatility    = fresh.maxVolatility;
    if (fresh.maxTop10Pct      != null) s.maxTop10Pct      = fresh.maxTop10Pct;
    if (fresh.useDiscordSignals !== undefined) s.useDiscordSignals = fresh.useDiscordSignals;
    if (fresh.discordSignalMode != null) s.discordSignalMode = fresh.discordSignalMode;
    if (fresh.excludeHighSupplyConcentration !== undefined) s.excludeHighSupplyConcentration = fresh.excludeHighSupplyConcentration;
    if (fresh.minOrganic     != null) s.minOrganic     = fresh.minOrganic;
    if (fresh.minQuoteOrganic != null) s.minQuoteOrganic = fresh.minQuoteOrganic;
    if (fresh.minHolders     != null) s.minHolders     = fresh.minHolders;
    if (fresh.minMcap        != null) s.minMcap        = fresh.minMcap;
    if (fresh.smartLpMcapBypass != null) s.smartLpMcapBypass = fresh.smartLpMcapBypass;
    if (fresh.smartLpMcapFloor != null) s.smartLpMcapFloor = Number(fresh.smartLpMcapFloor);
    if (fresh.requireSmartLp != null) s.requireSmartLp = fresh.requireSmartLp;
    if (fresh.topBuyerCheckEnabled != null) s.topBuyerCheckEnabled = fresh.topBuyerCheckEnabled;
    if (fresh.topBuyerMaxRatio != null) s.topBuyerMaxRatio = fresh.topBuyerMaxRatio;
    if (fresh.topBuyerMinWithData != null) s.topBuyerMinWithData = fresh.topBuyerMinWithData;
    if (fresh.topBuyerTopN != null) s.topBuyerTopN = fresh.topBuyerTopN;
    if (fresh.maxMcap        != null) s.maxMcap        = fresh.maxMcap;
    if (fresh.minTvl         != null) s.minTvl         = fresh.minTvl;
    if (fresh.maxTvl         !== undefined) s.maxTvl   = fresh.maxTvl;
    if (fresh.minVolume      != null) s.minVolume      = fresh.minVolume;
    if (fresh.minBinStep     != null) s.minBinStep     = fresh.minBinStep;
    if (fresh.maxBinStep     != null) s.maxBinStep     = fresh.maxBinStep;
    if (fresh.feeGuardEnabled   != null) s.feeGuardEnabled   = fresh.feeGuardEnabled;
    if (fresh.feeGuardMinBin    != null) s.feeGuardMinBin    = fresh.feeGuardMinBin;
    if (fresh.feeGuardMaxBin    != null) s.feeGuardMaxBin    = fresh.feeGuardMaxBin;
    if (fresh.feeGuardMinFeePct != null) s.feeGuardMinFeePct = fresh.feeGuardMinFeePct;
    if (fresh.feeGuardHighBin != null) s.feeGuardHighBin = fresh.feeGuardHighBin;
    if (fresh.feeGuardHighFeePct != null) s.feeGuardHighFeePct = fresh.feeGuardHighFeePct;
    if (fresh.feeGuardLowBin != null) s.feeGuardLowBin = fresh.feeGuardLowBin;
    if (fresh.feeGuardLowFeePct != null) s.feeGuardLowFeePct = fresh.feeGuardLowFeePct;
    if (fresh.timeframe         != null) s.timeframe         = fresh.timeframe;
    if (fresh.category          != null) s.category          = fresh.category;
    if (fresh.minTokenAgeHours  !== undefined) s.minTokenAgeHours = fresh.minTokenAgeHours;
    if (fresh.maxTokenAgeHours  !== undefined) s.maxTokenAgeHours = fresh.maxTokenAgeHours;
    if (fresh.avoidPvpSymbols   !== undefined) s.avoidPvpSymbols = fresh.avoidPvpSymbols;
    if (fresh.blockPvpSymbols   !== undefined) s.blockPvpSymbols = fresh.blockPvpSymbols;
    if (fresh.maxBotHoldersPct  != null) s.maxBotHoldersPct = fresh.maxBotHoldersPct;
    if (fresh.allowedLaunchpads !== undefined) s.allowedLaunchpads = fresh.allowedLaunchpads;
    if (fresh.blockedLaunchpads !== undefined) s.blockedLaunchpads = fresh.blockedLaunchpads;
    const minBinsBelow = numericConfig(fresh.minBinsBelow) ?? config.strategy.minBinsBelow;
    const maxBinsBelow = numericConfig(fresh.maxBinsBelow) ?? numericConfig(fresh.binsBelow) ?? config.strategy.maxBinsBelow;
    const defaultBinsBelow = numericConfig(fresh.defaultBinsBelow) ?? numericConfig(fresh.binsBelow) ?? config.strategy.defaultBinsBelow ?? maxBinsBelow;
    config.strategy.minBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Math.round(minBinsBelow));
    config.strategy.maxBinsBelow = Math.max(config.strategy.minBinsBelow, Math.round(maxBinsBelow));
    config.strategy.dropTargetPct = numericConfig(fresh.dropTargetPct) ?? 0;
    config.strategy.dropTargetLowMcapPct = numericConfig(fresh.dropTargetLowMcapPct) ?? 0;
    config.strategy.dropTargetHighMcapPct = numericConfig(fresh.dropTargetHighMcapPct) ?? 0;
    config.strategy.dropTargetMcapThreshold = numericConfig(fresh.dropTargetMcapThreshold) ?? 1000000;
    config.strategy.defaultBinsBelow = Math.max(
      config.strategy.minBinsBelow,
      Math.min(config.strategy.maxBinsBelow, Math.round(defaultBinsBelow)),
    );
  } catch { /* ignore */ }
}
