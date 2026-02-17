import { ClobClient, OrderType, Side, AssetType } from "@polymarket/clob-client";
import { Wallet } from "ethers";
import { logger } from "../lib/logger.js";
import { sleep } from "../lib/time.js";
import { toNumber, normalizeDirection, parseUsdcBalance } from "../lib/utils.js";

const normalizePriceToTick = (price, tickSize = "0.01") => {
  const tick = parseFloat(String(tickSize || "0.01"));
  if (!Number.isFinite(tick) || tick <= 0) {
    return Number(price.toFixed(4));
  }
  const decimals = String(tickSize).includes(".")
    ? String(tickSize).split(".")[1].length
    : 0;
  const rounded = Math.round(price / tick) * tick;
  // Clamp to valid range: [tick, 1 - tick]
  const min = tick;
  const max = 1 - tick;
  return Number(Math.max(min, Math.min(max, rounded)).toFixed(decimals));
};

export class PaperTrader {
  constructor() {
    this.balanceUsd = Infinity;
    this.openOrders = [];
    // tokenId -> { shares, avgPrice }
    this.positions = new Map();
  }

  async init() {
    // No-op for paper trading
  }

  async getBalance() {
    return this.balanceUsd;
  }

  async cancelAllOrders() {
    const count = this.openOrders.length;
    this.openOrders = [];
    return { success: true, cancelled: count };
  }

  async placeCopyTrade({
    market,
    direction,
    amountUsd,
    signal,
    copyDelayMs,
    execution,
    side,
  }) {
    const orderSide = String(side || "BUY").toUpperCase();
    const tokenKey = direction === "up"
      ? String(market?.upTokenId || `${market?.slug || "unknown"}:up`)
      : String(market?.downTokenId || `${market?.slug || "unknown"}:down`);
    const entryPrice = direction === "up" ? market.upPrice : market.downPrice;
    const executionPrice = toNumber(execution?.executionPrice, entryPrice || 0.5);
    const existing = this.positions.get(tokenKey);
    let shares = executionPrice > 0 ? amountUsd / executionPrice : 0;
    let executedAmountUsd = amountUsd;
    let realizedPnlUsd = 0;

    if (orderSide === "SELL") {
      const heldShares = toNumber(existing?.shares, 0);
      if (heldShares <= 0) {
        return {
          success: false,
          reason: `no position held for token ${tokenKey.slice(0, 12)}… — cannot SELL`,
        };
      }
      const requestedShares = executionPrice > 0 ? amountUsd / executionPrice : 0;
      shares = Math.min(heldShares, requestedShares);
      if (shares <= 0) {
        return {
          success: false,
          reason: "calculated size is zero",
        };
      }
      executedAmountUsd = shares * executionPrice;
      const avgPrice = toNumber(existing?.avgPrice, executionPrice);
      realizedPnlUsd = (executionPrice - avgPrice) * shares;

      const remainingShares = heldShares - shares;
      if (remainingShares > 0.0000001) {
        this.positions.set(tokenKey, {
          shares: remainingShares,
          avgPrice,
        });
      } else {
        this.positions.delete(tokenKey);
      }
    } else {
      const prevShares = toNumber(existing?.shares, 0);
      const prevAvg = toNumber(existing?.avgPrice, executionPrice);
      const nextShares = prevShares + shares;
      const nextAvg = nextShares > 0
        ? ((prevShares * prevAvg) + (shares * executionPrice)) / nextShares
        : executionPrice;
      this.positions.set(tokenKey, {
        shares: nextShares,
        avgPrice: nextAvg,
      });
    }

    return {
      success: true,
      mode: "paper",
      orderId: `paper-${Date.now()}`,
      direction,
      side: orderSide,
      amountUsd: executedAmountUsd,
      shares,
      entryPrice,
      executionPrice,
      fillPct: toNumber(execution?.fillPct, 100),
      spread: toNumber(execution?.spread, 0),
      slippagePct: toNumber(execution?.slippagePct, 0),
      delayImpactPct: toNumber(execution?.delayImpactPct, 0),
      realizedPnlUsd: Number(realizedPnlUsd.toFixed(6)),
      copyDelayMs,
      traderName: signal?.traderName || "unknown",
    };
  }
}

export class LiveTrader {
  constructor(runtimeConfig, positionTracker = null) {
    this.cfg = runtimeConfig;
    this.client = null;
    this.ready = false;
    this.positionTracker = positionTracker;
  }

