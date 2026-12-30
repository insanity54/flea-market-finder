import "./time";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { loadConfig, type AppConfig } from "./config";
import { openDatabase, type Db, nowIso, setSetting } from "./db";
import { MarketBackend } from "./backend";
import { AuthService, contactEmail, isPro, type UserRow } from "./auth";
import { BtcPayService, publicOrder } from "./btcpay";
import { handleMcp } from "./mcp";
import { countMarkets, countStates, presentMarket, searchMarkets, seedMarkets, type MarketRow, type MarketWithDistance } from "./markets";
import { Metrics, type GaugeSample } from "./metrics";
import { EmailService, NotificationService, PushService, settingsFromUser } from "./notifications";
import { renderHumansTxt, renderLlmsTxt, renderMetricsPage, renderRobotsTxt, renderSitemapXml, renderSourcesPage, renderStatusPage, type StatusData } from "./pages";
import { renderRss } from "./rss";
import {
  HttpError,
  apiError,
  appendSetCookie,
  boundingBox,
  cleanText,
  clientIp,
  errorResponse,
  escapeHtml,
  getCookie,
  isValidEmail,
  json,
  lookupZip,
  normalizeMilesChoice,
  normalizeZip,
  parseMiles,
  randomToken,
  readJson,
  sha256Hex,
  text,
} from "./util";

const PUBLIC_DIR = join(import.meta.dir, "..", "public");
const SERVICE_WORKER_HEADERS = { "cache-control": "no-cache", "service-worker-allowed": "/" };

type SearchRow = {
  id: string;
  user_id: string;
  label: string;
  zip: string;
  miles: number;
  email_alerts: number;
  feed_token: string;
  last_notified_at: string | null;
  created_at: string;
};

type EventRow = {
  id: string;
  type: string;
  title: string;
  body: string;
  url: string;
  source: string;
  target_zip: string | null;
  target_miles: number | null;
  push_sent: number;
  push_failed: number;
  email_sent: number;
  email_failed: number;
  created_at: string;
};

type RateEntry = { count: number; resetAt: number };

const MIME: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
};

function csv(row: SearchRow) {
  return {
    id: row.id,
    label: row.label,
    zip: row.zip,
    miles: row.miles,
    email_alerts: Boolean(row.email_alerts),
    feed_token: row.feed_token,
    last_notified_at: row.last_notified_at,
    created_at: row.created_at,
  };
}

