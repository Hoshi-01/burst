import WebSocket from "ws";
import { logger } from "../lib/logger.js";
import { toNumber, normalizeLevels } from "../lib/utils.js";

const upsertLevel = (levels, price, size, desc = false) => {
  const index = levels.findIndex((level) => Math.abs(level.price - price) < 1e-9);
  if (index >= 0) {
    if (size <= 0) {
      levels.splice(index, 1);
    } else {
      levels[index].size = size;
    }
  } else if (size > 0) {
    levels.push({ price, size });
  }

  levels.sort((a, b) =>
    desc ? b.price - a.price : a.price - b.price,
  );
};

const nowMs = () => Date.now();

export class MarketWsCache {
  constructor({ wsUrl, orderbookMaxAgeMs = 2500, pingIntervalMs = 20_000, staleThresholdMs = 45_000 } = {}) {
    this.wsUrl = wsUrl;
    this.orderbookMaxAgeMs = orderbookMaxAgeMs;
    this.pingIntervalMs = pingIntervalMs;
    this.staleThresholdMs = staleThresholdMs;
    this.ws = null;
    this.running = false;
    this.connected = false;

    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.staleCheckTimer = null;
    this.lastMessageMs = 0;
    this.messagesReceived = 0;

    // Subscribe by token IDs (assets_ids), matching the Polymarket WS API
    this.subscribedAssets = new Set();
    // Also track market slugs for slug-based subscribe (market channel)
    this.subscribedMarkets = new Set();
    this.orderbooks = new Map();
    this.tradeCallbacks = new Set();
  }

  start() {
    if (this.running) {
      return;
    }
    this.running = true;
    this.#connect();
  }