  async init() {
    if (!this.cfg.privateKey) {
      throw new Error("PRIVATE_KEY is required for live trading.");
    }

    const signer = new Wallet(this.cfg.privateKey);

    // Step 1: Create L1 client (no API creds yet)
    const l1Client = new ClobClient(this.cfg.clobApi, this.cfg.chainId, signer);

    // Step 2: Create or derive API key
    const creds = await l1Client.createOrDeriveApiKey();
    if (!creds?.key || !creds?.secret || !creds?.passphrase) {
      throw new Error(
        "Failed to create/derive API key. Check PRIVATE_KEY and SIGNATURE_TYPE.",
      );
    }

    // Step 3: Create L2 client with API creds
    this.client = new ClobClient(
      this.cfg.clobApi,
      this.cfg.chainId,
      signer,
      creds,
      this.cfg.signatureType,
      this.cfg.funderAddress || undefined,
    );

    this.ready = true;
    logger.info("live_trader_ready", {
      address: signer.address,
      signatureType: this.cfg.signatureType,
    });
  }

  /**
   * Get USDC balance from the CLOB API.
   * Returns balance in USDC units.
   *
   * Note:
   * - Some CLOB responses return balance in raw 6-decimal units (e.g. "989468")
   * - Others may return a decimal string (e.g. "0.989468")
   */
  async getBalance() {
    if (!this.ready || !this.client) {
      return null;
    }
    try {
      // CLOB client's getBalanceAllowance requires asset_type param
      const result = await this.client.getBalanceAllowance({
        asset_type: AssetType.COLLATERAL,
      });
      return parseUsdcBalance(result?.balance);
    } catch (error) {
      logger.warn("balance_check_failed", {
        error: String(error?.message || error),
      });
      return null;
    }
  }

  /**
   * Cancel all open orders. Used during shutdown.
   */
  async cancelAllOrders() {
    if (!this.ready || !this.client) {
      return { success: false, reason: "not initialized" };
    }
    try {
      const response = await this.client.cancelAll();
      logger.info("all_orders_cancelled", { response });
      return { success: true, data: response };
    } catch (error) {
      logger.warn("cancel_all_failed", {
        error: String(error?.message || error),
      });
      return { success: false, reason: String(error?.message || error) };
    }
  }

  async placeCopyTrade({
    market,
    direction,
    amountUsd,
    signal,
    copyDelayMs,
    execution,
    side,
  }) {
    if (!this.ready || !this.client) {
      return {
        success: false,
        reason: "live trader not initialized",
      };
    }

    const normalizedDirection = normalizeDirection(direction);
    if (!normalizedDirection) {
      return {
        success: false,
        reason: `invalid direction: ${direction}`,
      };
    }

    // Determine order side — BUY or SELL
    const orderSide = String(side || "BUY").toUpperCase() === "SELL"
      ? Side.SELL
      : Side.BUY;
    let preTradeAvgPrice = null;

    const minOrderUsd = Math.max(0, toNumber(this.cfg.minBet, 1));
    if (amountUsd < minOrderUsd) {
      return {
        success: false,
        reason: `amount below minimum: ${amountUsd} (min ${minOrderUsd})`,
      };
    }

    const tokenID =
      normalizedDirection === "up" ? market.upTokenId : market.downTokenId;
    if (!tokenID) {
      return {
        success: false,
        reason: "missing token id for direction",
      };
    }

    // --- SELL: Validate against actual holdings ---
    if (orderSide === Side.SELL && this.positionTracker) {
      const position = this.positionTracker.getPosition(tokenID);
      const held = toNumber(position?.shares, 0);
      const avgPrice = Number(position?.avgPrice);
      if (Number.isFinite(avgPrice) && avgPrice > 0) {
        preTradeAvgPrice = avgPrice;
      }
      if (held <= 0) {
        return {
          success: false,
          reason: `no position held for token ${tokenID.slice(0, 12)}… — cannot SELL`,
        };
      }
      logger.debug("sell_position_check", {
        tokenId: tokenID.slice(0, 12),
        held,
        requestedUsd: amountUsd,
      });
    }

    const tickSize = market.tickSize || "0.01";

    // --- FOK market order (primary) ---
    // createAndPostMarketOrder uses UserMarketOrder { tokenID, amount, side, price? }
    // For BUY:  amount = USD to spend
    // For SELL: amount = number of SHARES to sell
    try {
      const fokResult = await this.#placeFokOrder({
        tokenID,
        amountUsd,
        tickSize,
        execution,
        market,
        orderSide,
      });

