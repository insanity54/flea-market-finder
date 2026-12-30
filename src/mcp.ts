import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { AppConfig } from "./config";
import type { Db } from "./db";
import { nowIso } from "./db";
import type { Metrics } from "./metrics";
import type { NotificationService } from "./notifications";
import type { StatusData } from "./pages";
import { searchMarkets } from "./markets";
import { HttpError, json, lookupZip, normalizeZip, safeEqual } from "./util";

export type McpDeps = {
  db: Db;
  config: AppConfig;
  metrics: Metrics;
  notifications: NotificationService;
  getStatus: () => StatusData;
};

function toolResult(data: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function buildServer(deps: McpDeps): McpServer {
  const server = new McpServer(
    { name: "flea-market-finder", version: deps.config.version },
    { instructions: "Find US flea markets by ZIP code and radius, read service status, and send notification events to subscribers." },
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
        markets: result.markets.map((m) => ({
          id: m.id,
          name: m.name,
          address: m.address,
          city: m.city,
          state: m.state,
          zip: m.zip,
          lat: m.lat,
          lon: m.lon,
          distance_miles: m.distance_miles,
          schedule: m.schedule,
          website: m.website,
          indoor: m.indoor,
          source: m.source,
        })),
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
      description: "Send a notification event to signed-up users: Web Push to matching subscribers, and email to matching Pro subscribers with alerts enabled. Optionally target a ZIP + mile radius; omit for all subscribers.",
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
  if (!token || !safeEqual(token, deps.config.mcpApiKey)) {
    return json(
      { error: "unauthorized", message: "Provide Authorization: Bearer <MCP_API_KEY>." },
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
  const server = buildServer(deps);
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
