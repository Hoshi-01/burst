/**
 * Shared utility functions used across the codebase.
 * Eliminates duplicate definitions of toNumber, normalizeLevels, etc.
 */

export const toNumber = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

/**
 * Normalize USDC balance values returned by CLOB APIs.
 * Some responses use raw 6-decimal units ("989468"), others use decimal strings ("0.989468").
 */
export const parseUsdcBalance = (value) => {
  const raw = String(value ?? "").trim();
  if (!raw) {
    return null;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  const normalized = raw.includes(".") ? parsed : parsed / 1_000_000;
  return Number(normalized.toFixed(6));
};

export const normalizeDirection = (direction) => {
  const value = String(direction || "").toLowerCase();
  if (value === "up" || value === "yes" || value === "true") {
    return "up";
  }
  if (value === "down" || value === "no" || value === "false") {
    return "down";
  }
  return null;
};

export const normalizeLevels = (levels, desc = false) => {
  const list = Array.isArray(levels) ? levels : [];
  const normalized = list
    .map((level) => ({
      price: toNumber(level?.price, 0),
      size: toNumber(level?.size, 0),
    }))
    .filter((level) => level.price > 0 && level.size > 0);

  normalized.sort((a, b) =>
    desc ? b.price - a.price : a.price - b.price,
  );
  return normalized;
};

export const normalizeTradeTsSec = (value) => {
  const ts = toNumber(value, 0);
  if (ts <= 0) {
    return 0;
  }
  return ts > 1e12 ? Math.floor(ts / 1000) : ts;
};

/**
 * A bounded Set that evicts the oldest entries when maxSize is reached.
 * Prevents memory leaks from unbounded Set growth in long-running bots.
 */
export class BoundedSet {
  constructor(maxSize = 5000) {
    this.maxSize = maxSize;
    this._set = new Set();
    this._queue = [];
  }

  has(key) {
    return this._set.has(key);
  }

  add(key) {
    if (this._set.has(key)) {
      return this;
    }
    this._set.add(key);
    this._queue.push(key);
    while (this._queue.length > this.maxSize) {
      const evicted = this._queue.shift();
      this._set.delete(evicted);
    }
    return this;
  }

  get size() {
    return this._set.size;
  }

  clear() {
    this._set.clear();
    this._queue.length = 0;
  }
}

/**
 * A Map with TTL-based expiry. Entries older than ttlMs are evicted
 * lazily on access or periodically via cleanup().
 */
export class TtlMap {
  constructor(ttlMs = 300_000) {
    this.ttlMs = ttlMs;
    this._map = new Map();
  }

  has(key) {
    return this._isAlive(key);
  }

  add(key) {
    this._map.set(key, Date.now());
    return this;
  }

  get size() {
    this.cleanup();
    return this._map.size;
  }

  cleanup() {
    const now = Date.now();
    for (const [key, ts] of this._map) {
      if (now - ts > this.ttlMs) {
        this._map.delete(key);
      }
    }
  }

  _isAlive(key) {
    const ts = this._map.get(key);
    if (ts === undefined) {
      return false;
    }
    if (Date.now() - ts > this.ttlMs) {
      this._map.delete(key);
      return false;
    }
    return true;
  }
}