      if (fokResult.success) {
        this.#updatePositionTracker(tokenID, orderSide, fokResult);
        return this.#buildResult({
          ...fokResult,
          direction: normalizedDirection,
          requestedUsd: amountUsd,
          preTradeAvgPrice,
          signal,
          copyDelayMs,
          execution,
          market,
          orderType: "FOK",
          orderSide,
        });
      }

      logger.warn("fok_order_failed", { reason: fokResult.reason });

      // --- GTC fallback (if enabled) ---
      if (this.cfg.enableGtcFallback) {
        logger.info("trying_gtc_fallback");
        const gtcResult = await this.#placeGtcOrder({
          tokenID,
          amountUsd,
          tickSize,
          execution,
          market,
          orderSide,
        });

        if (gtcResult.success) {
          this.#updatePositionTracker(tokenID, orderSide, gtcResult);
          return this.#buildResult({
            ...gtcResult,
            direction: normalizedDirection,
            requestedUsd: amountUsd,
            preTradeAvgPrice,
            signal,
            copyDelayMs,
            execution,
            market,
            orderType: "GTC",
            orderSide,
          });
        }

        logger.warn("gtc_fallback_failed", { reason: gtcResult.reason });
      }

      return { success: false, reason: fokResult.reason || "FOK failed" };
    } catch (error) {
      logger.error("place_copy_trade_error", {
        error: String(error?.message || error),
      });
      return { success: false, reason: String(error?.message || error) };
    }
  }

  /**
   * Optimistic position update after a successful trade.
   */
  #updatePositionTracker(tokenID, orderSide, result) {
    if (!this.positionTracker) return;
    try {
      const price = result.price || 0.5;
      const sideStr = orderSide === Side.SELL ? "SELL" : "BUY";
      // Estimate shares from order data — try both snake_case and camelCase
      const matched = parseFloat(
        result.orderData?.size_matched || result.orderData?.sizeMatched || "0"
      );
      const shares = matched > 0
        ? matched
        : parseFloat(result.orderData?.original_size || result.orderData?.originalSize || "0");
      if (shares > 0) {
        this.positionTracker.recordTrade(tokenID, sideStr, shares, price);
      }
    } catch (err) {
      logger.debug("position_tracker_update_failed", {
        error: String(err?.message || err),
      });
    }
  }


  /**
   * FOK market order via createAndPostMarketOrder.
   * Uses UserMarketOrder { tokenID, amount, side, price?, feeRateBps? }
   * BUY:  amount = USD to spend
   * SELL: amount = number of shares to sell
   */
  async #placeFokOrder({ tokenID, amountUsd, tickSize, execution, market, orderSide }) {
    const entryPrice =
      toNumber(execution?.executionPrice, 0) ||
      toNumber(execution?.bestAsk, 0) ||
      toNumber(execution?.bestBid, 0) ||
      0.5;
    const price = normalizePriceToTick(entryPrice, tickSize);

    // For SELL: amount = shares to sell (not USD)
    // For BUY: amount = USD to spend
    let amount = amountUsd;
    if (orderSide === Side.SELL) {
      // Convert USD amount to shares: shares = usd / price
      let sellShares = price > 0 ? amountUsd / price : 0;
      // Clamp to actual holdings — never sell more than we own
      if (this.positionTracker) {
        sellShares = this.positionTracker.clampSellSize(tokenID, sellShares);
      }
      if (sellShares <= 0) {
        return { success: false, reason: "no shares to sell (clamped to holdings)" };
      }
      amount = sellShares;
    }

    const userMarketOrder = {
      tokenID,
      amount,
      side: orderSide,
      price,
      feeRateBps: toNumber(market.takerFeeBps, undefined),
    };

    const options = { tickSize: String(tickSize) };
    if (typeof market.negRisk === "boolean") {
      options.negRisk = market.negRisk;
    }

    try {
      const response = await this.client.createAndPostMarketOrder(
        userMarketOrder,
        options,
        OrderType.FOK,
      );

      const orderId = String(response?.orderID || response?.id || "");
      if (!orderId) {
        return {
          success: false,
          reason: response?.errorMsg || "no order ID returned",
        };
      }

      const status = await this.#waitOrderStatus(orderId);
      if (status.status !== "filled") {
        return { success: false, reason: `FOK ${status.status}`, orderId };
      }

      return { success: true, orderId, orderData: status.order, price };
    } catch (error) {
      return { success: false, reason: String(error?.message || error) };
    }
  }

  /**
   * GTC limit order via createAndPostOrder.
   * Uses UserOrder { tokenID, price, size, side, feeRateBps? }
   * size = NUMBER OF SHARES (not USD!) — same for BUY and SELL
   */
  async #placeGtcOrder({ tokenID, amountUsd, tickSize, execution, market, orderSide }) {
    const entryPrice =
      toNumber(execution?.executionPrice, 0) ||
      toNumber(execution?.bestAsk, 0) ||
      toNumber(execution?.bestBid, 0) ||
      0.5;
    const price = normalizePriceToTick(entryPrice, tickSize);

    // CRITICAL: createAndPostOrder expects `size` in SHARES, not USD
    // shares = amountUsd / price
    let size = price > 0 ? amountUsd / price : 0;
    // For SELL: clamp to actual holdings
    if (orderSide === Side.SELL && this.positionTracker) {
      size = this.positionTracker.clampSellSize(tokenID, size);
    }
    if (size <= 0) {
      return { success: false, reason: "calculated size is zero" };
    }

    const userOrder = {
      tokenID,
      price,
      size,  // SHARES, not USD!
      side: orderSide,
      feeRateBps: toNumber(market.takerFeeBps, undefined),
    };

    const options = { tickSize: String(tickSize) };
    if (typeof market.negRisk === "boolean") {
      options.negRisk = market.negRisk;
    }

    try {
      const response = await this.client.createAndPostOrder(
        userOrder,
        options,
        OrderType.GTC,
      );

      const orderId = String(response?.orderID || response?.id || "");
      if (!orderId) {
        return {
          success: false,
          reason: response?.errorMsg || "no order ID from GTC",
        };
      }

      // Wait a bit for GTC to fill
      const status = await this.#waitOrderStatus(orderId, 8, 500);
      if (status.status === "cancelled") {
        return { success: false, reason: "GTC cancelled", orderId };
      }

      return { success: true, orderId, orderData: status.order, price };
    } catch (error) {
      return { success: false, reason: String(error?.message || error) };
    }
  }

  #buildResult({
    success,
    orderId,
    orderData,
    price,
    direction,
    requestedUsd,
    preTradeAvgPrice,
    signal,
    copyDelayMs,
    execution,
    market,
    orderType,
    orderSide,
  }) {
    const entryPrice =
      direction === "up" ? market.upPrice : market.downPrice;

    // getOrder returns OpenOrder with STRING fields — try both naming conventions
    const filledShares = parseFloat(
      orderData?.size_matched || orderData?.sizeMatched || "0"
    ) || 0;
    const executionPrice =
      parseFloat(orderData?.price || "0") || price || 0.5;

    const safeRequestedUsd = Math.max(0, toNumber(requestedUsd, 0));
    const finalAmountUsd = filledShares > 0
      ? filledShares * executionPrice
      : safeRequestedUsd;
    let realizedPnlUsd = 0;
    if (
      orderSide === Side.SELL &&
      Number.isFinite(preTradeAvgPrice) &&
      preTradeAvgPrice > 0 &&
      filledShares > 0
    ) {
      realizedPnlUsd = (executionPrice - preTradeAvgPrice) * filledShares;
    }

    return {
      success: true,
      mode: "live",
      orderId,
      direction,
      amountUsd: finalAmountUsd > 0 ? finalAmountUsd : price * filledShares,
      shares: filledShares,
      entryPrice,
      executionPrice,
      fillPct: toNumber(execution?.fillPct, 100),
      spread: toNumber(execution?.spread, 0),
      slippagePct: toNumber(execution?.slippagePct, 0),
      delayImpactPct: toNumber(execution?.delayImpactPct, 0),
      realizedPnlUsd: Number(realizedPnlUsd.toFixed(6)),
      copyDelayMs,
      traderName: signal?.traderName || "unknown",
      orderType,
    };
  }

  async #waitOrderStatus(orderId, maxAttempts = 5, waitMs = 320) {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const order = await this.client.getOrder(orderId);
        // OpenOrder.status is a string
        const status = String(order?.status || "").toUpperCase();

        if (status === "FILLED" || status === "MATCHED") {
          return { status: "filled", order };
        }
        if (
          status === "CANCELED" ||
          status === "CANCELLED" ||
          status === "EXPIRED" ||
          status === "REJECTED"
        ) {
          return { status: "cancelled", order };
        }
      } catch {
        // Keep retrying for transient API read errors.
      }
      await sleep(waitMs);
    }

    return { status: "unknown", order: null };
  }
}
