#!/usr/bin/env node

const wallet = (process.argv[2] || '0xe00740bce98a594e26861838885ab310ec3b548c').toLowerCase();
const durationMs = Number(process.argv[3] || 60 * 60 * 1000);
const pollMs = Number(process.argv[4] || 2500);
const outPath = process.argv[5] || 'whale_intel_log.jsonl';

const fs = await import('node:fs');

const seen = new Set();
const positions = new Map(); // key: slug|outcome -> {shares, avgPrice}
let cash = 0; // shadow cashflow mirror
let realizedPnl = 0;
let tradeCount = 0;

const now = () => Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const keyOf = (t) => `${t.slug}|${t.outcome}`;

function append(entry) {
  fs.appendFileSync(outPath, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
}

function applyTrade(t) {
  const side = String(t.side || '').toUpperCase();
  const shares = Number(t.size || 0);
  const usdc = Number(t.usdcSize || 0);
  const price = Number(t.price || 0);
  if (!Number.isFinite(shares) || !Number.isFinite(usdc) || shares <= 0) return;

  const key = keyOf(t);
  const pos = positions.get(key) || { shares: 0, avgPrice: 0 };

  if (side === 'BUY') {
    const totalCost = pos.avgPrice * pos.shares + usdc;
    const newShares = pos.shares + shares;
    pos.shares = newShares;
    pos.avgPrice = newShares > 0 ? totalCost / newShares : 0;
    cash -= usdc;
    positions.set(key, pos);
  } else if (side === 'SELL') {
    const sellShares = Math.min(shares, pos.shares);
    const estProceeds = usdc * (sellShares / shares);
    const costBasis = pos.avgPrice * sellShares;
    const pnl = estProceeds - costBasis;
    realizedPnl += pnl;
    cash += estProceeds;
    pos.shares = Math.max(0, pos.shares - sellShares);
    if (pos.shares <= 0) {
      positions.delete(key);
    } else {
      positions.set(key, pos);
    }
  }

  tradeCount += 1;
  append({
    type: 'trade',
    wallet,
    side,
    slug: t.slug,
    outcome: t.outcome,
    price,
    shares,
    usdc,
    txHash: t.transactionHash,
    cash: Number(cash.toFixed(6)),
    realizedPnl: Number(realizedPnl.toFixed(6)),
    openPositions: positions.size,
  });
}

async function fetchActivity() {
  const url = `https://data-api.polymarket.com/activity?user=${wallet}&limit=200&offset=0`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`activity ${res.status}`);
  const arr = await res.json();
  return Array.isArray(arr) ? arr : [];
}

const started = now();
append({ type: 'session_start', wallet, durationMs, pollMs });

while (now() - started < durationMs) {
  try {
    const data = await fetchActivity();
    const trades = data
      .filter((t) => String(t.type).toUpperCase() === 'TRADE')
      .sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0));

    for (const t of trades) {
      const id = `${t.transactionHash || ''}:${t.slug || ''}:${t.outcome || ''}:${t.side || ''}:${t.size || ''}:${t.usdcSize || ''}`;
      if (seen.has(id)) continue;
      seen.add(id);
      applyTrade(t);
    }

    append({
      type: 'heartbeat',
      tradeCount,
      realizedPnl: Number(realizedPnl.toFixed(6)),
      cash: Number(cash.toFixed(6)),
      openPositions: positions.size,
      seen: seen.size,
    });
  } catch (e) {
    append({ type: 'error', error: String(e?.message || e) });
  }

  await sleep(pollMs);
}

const open = [...positions.entries()].map(([k, v]) => ({ key: k, shares: Number(v.shares.toFixed(6)), avgPrice: Number(v.avgPrice.toFixed(6)) }));
append({
  type: 'session_end',
  tradeCount,
  realizedPnl: Number(realizedPnl.toFixed(6)),
  cash: Number(cash.toFixed(6)),
  openPositions: open,
});

console.log('DONE', JSON.stringify({ tradeCount, realizedPnl: Number(realizedPnl.toFixed(6)), cash: Number(cash.toFixed(6)), openCount: open.length }));
