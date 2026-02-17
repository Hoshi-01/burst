import { toNumber, normalizeLevels } from "../lib/utils.js";
import { fetchJson } from "../lib/http.js";

const DEFAULT_TARGET_REGEX = /^btc-updown-5m-(\d+)$/i;

const safeJsonParse = (value, fallback) => {
  if (value === undefined || value === null) {
    return fallback;
  }
  if (Array.isArray(value) || typeof value === "object") {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

const compileTargetRegex = (pattern) => {
  try {
    const raw = String(pattern || "").trim();
    if (!raw) {
      return DEFAULT_TARGET_REGEX;
    }

    const asRegexLiteral = raw.match(/^\/(.+)\/([a-z]*)$/i);
    if (asRegexLiteral) {
      const source = asRegexLiteral[1];
      const flags = asRegexLiteral[2].replace(/g/gi, "");
      const finalFlags = flags.includes("i") ? flags : `${flags}i`;
      return new RegExp(source, finalFlags);
    }

    return new RegExp(raw, "i");
  } catch {
    return DEFAULT_TARGET_REGEX;
  }
};

const marketFromEvent = (event, fallbackSlug = "") => {
  if (!event || typeof event !== "object") {
    return null;
  }

  const slug = String(fallbackSlug || event.slug || "").toLowerCase();
  const marketData = Array.isArray(event.markets) ? event.markets[0] || {} : {};
  if (!marketData || typeof marketData !== "object") {
    return null;
  }

  const tokenIds = safeJsonParse(marketData.clobTokenIds, []);
  const prices = safeJsonParse(marketData.outcomePrices, [0.5, 0.5]);

  const upPrice = toNumber(prices?.[0], 0.5);
  const downPrice = toNumber(prices?.[1], 0.5);
  const marketClosed = Boolean(event.closed) || Boolean(marketData.closed);

  const umaStatus = String(marketData.umaResolutionStatus || "").toLowerCase();
  const isResolved = umaStatus === "resolved";

  let outcome = null;
  if (marketClosed && (isResolved || upPrice >= 0.99 || downPrice >= 0.99)) {
    if (upPrice >= 0.99) {
      outcome = "up";
    } else if (downPrice >= 0.99) {
      outcome = "down";
    }
  }

  return {
    timestamp: null,
    slug,
    title: String(event.title || ""),
    closed: marketClosed,
    acceptingOrders: Boolean(marketData.acceptingOrders),
    resolved: isResolved,
    outcome,
    volume: toNumber(event.volume, 0),
    upTokenId: tokenIds?.[0] ? String(tokenIds[0]) : null,
    downTokenId: tokenIds?.[1] ? String(tokenIds[1]) : null,
    upPrice,
    downPrice,
    takerFeeBps: toNumber(marketData.takerBaseFee, 1000),
    tickSize: marketData.orderPriceMinTickSize
      ? String(marketData.orderPriceMinTickSize)
      : undefined,
    negRisk: Boolean(
      marketData.negRisk ||
      marketData.enableNegRisk ||
      marketData.neg_risk ||
      false,
    ),
  };
};

export class PolymarketRestClient {
  constructor(runtimeConfig) {
    this.cfg = runtimeConfig;
    this.marketCacheBySlug = new Map();
    this.marketCacheByTimestamp = new Map();
    this.marketCacheTtlMs = 120_000;
    this.targetRegex = compileTargetRegex(this.cfg.targetSlugRegex);
  }

  buildMarketSlug(timestamp) {
    const key = Number(timestamp);
    if (!Number.isFinite(key) || key <= 0) {
      return "";
    }
    const template = String(
      this.cfg.marketSlugTemplate || "btc-updown-5m-{timestamp}",
    );
    const slug = template.includes("{timestamp}")
      ? template.replaceAll("{timestamp}", String(key))
      : `${template}${key}`;
    return slug.toLowerCase();
  }

  getUpcomingMarketTimestamps(count = 4) {
    const now = Math.floor(Date.now() / 1000);
    const currentWindow = Math.floor(now / 300) * 300;
    return Array.from({ length: count }, (_, i) => currentWindow + i * 300);
  }

  async prefetchMarkets(timestamps = []) {
    const tasks = timestamps.map((timestamp) =>
      this.getMarket(timestamp).catch(() => null),
    );
    const settled = await Promise.allSettled(tasks);
    return settled.filter((result) => result.status === "fulfilled").length;
  }

  extractMarketTimestamp(slug) {
    const parsed = String(slug || "").toLowerCase();
    const match = this.targetRegex.exec(parsed);
    if (!match) {
      return null;
    }

    const index = Math.max(1, toNumber(this.cfg.targetTsCaptureGroup, 1));
    const ts = toNumber(match[index], NaN);
    if (Number.isFinite(ts) && ts > 0) {
      return ts;
    }
    return null;
  }

  isTargetSlug(slug) {
    if (this.cfg.targetAllowAny) {
      return true;
    }
    return this.targetRegex.test(String(slug || "").toLowerCase());
  }

  async getWalletActivity(wallet, limit = 10) {
    const response = await fetchJson(`${this.cfg.dataApi}/activity`, {
      query: {
        user: wallet,
        limit,
        offset: 0,
      },
      timeoutMs: this.cfg.restTimeoutMs,
      retries: this.cfg.restRetries,
    });

    return Array.isArray(response) ? response : [];
  }

  async getMarket(timestamp, useCache = true) {
    const key = Number(timestamp);
    if (!Number.isFinite(key) || key <= 0) {
      return null;
    }

    const cached = this.marketCacheByTimestamp.get(key);
    if (
      useCache &&
      cached &&
      Date.now() - cached.fetchedAt <= this.marketCacheTtlMs
    ) {
      return cached.market;
    }

    const slug = this.buildMarketSlug(key);
    if (!slug) {
      return null;
    }
    return this.getMarketBySlug(slug, useCache, key);
  }

  async getMarketBySlug(slug, useCache = true, preferredTimestamp = null) {
    const normalizedSlug = String(slug || "").toLowerCase().trim();
    if (!normalizedSlug) {
      return null;
    }

    const cachedBySlug = this.marketCacheBySlug.get(normalizedSlug);
    if (
      useCache &&
      cachedBySlug &&
      Date.now() - cachedBySlug.fetchedAt <= this.marketCacheTtlMs
    ) {
      return cachedBySlug.market;
    }

    const events = await fetchJson(`${this.cfg.gammaApi}/events`, {
      query: { slug: normalizedSlug },
      timeoutMs: this.cfg.restTimeoutMs,
      retries: this.cfg.restRetries,
    });

    if (!Array.isArray(events) || events.length === 0) {
      return null;
    }

    const event = events[0] || {};
    const market = marketFromEvent(event, normalizedSlug);
    if (!market) {
      return null;
    }

    market.timestamp =
      toNumber(preferredTimestamp, 0) ||
      this.extractMarketTimestamp(market.slug) ||
      null;

    const cachedRecord = { market, fetchedAt: Date.now() };
    this.marketCacheBySlug.set(normalizedSlug, cachedRecord);
    if (Number.isFinite(market.timestamp) && market.timestamp > 0) {
      this.marketCacheByTimestamp.set(market.timestamp, cachedRecord);
    }

    return market;
  }

  async getOrderbook(tokenId) {
    if (!tokenId) {
      return null;
    }
    const response = await fetchJson(`${this.cfg.clobApi}/book`, {
      query: { token_id: tokenId },
      timeoutMs: this.cfg.restTimeoutMs,
      retries: this.cfg.restRetries,
    });
    if (!response || typeof response !== "object") {
      return null;
    }
    return response;
  }

  calculateDelayImpact({
    delayMs,
    orderSizeUsd,
    depthAtBestUsd,
    spread,
  }) {
    if (!Number.isFinite(delayMs) || delayMs <= 0) {
      return {
        impactPct: 0,
        breakdown: {
          delayMs: 0,
          baseImpact: 0,
          liquidityFactor: 1,
          volatilityFactor: 1,
          finalImpactPct: 0,
        },
      };
    }

    const delaySeconds = delayMs / 1000;
    const baseImpact = Math.sqrt(delaySeconds) * this.cfg.delayModelBaseCoef;

    let liquidityFactor = 1;
    if (depthAtBestUsd > 0 && orderSizeUsd > 0) {
      const ratio = orderSizeUsd / (depthAtBestUsd * 0.5);
      liquidityFactor = Math.min(2, Math.max(0.5, ratio));
    }

    let volatilityFactor = 1;
    if (spread > 0 && this.cfg.delayModelBaselineSpread > 0) {
      const spreadRatio = spread / this.cfg.delayModelBaselineSpread;
      volatilityFactor = Math.min(2, Math.max(0.5, spreadRatio));
    }

    const finalImpact = Math.min(
      this.cfg.delayModelMaxImpact,
      baseImpact * liquidityFactor * volatilityFactor,
    );

    return {
      impactPct: finalImpact,
      breakdown: {
        delayMs,
        delaySeconds,
        baseImpact,
        liquidityFactor,
        volatilityFactor,
        finalImpactPct: finalImpact,
        orderSizeUsd,
        depthAtBestUsd,
        spread,
      },
    };
  }

  estimateExecution({ book, side = "BUY", amountUsd, copyDelayMs = 0 }) {
    const bids = normalizeLevels(book?.bids, true);
    const asks = normalizeLevels(book?.asks, false);

    if (bids.length === 0 || asks.length === 0) {
      return {
        executionPrice: 0.5,
        spread: 0,
        slippagePct: 0,
        fillPct: 0,
        delayImpactPct: 0,
        delayBreakdown: null,
        bestBid: 0,
        bestAsk: 0,
        depthAtBestUsd: 0,
      };
    }

    const bestBid = bids[0].price;
    const bestAsk = asks[0].price;
    const spread = Math.max(0, bestAsk - bestBid);

    const walkLevels = String(side).toUpperCase() === "BUY" ? asks : bids;
    const bestLevel = walkLevels[0];
    const depthAtBestUsd = bestLevel.price * bestLevel.size;

    let remainingUsd = Math.max(0, toNumber(amountUsd, 0));
    let totalShares = 0;
    let totalCost = 0;

    for (const level of walkLevels) {
      if (remainingUsd <= 0) {
        break;
      }

      const levelValueUsd = level.price * level.size;
      if (levelValueUsd >= remainingUsd) {
        const shares = remainingUsd / level.price;
        totalShares += shares;
        totalCost += remainingUsd;
        remainingUsd = 0;
        break;
      }

      totalShares += level.size;
      totalCost += levelValueUsd;
      remainingUsd -= levelValueUsd;
    }

    const requestedUsd = Math.max(0, toNumber(amountUsd, 0));
    const filledUsd = requestedUsd - remainingUsd;
    const fillPct = requestedUsd > 0 ? (filledUsd / requestedUsd) * 100 : 0;

    let executionPrice = totalShares > 0 ? totalCost / totalShares : 0.5;
    const reference = String(side).toUpperCase() === "BUY" ? bestAsk : bestBid;

    let slippagePct = 0;
    if (reference > 0) {
      if (String(side).toUpperCase() === "BUY") {
        slippagePct = ((executionPrice - reference) / reference) * 100;
      } else {
        slippagePct = ((reference - executionPrice) / reference) * 100;
      }
    }

    const { impactPct, breakdown } = this.calculateDelayImpact({
      delayMs: copyDelayMs,
      orderSizeUsd: requestedUsd,
      depthAtBestUsd,
      spread,
    });

    if (impactPct > 0) {
      if (String(side).toUpperCase() === "BUY") {
        executionPrice *= 1 + impactPct / 100;
      } else {
        executionPrice *= 1 - impactPct / 100;
      }
      executionPrice = Math.max(0.01, Math.min(0.99, executionPrice));
    }

    return {
      executionPrice,
      spread,
      slippagePct: Math.max(0, slippagePct),
      fillPct,
      delayImpactPct: impactPct,
      delayBreakdown: breakdown,
      bestBid,
      bestAsk,
      depthAtBestUsd,
    };
  }
}
