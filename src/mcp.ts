import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { AppConfig } from "./config";
import type { Db } from "./db";
import { nowIso } from "./db";
import type { AuthService, UserRow } from "./auth";
import { isPro } from "./auth";
import type { Metrics } from "./metrics";
import type { NotificationService } from "./notifications";
import type { StatusData } from "./pages";
import { presentMarket, searchMarkets } from "./markets";
import { HttpError, json, safeEqual, sha256Hex } from "./util";

export type McpDeps = {
  db: Db;
  config: AppConfig;
  metrics: Metrics;
  notifications: NotificationService;
  auth: AuthService;
  getStatus: () => StatusData;
};

export type McpPrincipal = { kind: "operator" } | { kind: "pro"; user: UserRow };

function toolResult(data: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function buildServer(deps: McpDeps, principal: McpPrincipal): McpServer {
  const isProToken = principal.kind === "pro";
  const server = new McpServer(
    { name: "flea-market-finder", version: deps.config.version },
    {
      instructions: isProToken
        ? "Pro MCP access: find US flea markets by ZIP code and radius, read service status and events, and send notifications to your own Flea Market Finder channels."
        : "Find US flea markets by ZIP code and radius, read service status, and send notification events to subscribers.",
    },
  );

  server.registerTool(
    "find_flea_markets",
    {
      title: "Find flea markets",
      description: "Find flea markets within a mile radius of a US ZIP code. Returns nearest-first listings and an RSS feed URL.",
      inputSchema: {
        zip: z.string().regex(/^\d{5}$/).describe("US 5-digit ZIP code"),
        miles: z.number().int().min(1).max(500).optional().describe("Radius in miles (default 50)"),
        limit: z.number().int().min(1).max(50).optional().describe("Maximum results (default 15)"),
      },
    },
    async ({ zip, miles, limit }) => {
      deps.metrics.increment("fleamarketfinder_mcp_tool_calls_total", "MCP tool calls.", { tool: "find_flea_markets" });
      const radius = miles ?? 50;
      const result = searchMarkets(deps.db, zip, radius, Math.min(limit ?? 15, 50));
      if (!result) return toolResult({ error: "zip_not_found", message: `ZIP ${zip} was not found.` }, true);
      return toolResult({
        zip,
        miles: radius,
        center: result.center,
        count: result.count,
        rss_url: `${deps.config.baseUrl}/rss?zip=${zip}&miles=${radius}`,
        markets: result.markets.map((m) => {
          const view = presentMarket(m, deps.config.baseUrl);
          return {
            id: view.id,
            name: view.name,
            address: view.address,
            city: view.city,
            state: view.state,
            zip: view.zip,
            lat: view.lat,
            lon: view.lon,
            distance_miles: view.distance_miles,
            schedule: view.schedule_display,
            next_open: view.next_open,
            upcoming_opens: view.upcoming_opens,
            admission: view.admission_display,
            vendor_fee: view.vendor_fee_display,
            website: view.website,
            social_links: view.social_links,
            phone: view.phone,
            indoor: view.indoor,
            source: view.source,
            source_url: view.source_url,
          };
        }),
      });
    },
  );

  server.registerTool(
    "get_status",
    {
      title: "Get service status",
      description: "Return the Flea Market Finder status snapshot: market count, last sync, subscribers, events and configured components.",
      inputSchema: {},
    },
    async () => {
      deps.metrics.increment("fleamarketfinder_mcp_tool_calls_total", "MCP tool calls.", { tool: "get_status" });
      return toolResult(deps.getStatus());
    },
  );

  server.registerTool(
    "list_recent_events",
    {
      title: "List recent events",
      description: "List the most recent notification events emitted by the service.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional().describe("Number of events (default 10)"),
      },
    },
    async ({ limit }) => {
      deps.metrics.increment("fleamarketfinder_mcp_tool_calls_total", "MCP tool calls.", { tool: "list_recent_events" });
      const rows = deps.db
        .query<
          { id: string; type: string; title: string; body: string; url: string; source: string; target_zip: string | null; target_miles: number | null; push_sent: number; push_failed: number; email_sent: number; email_failed: number; created_at: string },
          [number]
        >("SELECT * FROM events ORDER BY created_at DESC LIMIT ?")
        .all(Math.min(limit ?? 10, 50));
      return toolResult({ count: rows.length, events: rows });
    },
  );

  server.registerTool(
    "send_event",
    {
      title: "Send notification event",
      description: isProToken
        ? "Pro tool: send a notification event to your own Flea Market Finder channels (Web Push, plus email if you enabled Pro email alerts on a saved search). Operator broadcast tools are not available with a Pro token."
        : "Send a notification event to signed-up users: Web Push to matching subscribers, and email to matching Pro subscribers with alerts enabled. Optionally target a ZIP + mile radius; omit for all subscribers.",
      inputSchema: {
        title: z.string().min(1).max(140).describe("Notification title"),
        body: z.string().min(1).max(1200).describe("Plain-text message"),
        url: z.string().max(300).optional().describe("Relative link to open, e.g. /?zip=90210&miles=25"),
        target_zip: z.string().regex(/^\d{5}$/).optional().describe("Optional US ZIP to target"),
        target_miles: z.number().int().min(1).max(500).optional().describe("Radius for target_zip (default 50)"),
      },
    },
    async ({ title, body, url, target_zip, target_miles }) => {
      deps.metrics.increment("fleamarketfinder_mcp_tool_calls_total", "MCP tool calls.", { tool: "send_event" });
      try {
        if (principal.kind === "pro") {
          const result = await deps.notifications.dispatchSelfEvent(principal.user, { title, body, url: url || "/" });
          return toolResult(result);
        }
        const result = await deps.notifications.dispatchAnnouncement({
          title,
          body,
          url: url || "/",
          type: "mcp_event",
          source: "mcp",
          target_zip: target_zip ?? null,
          target_miles: target_zip ? target_miles ?? 50 : null,
        });
        return toolResult({ ok: true, ...result, created_at: nowIso() });
      } catch (error) {
        if (error instanceof HttpError) return toolResult({ error: error.code, message: error.message }, true);
        throw error;
      }
    },
  );

  return server;
}

