/**
 * Auto-Redeemer — periodically claims resolved positions on Polymarket.
 *
 * When a market resolves (e.g., "BTC > $100K" → YES), outcome tokens become
 * redeemable for USDC. This module automatically calls the CTF contract's
 * `redeemPositions()` to convert winning tokens back to USDC.
 *
 * Architecture:
 *   1. Query Data API for positions with resolved = true
 *   2. For each resolved position with shares > 0, call CTF.redeemPositions()
 *   3. Log results and update position tracker
 *
 * Runs every REDEEM_INTERVAL_MS (default: 2 hours).
 */

import { Contract, Wallet, providers } from "ethers";
import { fetchJson } from "../lib/http.js";
import { logger } from "../lib/logger.js";

const { JsonRpcProvider } = providers;

// Polymarket CTF (Conditional Token Framework) contract on Polygon
const CTF_ADDRESS = "0x4D97DCd97eC945f40cF65F87097ACe5EA0476045";
const NEG_RISK_ADAPTER = "0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296";

// Minimal ABI — only the redeemPositions function we need
const CTF_ABI = [
    "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets) external",
    "function balanceOf(address owner, uint256 id) view returns (uint256)",
];

const NEG_RISK_ABI = [
    "function redeemPositions(bytes32 conditionId, uint256[] indexSets) external",
];

// Polymarket uses USDC as collateral on Polygon
const USDC_POLYGON = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174";
const ZERO_BYTES32 = "0x0000000000000000000000000000000000000000000000000000000000000000";

// Default Polygon RPC
const DEFAULT_RPC = "https://polygon-rpc.com";

export class AutoRedeemer {
    /**
     * @param {Object} opts
     * @param {string} opts.privateKey       - Bot wallet private key
     * @param {string} opts.dataApi          - Polymarket Data API base URL
     * @param {string} [opts.proxyWallet]    - Proxy wallet address (Polymarket Safe) for Data API queries
     * @param {string} [opts.rpcUrl]         - Polygon RPC URL
     * @param {number} [opts.intervalMs]     - Redeem check interval (default 5m)
     * @param {number} [opts.restTimeoutMs]
     * @param {number} [opts.restRetries]
     */
    constructor({
        privateKey,
        dataApi,
        proxyWallet = "",
        rpcUrl = DEFAULT_RPC,
        intervalMs = 5 * 60 * 1000, // 5 menit
        restTimeoutMs = 10_000,
        restRetries = 2,
    }) {
        this.dataApi = dataApi;
        this.intervalMs = intervalMs;
        this.restTimeoutMs = restTimeoutMs;
        this.restRetries = restRetries;
        this.lastRedeemMs = 0;
        this.totalRedeemed = 0;

        // Setup ethers provider + signer
        this.provider = new JsonRpcProvider(rpcUrl);
        this.signer = new Wallet(privateKey, this.provider);
        // Polymarket uses proxy wallets (Safe) — Data API tracks positions under proxy
        // Use proxyWallet for API queries, EOA for signing transactions
        this.walletAddress = (proxyWallet || this.signer.address).toLowerCase();

        // CTF contract instance
        this.ctfContract = new Contract(CTF_ADDRESS, CTF_ABI, this.signer);
        this.negRiskContract = new Contract(NEG_RISK_ADAPTER, NEG_RISK_ABI, this.signer);
    }

    /**
     * Check if it's time to run a redeem cycle.
     */
    async redeemIfDue() {
        if (Date.now() - this.lastRedeemMs < this.intervalMs) {
            return { redeemed: 0, skipped: true };
        }
        return this.redeemAll();
    }

    /**
     * Find and redeem all resolved positions.
     */
    async redeemAll() {
        this.lastRedeemMs = Date.now();

        try {
            // 1. Fetch resolved positions from Data API
            const resolvedPositions = await this.#getResolvedPositions();

            if (resolvedPositions.length === 0) {
                logger.debug("auto_redeem_no_resolved", { wallet: this.walletAddress.slice(0, 10) });
                return { redeemed: 0, positions: [] };
            }

            logger.info("auto_redeem_found", {
                count: resolvedPositions.length,
            });

            // 2. Redeem each position
            const results = [];
            for (const pos of resolvedPositions) {
                try {
                    const result = await this.#redeemPosition(pos);
                    results.push(result);
                    if (result.success) {
                        this.totalRedeemed++;
                    }
                } catch (err) {
                    logger.warn("auto_redeem_single_failed", {
                        conditionId: pos.conditionId?.slice(0, 12),
                        error: String(err?.message || err),
                    });
                    results.push({ success: false, conditionId: pos.conditionId, error: String(err?.message || err) });
                }
            }

            const successCount = results.filter((r) => r.success).length;
            logger.info("auto_redeem_complete", {
                attempted: resolvedPositions.length,
                redeemed: successCount,
                totalLifetime: this.totalRedeemed,
            });

            return { redeemed: successCount, positions: results };
        } catch (err) {
            logger.warn("auto_redeem_cycle_failed", {
                error: String(err?.message || err),
            });
            return { redeemed: 0, error: String(err?.message || err) };
        }
    }

