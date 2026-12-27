import { afterEach, describe, expect, it, vi } from "vitest";
import { computeBatchQuoteSummaryCap } from "../src/domain/batch-watchlist.js";
import {
  clearEdgeJsonCache,
  fetchJsonUnifiedCached,
  getEdgeJsonCacheSize,
} from "../src/domain/edge-cache.js";
import { computeFxRateToBase, normalizeAssetCurrency } from "../src/domain/portfolio-opt.js";
import { SlidingWindowRateLimiter } from "../src/domain/rate-limit.js";
import { constantTimeEqual, handleWorkerRequest } from "../src/index.js";

const mockCtx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

afterEach(() => {
  clearEdgeJsonCache();
  vi.restoreAllMocks();
});

describe("P0-1: Unified isolate + cf.cacheTtl edge cache", () => {
  it("deduplicates concurrent in-flight fetches and serves subsequent hits from isolate memory", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return new Response(JSON.stringify({ ok: true, value: 42 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const url = "https://example.com/shared-dataset.json";
    const [r1, r2] = await Promise.all([
      fetchJsonUnifiedCached<{ ok: boolean; value: number }>(url, { ttlSec: 60 }),
      fetchJsonUnifiedCached<{ ok: boolean; value: number }>(url, { ttlSec: 60 }),
    ]);
    const r3 = await fetchJsonUnifiedCached<{ ok: boolean; value: number }>(url, { ttlSec: 60 });

    expect(r1.value).toBe(42);
    expect(r2.value).toBe(42);
    expect(r3.value).toBe(42);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(getEdgeJsonCacheSize()).toBe(1);
  });
});

describe("P0-2: Dynamic batch subrequest budget guard", () => {
  it("keeps full summary cap for lightweight US-only watchlists", () => {
    const cap = computeBatchQuoteSummaryCap({
      resolvedCount: 4,
      hasTw: false,
      hasUs: true,
      sharedTwDatesCount: 0,
      usEquityCount: 2,
      hasTwEtf: false,
      hasTwEquity: false,
      hasTwFh: false,
      hasTwOtcCandidate: false,
    });
    expect(cap).toBe(12);
  });

  it("dynamically throttles quoteSummary cap on heavy 15-stock mixed TW+US cold start", () => {
    const cap = computeBatchQuoteSummaryCap({
      resolvedCount: 15,
      hasTw: true,
      hasUs: true,
      sharedTwDatesCount: 5,
      usEquityCount: 5,
      hasTwEtf: true,
      hasTwEquity: true,
      hasTwFh: true,
      hasTwOtcCandidate: true,
    });
    // Reserved: 15 + 4 + 1 + 5 + 10 + 2 + 2 + 5 + 2 + 3 = 49 -> cap throttled to 0 to stay safe
    expect(cap).toBe(0);
  });

  it("allows partial summaries on medium 10-stock mixed TW+US watchlist", () => {
    const cap = computeBatchQuoteSummaryCap({
      resolvedCount: 10,
      hasTw: true,
      hasUs: true,
      sharedTwDatesCount: 5,
      usEquityCount: 2,
      hasTwEtf: true,
      hasTwEquity: true,
      hasTwFh: true,
      hasTwOtcCandidate: false,
    });
    // Reserved: 10 + 4 + 1 + 5 + 4 + 2 + 2 + 5 + 2 = 35; 44 - 35 - 2 = 7
    expect(cap).toBe(7);
  });
});

describe("P1-4: Multi-currency portfolio FX helpers", () => {
  it("computes USD/TWD and cross-currency rates accurately", () => {
    const usdMap = { TWD: 32.5, HKD: 7.8, CNY: 7.25 };
    expect(computeFxRateToBase("USD", "TWD", usdMap)).toBe(32.5);
    expect(computeFxRateToBase("TWD", "USD", usdMap)).toBeCloseTo(1 / 32.5, 5);
    expect(computeFxRateToBase("HKD", "TWD", usdMap)).toBeCloseTo(32.5 / 7.8, 4);
    expect(computeFxRateToBase("TWD", "TWD", usdMap)).toBe(1);
    expect(computeFxRateToBase("EUR", "TWD", usdMap)).toBeNull();
  });

  it("normalizes currencies with market fallbacks", () => {
    expect(normalizeAssetCurrency("NTD", "TW")).toBe("TWD");
    expect(normalizeAssetCurrency(null, "TW")).toBe("TWD");
    expect(normalizeAssetCurrency(undefined, "US")).toBe("USD");
    expect(normalizeAssetCurrency("RMB", "CN")).toBe("CNY");
  });
});

describe("P2-6: Optional MCP_API_KEY Bearer authentication", () => {
  it("performs constant-time string comparison accurately", () => {
    expect(constantTimeEqual("abc123", "abc123")).toBe(true);
    expect(constantTimeEqual("abc123", "abc124")).toBe(false);
    expect(constantTimeEqual("abc123", "abc1234")).toBe(false);
  });

  it("enforces Bearer auth on /mcp when MCP_API_KEY is set while keeping /health and OPTIONS open", async () => {
    const envWithKey = {
      ALLOWED_ORIGIN_HOSTNAMES: "gemini.google.com",
      MCP_API_KEY: "super-secret-token-2026",
    } as unknown as Partial<Env>;
    const limiter = new SlidingWindowRateLimiter();

    // 1. /health remains open and reports auth_mode: "bearer"
    const healthRes = await handleWorkerRequest(
      new Request("https://invest-committee.workers.dev/health"),
      envWithKey,
      mockCtx,
      limiter,
    );
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { auth_mode: string; version: string };
    expect(healthJson.auth_mode).toBe("bearer");
    expect(healthJson.version).toBe("1.7.0");

    const host = "invest-committee.workers.dev";

    // 2. OPTIONS /mcp preflight remains open (no auth header on browser CORS preflight)
    const optRes = await handleWorkerRequest(
      new Request(`https://${host}/mcp`, {
        method: "OPTIONS",
        headers: {
          Host: host,
          Origin: "https://gemini.google.com",
          "Access-Control-Request-Method": "POST",
        },
      }),
      envWithKey,
      mockCtx,
      limiter,
    );
    expect(optRes.status).toBeLessThan(300);

    // 3. POST /mcp without Authorization -> 401
    const unauthRes = await handleWorkerRequest(
      new Request(`https://${host}/mcp`, {
        method: "POST",
        headers: {
          Host: host,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
      envWithKey,
      mockCtx,
      limiter,
    );
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("WWW-Authenticate")).toContain("Bearer");

    // 4. POST /mcp with wrong Bearer -> 401
    const wrongRes = await handleWorkerRequest(
      new Request(`https://${host}/mcp`, {
        method: "POST",
        headers: {
          Host: host,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: "Bearer wrong-token",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
      envWithKey,
      mockCtx,
      limiter,
    );
    expect(wrongRes.status).toBe(401);

    // 5. POST /mcp with valid Bearer -> 200
    const okRes = await handleWorkerRequest(
      new Request(`https://${host}/mcp`, {
        method: "POST",
        headers: {
          Host: host,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: "Bearer super-secret-token-2026",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
      envWithKey,
      mockCtx,
      limiter,
    );
    expect(okRes.status).toBe(200);
  });
});
