#!/usr/bin/env node

/**
 * Latency test untuk Polymarket API endpoints.
 * Jalankan: node src/latency-test.js
 */

const endpoints = [
    { name: "CLOB API (orders)", url: "https://clob.polymarket.com/time" },
    { name: "Gamma API (markets)", url: "https://gamma-api.polymarket.com/events?limit=1" },
    { name: "Data API (activity)", url: "https://data-api.polymarket.com/activity?limit=1" },
];

const WS_URL = "wss://ws-subscriptions-clob.polymarket.com/ws/market";
const ROUNDS = 5;

const testHttp = async (name, url) => {
    const times = [];
    for (let i = 0; i < ROUNDS; i++) {
        const start = performance.now();
        try {
            const res = await fetch(url);
            await res.text();
            times.push(performance.now() - start);
        } catch (err) {
            times.push(-1);
        }
    }
    const valid = times.filter((t) => t > 0);
    const avg = valid.length > 0
        ? (valid.reduce((a, b) => a + b, 0) / valid.length).toFixed(0)
        : "FAIL";
    const min = valid.length > 0 ? Math.min(...valid).toFixed(0) : "FAIL";
    const max = valid.length > 0 ? Math.max(...valid).toFixed(0) : "FAIL";
    console.log(
        `  ${name.padEnd(25)} avg=${avg}ms  min=${min}ms  max=${max}ms  (${valid.length}/${ROUNDS} ok)`,
    );
    return { name, avg, min, max };
};

const testWebSocket = () =>
    new Promise((resolve) => {
        let start;
        try {
            const { WebSocket } = require("ws");
            start = performance.now();
            const ws = new WebSocket(WS_URL);
            ws.on("open", () => {
                const ms = (performance.now() - start).toFixed(0);
                console.log(`  WebSocket connect        ${ms}ms`);
                ws.close();
                resolve(ms);
            });
            ws.on("error", (err) => {
                console.log(`  WebSocket connect        FAIL (${err.message})`);
                resolve("FAIL");
            });
            setTimeout(() => {
                ws.terminate();
                console.log(`  WebSocket connect        TIMEOUT`);
                resolve("TIMEOUT");
            }, 10000);
        } catch {
            // Try dynamic import for ESM
            import("ws").then(({ default: WebSocket }) => {
                start = performance.now();
                const ws = new WebSocket(WS_URL);
                ws.on("open", () => {
                    const ms = (performance.now() - start).toFixed(0);
                    console.log(`  WebSocket connect        ${ms}ms`);
                    ws.close();
                    resolve(ms);
                });
                ws.on("error", (err) => {
                    console.log(`  WebSocket connect        FAIL (${err.message})`);
                    resolve("FAIL");
                });
                setTimeout(() => {
                    ws.terminate();
                    console.log(`  WebSocket connect        TIMEOUT`);
                    resolve("TIMEOUT");
                }, 10000);
            });
        }
    });

const main = async () => {
    console.log(`\n🏓 Polymarket Latency Test (${ROUNDS} rounds each)\n`);
    console.log(`  Dari: ${process.env.RAILWAY_STATIC_URL || "local"}`);
    console.log(`  Region: ${process.env.RAILWAY_REGION || "unknown"}`);
    console.log(`  Waktu: ${new Date().toISOString()}\n`);

    console.log("  --- REST API ---");
    for (const ep of endpoints) {
        await testHttp(ep.name, ep.url);
    }

    console.log("\n  --- WebSocket ---");
    await testWebSocket();

    console.log("\n  --- Rating ---");
    const sample = await (async () => {
        const s = performance.now();
        await fetch("https://clob.polymarket.com/time");
        return performance.now() - s;
    })();

    if (sample < 100) {
        console.log("  ⭐ EXCELLENT (<100ms) — Ideal untuk copy trading");
    } else if (sample < 250) {
        console.log("  ✅ GOOD (100-250ms) — Cukup untuk copy trading");
    } else if (sample < 500) {
        console.log("  ⚠️ OK (250-500ms) — Masih bisa, tapi mungkin miss beberapa signal");
    } else {
        console.log("  ❌ SLOW (>500ms) — Pertimbangkan VPS di US East");
    }

    console.log("");
};

main().catch(console.error);
