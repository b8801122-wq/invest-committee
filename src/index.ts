import { createMcpHandler } from "agents/mcp/server";
import { createInvestCommitteeServer, SERVER_INFO, TOOL_NAMES } from "./mcp/server.js";

const DEFAULT_ALLOWED_ORIGIN_HOSTNAMES = [
  "localhost",
  "127.0.0.1",
  "gemini.google.com",
  "aistudio.google.com",
];

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Mcp-Method, Mcp-Name, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, Mcp-Protocol-Version",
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

export async function handleWorkerRequest(
  request: Request,
  env: Partial<Env>,
  ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const start = Date.now();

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
          version: SERVER_INFO.version,
          transport: "streamable-http",
          mcp_endpoint: "/mcp",
          auth_mode: "none",
          tools_count: TOOL_NAMES.length,
          tools: TOOL_NAMES,
        });
      }
      return jsonResponse({ error: "Method Not Allowed" }, 405);
    }

    // Streamable HTTP MCP endpoint (/mcp)
    // Future auth middleware (Bearer token or OAuthResourceServer) can be attached directly here.
    if (url.pathname === "/mcp") {
      const finmindToken = (env as Record<string, string | undefined>).FINMIND_TOKEN;
      const handler = buildMcpHandler(env.ALLOWED_ORIGIN_HOSTNAMES, url.hostname, finmindToken);

      const response = await handler(request, env, ctx);
      console.log(
        JSON.stringify({
          event: "mcp_request",
          method: request.method,
          path: url.pathname,
          status: response.status,
          duration_ms: Date.now() - start,
        }),
      );
      return response;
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
