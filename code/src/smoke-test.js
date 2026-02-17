#!/usr/bin/env node

import assert from "node:assert/strict";
import { config } from "./config.js";
import {
  toNumber,
  parseUsdcBalance,
  normalizeDirection,
  normalizeLevels,
  normalizeTradeTsSec,
  BoundedSet,
  TtlMap,
} from "./lib/utils.js";

assert.equal(typeof config.paperTrade, "boolean");
assert.equal(typeof config.useWebsocket, "boolean");

assert.equal(toNumber("2.5", 0), 2.5);
assert.equal(toNumber("not-a-number", 9), 9);

assert.equal(parseUsdcBalance("989468"), 0.989468);
assert.equal(parseUsdcBalance("0.989468"), 0.989468);
assert.equal(parseUsdcBalance("not-a-number"), null);

assert.equal(normalizeDirection("UP"), "up");
assert.equal(normalizeDirection("no"), "down");
assert.equal(normalizeDirection("sideways"), null);

const levelsAsc = normalizeLevels(
  [
    { price: "0.60", size: "5" },
    { price: 0.42, size: 1 },
  ],
  false,
);
assert.deepEqual(levelsAsc.map((item) => item.price), [0.42, 0.6]);

const levelsDesc = normalizeLevels(
  [
    { price: "0.60", size: "5" },
    { price: 0.42, size: 1 },
  ],
  true,
);
assert.deepEqual(levelsDesc.map((item) => item.price), [0.6, 0.42]);

assert.equal(normalizeTradeTsSec(1_700_000_000_123), 1_700_000_000);
assert.equal(normalizeTradeTsSec(1_700_000_000), 1_700_000_000);

const bounded = new BoundedSet(2);
bounded.add("a").add("b").add("c");
assert.equal(bounded.has("a"), false);
assert.equal(bounded.has("b"), true);
assert.equal(bounded.size, 2);

const ttl = new TtlMap(60_000);
ttl.add("entry");
assert.equal(ttl.has("entry"), true);
ttl.cleanup();
assert.equal(ttl.has("entry"), true);

console.log("smoke_test_ok");
