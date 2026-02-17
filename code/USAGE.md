# USAGE

Panduan singkat menjalankan copytrade bot Polymarket.

## 1. Install

```bash
cd "C:\Users\Bizriel\Documents\AI Codex\prejuritsparta-nodejs"
npm install
copy .env.example .env
```

## 2. Isi `.env`

Minimal untuk paper test:

```env
PAPER_TRADE=true
COPY_WALLETS=0xTARGET_WHALE
```

Live mode (EOA wallet):

```env
PAPER_TRADE=false
PRIVATE_KEY=0xYOUR_PRIVATE_KEY
SIGNATURE_TYPE=0
```

Live mode (Polymarket Proxy/Safe):

```env
PAPER_TRADE=false
PRIVATE_KEY=0xYOUR_PRIVATE_KEY
SIGNATURE_TYPE=2
FUNDER_ADDRESS=0xYOUR_POLYMARKET_WALLET
```

Catatan:
- `SIGNATURE_TYPE=1` atau `2` wajib isi `FUNDER_ADDRESS`.
- `COPY_WALLETS` bisa lebih dari satu, pisahkan dengan koma.

## 3. Jalankan Bot

Paper mode:

```bash
node src/copybot.js --paper --wallets 0xTARGET_WHALE
```

Live mode:

```bash
node src/copybot.js --live --wallets 0xTARGET_WHALE
```

Live startup check saja (tanpa loop trading):

```bash
node src/copybot.js --dry-run --wallets 0xTARGET_WHALE
```

Redeem worker terpisah (disarankan untuk low-latency):

```bash
npm run start:redeem
```

Sekali jalan redeem lalu exit:

```bash
node src/redeem-worker.js --once
```

## 4. Position Sizing

Mode `fixed`:

```bash
node src/copybot.js --paper --size-mode fixed --amount 1
```

Mode `equity_pct`:

```bash
node src/copybot.js --paper --size-mode equity_pct --equity 100 --risk-pct 2
```

Rumus:

```text
size = live_equity * (risk_pct / 100)
```

Mode `proportional`:

```bash
node src/copybot.js --paper --size-mode proportional --equity 100 --whale-equity 50000
```

Rumus:

```text
size = (whale_trade_usdc / whale_equity_usd) * live_equity
```

Contoh:
- Whale trade `587.37` USDC
- Whale equity `50000`
- Equity kamu `100`
- Hasil awal `1.17474` USDC, lalu dibulatkan turun jadi `1.17`

Aturan akhir size (semua mode):
1. Dibatasi `MAX_POSITION_USD` jika > 0.
2. Dibatasi effective equity live (cache balance saat live).
3. Dibulatkan turun 2 desimal.
4. Jika < `MIN_BET`, trade di-skip.
5. Pada live BUY, jika balance kurang dari kebutuhan, trade di-skip.

## 5. Filter Market

Copy semua market:

```env
TARGET_ALLOW_ANY=true
```

Batasi ke regex tertentu:

```env
TARGET_ALLOW_ANY=false
TARGET_SLUG_REGEX=^btc-updown-5m-(\\d+)$
```

## 6. Risk Controls

Contoh konfigurasi:

```env
DAILY_LOSS_LIMIT_USD=20
MIN_BALANCE_USD=50
MAX_POSITION_USD=25
MAX_COPY_DELAY_MS=20000
ENABLE_GTC_FALLBACK=true
ENABLE_AUTO_REDEEM=true
AUTO_REDEEM_IN_COPYBOT=false
BALANCE_REFRESH_INTERVAL_MS=1200
BALANCE_STALE_WARN_MS=5000
POSITION_REFRESH_INTERVAL_MS=30000
PREFETCH_INTERVAL_MS=60000
```

Penjelasan:
- `DAILY_LOSS_LIMIT_USD`: jika realized PnL harian melewati limit minus, bot pause trade baru.
- `MIN_BALANCE_USD`: stop startup kalau balance di bawah nilai ini.
- `MAX_POSITION_USD`: batas maksimal per trade.
- `MAX_COPY_DELAY_MS`: skip signal terlambat.
- `ENABLE_GTC_FALLBACK`: pakai GTC fallback kalau FOK gagal.
- `AUTO_REDEEM_IN_COPYBOT=false`: redeem dijalankan di worker terpisah agar tidak ganggu copy loop.
- `BALANCE_REFRESH_INTERVAL_MS`: refresh saldo background untuk sizing/balance guard tanpa blocking.
- `BALANCE_STALE_WARN_MS`: batas warning jika umur cache saldo terlalu lama.
- `PREFETCH_INTERVAL_MS`: interval prefetch market di background.

## 7. CLI Cheat Sheet

| Opsi | Fungsi |
|---|---|
| `--paper` | Force paper mode |
| `--live` | Force live mode |
| `--dry-run` | Live checks only, tanpa trading loop |
| `--wallets <csv>` | Daftar wallet target |
| `--size-mode <mode>` | `fixed`, `equity_pct`, `proportional` |
| `--amount <usd>` | Nominal USD untuk mode fixed |
| `--equity <usd>` | Equity akun untuk sizing |
| `--whale-equity <usd>` | Equity whale untuk proportional |
| `--risk-pct <pct>` | Risk persen untuk equity_pct |
| `--max-position <usd>` | Hard cap per trade |
| `--daily-loss <usd>` | Daily loss limit |
| `--min-balance <usd>` | Minimum balance startup |
| `--poll <sec>` | Interval polling |
| `--max-delay-ms <ms>` | Batas delay signal |
| `--target-regex <regex>` | Regex market slug |
| `--websocket` | Force enable websocket |
| `--no-websocket` | Disable websocket |
| `--gtc-fallback` | Enable GTC fallback |

## 8. Docker (Opsional)

```bash
docker compose up -d
docker compose logs -f copybot
docker compose down
```

## 9. Monitoring dan Log

- Semua trade dicatat ke `trade_log.jsonl` jika `ENABLE_TRADE_LOG=true`.
- Ubah path log lewat `TRADE_LOG_PATH`.
- Cek log `skip_balance_unknown` saat startup live (cache saldo belum siap).
- Cek log `background_*_error` untuk task maintenance background.
- Jalankan tes lokal:

```bash
npm test
```

## 10. Checklist Sebelum Live

1. Jalankan `--paper` dulu.
2. Verifikasi `SIGNATURE_TYPE` dan `FUNDER_ADDRESS`.
3. Pastikan balance USDC cukup.
4. Mulai dengan size kecil (`MIN_BET`, `RISK_PER_TRADE_PCT`, `MAX_POSITION_USD`).
5. Pantau log `skip_insufficient_balance` dan `copy_trade_failed`.
6. Jalankan redeem di proses terpisah: `npm run start:redeem`.

## 11. Deploy Railway (2 Service)

1. Service `copybot`: start command `npm run start:live`
2. Service `redeem-worker`: start command `npm run start:redeem`
