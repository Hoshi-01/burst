#!/usr/bin/env node

import minimist from "minimist";
import { config as baseConfig } from "./config.js";
import { logger } from "./lib/logger.js";
import { sleep } from "./lib/time.js";
import { AutoRedeemer } from "./core/autoRedeemer.js";

const printHelp = () => {
  console.log(`
Usage:
  node src/redeem-worker.js [options]

Options:
  --once                  Run a single redeem cycle and exit
  --interval-ms <ms>      Override REDEEM_INTERVAL_MS
  --help                  Show this help
`);
};

const buildRuntimeConfig = () => {
  const argv = minimist(process.argv.slice(2), {
    boolean: ["once", "help"],
    string: ["interval-ms"],
    alias: { h: "help" },
  });

  if (argv.help) {
    printHelp();
    process.exit(0);
  }

  const intervalMsArg = Number(argv["interval-ms"]);
  const redeemIntervalMs = Number.isFinite(intervalMsArg) && intervalMsArg > 0
    ? intervalMsArg
    : baseConfig.redeemIntervalMs;

  return {
    ...baseConfig,
    once: Boolean(argv.once),
    redeemIntervalMs,
  };
};

const main = async () => {
  const cfg = buildRuntimeConfig();

  if (!cfg.enableAutoRedeem) {
    logger.info("redeem_worker_disabled", { reason: "ENABLE_AUTO_REDEEM=false" });
    return;
  }
  if (!cfg.privateKey) {
    logger.error("redeem_worker_missing_private_key", {
      reason: "PRIVATE_KEY is required",
    });
    process.exit(1);
  }

  const proxyWalletAddress = [1, 2].includes(cfg.signatureType) && cfg.funderAddress
    ? String(cfg.funderAddress).toLowerCase()
    : "";

  const redeemer = new AutoRedeemer({
    privateKey: cfg.privateKey,
    dataApi: cfg.dataApi,
    proxyWallet: proxyWalletAddress || undefined,
    rpcUrl: cfg.polygonRpcUrl,
    intervalMs: cfg.redeemIntervalMs,
    restTimeoutMs: cfg.restTimeoutMs || 5_000,
    restRetries: cfg.restRetries || 2,
  });

  logger.info("redeem_worker_boot", {
    mode: cfg.once ? "once" : "loop",
    intervalMs: cfg.redeemIntervalMs,
    signatureType: cfg.signatureType,
    proxyWallet: proxyWalletAddress || "N/A",
  });

  if (cfg.once) {
    await redeemer.redeemAll();
    return;
  }

  let running = true;
  const requestStop = (signalName) => {
    logger.info("redeem_worker_stop_requested", { signal: signalName });
    running = false;
  };
  process.on("SIGINT", () => requestStop("SIGINT"));
  process.on("SIGTERM", () => requestStop("SIGTERM"));

  // Keep checks lightweight; redeemIfDue() enforces the real interval.
  const checkEveryMs = Math.max(
    1000,
    Math.min(15_000, Math.floor(cfg.redeemIntervalMs / 10)),
  );

  while (running) {
    try {
      await redeemer.redeemIfDue();
    } catch (error) {
      logger.warn("redeem_worker_cycle_error", {
        error: String(error?.message || error),
      });
    }
    await sleep(checkEveryMs);
  }

  logger.info("redeem_worker_stopped");
};

main().catch((error) => {
  logger.error("redeem_worker_fatal", {
    error: String(error?.message || error),
  });
  process.exit(1);
});
