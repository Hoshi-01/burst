#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import minimist from "minimist";
import { config as baseConfig } from "./config.js";
import { logger } from "./lib/logger.js";
import { sleep } from "./lib/time.js";
import { toNumber, normalizeDirection, TtlMap } from "./lib/utils.js";
import { PolymarketRestClient } from "./core/polymarketRestClient.js";
import { HybridCopyMonitor } from "./core/hybridCopyMonitor.js";
import { MarketWsCache } from "./core/marketWsCache.js";
import { LiveTrader, PaperTrader } from "./core/trader.js";
import { PositionTracker } from "./core/positionTracker.js";
import { AutoRedeemer } from "./core/autoRedeemer.js";

const parseWallets = (csv) =>
  String(csv || "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

// ─── Position Sizing ───────────────────────────────────────────────

const computePositionSizeUsd = (cfg, signal = null) => {
  let amountUsd = cfg.betAmount;
  const mode = String(cfg.positionSizingMode || "equity_pct").toLowerCase();
  const sizingEquityUsd = Math.max(
    0,
    toNumber(
      cfg._sizingEquityUsd,
      toNumber(cfg._liveEquityUsd, cfg.accountEquityUsd),
    ),
  );

  if (mode === "proportional") {
    // Proportional sizing: scale whale's trade size to your equity
    const whaleEquity = Math.max(0, toNumber(cfg.whaleEquityUsd, 0));
    const myEquity = sizingEquityUsd;
    const whaleTradeSize = toNumber(signal?.usdcAmount, 0);

    if (whaleEquity > 0 && whaleTradeSize > 0 && myEquity > 0) {
      amountUsd = (whaleTradeSize / whaleEquity) * myEquity;
    } else {
      // Fallback to equity_pct if whale data not available
      const riskPct = Math.max(0, toNumber(cfg.riskPerTradePct, 0));
      amountUsd = myEquity * (riskPct / 100);
    }
  } else if (mode === "equity_pct") {
    const equity = sizingEquityUsd;
    const riskPct = Math.max(0, toNumber(cfg.riskPerTradePct, 0));
    const equityBased = equity * (riskPct / 100);
    if (equityBased > 0) {
      amountUsd = equityBased;
    }
  }
  // mode === "fixed" -> uses cfg.betAmount directly

  if (Number.isFinite(cfg.maxPositionUsd) && cfg.maxPositionUsd > 0) {
    amountUsd = Math.min(amountUsd, cfg.maxPositionUsd);
  }
  const equity = sizingEquityUsd;
  if (Number.isFinite(equity) && equity > 0) {
    amountUsd = Math.min(amountUsd, equity);
  }

  if (!Number.isFinite(amountUsd) || amountUsd <= 0) {
    return 0;
  }
  // Round down to avoid overshooting balance/equity due to decimal rounding up.
  amountUsd = Math.floor(amountUsd * 100) / 100;

  if (amountUsd < cfg.minBet) {
    return 0;
  }

  return amountUsd;
};

// ─── Trade Logging ─────────────────────────────────────────────────

const appendTradeLog = (logPath, entry) => {
  try {
    const line = JSON.stringify({
      ...entry,
      loggedAt: new Date().toISOString(),
    });
    fs.appendFileSync(logPath, line + "\n", "utf8");
  } catch {
    // Non-critical — don't crash the bot for log failures
  }
};

// ─── CLI ───────────────────────────────────────────────────────────

const printHelp = () => {
  console.log(`
Usage:
  node src/copybot.js [options]

Options:
  --paper                 Force paper mode
  --live                  Force live mode
  --dry-run               Live healthcheck only (no orders)
  --wallets <csv>         Wallet list to copy
  --amount <usd>          Amount per copied trade
  --poll <seconds>        Poll interval in seconds
  --max-delay-ms <ms>     Skip signals above this delay
  --target-regex <regex>  Target market slug regex
  --size-mode <mode>      Position sizing: fixed | equity_pct | proportional
  --equity <usd>          Total equity used for sizing
  --whale-equity <usd>    Whale equity for proportional sizing
  --risk-pct <pct>        Risk percent of equity per trade
  --max-position <usd>    Hard cap per position
  --daily-loss <usd>      Daily loss limit in USD (0=disabled)
  --min-balance <usd>     Minimum balance to continue trading
  --websocket             Force enable websocket
  --no-websocket          Disable market websocket cache
  --gtc-fallback          Enable GTC fallback when FOK fails
  --help                  Show this help

Examples:
  node src/copybot.js --paper --wallets 0xabc...,0xdef...
  node src/copybot.js --live --amount 10 --poll 0.7
  node src/copybot.js --dry-run --wallets 0xabc...
  node src/copybot.js --paper --size-mode proportional --equity 100 --whale-equity 50000
  node src/copybot.js --paper --size-mode equity_pct --equity 150 --risk-pct 2
  node src/copybot.js --live --daily-loss 20 --min-balance 50
`);
};

const dedupeSignals = (signals) => {
  const deduped = new Map();
  for (const signal of signals) {
    const marketRef = signal.slug || signal.marketTs || "unknown";
    const key = `${signal.wallet}:${marketRef}:${signal.tradeTs}:${signal.txHash}`;
    deduped.set(key, signal);
  }
  return [...deduped.values()].sort((a, b) => a.tradeTs - b.tradeTs);
};

const buildRuntimeConfig = () => {
  const rawArgs = process.argv.slice(2);
  const forceDisableWebsocket = rawArgs.includes("--no-websocket");
  const forceEnableWebsocket = rawArgs.includes("--websocket");

  const argv = minimist(process.argv.slice(2), {
    boolean: ["paper", "live", "dry-run", "help", "gtc-fallback"],
    string: ["wallets", "target-regex", "size-mode"],
    alias: { h: "help" },
  });

  if (argv.help) {
    printHelp();
    process.exit(0);
  }

  const dryRun = argv["dry-run"] || baseConfig.dryRun;
  const paperTrade = dryRun
    ? false
    : argv.live
      ? false
      : argv.paper
        ? true
        : baseConfig.paperTrade;

  const copyWallets = argv.wallets
    ? parseWallets(argv.wallets)
    : baseConfig.copyWallets;

  const useWebsocket = forceDisableWebsocket
    ? false
    : forceEnableWebsocket
      ? true
      : baseConfig.useWebsocket;

  const runtime = {
    ...baseConfig,
    paperTrade,
    dryRun,
    copyWallets,
    betAmount: toNumber(argv.amount, baseConfig.betAmount),
    fastPollInterval: toNumber(argv.poll, baseConfig.fastPollInterval),
    maxCopyDelayMs: toNumber(argv["max-delay-ms"], baseConfig.maxCopyDelayMs),
    targetSlugRegex: argv["target-regex"]
      ? String(argv["target-regex"])
      : baseConfig.targetSlugRegex,
    positionSizingMode: argv["size-mode"]
      ? String(argv["size-mode"]).toLowerCase()
      : baseConfig.positionSizingMode,
    accountEquityUsd: toNumber(argv.equity, baseConfig.accountEquityUsd),
    whaleEquityUsd: toNumber(argv["whale-equity"], baseConfig.whaleEquityUsd),
    riskPerTradePct: toNumber(argv["risk-pct"], baseConfig.riskPerTradePct),
    maxPositionUsd: toNumber(argv["max-position"], baseConfig.maxPositionUsd),
    dailyLossLimitUsd: toNumber(argv["daily-loss"], baseConfig.dailyLossLimitUsd),
    minBalanceUsd: toNumber(argv["min-balance"], baseConfig.minBalanceUsd),
    enableGtcFallback: argv["gtc-fallback"] || baseConfig.enableGtcFallback,
    useWebsocket,
    // Live equity tracker — will be updated after trades
    _liveEquityUsd: toNumber(argv.equity, baseConfig.accountEquityUsd),
    _sizingEquityUsd: toNumber(argv.equity, baseConfig.accountEquityUsd),
    _dailyPnlUsd: 0,
    _dailyPnlResetDate: new Date().toISOString().slice(0, 10),
    _tradeCount: 0,
  };

  return runtime;
};

// ─── Main ──────────────────────────────────────────────────────────

const main = async () => {
  const cfg = buildRuntimeConfig();
  if (!["fixed", "equity_pct", "proportional"].includes(cfg.positionSizingMode)) {
    logger.warn("invalid_position_sizing_mode", {
      received: cfg.positionSizingMode,
      fallback: "equity_pct",
    });
    cfg.positionSizingMode = "equity_pct";
  }
  if (!cfg.copyWallets.length) {
    if (cfg.dryRun) {
      logger.warn("dry_run_without_copy_wallets");
    } else {
      logger.error("No COPY_WALLETS configured. Use --wallets or .env");
      printHelp();
      process.exit(1);
    }
  }

  if (!cfg.dryRun && cfg.positionSizingMode === "fixed" && cfg.betAmount < cfg.minBet) {
    logger.warn("bet_amount_below_min_bet", {
      betAmount: cfg.betAmount,
      minBet: cfg.minBet,
      using: cfg.minBet,
    });
    cfg.betAmount = cfg.minBet;
  }

  if (cfg.positionSizingMode === "proportional" && cfg.whaleEquityUsd <= 0) {
    logger.warn("proportional_sizing_needs_whale_equity", {
      fallback: "equity_pct",
    });
    cfg.positionSizingMode = "equity_pct";
  }

  const proxyWalletAddress = [1, 2].includes(cfg.signatureType) && cfg.funderAddress
    ? String(cfg.funderAddress).toLowerCase()
    : "";

  // Resolve trade log path
  const tradeLogPath = path.isAbsolute(cfg.tradeLogPath)
    ? cfg.tradeLogPath
    : path.resolve(process.cwd(), cfg.tradeLogPath);

  logger.info("copybot_boot", {
    mode: cfg.paperTrade ? "paper" : "live",
    dryRun: cfg.dryRun,
    wallets: cfg.copyWallets.length,
    signatureType: cfg.signatureType,
    funderAddress: cfg.funderAddress || "N/A",
    proxyWallet: proxyWalletAddress || "N/A",
    amount: cfg.betAmount,
    sizingMode: cfg.positionSizingMode,
    equity: cfg.accountEquityUsd,
    whaleEquity: cfg.whaleEquityUsd || "N/A",
    riskPct: cfg.riskPerTradePct,
    maxPositionUsd: cfg.maxPositionUsd,
    dailyLossLimit: cfg.dailyLossLimitUsd || "disabled",
    minBalance: cfg.minBalanceUsd || "disabled",
    pollSec: cfg.fastPollInterval,
    websocket: cfg.useWebsocket,
    balanceRefreshMs: cfg.balanceRefreshIntervalMs,
    balanceStaleWarnMs: cfg.balanceStaleWarnMs,
    positionRefreshMs: cfg.positionRefreshIntervalMs,
    prefetchMs: cfg.prefetchIntervalMs,
    autoRedeemInCopybot: cfg.autoRedeemInCopybot,
    gtcFallback: cfg.enableGtcFallback,
    targetRegex: cfg.targetSlugRegex,
    marketSlugTemplate: cfg.marketSlugTemplate,
    tradeLog: cfg.enableTradeLog ? tradeLogPath : "disabled",
    envFiles: cfg.loadedEnvFiles,
  });

  const restClient = new PolymarketRestClient(cfg);
  await restClient.prefetchMarkets(
    restClient.getUpcomingMarketTimestamps(cfg.marketPrefetchCount),
  );

  const monitor = new HybridCopyMonitor({
    wallets: cfg.copyWallets,
    restClient,
    pollIntervalSeconds: cfg.fastPollInterval,
    triggerCooldownMs: cfg.triggerCooldownMs,
    isTargetSlug: (slug) => restClient.isTargetSlug(slug),
    extractMarketTs: (slug) => restClient.extractMarketTimestamp(slug),
  });

  const queuedSignals = [];
  let wsCache = null;

  if (cfg.useWebsocket) {
    wsCache = new MarketWsCache({
      wsUrl: cfg.wsMarketUrl,
      orderbookMaxAgeMs: cfg.wsOrderbookMaxAgeMs,
    });

    wsCache.onTrade((_tradeEvent) => {
      // WS-first trigger: gunakan SEMUA trade event untuk memicu immediate poll.
      // Penyaringan market tetap dilakukan di monitor/restClient saat membentuk signal.
      // Ini menghindari miss trigger ketika format market WS tidak cocok regex target.
      void (async () => {
        try {
          const triggeredSignals = await monitor.triggerImmediatePoll();
          queuedSignals.push(...triggeredSignals);
        } catch (error) {
          logger.warn("ws_trigger_poll_error", {
            error: String(error?.message || error),
          });
        }
      })();
    });

    wsCache.start();
    wsCache.subscribeWindows(
      restClient.getUpcomingMarketTimestamps(cfg.websocketMarketsAhead),
      cfg.marketSlugTemplate,
    );
  }

  // --- Position Tracker (live mode only) ---
  let positionTracker = null;
  if (!cfg.paperTrade && cfg.privateKey) {
    try {
      const { Wallet } = await import("ethers");
      const signer = new Wallet(cfg.privateKey);
      const trackedWalletAddress = proxyWalletAddress || signer.address.toLowerCase();
      positionTracker = new PositionTracker({
        walletAddress: trackedWalletAddress,
        dataApi: cfg.dataApi,
        refreshIntervalMs: cfg.positionRefreshIntervalMs,
        restTimeoutMs: cfg.restTimeoutMs || 5_000,
        restRetries: cfg.restRetries || 2,
      });
      await positionTracker.refresh();
      logger.info("position_tracker_ready", {
        wallet: trackedWalletAddress.slice(0, 10),
        signer: signer.address.slice(0, 10),
        positions: positionTracker.getAllPositions().length,
        totalExposureUsd: Number(positionTracker.getTotalExposure().toFixed(2)),
      });
    } catch (err) {
      logger.warn("position_tracker_init_failed", {
        error: String(err?.message || err),
      });
    }
  }

  const trader = cfg.paperTrade
    ? new PaperTrader()
    : new LiveTrader(cfg, positionTracker);
  await trader.init();

  const backgroundTasks = {
    marketPrefetch: null,
    positionRefresh: null,
    autoRedeem: null,
    balanceRefresh: null,
  };
  const balanceCache = {
    value: null,
    updatedAt: 0,
    failures: 0,
  };

  const runBackgroundTask = (name, handler, onErrorEvent = "background_task_error") => {
    if (backgroundTasks[name]) {
      return false;
    }
    backgroundTasks[name] = (async () => {
      try {
        await handler();
      } catch (error) {
        logger.debug(onErrorEvent, {
          task: name,
          error: String(error?.message || error),
        });
      } finally {
        backgroundTasks[name] = null;
      }
    })();
    return true;
  };

  const scheduleBalanceRefresh = (force = false) => {
    if (cfg.paperTrade) {
      return;
    }

    const now = Date.now();
    const refreshInterval = Math.max(250, cfg.balanceRefreshIntervalMs);
    if (!force && now - balanceCache.updatedAt < refreshInterval) {
      return;
    }

    runBackgroundTask(
      "balanceRefresh",
      async () => {
        const liveBalance = await trader.getBalance();
        if (liveBalance === null) {
          balanceCache.failures += 1;
          return;
        }
        balanceCache.value = liveBalance;
        balanceCache.updatedAt = Date.now();
        balanceCache.failures = 0;
      },
      "background_balance_refresh_error",
    );
  };

  // Check initial balance in live mode
  if (!cfg.paperTrade) {
    const balance = await trader.getBalance();
    if (balance !== null) {
      balanceCache.value = balance;
      balanceCache.updatedAt = Date.now();
      cfg._sizingEquityUsd = balance;
      logger.info("initial_balance", { balanceUsd: balance });
      if (balance < cfg.minBalanceUsd && cfg.minBalanceUsd > 0) {
        logger.error("balance_below_minimum", {
          balance,
          minBalance: cfg.minBalanceUsd,
        });
        process.exit(1);
      }
    } else {
      // Try to warm cache quickly without blocking startup longer.
      scheduleBalanceRefresh(true);
    }
  }

  // --- Auto-Redeemer (live mode only) ---
  let autoRedeemer = null;
  if (
    !cfg.paperTrade &&
    cfg.privateKey &&
    cfg.enableAutoRedeem &&
    cfg.autoRedeemInCopybot &&
    !cfg.dryRun
  ) {
    try {
      autoRedeemer = new AutoRedeemer({
        privateKey: cfg.privateKey,
        dataApi: cfg.dataApi,
        proxyWallet: proxyWalletAddress || undefined,
        rpcUrl: cfg.polygonRpcUrl,
        intervalMs: cfg.redeemIntervalMs,
        restTimeoutMs: cfg.restTimeoutMs || 5_000,
        restRetries: cfg.restRetries || 2,
      });
      logger.info("auto_redeemer_ready", {
        intervalHours: (cfg.redeemIntervalMs / 3_600_000).toFixed(1),
      });
    } catch (err) {
      logger.warn("auto_redeemer_init_failed", {
        error: String(err?.message || err),
      });
    }
  }
  if (!cfg.paperTrade && cfg.enableAutoRedeem && !cfg.autoRedeemInCopybot) {
    logger.info("auto_redeem_external_mode", {
      script: "node src/redeem-worker.js",
    });
  }

  for (const wallet of cfg.copyWallets) {
    try {
      const latest = await monitor.getLatestTargetTrades(wallet, 1);
      if (latest[0]) {
        logger.info("latest_trade", {
          wallet: wallet.slice(0, 10),
          trader: latest[0].traderName,
          side: latest[0].side,
          direction: latest[0].direction,
          price: latest[0].price,
          amount: latest[0].usdcAmount,
        });
      }
    } catch {
      // Ignore startup history failures.
    }
  }

  if (cfg.dryRun) {
    logger.info("dry_run_ok", {
      mode: "live",
      checks: ["rest_prefetch", "position_tracker", "trader_init", "balance"],
      walletCount: cfg.copyWallets.length,
    });
    if (wsCache) {
      wsCache.stop();
    }
    return;
  }

  // TTL-based copiedMarkets to prevent memory leak AND allow re-copy after expiry
  const copiedMarkets = new TtlMap(cfg.copiedMarketTtlMs);
  let running = true;
  let lastHeartbeatMs = Date.now();
  let lastPrefetchMs = Date.now();
  let lastSubscriptionRefreshMs = Date.now();
  const prefetchIntervalMs = Math.max(5_000, cfg.prefetchIntervalMs);

  const requestShutdown = async (signalName) => {
    logger.info("shutdown_requested", { signal: signalName });
    running = false;

    // Cancel all open orders on shutdown (live mode only)
    if (!cfg.paperTrade) {
      try {
        const result = await trader.cancelAllOrders();
        logger.info("shutdown_cancel_orders", result);
      } catch (error) {
        logger.warn("shutdown_cancel_error", {
          error: String(error?.message || error),
        });
      }
    }
  };

  process.on("SIGINT", () => requestShutdown("SIGINT"));
  process.on("SIGTERM", () => requestShutdown("SIGTERM"));

  while (running) {
    const loopStartedAt = Date.now();

    // Daily P&L reset check
    const today = new Date().toISOString().slice(0, 10);
    if (today !== cfg._dailyPnlResetDate) {
      logger.info("daily_pnl_reset", {
        previousDate: cfg._dailyPnlResetDate,
        previousPnl: cfg._dailyPnlUsd,
      });
      cfg._dailyPnlUsd = 0;
      cfg._dailyPnlResetDate = today;
    }

    // Daily loss limit check
    if (
      cfg.dailyLossLimitUsd > 0 &&
      cfg._dailyPnlUsd < -cfg.dailyLossLimitUsd
    ) {
      logger.warn("daily_loss_limit_reached", {
        dailyPnl: cfg._dailyPnlUsd,
        limit: cfg.dailyLossLimitUsd,
      });
      // Keep running but skip all trades
      const sleepMs = Math.max(60, cfg.fastPollInterval * 1000);
      await sleep(sleepMs);
      continue;
    }

    try {
      scheduleBalanceRefresh(false);

      if (
        wsCache &&
        Date.now() - lastSubscriptionRefreshMs >= 45_000
      ) {
        wsCache.subscribeWindows(
          restClient.getUpcomingMarketTimestamps(cfg.websocketMarketsAhead),
          cfg.marketSlugTemplate,
        );
        lastSubscriptionRefreshMs = Date.now();
      }

      if (Date.now() - lastPrefetchMs >= prefetchIntervalMs) {
        const timestamps = restClient.getUpcomingMarketTimestamps(
          cfg.marketPrefetchCount,
        );
        runBackgroundTask(
          "marketPrefetch",
          async () => {
            await restClient.prefetchMarkets(timestamps);
          },
          "background_prefetch_error",
        );
        lastPrefetchMs = Date.now();
        // Bersihkan entry kedaluwarsa dari dedupe map
        copiedMarkets.cleanup();
      }

      // Refresh position tracker periodically (every ~30s)
      if (positionTracker) {
        runBackgroundTask(
          "positionRefresh",
          async () => {
            await positionTracker.refreshIfStale();
          },
          "background_position_refresh_error",
        );
      }

      // Auto-redeem resolved positions in background.
      if (autoRedeemer) {
        runBackgroundTask(
          "autoRedeem",
          async () => {
            await autoRedeemer.redeemIfDue();
          },
          "background_auto_redeem_error",
        );
      }

      const polledSignals = await monitor.poll(false);
      const wsSignals = queuedSignals.splice(0, queuedSignals.length);
      const signals = dedupeSignals([...polledSignals, ...wsSignals]);

      for (const signal of signals) {
        const marketRef = signal.slug || signal.marketTs || "unknown";
        // Use txHash (or tradeTs) for uniqueness — allows multiple trades
        // on the SAME market (e.g. whale sells 50% then sells 50% again)
        const tradeId = signal.txHash || signal.tradeTs || Date.now();
        const dedupeKey = `${signal.wallet}:${marketRef}:${tradeId}`;
        if (copiedMarkets.has(dedupeKey)) {
          continue;
        }

        if (cfg.onlyCopyBuy && String(signal.side).toUpperCase() !== "BUY") {
          copiedMarkets.add(dedupeKey);
          logger.debug("skip_non_buy_signal", {
            trader: signal.traderName,
            side: signal.side,
          });
          continue;
        }

        const direction = normalizeDirection(signal.direction);
        if (!direction) {
          copiedMarkets.add(dedupeKey);
          logger.debug("skip_unknown_direction", {
            direction: signal.direction,
            trader: signal.traderName,
          });
          continue;
        }

        const copyDelayMs = Math.max(0, Date.now() - signal.tradeTs * 1000);
        if (cfg.maxCopyDelayMs > 0 && copyDelayMs > cfg.maxCopyDelayMs) {
          copiedMarkets.add(dedupeKey);
          logger.debug("skip_copy_delay_too_high", {
            trader: signal.traderName,
            delayMs: copyDelayMs,
            maxDelayMs: cfg.maxCopyDelayMs,
          });
          continue;
        }

        const effectiveSizingEquity =
          !cfg.paperTrade && balanceCache.value !== null
            ? balanceCache.value
            : cfg._liveEquityUsd;
        cfg._sizingEquityUsd = effectiveSizingEquity;

        const positionSizeUsd = computePositionSizeUsd(cfg, signal);
        if (positionSizeUsd <= 0) {
          copiedMarkets.add(dedupeKey);
          logger.warn("skip_position_too_small", {
            minBet: cfg.minBet,
            sizingMode: cfg.positionSizingMode,
            equity: cfg._sizingEquityUsd,
            riskPct: cfg.riskPerTradePct,
          });
          continue;
        }

        let market = null;
        if (signal.slug) {
          market = await restClient.getMarketBySlug(signal.slug, false);
        }
        if (!market && signal.marketTs) {
          market = await restClient.getMarket(signal.marketTs, false);
        }
        if (!market) {
          copiedMarkets.add(dedupeKey);
          logger.debug("skip_market_not_found", {
            marketTs: signal.marketTs,
            slug: signal.slug,
          });
          continue;
        }
        if (market.closed || !market.acceptingOrders) {
          copiedMarkets.add(dedupeKey);
          logger.debug("skip_market_not_tradeable", {
            market: market.slug,
            closed: market.closed,
            acceptingOrders: market.acceptingOrders,
          });
          continue;
        }

        const tokenId = direction === "up" ? market.upTokenId : market.downTokenId;
        if (!tokenId) {
          copiedMarkets.add(dedupeKey);
          logger.debug("skip_missing_token_id", {
            market: market.slug,
            direction,
          });
          continue;
        }

        // Subscribe to orderbook data for this token (correct assets_ids format)
        if (wsCache) {
          wsCache.subscribeMarketTokens(market);
        }

        const wsBook = wsCache?.getOrderbook(tokenId, cfg.wsOrderbookMaxAgeMs);
        const restBook = wsBook ? null : await restClient.getOrderbook(tokenId);
        const signalSide = String(signal.side || "BUY").toUpperCase();
        const execution = restClient.estimateExecution({
          book: wsBook || restBook,
          side: signalSide,
          amountUsd: positionSizeUsd,
          copyDelayMs,
        });

        if (
          execution.executionPrice < cfg.minFillPrice ||
          execution.executionPrice > cfg.maxFillPrice
        ) {
          copiedMarkets.add(dedupeKey);
          logger.debug("skip_fill_price_filter", {
            fillPrice: execution.executionPrice,
            minFillPrice: cfg.minFillPrice,
            maxFillPrice: cfg.maxFillPrice,
          });
          continue;
        }

        // Live BUY safety: skip when available collateral is below requested size.
        if (!cfg.paperTrade && signalSide === "BUY") {
          const cachedBalance = balanceCache.value;
          if (cachedBalance === null) {
            copiedMarkets.add(dedupeKey);
            logger.warn("skip_balance_unknown", {
              requiredUsd: positionSizeUsd,
              refreshInFlight: Boolean(backgroundTasks.balanceRefresh),
              refreshFailures: balanceCache.failures,
            });
            scheduleBalanceRefresh(true);
            continue;
          }

          if (cachedBalance < positionSizeUsd) {
            copiedMarkets.add(dedupeKey);
            logger.warn("skip_insufficient_balance", {
              balanceUsd: Number(cachedBalance.toFixed(6)),
              requiredUsd: positionSizeUsd,
            });
            scheduleBalanceRefresh(true);
            continue;
          }

          const balanceAgeMs = Date.now() - balanceCache.updatedAt;
          if (balanceAgeMs > cfg.balanceStaleWarnMs) {
            logger.debug("balance_cache_stale", {
              balanceUsd: Number(cachedBalance.toFixed(6)),
              ageMs: balanceAgeMs,
              warnAfterMs: cfg.balanceStaleWarnMs,
            });
            scheduleBalanceRefresh(true);
          }
        }

        logger.info("copy_signal", {
          trader: signal.traderName,
          wallet: signal.wallet.slice(0, 10),
          side: signalSide,
          direction,
          traderPrice: signal.price,
          traderAmount: signal.usdcAmount,
          ourAmount: positionSizeUsd,
          sizingMode: cfg.positionSizingMode,
          delayMs: copyDelayMs,
          fillPrice: Number(execution.executionPrice.toFixed(4)),
          spread: Number(execution.spread.toFixed(4)),
        });

        const trade = await trader.placeCopyTrade({
          market,
          direction,
          amountUsd: positionSizeUsd,
          signal,
          copyDelayMs,
          execution,
          side: signalSide,
        });

        copiedMarkets.add(dedupeKey);

        if (!trade?.success) {
          logger.warn("copy_trade_failed", {
            trader: signal.traderName,
            reason: trade?.reason || "unknown",
          });

          // Log failed trade
          if (cfg.enableTradeLog) {
            appendTradeLog(tradeLogPath, {
              status: "failed",
              trader: signal.traderName,
              side: signalSide,
              direction,
              amountUsd: positionSizeUsd,
              reason: trade?.reason || "unknown",
            });
          }
          continue;
        }

        cfg._tradeCount += 1;
        // Update equity tracker: BUY = uang keluar, SELL = uang masuk
        if (signalSide === "SELL") {
          cfg._liveEquityUsd += trade.amountUsd;
        } else {
          cfg._liveEquityUsd -= trade.amountUsd;
        }
        if (!cfg.paperTrade && Number.isFinite(balanceCache.value)) {
          if (signalSide === "SELL") {
            balanceCache.value += trade.amountUsd;
          } else {
            balanceCache.value = Math.max(0, balanceCache.value - trade.amountUsd);
          }
          balanceCache.updatedAt = Date.now();
          // Reconcile with exchange in background without blocking hot path.
          scheduleBalanceRefresh(false);
        }
        const realizedPnlUsd = toNumber(trade.realizedPnlUsd, 0);
        cfg._dailyPnlUsd += realizedPnlUsd;
        logger.info("copy_trade_executed", {
          mode: trade.mode,
          trader: trade.traderName,
          direction: trade.direction,
          amountUsd: Number(trade.amountUsd.toFixed(2)),
          realizedPnlUsd: Number(realizedPnlUsd.toFixed(6)),
          executionPrice: Number(trade.executionPrice.toFixed(4)),
          orderId: trade.orderId,
          delayMs: trade.copyDelayMs,
          orderType: trade.orderType || "FOK",
          liveEquity: Number(cfg._liveEquityUsd.toFixed(2)),
          dailyPnl: Number(cfg._dailyPnlUsd.toFixed(6)),
          tradeCount: cfg._tradeCount,
        });

        // Log successful trade
        if (cfg.enableTradeLog) {
          appendTradeLog(tradeLogPath, {
            status: "executed",
            mode: trade.mode,
            trader: trade.traderName,
            wallet: signal.wallet,
            side: signalSide,
            direction: trade.direction,
            amountUsd: trade.amountUsd,
            shares: trade.shares,
            executionPrice: trade.executionPrice,
            entryPrice: trade.entryPrice,
            spread: trade.spread,
            slippagePct: trade.slippagePct,
            delayImpactPct: trade.delayImpactPct,
            realizedPnlUsd,
            copyDelayMs: trade.copyDelayMs,
            orderId: trade.orderId,
            orderType: trade.orderType || "FOK",
            market: market.slug,
            sizingMode: cfg.positionSizingMode,
            liveEquity: cfg._liveEquityUsd,
            dailyPnl: cfg._dailyPnlUsd,
          });
        }
      }

      if (Date.now() - lastHeartbeatMs >= cfg.logHeartbeatSec * 1000) {
        const activeBackgroundTasks = Object.entries(backgroundTasks)
          .filter(([, task]) => Boolean(task))
          .map(([name]) => name);
        logger.info("heartbeat", {
          copiedMarkets: copiedMarkets.size,
          queuedSignals: queuedSignals.length,
          liveEquity: Number(cfg._liveEquityUsd.toFixed(2)),
          dailyPnl: Number(cfg._dailyPnlUsd.toFixed(2)),
          tradeCount: cfg._tradeCount,
          balanceCache: cfg.paperTrade
            ? "paper"
            : {
                balanceUsd:
                  balanceCache.value === null
                    ? null
                    : Number(balanceCache.value.toFixed(6)),
                ageMs: balanceCache.updatedAt
                  ? Date.now() - balanceCache.updatedAt
                  : null,
                refreshFailures: balanceCache.failures,
              },
          backgroundTasks: activeBackgroundTasks,
          monitor: monitor.stats,
          websocket: wsCache ? wsCache.stats : { connected: false },
        });
        lastHeartbeatMs = Date.now();
      }
    } catch (error) {
      logger.error("main_loop_error", {
        error: String(error?.message || error),
      });
    }

    const elapsedMs = Date.now() - loopStartedAt;
    const sleepMs = Math.max(60, cfg.fastPollInterval * 1000 - elapsedMs);
    await sleep(sleepMs);
  }

  if (wsCache) {
    wsCache.stop();
  }
  logger.info("copybot_stopped", {
    totalTrades: cfg._tradeCount,
    finalEquity: Number(cfg._liveEquityUsd.toFixed(2)),
  });
};

main().catch((error) => {
  logger.error("fatal", { error: String(error?.message || error) });
  process.exit(1);
});
