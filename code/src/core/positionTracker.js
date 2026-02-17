/**
 * Position Tracker — tracks open positions for the bot's wallet.
 *
 * Queries Polymarket Data API for current holdings and keeps an in-memory
 * cache. Automatically refreshes on trade events and periodically.
 *
 * Key methods:
 *   - refresh()             — fetch latest positions from API
 *   - getHoldings(tokenId)  — shares held for a specific token
 *   - getTotalExposure()    — total USD value of all open positions
 *   - recordTrade(...)      — optimistic update after placing a trade
 */

import { fetchJson } from "../lib/http.js";
import { logger } from "../lib/logger.js";

export class PositionTracker {
    /**
     * @param {Object} opts
     * @param {string} opts.walletAddress - Bot's own wallet address
     * @param {string} opts.dataApi       - Data API base URL
     * @param {number} [opts.refreshIntervalMs=30000] - Auto-refresh interval
     * @param {number} [opts.restTimeoutMs=5000]
     * @param {number} [opts.restRetries=2]
     */
    constructor({
        walletAddress,
        dataApi,
        refreshIntervalMs = 30_000,
        restTimeoutMs = 5_000,
        restRetries = 2,
    }) {
        this.walletAddress = walletAddress?.toLowerCase() || "";
        this.dataApi = dataApi;
        this.refreshIntervalMs = refreshIntervalMs;
        this.restTimeoutMs = restTimeoutMs;
        this.restRetries = restRetries;

        // tokenId -> { shares, avgPrice, marketSlug, conditionId, side }
        this.positions = new Map();
        this.lastRefreshMs = 0;
        this.totalExposureUsd = 0;
        this.initialized = false;
    }

    /**
     * Fetch current positions from Data API.
     * Endpoint: GET /positions?user=<address>
     */
    async refresh() {
        if (!this.walletAddress) {
            return;
        }

        try {
            const data = await fetchJson(`${this.dataApi}/positions`, {
                query: { user: this.walletAddress },
                timeoutMs: this.restTimeoutMs,
                retries: this.restRetries,
            });

            const rawPositions = Array.isArray(data) ? data : [];

            this.positions.clear();
            let totalExposure = 0;

            for (const pos of rawPositions) {
                // Data API returns: { asset, size, avgPrice, currentPrice, ... }
                // asset = tokenId (the conditional token)
                const tokenId = String(pos?.asset || pos?.tokenId || pos?.token_id || "");
                const shares = parseFloat(pos?.size || pos?.shares || pos?.amount || "0");
                const avgPrice = parseFloat(pos?.avgPrice || pos?.avg_price || pos?.entry_price || "0");
                const currentPrice = parseFloat(pos?.currentPrice || pos?.current_price || pos?.price || avgPrice);
                const marketSlug = String(pos?.slug || pos?.market_slug || pos?.title || "");
                const conditionId = String(pos?.conditionId || pos?.condition_id || "");
                const side = String(pos?.side || "").toUpperCase(); // YES or NO

                if (!tokenId || shares <= 0.0001) {
                    continue; // Skip empty/dust positions
                }

                this.positions.set(tokenId, {
                    tokenId,
                    shares,
                    avgPrice,
                    currentPrice,
                    marketSlug,
                    conditionId,
                    side,
                    valueUsd: shares * currentPrice,
                    pnlUsd: shares * (currentPrice - avgPrice),
                });

                totalExposure += shares * currentPrice;
            }

            this.totalExposureUsd = totalExposure;
            this.lastRefreshMs = Date.now();
            this.initialized = true;

            logger.debug("positions_refreshed", {
                count: this.positions.size,
                totalExposureUsd: Number(totalExposure.toFixed(2)),
            });
        } catch (error) {
            logger.warn("position_refresh_failed", {
                error: String(error?.message || error),
            });
        }
    }

    /**
     * Check if it's time to auto-refresh.
     */
    async refreshIfStale() {
        if (Date.now() - this.lastRefreshMs >= this.refreshIntervalMs) {
            await this.refresh();
        }
    }

    /**
     * Get shares held for a specific token.
     * @param {string} tokenId
     * @returns {number} shares held (0 if none)
     */
    getHoldings(tokenId) {
        const pos = this.positions.get(tokenId);
        return pos ? pos.shares : 0;
    }

    /**
     * Get full position data for a token.
     * @param {string} tokenId
     * @returns {Object|null}
     */
    getPosition(tokenId) {
        return this.positions.get(tokenId) || null;
    }

    /**
     * Get total USD exposure across all positions.
     * @returns {number}
     */
    getTotalExposure() {
        return this.totalExposureUsd;
    }

    /**
     * Get all positions as array.
     * @returns {Array}
     */
    getAllPositions() {
        return Array.from(this.positions.values());
    }

    /**
     * Optimistic update after a trade — adjusts local cache immediately
     * without waiting for API refresh.
     *
     * @param {string} tokenId
     * @param {"BUY"|"SELL"} side
     * @param {number} shares
     * @param {number} price
     */
    recordTrade(tokenId, side, shares, price) {
        if (!tokenId || !shares || shares <= 0) return;

        const existing = this.positions.get(tokenId);

        if (side === "BUY") {
            if (existing) {
                // Update average price
                const totalCost = existing.shares * existing.avgPrice + shares * price;
                const totalShares = existing.shares + shares;
                existing.shares = totalShares;
                existing.avgPrice = totalCost / totalShares;
                existing.currentPrice = price;
                existing.valueUsd = totalShares * price;
                existing.pnlUsd = totalShares * (price - existing.avgPrice);
            } else {
                this.positions.set(tokenId, {
                    tokenId,
                    shares,
                    avgPrice: price,
                    currentPrice: price,
                    marketSlug: "",
                    conditionId: "",
                    side: "YES",
                    valueUsd: shares * price,
                    pnlUsd: 0,
                });
            }
        } else if (side === "SELL") {
            if (existing) {
                existing.shares = Math.max(0, existing.shares - shares);
                existing.currentPrice = price;
                existing.valueUsd = existing.shares * price;
                existing.pnlUsd = existing.shares * (price - existing.avgPrice);
                if (existing.shares <= 0.0001) {
                    this.positions.delete(tokenId);
                }
            }
        }

        // Recalculate total exposure
        this.totalExposureUsd = 0;
        for (const pos of this.positions.values()) {
            this.totalExposureUsd += pos.valueUsd;
        }

        logger.debug("position_updated", {
            tokenId: tokenId.slice(0, 12),
            side,
            shares,
            price,
            remaining: this.getHoldings(tokenId),
        });
    }

    /**
     * For SELL orders: calculate the max shares we can sell.
     * Returns MIN(requested shares, actual holdings).
     *
     * @param {string} tokenId
     * @param {number} requestedShares
     * @returns {number} actual shares to sell (0 if no holdings)
     */
    clampSellSize(tokenId, requestedShares) {
        const held = this.getHoldings(tokenId);
        if (held <= 0) {
            logger.warn("sell_no_holdings", {
                tokenId: tokenId.slice(0, 12),
                requestedShares,
            });
            return 0;
        }
        const clamped = Math.min(requestedShares, held);
        if (clamped < requestedShares) {
            logger.info("sell_clamped_to_holdings", {
                tokenId: tokenId.slice(0, 12),
                requested: requestedShares,
                actual: clamped,
                held,
            });
        }
        return clamped;
    }
}
