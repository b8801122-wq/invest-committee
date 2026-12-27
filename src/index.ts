import { createMcpHandler } from "agents/mcp/server";
import { SlidingWindowRateLimiter } from "./domain/rate-limit.js";
import {
  createInvestCommitteeServer,
  PROMPT_NAMES,
  SERVER_INFO,
  TOOL_NAMES,
} from "./mcp/server.js";

const DEFAULT_ALLOWED_ORIGIN_HOSTNAMES = [
  "localhost",
  "127.0.0.1",
  "gemini.google.com",
  "aistudio.google.com",
];

const DEFAULT_RATE_LIMIT_RPM = 120;
const isolateRateLimiter = new SlidingWindowRateLimiter(1000);

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Mcp-Method, Mcp-Name, Last-Event-ID",
  "Access-Control-Expose-Headers":
    "Mcp-Session-Id, Mcp-Protocol-Version, X-RateLimit-Limit, X-RateLimit-Remaining, Retry-After",
  "Access-Control-Max-Age": "86400",
};

function parseAllowedOriginHostnames(raw?: string, requestHostname?: string): string[] | "*" {
  if (raw && raw.trim() === "*") return "*";
  const extras = (raw ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const hostnames = [...DEFAULT_ALLOWED_ORIGIN_HOSTNAMES, ...extras];
  if (requestHostname) {
    hostnames.push(requestHostname.toLowerCase());
  }
  return [...new Set(hostnames)];
}

function parseRateLimitRpm(raw?: string): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_RATE_LIMIT_RPM;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_RATE_LIMIT_RPM;
}

export function constantTimeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function isAuthorizedBearer(request: Request, expectedApiKey: string): boolean {
  const authHeader = request.headers.get("Authorization")?.trim() ?? "";
  if (!authHeader.toLowerCase().startsWith("bearer ")) return false;
  const provided = authHeader.slice(7).trim();
  if (!provided) return false;
  return constantTimeEqual(provided, expectedApiKey);
}

function getClientIp(request: Request): string {
  const cfIp = request.headers.get("CF-Connecting-IP")?.trim();
  if (cfIp) return cfIp;
  const xff = request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim();
  if (xff) return xff;
  return "anonymous";
}

function buildMcpHandler(
  allowedOriginsRaw?: string,
  requestHostname?: string,
  finmindToken?: string,
) {
  return createMcpHandler(() => createInvestCommitteeServer({ finmindToken }), {
    route: "/mcp",
    corsOptions: {
      origin: "*",
      methods: CORS_HEADERS["Access-Control-Allow-Methods"],
      headers: CORS_HEADERS["Access-Control-Allow-Headers"],
      exposeHeaders: CORS_HEADERS["Access-Control-Expose-Headers"],
      maxAge: 86400,
    },
    allowedOriginHostnames: parseAllowedOriginHostnames(allowedOriginsRaw, requestHostname),
  });
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

export async function handleWorkerRequest(
  request: Request,
  env: Partial<Env>,
  ctx: ExecutionContext,
  limiter: SlidingWindowRateLimiter = isolateRateLimiter,
): Promise<Response> {
  const url = new URL(request.url);
  const start = Date.now();
  const envMap = env as Record<string, string | undefined>;
  const rateLimitRpm = parseRateLimitRpm(envMap.RATE_LIMIT_RPM);
  const configuredApiKey = envMap.MCP_API_KEY?.trim() || "";
  const authMode = configuredApiKey ? "bearer" : "none";

  try {
    // Health & service metadata endpoints
    if (url.pathname === "/" || url.pathname === "/health") {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      if (request.method === "GET") {
        return jsonResponse({
          status: "ok",
          name: SERVER_INFO.name,
          title: SERVER_INFO.title,
          version: SERVER_INFO.version,
          transport: "streamable-http",
          mcp_endpoint: "/mcp",
          auth_mode: authMode,
          rate_limit_rpm: rateLimitRpm,
          tools_count: TOOL_NAMES.length,
          tools: TOOL_NAMES,
          prompts_count: PROMPT_NAMES.length,
          prompts: PROMPT_NAMES,
        });
      }
      return jsonResponse({ error: "Method Not Allowed" }, 405);
    }

    // Streamable HTTP MCP endpoint (/mcp)
    if (url.pathname === "/mcp") {
      // Optional Bearer token guard: active only when MCP_API_KEY Worker secret is configured
      if (request.method !== "OPTIONS" && configuredApiKey) {
        if (!isAuthorizedBearer(request, configuredApiKey)) {
          console.warn(
            JSON.stringify({
              event: "mcp_unauthorized",
              method: request.method,
              path: url.pathname,
            }),
          );
          return jsonResponse(
            {
              jsonrpc: "2.0",
              error: {
                code: -32001,
                message: "Unauthorized: valid Authorization: Bearer <token> header required.",
              },
              id: null,
            },
            401,
            { "WWW-Authenticate": 'Bearer realm="invest-committee-mcp"' },
          );
        }
      }

      // Apply per-IP rate limiting to non-preflight MCP requests
      let rateHeaders: Record<string, string> = {};
      if (request.method !== "OPTIONS" && rateLimitRpm > 0) {
        const clientIp = getClientIp(request);
        const decision = limiter.check(clientIp, rateLimitRpm);
        rateHeaders = {
          "X-RateLimit-Limit": String(decision.limit),
          "X-RateLimit-Remaining": String(decision.remaining),
        };
        if (!decision.allowed) {
          console.warn(
            JSON.stringify({
              event: "mcp_rate_limited",
              method: request.method,
              path: url.pathname,
              limit_rpm: decision.limit,
              retry_after_s: decision.retryAfterSeconds,
            }),
          );
          return jsonResponse(
            {
              jsonrpc: "2.0",
              error: {
                code: -32000,
                message: `Rate limit exceeded (${decision.limit} req/min). Retry after ${decision.retryAfterSeconds}s.`,
              },
              id: null,
            },
            429,
            {
              ...rateHeaders,
              "Retry-After": String(decision.retryAfterSeconds),
            },
          );
        }
      }

      const finmindToken = envMap.FINMIND_TOKEN;
      const handler = buildMcpHandler(env.ALLOWED_ORIGIN_HOSTNAMES, url.hostname, finmindToken);

      const response = await handler(request, env, ctx);
      const headers = new Headers(response.headers);
      for (const [k, v] of Object.entries(rateHeaders)) {
        headers.set(k, v);
      }

      console.log(
        JSON.stringify({
          event: "mcp_request",
          method: request.method,
          path: url.pathname,
          status: response.status,
          duration_ms: Date.now() - start,
        }),
      );

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    return jsonResponse(
      {
        error: "Not Found",
        hint: "Use POST/GET/DELETE /mcp for MCP Streamable HTTP or GET /health for status.",
      },
      404,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      JSON.stringify({
        event: "worker_unhandled_error",
        method: request.method,
        path: url.pathname,
        error: message,
        duration_ms: Date.now() - start,
      }),
    );

    return jsonResponse(
      {
        jsonrpc: "2.0",
        error: {
          code: -32603,
          message: "Internal server error",
        },
        id: null,
      },
      500,
    );
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleWorkerRequest(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