export function createApp(configOverride?: AppConfig) {
  const config = configOverride ?? loadConfig();
  const db = openDatabase(config.dbPath);
  const seeded = seedMarkets(db, config.seedPath);
  const metrics = new Metrics();
  const auth = new AuthService(db, config, metrics);
  const pushService = new PushService(config);
  const emailService = new EmailService(config);
  const notifications = new NotificationService(db, config, metrics, auth, pushService, emailService);
  const btcpay = new BtcPayService(db, config, metrics, auth);
  const backend = new MarketBackend(db, config, metrics, notifications);
  const rateLimits = new Map<string, RateEntry>();
  const startedAt = Date.now();

  if (!existsSync(config.dbPath)) {
    setSetting(db, "created_at", nowIso());
  }

  function checkRate(bucket: string, req: Request, limit: number, windowMs = 60_000): void {
    const now = Date.now();
    if (rateLimits.size > 5000) {
      for (const [key, value] of rateLimits) if (value.resetAt <= now) rateLimits.delete(key);
    }
    const key = `${bucket}:${clientIp(req)}`;
    const entry = rateLimits.get(key);
    if (!entry || entry.resetAt <= now) {
      rateLimits.set(key, { count: 1, resetAt: now + windowMs });
      return;
    }
    entry.count += 1;
    if (entry.count > limit) {
      throw new HttpError(429, "rate_limited", "Too many requests. Please slow down and try again shortly.");
    }
  }

  function requireUser(req: Request): UserRow {
    const session = auth.getSession(req);
    if (!session) throw new HttpError(401, "unauthorized", "Sign in with your passkey first.");
    return session.user;
  }

  function requireAdmin(req: Request): UserRow {
    const user = requireUser(req);
    if (user.role !== "admin") throw new HttpError(403, "forbidden", "Admin access is required.");
    return user;
  }

  function searchesFor(userId: string): SearchRow[] {
    return db.query<SearchRow, [string]>("SELECT * FROM saved_searches WHERE user_id = ? ORDER BY created_at").all(userId);
  }

  function pushCountFor(userId: string): number {
    return db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?").get(userId)?.n ?? 0;
  }

  function mePayload(user: UserRow) {
    const searches = searchesFor(user.id);
    const mcpToken = db
      .query<{ token_hint: string; created_at: string; last_used_at: string | null }, [string]>(
        "SELECT token_hint, created_at, last_used_at FROM mcp_tokens WHERE user_id = ?",
      )
      .get(user.id);
    return {
      mcp: {
        endpoint: `${config.baseUrl}/mcp`,
        configured: Boolean(config.mcpApiKey),
        available: isPro(user) && Boolean(config.mcpApiKey),
        token: mcpToken ? { hint: mcpToken.token_hint, created_at: mcpToken.created_at, last_used_at: mcpToken.last_used_at } : null,
      },
      user: auth.publicUser(user),
      searches: searches.map((row) => ({ ...csv(row), feed_url: `${config.baseUrl}/feeds/${row.feed_token}.xml`, feed_path: `/feeds/${row.feed_token}.xml` })),
      push_subscriptions: pushCountFor(user.id),
      notifications: settingsFromUser(user),
      limits: { saved_searches: isPro(user) ? config.proSearchLimit : config.freeSearchLimit, email_alerts: isPro(user) },
      config_flags: { push: pushService.configured, email: emailService.configured, btcpay: btcpay.configured, mcp: Boolean(config.mcpApiKey) },
      pro_price_usd: config.btcpay.proPriceUsd,
    };
  }

  function scalar(sql: string, params: Array<string | number | null> = []): number {
    const row = db.query<{ n: number }, Array<string | number | null>>(sql).get(...params);
    return Number(row?.n ?? 0);
  }

  function recentEvents(limit = 15): EventRow[] {
    return db.query<EventRow, [number]>("SELECT * FROM events ORDER BY created_at DESC LIMIT ?").all(limit);
  }

  function buildStatus(): StatusData {
    const now = nowIso();
    const lastRun = backend.latestRun();
    const lastEvent = db
      .query<Pick<EventRow, "title" | "body" | "created_at" | "source">, []>(
        "SELECT title, body, created_at, source FROM events ORDER BY created_at DESC LIMIT 1",
      )
      .get();
    return {
      version: config.version,
      env: config.env,
      now,
      uptime_s: Math.floor((Date.now() - startedAt) / 1000),
      baseUrl: config.baseUrl,
      pro_price_usd: config.btcpay.proPriceUsd,
      markets: countMarkets(db),
      states: countStates(db),
      users: scalar("SELECT COUNT(*) AS n FROM users"),
      pro_users: scalar("SELECT COUNT(*) AS n FROM users WHERE pro_until IS NOT NULL AND pro_until > ?", [now]),
      passkeys: scalar("SELECT COUNT(*) AS n FROM credentials"),
      saved_searches: scalar("SELECT COUNT(*) AS n FROM saved_searches"),
      push_subscriptions: scalar("SELECT COUNT(*) AS n FROM push_subscriptions"),
      events: scalar("SELECT COUNT(*) AS n FROM events"),
      push_configured: pushService.configured,
      email_configured: emailService.configured,
      btcpay_configured: btcpay.configured,
      mcp_configured: Boolean(config.mcpApiKey),
      sync: {
        running: backend.running,
        last: lastRun
          ? {
              finished_at: lastRun.finished_at,
              ok: lastRun.ok,
              source: lastRun.source,
              fetched: lastRun.fetched,
              inserted: lastRun.inserted,
              updated: lastRun.updated,
              error: lastRun.error,
            }
          : null,
      },
      last_event: lastEvent ?? null,
    };
  }

  function dbSizeBytes(): number {
    let total = 0;
    for (const suffix of ["", "-wal", "-shm"]) {
      const file = `${config.dbPath}${suffix}`;
      try {
        if (config.dbPath !== ":memory:" && existsSync(file)) total += statSync(file).size;
      } catch {
        // ignore racing files
      }
    }
    return total;
  }

  function buildExposition(): string {
    const now = nowIso();
    const mem = process.memoryUsage();
    const lastSyncAt = db.query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = 'last_sync_at'").get("last_sync_at")?.value;
    const lastEvent = db.query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = 'last_pro_activation_at'").get("last_pro_activation_at")?.value;
    const gauges: GaugeSample[] = [
      { name: "fleamarketfinder_up", help: "1 when the web app is serving requests.", value: 1 },
      { name: "fleamarketfinder_info", help: "Build info.", value: 1, labels: { version: config.version, environment: config.env } },
      { name: "fleamarketfinder_uptime_seconds", help: "Process uptime in seconds.", value: metrics.uptimeSeconds() },
      { name: "fleamarketfinder_markets_total", help: "Flea markets in the SQLite index.", value: countMarkets(db) },
      { name: "fleamarketfinder_states_covered", help: "US states plus DC represented in the index.", value: countStates(db) },
      { name: "fleamarketfinder_users_total", help: "Passkey accounts.", value: scalar("SELECT COUNT(*) AS n FROM users") },
      { name: "fleamarketfinder_pro_users_total", help: "Users with active Pro.", value: scalar("SELECT COUNT(*) AS n FROM users WHERE pro_until IS NOT NULL AND pro_until > ?", [now]) },
      { name: "fleamarketfinder_passkeys_total", help: "Registered WebAuthn credentials.", value: scalar("SELECT COUNT(*) AS n FROM credentials") },
      { name: "fleamarketfinder_saved_searches_total", help: "Saved searches across all users.", value: scalar("SELECT COUNT(*) AS n FROM saved_searches") },
      { name: "fleamarketfinder_push_subscriptions_total", help: "Stored Web Push subscriptions.", value: scalar("SELECT COUNT(*) AS n FROM push_subscriptions") },
      { name: "fleamarketfinder_events_total", help: "Notification events stored.", value: scalar("SELECT COUNT(*) AS n FROM events") },
      { name: "fleamarketfinder_last_sync_timestamp_seconds", help: "Unix timestamp of the last completed market sync (0 if never).", value: lastSyncAt ? Math.floor(new Date(lastSyncAt).getTime() / 1000) : 0 },
      { name: "fleamarketfinder_last_sync_success", help: "1 if the last sync succeeded, else 0.", value: backend.latestRun() ? (backend.latestRun()!.ok === 1 ? 1 : 0) : 0 },
      { name: "fleamarketfinder_last_pro_activation_timestamp_seconds", help: "Unix timestamp of the last Pro activation (0 if none).", value: lastEvent ? Math.floor(new Date(lastEvent).getTime() / 1000) : 0 },
      { name: "fleamarketfinder_component_enabled", help: "Whether an optional component is configured (1) or not (0).", value: pushService.configured ? 1 : 0, labels: { component: "push" } },
      { name: "fleamarketfinder_component_enabled", help: "Whether an optional component is configured (1) or not (0).", value: emailService.configured ? 1 : 0, labels: { component: "email" } },
      { name: "fleamarketfinder_component_enabled", help: "Whether an optional component is configured (1) or not (0).", value: btcpay.configured ? 1 : 0, labels: { component: "btcpay" } },
      { name: "fleamarketfinder_component_enabled", help: "Whether an optional component is configured (1) or not (0).", value: config.mcpApiKey ? 1 : 0, labels: { component: "mcp" } },
      { name: "fleamarketfinder_process_resident_memory_bytes", help: "Resident set size reported by the runtime.", value: mem.rss },
      { name: "fleamarketfinder_process_heap_bytes", help: "JavaScript heap used.", value: mem.heapUsed },
      { name: "fleamarketfinder_db_size_bytes", help: "SQLite database size including WAL/SHM.", value: dbSizeBytes() },
    ];
    const rows = db
      .query<{ channel: string; status: string; n: number }, []>(
        "SELECT channel, status, COUNT(*) AS n FROM notification_deliveries GROUP BY channel, status",
      )
      .all();
    const base = metrics.render(gauges);
    const extra = rows
      .map((row) => `fleamarketfinder_notification_deliveries_total{channel="${row.channel}",status="${row.status}"} ${row.n}`)
      .join("\n");
    return `${base}# HELP fleamarketfinder_notification_deliveries_total Delivery attempts stored, by channel and status.\n# TYPE fleamarketfinder_notification_deliveries_total gauge\n${extra}\n`;
  }

  async function serveStatic(req: Request, path: string): Promise<Response | null> {
    let decoded: string;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      return null;
    }
    const relative = decoded.replace(/^\/+/, "");
    if (!relative || relative.includes("..") || relative.includes("\\") || relative.includes("\0")) return null;
    const filePath = join(PUBLIC_DIR, relative);
    if (!filePath.startsWith(`${PUBLIC_DIR}/`)) return null;
    const file = Bun.file(filePath);
    if (!(await file.exists())) return null;
    const ext = relative.slice(relative.lastIndexOf("."));
    const cacheControl = relative.startsWith("vendor/")
      ? "public, max-age=31536000, immutable"
      : relative.startsWith("assets/")
        ? "public, max-age=300"
        : "public, max-age=300";
    const headers: Record<string, string> = {
      "content-type": MIME[ext] ?? "application/octet-stream",
      "cache-control": relative === "sw.js" ? SERVICE_WORKER_HEADERS["cache-control"] : cacheControl,
    };
    if (relative === "sw.js") headers["service-worker-allowed"] = "/";
    return new Response(req.method === "HEAD" ? null : file, { headers });
  }

  async function sendPage(req: Request, file: string, headers: Record<string, string>): Promise<Response> {
    const path = join(PUBLIC_DIR, file);
    if (!(await Bun.file(path).exists())) return text("Page not found", 404);
    return new Response(req.method === "HEAD" ? null : await Bun.file(path).text(), {
      headers: { "content-type": "text/html; charset=utf-8", ...headers },
    });
  }

  function adminOverview() {
    const now = nowIso();
    const users = db
      .query<
        { id: string; email: string; name: string; role: string; pro_until: string | null; created_at: string; passkeys: number; searches: number; push_subscriptions: number },
        []
      >(
        `SELECT u.id, u.email, u.name, u.role, u.pro_until, u.created_at,
           (SELECT COUNT(*) FROM credentials c WHERE c.user_id = u.id) AS passkeys,
           (SELECT COUNT(*) FROM saved_searches s WHERE s.user_id = u.id) AS searches,
           (SELECT COUNT(*) FROM push_subscriptions p WHERE p.user_id = u.id) AS push_subscriptions
         FROM users u ORDER BY u.created_at DESC LIMIT 100`,
      )
      .all()
      .map((user) => ({ ...user, email: contactEmail(user), pro: isPro({ pro_until: user.pro_until }) }));
    const payments = db
      .query<Record<string, unknown>, []>(
        `SELECT p.order_id, p.user_id, u.email, p.plan, p.amount, p.currency, p.status, p.credited_at, p.created_at, p.updated_at
         FROM payments p JOIN users u ON u.id = p.user_id ORDER BY p.created_at DESC LIMIT 50`,
      )
      .all();
    const deliveries = db
      .query<{ channel: string; status: string; n: number }, []>(
        "SELECT channel, status, COUNT(*) AS n FROM notification_deliveries GROUP BY channel, status",
      )
      .all();
    return {
      generated_at: now,
      base_url: config.baseUrl,
      counts: {
        markets: countMarkets(db),
        states: countStates(db),
        users: scalar("SELECT COUNT(*) AS n FROM users"),
        admins: scalar("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'"),
        pro_users: scalar("SELECT COUNT(*) AS n FROM users WHERE pro_until IS NOT NULL AND pro_until > ?", [now]),
        passkeys: scalar("SELECT COUNT(*) AS n FROM credentials"),
        saved_searches: scalar("SELECT COUNT(*) AS n FROM saved_searches"),
        push_subscriptions: scalar("SELECT COUNT(*) AS n FROM push_subscriptions"),
        events: scalar("SELECT COUNT(*) AS n FROM events"),
        payments_settled: scalar("SELECT COUNT(*) AS n FROM payments WHERE credited_at IS NOT NULL"),
        payments_pending: scalar("SELECT COUNT(*) AS n FROM payments WHERE credited_at IS NULL AND status NOT IN ('Expired', 'Invalid')"),
      },
      components: {
        push: pushService.configured,
        email: emailService.configured,
        smtp_mode: emailService.mode,
        btcpay: btcpay.configured,
        mcp: Boolean(config.mcpApiKey),
        osm_sync: config.osm.enabled,
        vapid_public_key: config.vapid.publicKey,
      },
      sync: {
        running: backend.running,
        enabled: config.osm.enabled,
        last_run: backend.latestRun(),
      },
      deliveries,
      recent_events: recentEvents(20),
      recent_users: users,
      recent_payments: payments,
      pro_price_usd: config.btcpay.proPriceUsd,
      pro_days: config.btcpay.proDays,
    };
  }

  function marketsPayload(zipRaw: unknown, milesRaw: unknown, limitRaw: unknown) {
    const zip = normalizeZip(String(zipRaw ?? ""));
    if (!zip) throw new HttpError(400, "invalid_zip", "Enter a 5-digit US ZIP code.");
    const miles = parseMiles(milesRaw === undefined || milesRaw === "" ? 50 : milesRaw, 50);
    if (miles === null) throw new HttpError(400, "invalid_miles", "Miles must be a whole number between 1 and 500.");
    const parsedLimit = limitRaw === undefined || limitRaw === "" ? 50 : Number.parseInt(String(limitRaw), 10);
    const limit = Number.isFinite(parsedLimit) ? Math.min(200, Math.max(1, parsedLimit)) : 50;
    metrics.increment("fleamarketfinder_search_requests_total", "Market search requests.");
    const result = searchMarkets(db, zip, miles, limit);
    if (!result) throw new HttpError(404, "zip_not_found", "That ZIP code was not found in the US ZIP database.");
    return {
      query: { zip, miles, limit },
      center: result.center,
      count: result.count,
      returned: result.markets.length,
      markets: result.markets.map((market) => presentMarket(market, config.baseUrl)),
      rss_url: `${config.baseUrl}/rss?zip=${zip}&miles=${miles}`,
      generated_at: nowIso(),
    };
  }

  function rssResponse(zip: string, miles: number, options: { token?: string; title?: string } = {}): Response {
    const result = searchMarkets(db, zip, miles, 500);
    if (!result) return text("ZIP code not found.", 404);
    metrics.increment("fleamarketfinder_rss_requests_total", "RSS feed requests.", { kind: options.token ? "saved" : "query" });
    const body = renderRss({
      origin: config.baseUrl,
      zip,
      miles,
      center: result.center,
      markets: result.markets,
      feedToken: options.token,
      feedTitle: options.title || undefined,
    });
    return text(body, 200, "application/rss+xml; charset=utf-8", {
      "cache-control": "public, max-age=300",
      "x-content-type-options": "nosniff",
    });
  }

  async function handleAuth(req: Request, path: string): Promise<Response | null> {
    if (path === "/api/auth/register/options" && req.method === "POST") {
      checkRate("auth", req, 30);
      const body = await readJson(req);
      const result = await auth.beginRegistration(body);
      return json({ options: result.options }, 200, { "set-cookie": result.cookie });
    }
    if (path === "/api/auth/register/verify" && req.method === "POST") {
      checkRate("auth", req, 30);
      const body = await readJson<{ response?: RegistrationResponseJSON }>(req);
      if (!body.response || typeof body.response !== "object") throw new HttpError(400, "invalid_response", "Missing passkey response.");
      const result = await auth.finishRegistration(body.response, req);
      return json({ user: auth.publicUser(result.user) }, 201, { "set-cookie": result.cookie });
    }
    if (path === "/api/auth/login/options" && req.method === "POST") {
      checkRate("auth", req, 30);
      const body = await readJson(req);
      const result = await auth.beginLogin(body);
      return json({ options: result.options }, 200, { "set-cookie": result.cookie });
    }
    if (path === "/api/auth/login/verify" && req.method === "POST") {
      checkRate("auth", req, 30);
      const body = await readJson<{ response?: AuthenticationResponseJSON }>(req);
      if (!body.response || typeof body.response !== "object") throw new HttpError(400, "invalid_response", "Missing passkey response.");
      const result = await auth.finishLogin(body.response, req);
      return json({ user: auth.publicUser(result.user) }, 200, { "set-cookie": result.cookie });
    }
    if (path === "/api/auth/logout" && req.method === "POST") {
      auth.destroySessionByRequest(req);
      return json({ ok: true }, 200, { "set-cookie": auth.clearCookie("fmf_session") });
    }
    return null;
  }

  function searchWithFeed(row: SearchRow) {
    return {
      ...csv(row),
      feed_url: `${config.baseUrl}/feeds/${row.feed_token}.xml`,
      feed_path: `/feeds/${row.feed_token}.xml`,
    };
  }

  function parseSearchFields(body: Record<string, unknown>, requireCore: boolean) {
    const out: { label?: string; zip?: string; miles?: number; email_alerts?: boolean } = {};
    if (requireCore || body.label !== undefined) out.label = cleanText(body.label, 60);
    if (requireCore || body.zip !== undefined) {
      const zip = normalizeZip(String(body.zip ?? ""));
      if (!zip) throw new HttpError(400, "invalid_zip", "Enter a 5-digit US ZIP code.");
      if (!lookupZip(zip)) throw new HttpError(404, "zip_not_found", "That ZIP code was not found in the US ZIP database.");
      out.zip = zip;
    }
    if (requireCore || body.miles !== undefined) {
      const miles = parseMiles(body.miles, 25);
      if (miles === null) throw new HttpError(400, "invalid_miles", "Miles must be a whole number between 1 and 500.");
      out.miles = miles;
    }
    if (requireCore || body.email_alerts !== undefined) {
      out.email_alerts = body.email_alerts === true || body.email_alerts === 1 || body.email_alerts === "true";
    }
    return out;
  }

  async function handleSearches(req: Request, path: string): Promise<Response | null> {
    if (path === "/api/searches" && req.method === "GET") {
      const user = requireUser(req);
      return json({ searches: searchesFor(user.id).map(searchWithFeed), limits: mePayload(user).limits });
    }
    if (path === "/api/searches" && req.method === "POST") {
      const user = requireUser(req);
      const body = await readJson(req);
      const fields = parseSearchFields(body, true);
      const pro = isPro(user);
      const existing = searchesFor(user.id);
      const limit = pro ? config.proSearchLimit : config.freeSearchLimit;
      if (existing.length >= limit) {
        throw new HttpError(403, "search_limit", pro ? `Pro accounts can save up to ${limit} searches.` : `Free accounts can save up to ${limit} searches. Upgrade to Pro for ${config.proSearchLimit}.`);
      }
      if (fields.email_alerts && !pro) throw new HttpError(403, "pro_required", "Email alerts are a Pro feature. Upgrade to turn them on.");
      if (fields.email_alerts && !contactEmail(user)) throw new HttpError(400, "email_required", "Add an email address for Pro alerts before turning on email alerts.");
      const id = crypto.randomUUID();
      const feedToken = randomToken(18);
      db.query("INSERT INTO saved_searches (id, user_id, label, zip, miles, email_alerts, feed_token, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
        id,
        user.id,
        fields.label ?? "",
        fields.zip!,
        fields.miles!,
        fields.email_alerts ? 1 : 0,
        feedToken,
        nowIso(),
      );
      metrics.increment("fleamarketfinder_saved_searches_created_total", "Saved searches created.");
      const row = db.query<SearchRow, [string]>("SELECT * FROM saved_searches WHERE id = ?").get(id)!;
      return json({ search: searchWithFeed(row) }, 201);
    }
    const match = /^\/api\/searches\/([A-Za-z0-9-]+)$/.exec(path);
    if (match && (req.method === "PATCH" || req.method === "DELETE")) {
      const user = requireUser(req);
      const row = db.query<SearchRow, [string]>("SELECT * FROM saved_searches WHERE id = ?").get(match[1]);
      if (!row || row.user_id !== user.id) throw new HttpError(404, "search_not_found", "Saved search not found.");
      if (req.method === "DELETE") {
        db.query("DELETE FROM saved_searches WHERE id = ?").run(row.id);
        return json({ ok: true });
      }
      const body = await readJson(req);
      const fields = parseSearchFields(body, false);
      if (fields.email_alerts && !isPro(user)) throw new HttpError(403, "pro_required", "Email alerts are a Pro feature. Upgrade to turn them on.");
      if (fields.email_alerts && !contactEmail(user)) throw new HttpError(400, "email_required", "Add an email address for Pro alerts before turning on email alerts.");
      db.query("UPDATE saved_searches SET label = ?, zip = ?, miles = ?, email_alerts = ? WHERE id = ?").run(
        fields.label ?? row.label,
        fields.zip ?? row.zip,
        fields.miles ?? row.miles,
        fields.email_alerts === undefined ? row.email_alerts : fields.email_alerts ? 1 : 0,
        row.id,
      );
      const updated = db.query<SearchRow, [string]>("SELECT * FROM saved_searches WHERE id = ?").get(row.id)!;
      return json({ search: searchWithFeed(updated) });
    }
    const testMatch = /^\/api\/searches\/([A-Za-z0-9-]+)\/test-email$/.exec(path);
    if (testMatch && req.method === "POST") {
      checkRate("email-test", req, 10);
      const user = requireUser(req);
      const row = db.query<SearchRow, [string]>("SELECT * FROM saved_searches WHERE id = ?").get(testMatch[1]);
      if (!row || row.user_id !== user.id) throw new HttpError(404, "search_not_found", "Saved search not found.");
      await notifications.sendTestEmail(user, row);
      return json({ ok: true });
    }
    return null;
  }

  async function handlePush(req: Request, path: string): Promise<Response | null> {
    if (path === "/api/push/key" && req.method === "GET") {
      return json({ enabled: pushService.configured, publicKey: pushService.configured ? config.vapid.publicKey : "" });
    }
    if (path === "/api/push/subscribe" && req.method === "POST") {
      checkRate("push", req, 60);
      const user = requireUser(req);
      if (!pushService.configured) throw new HttpError(503, "push_not_configured", pushService.disabledReason);
      const body = await readJson<{ subscription?: { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } }>(req);
      const sub = body.subscription;
      const endpoint = typeof sub?.endpoint === "string" ? sub.endpoint.trim() : "";
      const p256dh = typeof sub?.keys?.p256dh === "string" ? sub.keys.p256dh : "";
      const authKey = typeof sub?.keys?.auth === "string" ? sub.keys.auth : "";
      if (!endpoint || endpoint.length > 2048 || p256dh.length < 16 || p256dh.length > 512 || authKey.length < 8 || authKey.length > 256) {
        throw new HttpError(400, "invalid_subscription", "That push subscription is incomplete.");
      }
      let endpointUrl: URL;
      try {
        endpointUrl = new URL(endpoint);
      } catch {
        throw new HttpError(400, "invalid_subscription", "That push endpoint is not a valid URL.");
      }
      if (endpointUrl.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(endpointUrl.hostname)) {
        throw new HttpError(400, "invalid_subscription", "Push endpoints must use HTTPS.");
      }
      const count = pushCountFor(user.id);
      const existing = db.query<{ id: number }, [string]>("SELECT id FROM push_subscriptions WHERE endpoint = ?").get(endpoint);
      if (!existing && count >= 10) throw new HttpError(400, "too_many_subscriptions", "This account already has the maximum of 10 push devices.");
      db.query(
        `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, user_agent = excluded.user_agent, failure_count = 0`,
      ).run(user.id, endpoint, p256dh, authKey, (req.headers.get("user-agent") ?? "").slice(0, 250), nowIso());
      return json({ ok: true, subscriptions: pushCountFor(user.id) }, 201);
    }
    if (path === "/api/push/unsubscribe" && req.method === "POST") {
      const user = requireUser(req);
      const body = await readJson<{ endpoint?: unknown }>(req);
      const endpoint = String(body.endpoint ?? "");
      if (endpoint) db.query("DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?").run(user.id, endpoint);
      return json({ ok: true, subscriptions: pushCountFor(user.id) });
    }
    if (path === "/api/push/test" && req.method === "POST") {
      checkRate("push-test", req, 10);
      const user = requireUser(req);
      const result = await notifications.sendTestPush(user.id);
      if (result.sent === 0) throw new HttpError(400, "no_push_subscription", "Enable web push on this device first.");
      return json({ ok: true, ...result });
    }
    return null;
  }

  async function handlePro(req: Request, url: URL, path: string): Promise<Response | null> {
    if (path === "/api/pro/email" && req.method === "POST") {
      checkRate("email-setup", req, 20);
      const user = requireUser(req);
      if (!isPro(user)) throw new HttpError(403, "pro_required", "Email alerts are a Pro feature. Upgrade to add an alert email.");
      const body = await readJson<{ email?: unknown }>(req);
      const email = String(body.email ?? "").trim().toLowerCase();
      if (!isValidEmail(email)) throw new HttpError(400, "invalid_email", "Enter a valid email address.");
      const existing = db
        .query<{ id: string }, [string, string]>("SELECT id FROM users WHERE email = ? COLLATE NOCASE AND id != ?")
        .get(email, user.id);
      if (existing) throw new HttpError(409, "email_in_use", "That email is already used by another account.");
      db.query("UPDATE users SET email = ?, updated_at = ? WHERE id = ?").run(email, nowIso(), user.id);
      metrics.increment("fleamarketfinder_alert_emails_saved_total", "Pro alert emails saved by users.");
      return json({ user: auth.publicUser(auth.getUserById(user.id)!) });
    }
    if (path === "/api/pro/checkout" && req.method === "POST") {
      checkRate("checkout", req, 20);
      const user = requireUser(req);
      const body = await readJson<{ plan?: unknown }>(req);
      const result = await btcpay.createInvoice(user, typeof body.plan === "string" ? body.plan : "pro_yearly");
      return json(result, 201);
    }
    if (path === "/api/pro/orders" && req.method === "GET") {
      const user = requireUser(req);
      return json({ orders: btcpay.ordersForUser(user.id) });
    }
    if (path === "/api/pro/mcp-token" && req.method === "POST") {
      checkRate("mcp-token", req, 20);
      const user = requireUser(req);
      if (!isPro(user)) throw new HttpError(403, "pro_required", "MCP access is a Pro feature. Upgrade to generate a personal MCP token.");
      if (!config.mcpApiKey) throw new HttpError(503, "mcp_not_configured", "The MCP server is not enabled on this deployment.");
      const token = `fmf_pro_${randomToken(24)}`;
      const now = nowIso();
      const hint = `${token.slice(0, 12)}…`;
      db.query(
        `INSERT INTO mcp_tokens (user_id, token_hash, token_hint, created_at, last_used_at) VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT(user_id) DO UPDATE SET token_hash = excluded.token_hash, token_hint = excluded.token_hint, created_at = excluded.created_at, last_used_at = NULL`,
      ).run(user.id, sha256Hex(token), hint, now);
      metrics.increment("fleamarketfinder_mcp_tokens_created_total", "Pro MCP tokens generated or rotated.");
      return json(
        {
          token,
          hint,
          endpoint: `${config.baseUrl}/mcp`,
          created_at: now,
          notice: "Copy this token now. Only a hash is stored; rotate it to get a new one if you lose it. It can search markets, read events and send events to your own notifications.",
        },
        201,
      );
    }
    if (path === "/api/pro/status" && req.method === "GET") {
      const user = requireUser(req);
      const orderId = cleanText(url.searchParams.get("order"), 80);
      if (!orderId) throw new HttpError(400, "missing_order", "Pass an order id.");
      const row = await btcpay.getOrderForUser(orderId, user.id);
      if (!row) throw new HttpError(404, "order_not_found", "Order not found.");
      const fresh = auth.getUserById(user.id)!;
      return json({ order: publicOrder(row), user: auth.publicUser(fresh) });
    }
    return null;
  }

  async function handleAdmin(req: Request, path: string): Promise<Response | null> {
    if (path === "/api/admin/setup-status" && req.method === "GET") {
      checkRate("admin-status", req, 60);
      const admins = auth.adminCount();
      return json({ setup_required: admins === 0, admin_configured: admins > 0 });
    }
    if (path === "/api/admin/setup/options" && req.method === "POST") {
      checkRate("admin-setup", req, 20);
      const body = await readJson(req);
      const result = await auth.beginAdminRegistration(body);
      return json({ options: result.options }, 200, { "set-cookie": result.cookie });
    }
    if (path === "/api/admin/setup/verify" && req.method === "POST") {
      checkRate("admin-setup", req, 20);
      const body = await readJson<{ response?: RegistrationResponseJSON }>(req);
      if (!body.response || typeof body.response !== "object") throw new HttpError(400, "invalid_response", "Missing passkey response.");
      const result = await auth.finishAdminRegistration(body.response, req);
      return json({ user: auth.publicUser(result.user) }, 201, { "set-cookie": result.cookie });
    }
    if (!path.startsWith("/api/admin/")) return null;
    const admin = requireAdmin(req);
    if (path === "/api/admin/overview" && req.method === "GET") {
      return json(adminOverview());
    }
    if (path === "/api/admin/sync" && req.method === "POST") {
      checkRate("admin-sync", req, 6);
      if (!config.osm.enabled) throw new HttpError(503, "sync_disabled", "Live OSM sync is disabled. Set OSM_SYNC_ENABLED=true to enable it.");
      const summary = await backend.sync("manual");
      metrics.increment("fleamarketfinder_admin_actions_total", "Admin dashboard actions.", { action: "sync", actor: admin.email });
      return json({ result: summary, overview: adminOverview() });
    }
    if (path === "/api/admin/notifications/run" && req.method === "POST") {
      checkRate("admin-notifications", req, 60);
      const result = await notifications.runNotificationScheduler();
      metrics.increment("fleamarketfinder_admin_actions_total", "Admin dashboard actions.", { action: "run_notifications", actor: admin.email });
      return json({ result, overview: adminOverview() });
    }
    if (path === "/api/admin/events" && req.method === "POST") {
      checkRate("admin-events", req, 30);
      const body = await readJson(req);
      const title = cleanText(body.title, 140);
      const message = cleanText(body.body, 1200);
      if (!title || !message) throw new HttpError(400, "invalid_event", "An event needs a title and a message.");
      let targetZip: string | null = null;
      let targetMiles: number | null = null;
      if (body.target_zip !== undefined && body.target_zip !== null && String(body.target_zip).trim() !== "") {
        targetZip = normalizeZip(String(body.target_zip));
        if (!targetZip) throw new HttpError(400, "invalid_zip", "Target ZIP must be 5 digits.");
        if (!lookupZip(targetZip)) throw new HttpError(404, "zip_not_found", "Target ZIP was not found.");
        targetMiles = parseMiles(body.target_miles, 50);
        if (targetMiles === null) throw new HttpError(400, "invalid_miles", "Target miles must be between 1 and 500.");
      }
      const urlPath = typeof body.url === "string" ? body.url.trim() : "/";
      const result = await notifications.dispatchAnnouncement({
        title,
        body: message,
        url: urlPath || "/",
        type: "announcement",
        source: "admin",
        target_zip: targetZip,
        target_miles: targetMiles,
      });
      metrics.increment("fleamarketfinder_admin_actions_total", "Admin dashboard actions.", { action: "send_event", actor: admin.email });
      return json({ result }, 201);
    }
    const proMatch = /^\/api\/admin\/users\/([A-Za-z0-9-]+)\/pro$/.exec(path);
    if (proMatch && req.method === "POST") {
      const body = await readJson<{ action?: unknown; days?: unknown }>(req);
      const target = auth.getUserById(proMatch[1]);
      if (!target) throw new HttpError(404, "user_not_found", "User not found.");
      if (body.action === "revoke") {
        db.query("UPDATE users SET pro_until = NULL, updated_at = ? WHERE id = ?").run(nowIso(), target.id);
      } else {
        const days = Math.min(3660, Math.max(1, Number.parseInt(String(body.days ?? "30"), 10) || 30));
        const base = Math.max(Date.now(), target.pro_until ? new Date(target.pro_until).getTime() : 0);
        const until = new Date(base + days * 86400 * 1000).toISOString();
        db.query("UPDATE users SET pro_until = ?, updated_at = ? WHERE id = ?").run(until, nowIso(), target.id);
      }
      metrics.increment("fleamarketfinder_admin_actions_total", "Admin dashboard actions.", { action: "update_pro", actor: admin.email });
      return json({ user: auth.publicUser(auth.getUserById(target.id)!) });
    }
    throw new HttpError(404, "not_found", "Admin endpoint not found.");
  }

  async function handleWebhook(req: Request): Promise<Response> {
    checkRate("btcpay-webhook", req, 120);
    const raw = await req.text();
    if (raw.length > 128 * 1024) throw new HttpError(413, "payload_too_large", "Webhook body is too large.");
    const result = await btcpay.handleWebhook(raw, req.headers.get("btcpay-sig"));
    return json(result);
  }

  function routeLabel(path: string): string {
    if (path.startsWith("/api/auth/")) return path;
    if (/^\/api\/searches\/[^/]+\/test-email$/.test(path)) return "/api/searches/:id/test-email";
    if (/^\/api\/searches\/[^/]+$/.test(path)) return "/api/searches/:id";
    if (/^\/api\/admin\/users\/[^/]+\/pro$/.test(path)) return "/api/admin/users/:id/pro";
    if (/^\/feeds\/[^/]+\.xml$/.test(path)) return "/feeds/:token.xml";
    if (path.startsWith("/assets/")) return "/assets/*";
    if (path.startsWith("/vendor/")) return "/vendor/*";
    return path;
  }

  function originAllowed(req: Request): boolean {
    const origin = req.headers.get("origin");
    if (!origin) return true;
    try {
      return new URL(origin).origin === new URL(config.baseUrl).origin;
    } catch {
      return false;
    }
  }

  async function dispatch(req: Request, url: URL, path: string, method: string): Promise<Response> {
    if (path === "/mcp" && (method === "POST" || method === "GET" || method === "DELETE")) {
      checkRate("mcp", req, 120);
      return handleMcp(req, { db, config, metrics, notifications, auth, getStatus: buildStatus });
    }

    if ((method === "GET" || method === "HEAD") && (path === "/" || path === "/index.html")) {
      return sendPage(req, "index.html", { "cache-control": "public, max-age=60" });
    }
    if ((method === "GET" || method === "HEAD") && path === "/admin") {
      // The admin page handles its own sign-in / first-time setup. No other page links here.
      return sendPage(req, "admin.html", { "cache-control": "private, no-store", vary: "Cookie" });
    }
    if (method === "GET" || method === "HEAD") {
      const isStatic =
        path === "/sw.js" ||
        path === "/manifest.webmanifest" ||
        path === "/favicon.ico" ||
        path === "/favicon.svg" ||
        /^\/(icon-192|icon-512|badge-72|apple-touch-icon|og-image)\.png$/.test(path) ||
        path.startsWith("/vendor/") ||
        path.startsWith("/icons/") ||
        path.startsWith("/assets/");
      if (isStatic) {
        const file = await serveStatic(req, path);
        if (file) return file;
      }
    }

    if (path === "/healthz" && method === "GET") {
      const status = buildStatus();
      return json({
        ok: true,
        app: "fleamarketfinder",
        version: status.version,
        uptime_s: status.uptime_s,
        markets: status.markets,
        last_sync_at: status.sync.last?.finished_at ?? null,
        sync_running: status.sync.running,
        components: { push: status.push_configured, email: status.email_configured, btcpay: status.btcpay_configured, mcp: status.mcp_configured },
        timestamp: nowIso(),
      });
    }
    if (path === "/api/status" && method === "GET") return json(buildStatus());
    if (path === "/api/markets" && method === "GET") {
      return json(marketsPayload(url.searchParams.get("zip"), url.searchParams.get("miles"), url.searchParams.get("limit")));
    }
    if ((path === "/rss" || path === "/rss.xml") && method === "GET") {
      const zip = normalizeZip(String(url.searchParams.get("zip") ?? ""));
      const miles = parseMiles(url.searchParams.get("miles") ?? "25", 25);
      if (!zip) return text("Enter a valid 5-digit US ZIP code: /rss?zip=90210&miles=25\n", 400);
      if (miles === null) return text("Miles must be between 1 and 500.\n", 400);
      return rssResponse(zip, miles);
    }
    const feedMatch = /^\/feeds\/([A-Za-z0-9_-]+)\.xml$/.exec(path);
    if (feedMatch && method === "GET") {
      const row = db.query<SearchRow, [string]>("SELECT * FROM saved_searches WHERE feed_token = ?").get(feedMatch[1]);
      if (!row) return text("RSS feed not found.\n", 404);
      return rssResponse(row.zip, row.miles, { token: row.feed_token, title: row.label || undefined });
    }
    if (path === "/status" && method === "GET") {
      return text(renderStatusPage(buildStatus()), 200, "text/html; charset=utf-8", {
        "cache-control": "public, max-age=30",
      });
    }
    if (path === "/sources" && method === "GET") {
      const curated = db
        .query<MarketRow, []>("SELECT * FROM markets WHERE source = 'curated' ORDER BY state, city, name")
        .all();
      return text(renderSourcesPage({ baseUrl: config.baseUrl, version: config.version }, curated), 200, "text/html; charset=utf-8", {
        "cache-control": "public, max-age=300",
      });
    }
    if (path === "/metrics" && method === "GET") {
      if (config.metricsToken) {
        const header = req.headers.get("authorization") || "";
        const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : url.searchParams.get("token") || "";
        if (!token || token !== config.metricsToken) {
          return text("Metrics require a bearer token.\n", 401, "text/plain; charset=utf-8", { "www-authenticate": 'Bearer realm="metrics"' });
        }
      }
      const exposition = buildExposition();
      const wantsHtml = url.searchParams.get("format") === "html" || (url.searchParams.get("format") !== "prometheus" && (req.headers.get("accept") || "").includes("text/html"));
      if (wantsHtml) {
        return text(renderMetricsPage(exposition, { version: config.version, now: nowIso(), baseUrl: config.baseUrl }), 200, "text/html; charset=utf-8", { "cache-control": "no-store" });
      }
      return text(exposition, 200, "text/plain; version=0.0.4; charset=utf-8", { "cache-control": "no-store" });
    }
    if (path === "/llms.txt" && method === "GET") {
      return text(renderLlmsTxt(buildStatus(), config.btcpay.proPriceUsd), 200, "text/plain; charset=utf-8", {
        "cache-control": "public, max-age=300",
      });
    }
    if (path === "/robots.txt" && method === "GET") return text(renderRobotsTxt(config.baseUrl), 200, "text/plain; charset=utf-8");
    if (path === "/humans.txt" && method === "GET") return text(renderHumansTxt(config.baseUrl), 200, "text/plain; charset=utf-8", { "cache-control": "public, max-age=300" });
    if (path === "/sitemap.xml" && method === "GET") return text(renderSitemapXml(config.baseUrl), 200, "application/xml; charset=utf-8");

    const authResponse = await handleAuth(req, path);
    if (authResponse) return authResponse;
    if (path === "/api/me" && method === "GET") {
      const user = requireUser(req);
      return json(mePayload(user));
    }
    if (path === "/api/settings/notifications" && method === "GET") {
      const user = requireUser(req);
      return json({ settings: notifications.getNotificationSettings(user.id) });
    }
    if (path === "/api/settings/notifications" && method === "PATCH") {
      checkRate("settings", req, 60);
      const user = requireUser(req);
      const body = await readJson(req);
      return json({ settings: notifications.updateNotificationSettings(user.id, body) });
    }
    const searchesResponse = await handleSearches(req, path);
    if (searchesResponse) return searchesResponse;
    const pushResponse = await handlePush(req, path);
    if (pushResponse) return pushResponse;
    const proResponse = await handlePro(req, url, path);
    if (proResponse) return proResponse;
    if (path === "/api/btcpay/webhook" && method === "POST") return handleWebhook(req);
    const adminResponse = await handleAdmin(req, path);
    if (adminResponse) return adminResponse;

    if (path.startsWith("/api/")) throw new HttpError(404, "not_found", "API endpoint not found.");
    if (method === "GET" || method === "HEAD") {
      return text(
        `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Not found · Flea Market Finder</title></head><body style="font-family:system-ui;background:#f7f1e3;color:#1f2a24;padding:48px"><h1>404 - page not found</h1><p><a href="/" style="color:#2f6b63">Back to Flea Market Finder</a></p></body></html>`,
        404,
        "text/html; charset=utf-8",
      );
    }
    throw new HttpError(404, "not_found", "Endpoint not found.");
  }

  function harden(response: Response, path: string): Response {
    const headers = new Headers(response.headers);
    headers.set("x-content-type-options", "nosniff");
    headers.set("x-frame-options", "DENY");
    headers.set("referrer-policy", "strict-origin-when-cross-origin");
    headers.set("permissions-policy", "geolocation=(), camera=(), microphone=()");
    if (config.baseUrl.startsWith("https://")) {
      headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
    }
    if ((headers.get("content-type") || "").includes("text/html")) {
      headers.set(
        "content-security-policy",
        "default-src 'self'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
      );
    }
    if (path.startsWith("/api/") || path === "/admin") {
      headers.set("x-robots-tag", "noindex, nofollow");
    }
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }

  async function fetch(req: Request): Promise<Response> {
    const method = req.method.toUpperCase();
    const url = new URL(req.url);
    let path = url.pathname;
    if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
    const started = performance.now();
    let response: Response;
    try {
      if (
        ["POST", "PATCH", "PUT", "DELETE"].includes(method) &&
        path.startsWith("/api/") &&
        path !== "/api/btcpay/webhook" &&
        !originAllowed(req)
      ) {
        throw new HttpError(403, "invalid_origin", "Cross-origin request blocked.");
      }
      response = await dispatch(req, url, path, method);
    } catch (error) {
      response = errorResponse(error);
    }
    const elapsedMs = performance.now() - started;
    const route = routeLabel(path);
    const labels = { method, route, status: String(response.status) };
    metrics.increment("fleamarketfinder_http_requests_total", "HTTP requests handled, by method, route and status.", labels);
    metrics.increment("fleamarketfinder_http_request_duration_seconds_sum", "Total time spent handling HTTP requests.", { method, route }, elapsedMs / 1000);
    metrics.increment("fleamarketfinder_http_request_duration_seconds_count", "Number of timed HTTP requests.", { method, route });
    return harden(response, path);
  }

  function startBackground(): () => void {
    backend.startScheduler();
    const payTimer = setInterval(() => {
      void btcpay.refreshPending().catch((error) => console.error("[btcpay] poll failed:", error));
    }, 60_000);
    payTimer.unref?.();
    const cleanTimer = setInterval(() => auth.cleanup(), 3_600_000);
    cleanTimer.unref?.();
    // Market-open notifications: default 24h advance notice or daily/weekly digests.
    const notifyTimer = setInterval(() => {
      void notifications.runNotificationScheduler().catch((error) => console.error("[notifications] scheduler failed:", error));
    }, 5 * 60_000);
    notifyTimer.unref?.();
    const notifyStartup = setTimeout(() => {
      void notifications.runNotificationScheduler().catch((error) => console.error("[notifications] startup run failed:", error));
    }, 20_000);
    notifyStartup.unref?.();
    return () => {
      clearInterval(payTimer);
      clearInterval(cleanTimer);
      clearInterval(notifyTimer);
      clearTimeout(notifyStartup);
      backend.stopScheduler();
    };
  }

  return {
    config,
    db,
    metrics,
    auth,
    notifications,
    btcpay,
    backend,
    seeded,
    fetch,
    startBackground,
    close: () => {
      backend.stopScheduler();
      db.close();
    },
  };
}

export type App = ReturnType<typeof createApp>;
