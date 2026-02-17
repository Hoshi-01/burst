# prejuritsparta-nodejs

Low-latency Polymarket copytrade bot in pure Node.js.

## Features

- Copy BUY and SELL from target whale wallets
- Copy any market (`TARGET_ALLOW_ANY=true`) or filter by regex
- Hybrid detection: WebSocket trigger + REST confirmation
- Position tracker with sell clamping (cannot sell more than held)
- Partial-sell safe dedupe (per transaction hash)
- Auto-redeem worker mode (separate process, default for low latency)
- Position sizing modes: `fixed`, `equity_pct`, `proportional`
- Proxy/Safe support via `SIGNATURE_TYPE` + `FUNDER_ADDRESS`
- CLOB balance normalization for raw 6-decimal responses (for example `989468` -> `0.989468`)
- Live BUY balance guard with background balance cache refresh
- Non-blocking maintenance tasks (prefetch, position refresh, balance refresh)
- Daily loss limit based on realized PnL
- `--dry-run` mode for live startup checks without trading loop
- JSONL trade logging and graceful cancel-all on shutdown

See full details in `FEATURES.md`.

## Requirements

- Node.js `>=18.18.0`
- Polymarket account (EOA or Proxy/Safe)
- USDC balance on Polygon for live trading

## Quick Start

```bash
npm install
copy .env.example .env
```

Minimum `.env` setup:

```env
PAPER_TRADE=true
COPY_WALLETS=0xWHALE_ADDRESS
```

For live mode, also set:

```env
PRIVATE_KEY=0xYOUR_EOA_PRIVATE_KEY
SIGNATURE_TYPE=0
```

For Proxy/Safe accounts:

```env
SIGNATURE_TYPE=2
FUNDER_ADDRESS=0xYOUR_POLYMARKET_PROXY_WALLET
```

## Run

Paper:

```bash
node src/copybot.js --paper --wallets 0xWHALE_ADDRESS
```

Live:

```bash
node src/copybot.js --live --wallets 0xWHALE_ADDRESS
```

Live health check only (no trading loop):

```bash
node src/copybot.js --dry-run --wallets 0xWHALE_ADDRESS
```

Redeem worker (recommended as separate process for low latency):

```bash
npm run start:redeem
```

Single redeem cycle:

```bash
node src/redeem-worker.js --once
```

## Position Sizing

### 1. fixed

```bash
node src/copybot.js --paper --size-mode fixed --amount 1
```

Uses `BET_AMOUNT` per signal.

### 2. equity_pct

```bash
node src/copybot.js --paper --size-mode equity_pct --equity 100 --risk-pct 5
```

Formula:

```text
size = live_equity * (risk_pct / 100)
```

### 3. proportional

```bash
node src/copybot.js --paper --size-mode proportional --equity 100 --whale-equity 50000
```

Formula:

```text
size = (whale_trade_usdc / whale_equity_usd) * live_equity
```

### Final Size Rules (all modes)

After base formula, size is:

1. Capped by `MAX_POSITION_USD` (if > 0)
2. Capped by effective live equity (cached live balance when available)
3. Rounded down to 2 decimals (floor) to avoid overshooting balance
4. Skipped if below `MIN_BET`
5. In live BUY mode, skipped if balance is below required size

## Risk Controls

- `DAILY_LOSS_LIMIT_USD`: pause new trades when realized daily PnL is below limit
- `MIN_BALANCE_USD`: stop startup when balance is below threshold
- `MAX_POSITION_USD`: hard cap per trade
- `MAX_COPY_DELAY_MS`: skip stale signals
- `AUTO_REDEEM_IN_COPYBOT=false`: keep redeem out of copybot hot path
- `BALANCE_REFRESH_INTERVAL_MS`: cadence for balance cache refresh
- `POSITION_REFRESH_INTERVAL_MS`: background position refresh cadence
- `PREFETCH_INTERVAL_MS`: background market prefetch cadence

## Testing

```bash
npm test
```

Includes:

- syntax check
- smoke test for core helpers and sizing-related utilities

## Useful Scripts

- `npm start` -> `node src/copybot.js`
- `npm run start:paper`
- `npm run start:live`
- `npm run start:redeem`
- `npm run check`
- `npm test`

## Safety Notes

- Start in paper mode first.
- Do not share your `.env` or private key.
- Confirm `SIGNATURE_TYPE` and `FUNDER_ADDRESS` before live mode.
- Keep redeem as a separate worker for lowest copy latency.
- If balance cache is still warming up, BUY can be skipped with `skip_balance_unknown`.
- If you see frequent `skip_insufficient_balance`, reduce size (`RISK_PER_TRADE_PCT`, `MAX_POSITION_USD`) or top up collateral.
