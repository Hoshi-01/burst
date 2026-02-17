import { toNumber, normalizeTradeTsSec, BoundedSet } from "../lib/utils.js";

export class HybridCopyMonitor {
  constructor({
    wallets,
    restClient,
    pollIntervalSeconds = 1,
    triggerCooldownMs = 300,
    isTargetSlug,
    extractMarketTs,
  }) {
    this.wallets = (wallets || []).map((wallet) => wallet.toLowerCase());
    this.restClient = restClient;
    this.pollIntervalSeconds = pollIntervalSeconds;
    this.triggerCooldownMs = triggerCooldownMs;
    this.isTargetSlugFn =
      typeof isTargetSlug === "function" ? isTargetSlug : () => true;
    this.extractMarketTsFn =
      typeof extractMarketTs === "function" ? extractMarketTs : () => null;

    this.lastSeenByWallet = new Map(
      this.wallets.map((wallet) => [wallet, Math.floor(Date.now() / 1000)]),
    );
    // BoundedSet caps at 5000 entries to prevent memory leak in long-running bots
    this.seenTrades = new BoundedSet(5000);

    this.polls = 0;
    this.triggeredPolls = 0;
    this.signalsEmitted = 0;
    this.pollLatencies = [];
    this.avgPollLatencyMs = 0;
    this.lastTriggerMs = 0;
  }

  async triggerImmediatePoll() {
    const now = Date.now();
    if (now - this.lastTriggerMs < this.triggerCooldownMs) {
      return [];
    }
    this.lastTriggerMs = now;
    this.triggeredPolls += 1;
    return this.poll(true);
  }

  async poll(_triggered = false) {
    this.polls += 1;
    const startedAt = Date.now();

    const walletSignals = await Promise.all(
      this.wallets.map((wallet) => this.#pollWallet(wallet)),
    );

    const signals = walletSignals.flat();
    this.signalsEmitted += signals.length;

    const latency = Date.now() - startedAt;
    this.pollLatencies.push(latency);
    if (this.pollLatencies.length > 100) {
      this.pollLatencies.shift();
    }

    this.avgPollLatencyMs =
      this.pollLatencies.reduce((sum, value) => sum + value, 0) /
      Math.max(1, this.pollLatencies.length);

    return signals;
  }

  async getLatestTargetTrades(wallet, limit = 3) {
    const activity = await this.restClient.getWalletActivity(wallet, 20);
    const signals = [];

    for (const trade of activity) {
      if (String(trade?.type || "").toUpperCase() !== "TRADE") {
        continue;
      }
      const slug = String(trade?.slug || "");
      if (!this.isTargetSlugFn(slug)) {
        continue;
      }
      const signal = this.#tradeToSignal(trade, wallet);
      if (!signal) {
        continue;
      }
      signals.push(signal);
      if (signals.length >= limit) {
        break;
      }
    }

    return signals;
  }

  async getLatestBtc5mTrades(wallet, limit = 3) {
    return this.getLatestTargetTrades(wallet, limit);
  }

  get stats() {
    return {
      wallets: this.wallets.length,
      polls: this.polls,
      triggeredPolls: this.triggeredPolls,
      signalsEmitted: this.signalsEmitted,
      avgPollLatencyMs: Number(this.avgPollLatencyMs.toFixed(1)),
      seenTrades: this.seenTrades.size,
    };
  }

  async #pollWallet(wallet) {
    const activity = await this.restClient.getWalletActivity(wallet, 12);
    if (!Array.isArray(activity) || activity.length === 0) {
      return [];
    }

    const lastSeen = this.lastSeenByWallet.get(wallet) || 0;
    let newestTs = lastSeen;
    const signals = [];

    for (const trade of activity) {
      const tradeType = String(trade?.type || "").toUpperCase();
      if (tradeType !== "TRADE") {
        continue;
      }

      const slug = String(trade?.slug || "");
      if (!this.isTargetSlugFn(slug)) {
        continue;
      }

      const tradeTs = normalizeTradeTsSec(trade?.timestamp);
      if (tradeTs <= lastSeen) {
        continue;
      }

      const txHash = String(trade?.transactionHash || "");
      const dedupeKey = `${wallet}:${tradeTs}:${txHash}`;
      if (this.seenTrades.has(dedupeKey)) {
        continue;
      }
      this.seenTrades.add(dedupeKey);

      const signal = this.#tradeToSignal(trade, wallet);
      if (!signal) {
        continue;
      }

      signals.push(signal);
      newestTs = Math.max(newestTs, tradeTs);
    }

    this.lastSeenByWallet.set(wallet, newestTs);
    signals.sort((a, b) => a.tradeTs - b.tradeTs);
    return signals;
  }

  #tradeToSignal(trade, fallbackWallet) {
    const slug = String(trade?.slug || "");
    if (!slug || !this.isTargetSlugFn(slug)) {
      return null;
    }
    const marketTs = this.extractMarketTsFn(slug);

    const wallet = String(trade?.proxyWallet || fallbackWallet || "").toLowerCase();
    const tradeTs = normalizeTradeTsSec(trade?.timestamp);

    return {
      wallet,
      direction: String(trade?.outcome || ""),
      marketTs,
      tradeTs,
      side: String(trade?.side || "BUY").toUpperCase(),
      price: toNumber(trade?.price, 0.5),
      size: toNumber(trade?.size, 0),
      usdcAmount: toNumber(trade?.usdcSize, 0),
      txHash: String(trade?.transactionHash || ""),
      traderName: String(
        trade?.pseudonym || trade?.name || wallet.slice(0, 12) || "unknown",
      ),
      slug,
    };
  }
}
