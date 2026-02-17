# Whale Intel Report — 2026-02-17

Target wallet: `0xe00740bce98a594e26861838885ab310ec3b548c`

## Dataset
- Session mirror trades captured: **1165 trades**
- Side split: **BUY 745** / **SELL 420**
- Open positions at snapshot: **23**

## PnL Snapshot (Mirror Model)
- Realized PnL: **+399.17 USDC**
- Unrealized PnL (MTM, via outcomePrices): **-211.44 USDC**
- **Net PnL: +187.73 USDC**

> Note: cashflow appears highly negative during run because capital is parked in open inventory; net PnL is the meaningful performance metric.

## Key Behavioral Findings
1. Strategy is **not pure flat scalping**.
2. Whale uses **inventory-managed burst execution**:
   - split orders into many small legs,
   - rapid buy/sell loops,
   - partial closes + frequent re-entries,
   - carries inventory across 15m windows.
3. Main activity cluster: `*-updown-15m-*` markets (BTC/ETH/SOL/XRP).

## Operational Implication
- Pure wallet-copy via activity feed suffers indexing delay.
- For practical execution, combine:
  - wallet intelligence (for direction/context), and
  - faster market/flow signals for timing.

## Artifacts
- Script: `scripts/whale-intel-paper.js`
- Raw log reference: generated in Sparta-Final session as `whale_intel_log_2.jsonl`