  stop() {
    this.running = false;
    this.connected = false;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.staleCheckTimer) {
      clearInterval(this.staleCheckTimer);
      this.staleCheckTimer = null;
    }

    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.close();
      this.ws = null;
    }
  }

  onTrade(callback) {
    if (typeof callback !== "function") {
      return () => { };
    }
    this.tradeCallbacks.add(callback);
    return () => {
      this.tradeCallbacks.delete(callback);
    };
  }

  /**
   * Subscribe to a market by slug (market channel).
   * Used for detecting trade events on specific markets.
   */
  subscribeMarket(marketSlug) {
    if (!marketSlug) {
      return;
    }
    this.subscribedMarkets.add(marketSlug);
    this.#sendMarketSubscribe(marketSlug);
  }

  /**
   * Subscribe to orderbook data by token IDs (assets channel).
   * This is the correct Polymarket WS API format for orderbook data.
   */
  subscribeAssets(tokenIds = []) {
    const newIds = tokenIds.filter((id) => id && !this.subscribedAssets.has(id));
    if (newIds.length === 0) {
      return;
    }
    for (const id of newIds) {
      this.subscribedAssets.add(id);
    }
    this.#sendAssetsSubscribe(newIds);
  }

  subscribeWindows(
    timestamps = [],
    slugTemplate = "btc-updown-5m-{timestamp}",
  ) {
    for (const timestamp of timestamps) {
      const slug = String(slugTemplate || "btc-updown-5m-{timestamp}");
      const marketSlug = slug.includes("{timestamp}")
        ? slug.replaceAll("{timestamp}", String(timestamp))
        : `${slug}${timestamp}`;
      this.subscribeMarket(marketSlug.toLowerCase());
    }
  }

  /**
   * Subscribe to orderbook updates for specific token IDs of a market.
   * Call this when you have the actual token IDs (upTokenId, downTokenId).
   */
  subscribeMarketTokens(market) {
    if (!market) {
      return;
    }
    const tokenIds = [];
    if (market.upTokenId) {
      tokenIds.push(market.upTokenId);
    }
    if (market.downTokenId) {
      tokenIds.push(market.downTokenId);
    }
    if (tokenIds.length > 0) {
      this.subscribeAssets(tokenIds);
    }
  }

  getOrderbook(tokenId, maxAgeMs = this.orderbookMaxAgeMs) {
    const state = this.orderbooks.get(tokenId);
    if (!state) {
      return null;
    }
    if (nowMs() - state.updatedAt > maxAgeMs) {
      return null;
    }
    return {
      bids: state.bids.map((level) => ({ ...level })),
      asks: state.asks.map((level) => ({ ...level })),
      source: "websocket",
      ageMs: nowMs() - state.updatedAt,
    };
  }

  get stats() {
    return {
      connected: this.connected,
      reconnectAttempts: this.reconnectAttempts,
      messagesReceived: this.messagesReceived,
      subscribedMarkets: this.subscribedMarkets.size,
      subscribedAssets: this.subscribedAssets.size,
      cachedOrderbooks: this.orderbooks.size,
      lastMessageAgeMs: this.lastMessageMs ? nowMs() - this.lastMessageMs : null,
    };
  }

  #connect() {
    if (!this.running) {
      return;
    }

    this.ws = new WebSocket(this.wsUrl, {
      handshakeTimeout: 5000,
      perMessageDeflate: false,
    });

    this.ws.on("open", () => {
      this.connected = true;
      this.reconnectAttempts = 0;
      logger.info("ws_market_connected", { url: this.wsUrl });

      // Re-subscribe all markets (market channel)
      for (const market of this.subscribedMarkets) {
        this.#sendMarketSubscribe(market);
      }
      // Re-subscribe all assets (assets channel for orderbook data)
      if (this.subscribedAssets.size > 0) {
        this.#sendAssetsSubscribe([...this.subscribedAssets]);
      }

      // Start ping/pong keepalive
      this.#startPingPong();
      // Start stale connection detection
      this.#startStaleCheck();
    });

    this.ws.on("message", (raw) => {
      this.lastMessageMs = nowMs();
      this.messagesReceived += 1;
      this.#handleMessage(raw);
    });

    this.ws.on("pong", () => {
      logger.debug("ws_pong_received");
    });

    this.ws.on("close", (code, reasonBuffer) => {
      this.connected = false;
      const reason = reasonBuffer ? reasonBuffer.toString() : "";
      logger.warn("ws_market_closed", { code, reason });
      this.#stopTimers();
      if (this.running) {
        this.#scheduleReconnect();
      }
    });

    this.ws.on("error", (error) => {
      logger.warn("ws_market_error", { error: String(error?.message || error) });
    });
  }

  #startPingPong() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
    }
    this.pingTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.ping();
        logger.debug("ws_ping_sent");
      }
    }, this.pingIntervalMs);
  }

  #startStaleCheck() {
    if (this.staleCheckTimer) {
      clearInterval(this.staleCheckTimer);
    }
    this.staleCheckTimer = setInterval(() => {
      if (!this.connected || !this.lastMessageMs) {
        return;
      }
      const ageMs = nowMs() - this.lastMessageMs;
      if (ageMs > this.staleThresholdMs) {
        logger.warn("ws_stale_connection_detected", {
          lastMessageAgeMs: ageMs,
          threshold: this.staleThresholdMs,
        });
        // Force reconnect
        if (this.ws) {
          this.ws.terminate();
        }
      }
    }, this.staleThresholdMs);
  }

  #stopTimers() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.staleCheckTimer) {
      clearInterval(this.staleCheckTimer);
      this.staleCheckTimer = null;
    }
  }

  #scheduleReconnect() {
    if (!this.running) {
      return;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }

    this.reconnectAttempts += 1;
    const waitMs = Math.min(30_000, 500 * 2 ** Math.min(this.reconnectAttempts, 6));
    this.reconnectTimer = setTimeout(() => {
      this.#connect();
    }, waitMs);
  }

  /**
   * Subscribe to a market channel by slug (for trade events).
   */
  #sendMarketSubscribe(marketSlug) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const payload = {
      type: "subscribe",
      channel: "market",
      market: marketSlug,
    };
    this.ws.send(JSON.stringify(payload));
  }

  /**
   * Subscribe to orderbook data by token IDs (assets_ids).
   * This is the correct format per the Polymarket WebSocket API.
   */
  #sendAssetsSubscribe(assetIds) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    if (!assetIds || assetIds.length === 0) {
      return;
    }
    const payload = {
      assets_ids: assetIds,
      type: "MARKET",
    };
    this.ws.send(JSON.stringify(payload));
    logger.debug("ws_assets_subscribed", { count: assetIds.length });
  }

  #handleMessage(rawMessage) {
    let message;
    try {
      const text = Buffer.isBuffer(rawMessage)
        ? rawMessage.toString("utf8")
        : String(rawMessage);
      message = JSON.parse(text);
    } catch {
      return;
    }

    const type = String(message?.type || message?.event_type || "");

    if (type === "book") {
      this.#handleBookSnapshot(message);
      return;
    }

    if (type === "price_change") {
      this.#handleBookDelta(message);
      return;
    }

    if (type === "last_trade_price") {
      this.#handleTradeEvent(message);
    }
  }

  #handleBookSnapshot(message) {
    const tokenId = String(message?.asset_id || message?.assetId || "");
    if (!tokenId) {
      return;
    }

    const bids = normalizeLevels(message?.bids, true);
    const asks = normalizeLevels(message?.asks, false);

    this.orderbooks.set(tokenId, {
      bids,
      asks,
      updatedAt: nowMs(),
    });
  }

  #handleBookDelta(message) {
    const tokenId = String(message?.asset_id || message?.assetId || "");
    if (!tokenId) {
      return;
    }

    if (!this.orderbooks.has(tokenId)) {
      this.orderbooks.set(tokenId, { bids: [], asks: [], updatedAt: nowMs() });
    }

    const state = this.orderbooks.get(tokenId);
    const changes = Array.isArray(message?.changes) ? message.changes : [];

    for (const change of changes) {
      const side = String(change?.side || "").toUpperCase();
      const price = toNumber(change?.price, 0);
      const size = toNumber(change?.size, 0);
      if (price <= 0) {
        continue;
      }
      if (side === "BUY") {
        upsertLevel(state.bids, price, size, true);
      } else if (side === "SELL") {
        upsertLevel(state.asks, price, size, false);
      }
    }

    state.updatedAt = nowMs();
  }

  #handleTradeEvent(message) {
    const market = String(message?.market || message?.market_id || "");
    if (!market) {
      return;
    }

    const timestampRaw = toNumber(message?.timestamp, Date.now() / 1000);
    const timestampSec =
      timestampRaw > 1e12 ? Math.floor(timestampRaw / 1000) : timestampRaw;

    const event = {
      market,
      tokenId: String(message?.asset_id || ""),
      side: String(message?.side || "").toUpperCase() || "BUY",
      price: toNumber(message?.price, 0),
      size: toNumber(message?.size, 0),
      timestampSec,
    };

    for (const callback of this.tradeCallbacks) {
      try {
        callback(event);
      } catch (error) {
        logger.warn("ws_trade_callback_error", {
          error: String(error?.message || error),
        });
      }
    }
  }
}
