# FEATURES

Dokumen ini merangkum fitur yang benar-benar aktif di kode saat ini.

## 1. Core Copy Engine

- Copy BUY dan SELL dari wallet target.
- Bisa copy semua market (`TARGET_ALLOW_ANY=true`) atau dibatasi regex (`TARGET_SLUG_REGEX`).
- Dedupe signal berbasis wallet + market + tx hash/trade id.
- Dedupe map memakai TTL (`COPIED_MARKET_TTL_MS`) agar memori tetap stabil.

## 2. Detection Pipeline (Hybrid)

- WebSocket market stream untuk trigger cepat.
- REST polling (`/activity`) untuk konfirmasi trade whale.
- Trigger WS + konfirmasi REST berjalan bersamaan; sinyal WS masuk queue.
- WebSocket auto reconnect, keepalive, dan refresh subscription berkala.
- Fallback orderbook ke REST jika cache WS tidak fresh.

## 3. Sizing Modes

Didukung 3 mode:
- `fixed`: pakai `BET_AMOUNT`.
- `equity_pct`: `live_equity * (RISK_PER_TRADE_PCT / 100)`.
- `proportional`: `(whale_trade_usdc / WHALE_EQUITY_USD) * live_equity`.

Aturan sizing final:
- Cap by `MAX_POSITION_USD` jika > 0.
- Cap by equity live saat itu.
- Floor ke 2 desimal.
- Skip jika di bawah `MIN_BET`.

Perilaku penting:
- Jika `proportional` tapi `WHALE_EQUITY_USD <= 0`, mode fallback ke `equity_pct`.

## 4. Execution Safety

- Primary order type: FOK market order.
- Optional fallback: GTC (`ENABLE_GTC_FALLBACK=true`) saat FOK gagal.
- Filter harga fill: `MIN_FILL_PRICE` sampai `MAX_FILL_PRICE`.
- Live BUY balance guard:
  - Cek balance collateral dari cache background sebelum order.
  - Jika kurang, trade di-skip (`skip_insufficient_balance`).
- Balance refresh berjalan di background cache (`BALANCE_REFRESH_INTERVAL_MS`)
  jadi guard/sizing tidak perlu blocking call per signal.
- Saat cache saldo belum siap, BUY di-skip aman (`skip_balance_unknown`).
- Balance CLOB dinormalisasi aman untuk format raw 6 desimal:
  - `989468` dibaca sebagai `0.989468`.

## 5. Position Safety

- Position tracker (live mode) refresh periodik dari Data API.
- Refresh posisi dijalankan background non-blocking (`POSITION_REFRESH_INTERVAL_MS`).
- SELL di-clamp ke holdings aktual agar tidak oversell.
- Jika tidak ada posisi untuk token SELL, order ditolak.
- Realized PnL SELL dihitung dari average entry position saat tersedia.

## 6. Risk Controls

- `DAILY_LOSS_LIMIT_USD`: pause trade baru saat realized PnL harian melampaui limit minus.
- `MIN_BALANCE_USD`: stop saat startup jika balance di bawah minimum.
- `MAX_POSITION_USD`: hard cap nominal per trade.
- `MAX_COPY_DELAY_MS`: skip signal yang sudah terlalu terlambat.

## 7. Account Modes (Polymarket Auth)

- Signature type didukung:
  - `0`: EOA
  - `1`: Proxy
  - `2`: Safe
- Untuk type `1`/`2`, `FUNDER_ADDRESS` dipakai sebagai proxy wallet aktif.
- Bot memakai `PRIVATE_KEY` untuk derive/create API key CLOB saat init live trader.

## 8. Auto Redeem

- Auto redeem posisi resolved (`ENABLE_AUTO_REDEEM=true`).
- Disarankan jalan sebagai proses terpisah via `npm run start:redeem`.
- `AUTO_REDEEM_IN_COPYBOT=false` menjaga hot path copybot tetap ringan.
- Bisa diaktifkan inline di copybot (`AUTO_REDEEM_IN_COPYBOT=true`) jika tidak latency-critical.
- Interval default `REDEEM_INTERVAL_MS=300000` (5 menit).
- Gunakan `POLYGON_RPC_URL` untuk eksekusi transaksi redeem.

## 9. Operational Features

- `--dry-run` untuk live startup checks tanpa loop trading.
- Task maintenance (prefetch, position refresh, redeem, balance refresh)
  dijalankan non-blocking dengan in-flight guard.
- Heartbeat log menampilkan status background tasks + age cache balance.
- Graceful shutdown:
  - Tangkap `SIGINT`/`SIGTERM`
  - Coba cancel semua order open di live mode.
- Trade logging JSONL (`ENABLE_TRADE_LOG`, `TRADE_LOG_PATH`).
- Heartbeat log periodik (`LOG_HEARTBEAT_SEC`).

## 10. Testing

- `npm run check`: syntax check.
- `npm run test:smoke`: smoke test helper utama termasuk parsing balance.
- `npm test`: jalankan keduanya.
