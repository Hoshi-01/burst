import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

const loadEnv = () => {
  const explicitPath = process.env.ENV_FILE
    ? path.resolve(process.cwd(), process.env.ENV_FILE)
    : null;

  const candidates = [
    explicitPath,
    path.resolve(process.cwd(), ".env"),
    path.resolve(process.cwd(), "..", ".env"),
    path.resolve(process.cwd(), "..", "..", ".env"),
  ].filter(Boolean);

  const uniqueCandidates = [...new Set(candidates)];
  const loaded = [];

  for (const candidate of uniqueCandidates) {
    if (!fs.existsSync(candidate)) {
      continue;
    }
    dotenv.config({ path: candidate, override: false });
    loaded.push(candidate);
  }

  return loaded;
};

const loadedEnvFiles = loadEnv();

const toNumber = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const toBool = (value, fallback = false) => {
  if (typeof value !== "string") {
    return fallback;
  }
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }
  return fallback;
};

const toList = (value) =>
  String(value || "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

export const config = {
  paperTrade: toBool(process.env.PAPER_TRADE, true),
  dryRun: toBool(process.env.DRY_RUN, false),

  privateKey: process.env.PRIVATE_KEY || "",
  signatureType: toNumber(process.env.SIGNATURE_TYPE, 0),
  funderAddress: process.env.FUNDER_ADDRESS || "",
  chainId: toNumber(process.env.CHAIN_ID, 137),

  copyWallets: toList(process.env.COPY_WALLETS),
  positionSizingMode: String(
    process.env.POSITION_SIZING_MODE || "equity_pct",
  ).toLowerCase(),
  accountEquityUsd: toNumber(process.env.ACCOUNT_EQUITY_USD, 100),
  riskPerTradePct: toNumber(process.env.RISK_PER_TRADE_PCT, 2),
  maxPositionUsd: toNumber(process.env.MAX_POSITION_USD, 25),
  betAmount: toNumber(process.env.BET_AMOUNT, 5),
  minBet: toNumber(process.env.MIN_BET, 1),
  maxCopyDelayMs: toNumber(process.env.MAX_COPY_DELAY_MS, 20_000),
  onlyCopyBuy: toBool(process.env.ONLY_COPY_BUY, false),
  targetAllowAny: toBool(process.env.TARGET_ALLOW_ANY, true),
  targetSlugRegex:
    process.env.TARGET_SLUG_REGEX || "^btc-updown-5m-(\\d+)$",
  targetTsCaptureGroup: toNumber(process.env.TARGET_TS_CAPTURE_GROUP, 1),
  marketSlugTemplate:
    process.env.MARKET_SLUG_TEMPLATE || "btc-updown-5m-{timestamp}",

  fastPollInterval: toNumber(process.env.FAST_POLL_INTERVAL, 1.0),
  triggerCooldownMs: toNumber(process.env.TRIGGER_COOLDOWN_MS, 300),
  useWebsocket: toBool(process.env.USE_WEBSOCKET, true),
  wsOrderbookMaxAgeMs: toNumber(process.env.WS_ORDERBOOK_MAX_AGE_MS, 2500),
  balanceRefreshIntervalMs: toNumber(
    process.env.BALANCE_REFRESH_INTERVAL_MS,
    1200,
  ),
  balanceStaleWarnMs: toNumber(process.env.BALANCE_STALE_WARN_MS, 5000),
  positionRefreshIntervalMs: toNumber(
    process.env.POSITION_REFRESH_INTERVAL_MS,
    30_000,
  ),
  prefetchIntervalMs: toNumber(process.env.PREFETCH_INTERVAL_MS, 60_000),

  minFillPrice: toNumber(process.env.MIN_FILL_PRICE, 0.01),
  maxFillPrice: toNumber(process.env.MAX_FILL_PRICE, 0.99),

  gammaApi: process.env.GAMMA_API || "https://gamma-api.polymarket.com",
  dataApi: process.env.DATA_API || "https://data-api.polymarket.com",
  clobApi: process.env.CLOB_API || "https://clob.polymarket.com",
  wsMarketUrl:
    process.env.WS_MARKET_URL ||
    "wss://ws-subscriptions-clob.polymarket.com/ws/market",

  restTimeoutMs: toNumber(
    process.env.REST_TIMEOUT_MS,
    toNumber(process.env.REST_TIMEOUT, 3) * 1000,
  ),
  restRetries: toNumber(process.env.REST_RETRIES, 1),

  delayModelBaseCoef: toNumber(process.env.DELAY_MODEL_BASE_COEF, 0.8),
  delayModelMaxImpact: toNumber(process.env.DELAY_MODEL_MAX_IMPACT, 10.0),
  delayModelBaselineSpread: toNumber(
    process.env.DELAY_MODEL_BASELINE_SPREAD,
    0.02,
  ),

  // === New: Proportional sizing from whale equity ===
  // proportional -> (whaleTradeSize / whaleEquity) * myEquity
  // equity_pct   -> myEquity * riskPerTradePct / 100
  // fixed        -> betAmount
  whaleEquityUsd: toNumber(process.env.WHALE_EQUITY_USD, 0),

  // === New: Risk management ===
  dailyLossLimitUsd: toNumber(process.env.DAILY_LOSS_LIMIT_USD, 0),
  minBalanceUsd: toNumber(process.env.MIN_BALANCE_USD, 0),
  enableGtcFallback: toBool(process.env.ENABLE_GTC_FALLBACK, false),

  // === New: Auto-Redeem resolved positions ===
  enableAutoRedeem: toBool(process.env.ENABLE_AUTO_REDEEM, true),
  autoRedeemInCopybot: toBool(process.env.AUTO_REDEEM_IN_COPYBOT, false),
  redeemIntervalMs: toNumber(process.env.REDEEM_INTERVAL_MS, 5 * 60 * 1000), // 5 menit
  polygonRpcUrl: process.env.POLYGON_RPC_URL || "https://polygon-rpc.com",

  // === New: Trade logging ===
  enableTradeLog: toBool(process.env.ENABLE_TRADE_LOG, true),
  tradeLogPath: process.env.TRADE_LOG_PATH || "trade_log.jsonl",

  // === New: Market expiry for copiedMarkets ===
  copiedMarketTtlMs: toNumber(process.env.COPIED_MARKET_TTL_MS, 600_000),

  websocketMarketsAhead: 4,
  marketPrefetchCount: 5,
  logHeartbeatSec: toNumber(process.env.LOG_HEARTBEAT_SEC, 60),
  logLevel: String(process.env.LOG_LEVEL || "info").toLowerCase(),
  loadedEnvFiles,
};