    /**
     * Query Data API for resolved positions that still have shares.
     */
    async #getResolvedPositions() {
        try {
            // Try closed-positions endpoint first
            const data = await fetchJson(`${this.dataApi}/closed-positions`, {
                query: { user: this.walletAddress },
                timeoutMs: this.restTimeoutMs,
                retries: this.restRetries,
            });

            const positions = Array.isArray(data) ? data : [];

            // Filter to positions with redeemable shares
            return positions
                .filter((pos) => {
                    const shares = parseFloat(pos?.size || pos?.shares || pos?.amount || "0");
                    const resolved = pos?.resolved === true || pos?.resolved === "true";
                    const conditionId = pos?.conditionId || pos?.condition_id || "";
                    return resolved && shares > 0 && conditionId;
                })
                .map((pos) => ({
                    conditionId: String(pos.conditionId || pos.condition_id),
                    tokenId: String(pos.asset || pos.tokenId || pos.token_id || ""),
                    shares: parseFloat(pos.size || pos.shares || pos.amount || "0"),
                    slug: String(pos.slug || pos.title || ""),
                    negRisk: pos.neg_risk === true || pos.negRisk === true,
                    outcome: String(pos.outcome || ""),
                }));
        } catch (err) {
            // Fallback: query all positions and filter resolved ones
            logger.debug("closed_positions_fallback", { error: String(err?.message || err) });

            try {
                const data = await fetchJson(`${this.dataApi}/positions`, {
                    query: { user: this.walletAddress },
                    timeoutMs: this.restTimeoutMs,
                    retries: this.restRetries,
                });

                const positions = Array.isArray(data) ? data : [];
                return positions
                    .filter((pos) => {
                        const shares = parseFloat(pos?.size || pos?.shares || "0");
                        const resolved = pos?.resolved === true || pos?.resolved === "true";
                        const conditionId = pos?.conditionId || pos?.condition_id || "";
                        return resolved && shares > 0 && conditionId;
                    })
                    .map((pos) => ({
                        conditionId: String(pos.conditionId || pos.condition_id),
                        tokenId: String(pos.asset || pos.tokenId || ""),
                        shares: parseFloat(pos.size || pos.shares || "0"),
                        slug: String(pos.slug || ""),
                        negRisk: pos.neg_risk === true || pos.negRisk === true,
                        outcome: String(pos.outcome || ""),
                    }));
            } catch {
                return [];
            }
        }
    }

    /**
     * Redeem a single resolved position via CTF contract.
     */
    async #redeemPosition(pos) {
        const { conditionId, slug, negRisk } = pos;

        // indexSets: [1, 2] for binary markets (YES=1, NO=2)
        const indexSets = [1, 2];

        logger.info("auto_redeem_attempting", {
            slug: slug.slice(0, 40),
            conditionId: conditionId.slice(0, 12),
            negRisk,
        });

        let tx;
        if (negRisk) {
            // NegRisk markets use the NegRiskAdapter
            tx = await this.negRiskContract.redeemPositions(
                conditionId,
                indexSets,
            );
        } else {
            // Standard markets use CTF directly
            tx = await this.ctfContract.redeemPositions(
                USDC_POLYGON,
                ZERO_BYTES32,
                conditionId,
                indexSets,
            );
        }

        const receipt = await tx.wait();

        logger.info("auto_redeem_success", {
            slug: slug.slice(0, 40),
            conditionId: conditionId.slice(0, 12),
            txHash: receipt.hash,
            gasUsed: receipt.gasUsed?.toString(),
        });

        return {
            success: true,
            conditionId,
            slug,
            txHash: receipt.hash,
        };
    }
}
