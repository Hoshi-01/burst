import { sleep } from "./time.js";

// Use native fetch (Node 18+) — undici's fetch had connectivity issues
// with gamma-api.polymarket.com and clob.polymarket.com on Node 24

const withQuery = (url, query) => {
  if (!query || typeof query !== "object") {
    return url;
  }
  const parsed = new URL(url);
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") {
      continue;
    }
    parsed.searchParams.set(key, String(value));
  }
  return parsed.toString();
};

export const fetchJson = async (
  url,
  {
    method = "GET",
    query,
    body,
    headers = {},
    timeoutMs = 3000,
    retries = 1,
    retryDelayMs = 120,
  } = {},
) => {
  const finalUrl = withQuery(url, query);
  let lastError;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(finalUrl, {
        method,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      const text = await response.text();
      if (!response.ok) {
        throw new Error(
          `HTTP ${response.status} ${response.statusText}: ${text.slice(0, 180)}`,
        );
      }

      if (!text) {
        return {};
      }

      return JSON.parse(text);
    } catch (error) {
      lastError = error;
      if (attempt >= retries) {
        throw error;
      }
      await sleep(retryDelayMs * (attempt + 1));
    } finally {
      clearTimeout(timeout);
    }
  }

  throw lastError;
};
