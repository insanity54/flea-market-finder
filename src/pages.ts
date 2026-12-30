import { parseExposition } from "./metrics";
import { escapeHtml, formatDateShort } from "./util";

export type StatusData = {
  version: string;
  env: string;
  now: string;
  uptime_s: number;
  baseUrl: string;
  pro_price_usd: string;
  markets: number;
  states: number;
  users: number;
  pro_users: number;
  passkeys: number;
  saved_searches: number;
  push_subscriptions: number;
  events: number;
  push_configured: boolean;
  email_configured: boolean;
  btcpay_configured: boolean;
  mcp_configured: boolean;
  sync: {
    running: boolean;
    last: {
      finished_at: string | null;
      ok: number;
      source: string;
      fetched: number;
      inserted: number;
      updated: number;
      error: string;
    } | null;
  };
  last_event: { title: string; body: string; created_at: string; source: string } | null;
};

export function renderStatusPage(status: StatusData): string {
  const syncOk = status.sync.last ? status.sync.last.ok === 1 : status.markets > 0;
  const overall = status.markets > 0 ? (syncOk ? "operational" : "degraded") : "outage";
  const badgeClass = overall === "operational" ? "text-bg-success" : overall === "degraded" ? "text-bg-warning" : "text-bg-danger";
  const overallLabel = overall === "operational" ? "All systems operational" : overall === "degraded" ? "Degraded — using saved market index" : "Outage";
  const lastSync = status.sync.last;
  const syncSummary = lastSync
    ? `${lastSync.ok === 1 ? "Succeeded" : "Failed"} ${formatDateShort(lastSync.finished_at)} (${escapeHtml(lastSync.source)}): ${lastSync.fetched} fetched, ${lastSync.inserted} new, ${lastSync.updated} updated.${lastSync.error ? ` ${escapeHtml(lastSync.error)}` : ""}`
    : "No live sync has run yet. Serving the bundled OpenStreetMap snapshot.";
  const component = (name: string, ok: boolean, detail: string, stateLabel?: string) => `
      <div class="d-flex flex-wrap justify-content-between gap-2 py-3 border-bottom">
        <div><strong>${escapeHtml(name)}</strong><div class="small text-secondary">${detail}</div></div>
        <span class="badge ${ok ? "text-bg-success" : "text-bg-secondary"} align-self-start">${escapeHtml(stateLabel ?? (ok ? "Operational" : "Not configured"))}</span>
      </div>`;
  const sampleRss = `${status.baseUrl}/rss?zip=90210&miles=25`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="60">
<title>Status · Flea Market Finder</title>
<link rel="stylesheet" href="/vendor/bootstrap.min.css">
<style>
body{background:#f7f1e3;color:#1f2a24;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
.status-shell{max-width:860px}
.status-card{background:#fffdf7;border:1px solid #e2d7c3;border-radius:16px;box-shadow:0 10px 30px rgba(31,42,36,.06)}
h1,h2{font-family:Georgia,"Times New Roman",serif}
a{color:#2f6b63}
</style>
</head>
<body>
<main class="container status-shell py-5">
  <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-4">
    <a href="/" class="text-decoration-none fw-bold text-dark">← Flea Market Finder</a>
    <div class="small text-secondary">Checked ${escapeHtml(formatDateShort(status.now))} · refreshes every 60s</div>
  </div>
  <div class="status-card p-4 p-md-5">
    <div class="d-flex flex-wrap justify-content-between align-items-start gap-3 mb-3">
      <div>
        <div class="text-uppercase small fw-semibold text-secondary letter-spacing">Service status</div>
        <h1 class="h2 mb-0 mt-1">Flea Market Finder</h1>
      </div>
      <span class="badge ${badgeClass} fs-6 px-3 py-2">${escapeHtml(overallLabel)}</span>
    </div>
    <p class="text-secondary mb-4">ZIP-code flea market search, RSS feeds, status page and notifications for the whole United States.</p>
    <div class="row g-3 mb-4">
      <div class="col-6 col-md-3"><div class="border rounded-3 p-3 h-100"><div class="fs-4 fw-bold">${status.markets}</div><div class="small text-secondary">Markets indexed</div></div></div>
      <div class="col-6 col-md-3"><div class="border rounded-3 p-3 h-100"><div class="fs-4 fw-bold">${status.states}</div><div class="small text-secondary">States + DC</div></div></div>
      <div class="col-6 col-md-3"><div class="border rounded-3 p-3 h-100"><div class="fs-4 fw-bold">${status.users}</div><div class="small text-secondary">Passkey accounts</div></div></div>
      <div class="col-6 col-md-3"><div class="border rounded-3 p-3 h-100"><div class="fs-4 fw-bold">${status.events}</div><div class="small text-secondary">Events emitted</div></div></div>
    </div>
    <h2 class="h5 mb-2">Components</h2>
    <div class="mb-4">
      ${component("Web application & API", true, `Version ${escapeHtml(status.version)} · ${escapeHtml(status.env)} · up ${escapeHtml(status.uptime_s)}s`)}
      ${component("Market backend & index", syncOk, syncSummary, status.sync.running ? "Syncing" : undefined)}
      ${component("RSS feed generator", true, `<a href="${escapeHtml(sampleRss)}">Sample RSS feed</a> · per-ZIP feeds at <code>/rss?zip=90210&amp;miles=25</code>`)}
      ${component("Web push notifications", status.push_configured, `${status.push_subscriptions} active subscription${status.push_subscriptions === 1 ? "" : "s"} for signed-up users`)}
      ${component("Pro email alerts", status.email_configured, `${status.pro_users} Pro member${status.pro_users === 1 ? "" : "s"} · optional per saved search`)}
      ${component("MCP event server", status.mcp_configured, `Streamable HTTP at <code>/mcp</code> · event sending for connected agents`)}
      ${component("Bitcoin checkout (BTCPay)", status.btcpay_configured, "Pro subscriptions are billed in USD through btcpayserver.grimtech.net")}
    </div>
    <h2 class="h5 mb-2">Latest event</h2>
    <p class="mb-4">${
      status.last_event
        ? `<strong>${escapeHtml(status.last_event.title)}</strong> <span class="text-secondary small">· ${escapeHtml(formatDateShort(status.last_event.created_at))} · ${escapeHtml(status.last_event.source)}</span><br><span class="text-secondary">${escapeHtml(status.last_event.body)}</span>`
        : "No events have been sent yet. The first market sync or announcement will show up here."
    }</p>
    <div class="d-flex flex-wrap gap-3 small border-top pt-3">
      <a href="/">Search markets</a>
      <a href="/rss?zip=90210&amp;miles=25">RSS</a>
      <a href="/llms.txt">llms.txt</a>
      <a href="/metrics">Metrics</a>
      <a href="/healthz">Health JSON</a>
    </div>
  </div>
</main>
</body>
</html>`;
}

export function renderMetricsPage(exposition: string, status: { version: string; now: string }): string {
  const samples = parseExposition(exposition);
  const groups = new Map<string, typeof samples>();
  for (const sample of samples) {
    const list = groups.get(sample.name) ?? [];
    list.push(sample);
    groups.set(sample.name, list);
  }
  const rows = [...groups.entries()]
    .map(
      ([name, list]) => `
      <tr>
        <td><code>${escapeHtml(name)}</code></td>
        <td class="small text-secondary">${list.map((s) => `<div><code>${escapeHtml(s.labels || "—")}</code></div>`).join("")}</td>
        <td class="text-end font-monospace">${list.map((s) => `<div>${escapeHtml(s.value)}</div>`).join("")}</td>
      </tr>`,
    )
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Metrics · Flea Market Finder</title>
<link rel="stylesheet" href="/vendor/bootstrap.min.css">
<style>body{background:#f7f1e3;color:#1f2a24;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}.card{background:#fffdf7;border-color:#e2d7c3}h1{font-family:Georgia,"Times New Roman",serif}</style>
</head>
<body>
<main class="container py-5" style="max-width:980px">
  <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-4">
    <a href="/" class="text-decoration-none fw-bold text-dark">← Flea Market Finder</a>
    <span class="small text-secondary">Metrics snapshot ${escapeHtml(formatDateShort(status.now))}</span>
  </div>
  <div class="card shadow-sm">
    <div class="card-body p-4">
      <div class="d-flex flex-wrap justify-content-between align-items-start gap-2 mb-3">
        <div><h1 class="h3 mb-1">Prometheus metrics</h1><p class="text-secondary mb-0">Version ${escapeHtml(status.version)}. Scrape the text exposition at <code>/metrics</code>.</p></div>
        <a class="btn btn-outline-dark btn-sm" href="/metrics?format=prometheus">Raw exposition</a>
      </div>
      <div class="table-responsive">
        <table class="table table-sm align-middle mb-0">
          <thead><tr><th>Metric</th><th>Labels</th><th class="text-end">Value</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <p class="small text-secondary mt-3 mb-0">Prometheus scrape config: <code>metrics_path: /metrics</code>, no auth required (set <code>METRICS_TOKEN</code> to protect it).</p>
    </div>
  </div>
</main>
</body>
</html>`;
}

export function renderLlmsTxt(status: StatusData, proPrice: string): string {
  const base = status.baseUrl;
  return `# Flea Market Finder

> Find flea markets across the United States by ZIP code and mile radius. Get a live RSS feed, a plain HTML status page, web push alerts, optional Pro email alerts, and MCP event sending.

Canonical site: ${base}
Status page: ${base}/status
RSS feed: ${base}/rss?zip=90210&miles=25
Last updated: ${status.now}
Markets indexed: ${status.markets} across ${status.states} states + DC

## What this service does

- Search ${status.markets} flea markets by US ZIP code and radius (1–500 miles; common choices 10, 25, 50, 100, 250, 500).
- Generate an RSS 2.0 feed for any ZIP + radius search, or a private token feed for a saved search.
- Publish a human-readable HTML status page and machine-readable health JSON.
- Send Web Push notifications to signed-up passkey users when new markets match their saved searches.
- Offer a paid Pro plan ($${escapeHtml(proPrice)}/year, Bitcoin via BTCPay Server at https://btcpayserver.grimtech.net) with up to 10 saved searches and optional email alerts.
- Run a stateless MCP (Model Context Protocol) server for agent access and event sending.
- Provide Prometheus metrics at /metrics.

## Pages

- [Home](${base}/): interactive search, passkey account, saved searches, Pro checkout.
- [Status](${base}/status): simple HTML status page with component health, sync state and latest event.
- [Metrics](${base}/metrics): Prometheus metrics; send Accept: text/html for the human table, or scrape the default text exposition.
- [llms.txt](${base}/llms.txt): this file.
- [Admin](${base}/admin): passkey-protected admin dashboard (not available to anonymous users).
- [RSS example](${base}/rss?zip=90210&miles=25): RSS 2.0 for Beverly Hills, CA and 25 miles around it.
- [Health JSON](${base}/healthz): liveness and component configuration flags.

## JSON API

All API responses are JSON. No API key is needed for read-only market search.

- GET /api/markets?zip=90210&miles=25&limit=50
  Returns center (ZIP, city, state, lat/lon), count, markets sorted nearest first, and an rss_url.
  Each market: id, name, address, city, state, zip, lat, lon, distance_miles, schedule, website, phone, description, indoor, source, source_id.
  Errors: 400 invalid_zip / invalid_miles, 404 zip_not_found.
- GET /api/status: JSON snapshot used by the status page.
- GET /rss?zip=90210&miles=25: RSS 2.0 feed (XML, not JSON).
- GET /feeds/{feed_token}.xml: RSS feed for a saved search; the token is shown to its owner.

## Accounts and passkeys

Accounts are passwordless and use WebAuthn passkeys (discoverable credentials supported). No passwords are stored. Passkey endpoints are browser-oriented; the site's JavaScript calls them with the @simplewebauthn/browser package.

- POST /api/auth/register/options {email, name, admin_code?} → PublicKeyCredentialCreationOptions; sets a short-lived HttpOnly challenge cookie.
- POST /api/auth/register/verify {response} → creates the account and a session cookie.
- POST /api/auth/login/options {email} → PublicKeyCredentialRequestOptions.
- POST /api/auth/login/verify {response} → session cookie.
- POST /api/auth/logout, GET /api/me.
- Saved searches (session required): GET/POST /api/searches, PATCH/DELETE /api/searches/{id}.
- Web Push (session required): GET /api/push/key, POST /api/push/subscribe, POST /api/push/unsubscribe, POST /api/push/test.
- Sessions are HttpOnly, SameSite=Lax cookies valid for 30 days.
- Operator accounts: emails listed in ADMIN_EMAILS must also supply the private ADMIN_SIGNUP_CODE when registering. It is never published here. The /admin dashboard requires an admin passkey session.

## Pro plan

- Price: $${escapeHtml(proPrice)} USD per year, paid in Bitcoin through btcpayserver.grimtech.net.
- Includes: up to 10 saved searches and optional email alerts per saved search. Free accounts get 2 saved searches and Web Push.
- POST /api/pro/checkout (session) creates a BTCPay invoice and returns {order_id, checkout_link}. Open checkout_link to pay.
- GET /api/pro/status?order={order_id} (session) refreshes and returns payment state. Pro activates only when BTCPay reports Settled.
- GET /api/pro/orders (session) lists your orders.
- POST /api/btcpay/webhook receives BTCPay InvoiceSettled events (HMAC-SHA256 verified when configured).
- Email alerts are optional per saved search and require an active Pro account and a saved search with email_alerts=true.

## MCP server (event sending)

- Endpoint: ${base}/mcp (Streamable HTTP, stateless, JSON responses).
- Authentication: Authorization: Bearer <MCP_API_KEY>. Ask the operator for the key; it is never published here.
- Protocol: MCP JSON-RPC 2.0. Send Accept: application/json, text/event-stream.
- Tools:
  - find_flea_markets {zip, miles?, limit?} → nearest flea markets plus RSS URL.
  - get_status {} → current service snapshot.
  - list_recent_events {limit?} → latest notification events.
  - send_event {title, body, url?, target_zip?, target_miles?} → queues a notification event; sends Web Push to matching subscribers and email to matching Pro subscribers with alerts enabled.
- Example initialize request:
  curl -sS ${base}/mcp -H "Authorization: Bearer $MCP_API_KEY" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"example","version":"1.0"}}}'
- The backend also emits events automatically when its OpenStreetMap sync inserts new flea markets that fall inside saved searches.

## Data sources and attribution

- Flea market listings come from a bundled OpenStreetMap snapshot (© OpenStreetMap contributors, ODbL 1.0) plus curated entries.
- The backend refreshes listings from the Overpass API and stores them in SQLite. Always confirm hours and dates with the market before traveling.
- ZIP centroids come from the public zipcodes dataset (GeoNames / Creative Commons Attribution 4.0).

## Configuration notes for operators

- Secrets live in .env locally and in Coolify environment variables in production (never in git).
- Stack: Bun, bun:sqlite, Alpine.js, Bootstrap CSS, Web Push (VAPID), Nodemailer, @simplewebauthn/server, official MCP SDK, BTCPay Greenfield API.
- A misconfigured optional component (push/email/BTCPay/MCP) does not break search or RSS; the status page reports each component.

## Contact

Questions, corrections or takedown requests: contact@grimtech.net
`;
}

export function renderRobotsTxt(baseUrl: string): string {
  return ["User-agent: *", "Allow: /", "Disallow: /admin", "Disallow: /api/", `Sitemap: ${baseUrl}/sitemap.xml`, ""].join("\n");
}

export function renderSitemapXml(baseUrl: string): string {
  const urls = ["/", "/status", "/llms.txt", "/rss?zip=90210&miles=25"];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls
    .map((path) => `  <url><loc>${escapeHtml(baseUrl)}${escapeHtml(path)}</loc></url>`)
    .join("\n")}\n</urlset>\n`;
}