export async function handleMcp(req: Request, deps: McpDeps): Promise<Response> {
  if (!deps.config.mcpApiKey) {
    return json({ error: "mcp_not_configured", message: "MCP server is not configured." }, 503);
  }
  const header = req.headers.get("authorization") || "";
  const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  let principal: McpPrincipal | null = null;
  if (token && safeEqual(token, deps.config.mcpApiKey)) {
    principal = { kind: "operator" };
    deps.metrics.increment("fleamarketfinder_mcp_auth_total", "MCP authentications.", { kind: "operator" });
  } else if (token) {
    const row = deps.db
      .query<{ user_id: string }, [string]>("SELECT user_id FROM mcp_tokens WHERE token_hash = ?")
      .get(sha256Hex(token));
    if (row) {
      const user = deps.auth.getUserById(row.user_id);
      if (user && !isPro(user)) {
        return json({ error: "pro_required", message: "This MCP token belongs to an account without active Pro." }, 403, {
          "www-authenticate": 'Bearer realm="flea-market-finder-mcp", error="insufficient_scope"',
        });
      }
      if (user) {
        deps.db.query("UPDATE mcp_tokens SET last_used_at = ? WHERE user_id = ?").run(nowIso(), user.id);
        deps.metrics.increment("fleamarketfinder_mcp_auth_total", "MCP authentications.", { kind: "pro" });
        principal = { kind: "pro", user };
      }
    }
  }
  if (!principal) {
    return json(
      { error: "unauthorized", message: "Provide a valid Authorization: Bearer token (operator MCP key or Pro MCP token)." },
      401,
      { "www-authenticate": 'Bearer realm="flea-market-finder-mcp"' },
    );
  }
  if (req.method !== "POST") {
    return json(
      { error: "method_not_allowed", message: "This stateless MCP endpoint accepts JSON-RPC over POST." },
      405,
      { allow: "POST" },
    );
  }
  const server = buildServer(deps, principal);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    await transport.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}
