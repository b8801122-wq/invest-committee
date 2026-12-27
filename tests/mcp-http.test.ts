import { describe, expect, it } from "vitest";
import { SlidingWindowRateLimiter } from "../src/domain/rate-limit.js";
import { handleWorkerRequest } from "../src/index.js";
import { PROMPT_NAMES, TOOL_NAMES } from "../src/mcp/server.js";

const mockCtx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
  props: {},
} as unknown as ExecutionContext;

const mockEnv: Partial<Env> = {
  ALLOWED_ORIGIN_HOSTNAMES: "gemini.google.com,aistudio.google.com",
};

const TEST_HOST = "invest-committee-mcp.example.workers.dev";

async function postMcp(payload: unknown, extraHeaders: Record<string, string> = {}) {
  const request = new Request(`https://${TEST_HOST}/mcp`, {
    method: "POST",
    headers: {
      Host: TEST_HOST,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  });
  return handleWorkerRequest(request, mockEnv, mockCtx);
}

async function parseMcpResponse(res: Response): Promise<Record<string, unknown>> {
  const contentType = res.headers.get("content-type") ?? "";
  const text = await res.text();
  if (contentType.includes("text/event-stream")) {
    const dataLine = text
      .split("\n")
      .find((line) => line.startsWith("data:"))
      ?.replace(/^data:\s*/, "");
    if (!dataLine) throw new Error(`No SSE data frame in response: ${text}`);
    return JSON.parse(dataLine) as Record<string, unknown>;
  }
  return JSON.parse(text) as Record<string, unknown>;
}

describe("Cloudflare Worker Streamable HTTP MCP endpoint", () => {
  it("responds to GET /health with server metadata and tools list", async () => {
    const res = await handleWorkerRequest(
      new Request(`https://${TEST_HOST}/health`, { headers: { Host: TEST_HOST } }),
      mockEnv,
      mockCtx,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("ok");
    expect(body.mcp_endpoint).toBe("/mcp");
    expect(body.auth_mode).toBe("none");
    expect(body.tools_count).toBe(TOOL_NAMES.length);
  });

  it("handles OPTIONS /mcp CORS preflight", async () => {
    const res = await handleWorkerRequest(
      new Request(`https://${TEST_HOST}/mcp`, {
        method: "OPTIONS",
        headers: {
          Host: TEST_HOST,
          Origin: "http://localhost:6274",
          "Access-Control-Request-Method": "POST",
        },
      }),
      mockEnv,
      mockCtx,
    );
    expect([200, 204]).toContain(res.status);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeTruthy();
  });

  it("handles MCP initialize and tools/list with explicit inputSchema and outputSchema", async () => {
    const initRes = await postMcp({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "vitest-client", version: "1.0.0" },
      },
    });
    expect(initRes.status).toBe(200);
    const initJson = await parseMcpResponse(initRes);
    const initResult = initJson.result as Record<string, unknown>;
    expect(initResult.serverInfo).toMatchObject({ name: "invest-committee-mcp" });

    const listRes = await postMcp({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    expect(listRes.status).toBe(200);
    const listJson = await parseMcpResponse(listRes);
    const tools = (listJson.result as { tools: Array<Record<string, unknown>> }).tools;
    expect(tools).toHaveLength(TOOL_NAMES.length);

    for (const tool of tools) {
      expect(typeof tool.description).toBe("string");
      expect((tool.description as string).length).toBeLessThan(120);
      expect(tool.inputSchema).toBeDefined();
      expect(tool.outputSchema).toBeDefined();
    }
  });

  it("executes tools/call and returns structuredContent matching outputSchema", async () => {
    const callRes = await postMcp({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "evaluate_risk_radar",
        arguments: {
          stock_code: "2330",
          debt_to_asset_ratio_pct: 40,
          net_income_cash_ratio: 1.8,
          revenue_yoy_pct: 25,
          operation_model: "non_deferred",
          fcf_margin_pct: 28,
          cash_conversion_cycle_days: 55,
          major_shareholder_continuous_selling: false,
          block_trade_discount_pct: 0,
          single_day_change_pct: -1,
          abnormal_move_trigger: "none",
          has_investigation_or_disposal_or_delisting: false,
        },
      },
    });
    expect(callRes.status).toBe(200);
    const callJson = await parseMcpResponse(callRes);
    const result = callJson.result as {
      structuredContent: Record<string, unknown>;
      content: Array<{ type: string; text: string }>;
    };
    expect(result.structuredContent.light).toBe("🟢");
    expect(result.structuredContent.veto_triggered).toBe(false);
    expect(result.content[0]?.type).toBe("text");
  });

  it("executes evaluate_risk_radar in ETF mode and low-coverage equity mode via /mcp", async () => {
    const etfRes = await postMcp({
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: {
        name: "evaluate_risk_radar",
        arguments: {
          stock_code: "0050",
          asset_type: "etf",
          single_day_change_pct: 2.53,
          abnormal_move_trigger: "none",
          has_investigation_or_disposal_or_delisting: false,
        },
      },
    });
    expect(etfRes.status).toBe(200);
    const etfJson = await parseMcpResponse(etfRes);
    const etfStructured = (etfJson.result as { structuredContent: Record<string, unknown> })
      .structuredContent;
    expect(etfStructured.asset_type_used).toBe("etf");
    expect(etfStructured.data_coverage_pct).toBe(100);
    expect(etfStructured.light).toBe("🟢");

    const lowCovRes = await postMcp({
      jsonrpc: "2.0",
      id: 32,
      method: "tools/call",
      params: {
        name: "evaluate_risk_radar",
        arguments: {
          stock_code: "PLTR",
          single_day_change_pct: 0.16,
        },
      },
    });
    expect(lowCovRes.status).toBe(200);
    const lowCovJson = await parseMcpResponse(lowCovRes);
    const lowCovStructured = (lowCovJson.result as { structuredContent: Record<string, unknown> })
      .structuredContent;
    expect(lowCovStructured.light).toBe("⚪");
    expect(lowCovStructured.risk_level).toBe("資料不足");
    expect(lowCovStructured.neutral_filled_score).toBe(53.75);
  });

  it("executes get_committee_guide tool", async () => {
    const res = await postMcp({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "get_committee_guide",
        arguments: { topic: "red_lines" },
      },
    });
    expect(res.status).toBe(200);
    const json = await parseMcpResponse(res);
    const structured = (json.result as { structuredContent: { rules: string[] } })
      .structuredContent;
    expect(structured.rules.length).toBe(6);
  });

  it("exposes rich serverInfo, prompts/list, and prompts/get", async () => {
    const initRes = await postMcp({
      jsonrpc: "2.0",
      id: 41,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "vitest-client", version: "1.0.0" },
      },
    });
    const initJson = await parseMcpResponse(initRes);
    const initResult = initJson.result as {
      serverInfo: Record<string, unknown>;
      instructions?: string;
    };
    expect(initResult.serverInfo.title).toContain("Invest Committee");
    expect(initResult.serverInfo.websiteUrl).toContain("github.com");
    expect(initResult.instructions).toContain("batch_watchlist_check");
    expect(initResult.instructions).toContain("get_superinvestor_13f");

    const listPromptsRes = await postMcp({
      jsonrpc: "2.0",
      id: 42,
      method: "prompts/list",
      params: {},
    });
    expect(listPromptsRes.status).toBe(200);
    const promptsJson = await parseMcpResponse(listPromptsRes);
    const prompts = (promptsJson.result as { prompts: Array<{ name: string }> }).prompts;
    expect(prompts.map((p) => p.name)).toEqual([...PROMPT_NAMES]);

    const getPromptRes = await postMcp({
      jsonrpc: "2.0",
      id: 43,
      method: "prompts/get",
      params: {
        name: "deep_dive_stock",
        arguments: { symbol: "2330", horizon: "long" },
      },
    });
    expect(getPromptRes.status).toBe(200);
    const promptDetail = await parseMcpResponse(getPromptRes);
    const messages = (promptDetail.result as { messages: Array<{ content: { text: string } }> })
      .messages;
    expect(messages[0]?.content.text).toContain("2330");
  });

  it("enforces per-IP sliding-window rate limit with 429 and Retry-After header", async () => {
    const testLimiter = new SlidingWindowRateLimiter(10);
    const tightEnv = { ...mockEnv, RATE_LIMIT_RPM: "2" } as unknown as Partial<Env>;

    const makeReq = (id: number) =>
      new Request(`https://${TEST_HOST}/mcp`, {
        method: "POST",
        headers: {
          Host: TEST_HOST,
          "CF-Connecting-IP": "203.0.113.42",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list", params: {} }),
      });

    const r1 = await handleWorkerRequest(makeReq(1), tightEnv, mockCtx, testLimiter);
    expect(r1.status).toBe(200);
    expect(r1.headers.get("X-RateLimit-Limit")).toBe("2");
    expect(r1.headers.get("X-RateLimit-Remaining")).toBe("1");

    const r2 = await handleWorkerRequest(makeReq(2), tightEnv, mockCtx, testLimiter);
    expect(r2.status).toBe(200);
    expect(r2.headers.get("X-RateLimit-Remaining")).toBe("0");

    const r3 = await handleWorkerRequest(makeReq(3), tightEnv, mockCtx, testLimiter);
    expect(r3.status).toBe(429);
    expect(Number(r3.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
  });

  it("returns 404 JSON on unknown routes", async () => {
    const res = await handleWorkerRequest(
      new Request("https://invest-committee-mcp.example.workers.dev/unknown"),
      mockEnv,
      mockCtx,
    );
    expect(res.status).toBe(404);
  });
});
