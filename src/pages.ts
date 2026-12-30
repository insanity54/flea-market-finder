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
  const overallLabel = overall === "operational" ? "All systems operational" : overall === "degraded" ? "Degraded - using saved market index" : "Outage";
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
${ogMetaTags(status.baseUrl, "Flea Market Finder Status", "Live status and component health for Flea Market Finder.", "/status")}
<link rel="stylesheet" href="/vendor/bootstrap.min.css">
<link rel="stylesheet" href="/assets/app.css">
<style>
.status-shell{max-width:860px}
.status-card{background:var(--bs-body-bg);border:1px solid var(--bs-border-color);border-radius:var(--bs-border-radius-lg);box-shadow:var(--bs-box-shadow)}
</style>
</head>
<body>
<main class="container status-shell py-5">
  <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-4">
    <a href="/" class="text-decoration-none fw-bold text-dark"><svg class="myna-icon" aria-hidden="true"><use href="/vendor/mynaui-sprite.svg#mynaui-arrow-left"></use></svg> Flea Market Finder</a>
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
    <p class="text-secondary mb-4">ZIP-code flea market search, RSS feeds, status page and notifications for the United States, DC and US territories.</p>
    <div class="row g-3 mb-4">
      <div class="col-6 col-md-3"><div class="border rounded-3 p-3 h-100"><div class="fs-4 fw-bold">${status.markets}</div><div class="small text-secondary">Markets indexed</div></div></div>
      <div class="col-6 col-md-3"><div class="border rounded-3 p-3 h-100"><div class="fs-4 fw-bold">${status.states}</div><div class="small text-secondary">States, DC + territories</div></div></div>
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

export function renderMetricsPage(exposition: string, status: { version: string; now: string; baseUrl: string }): string {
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
        <td class="small text-secondary">${list.map((s) => `<div><code>${escapeHtml(s.labels || "-")}</code></div>`).join("")}</td>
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
${ogMetaTags(status.baseUrl, "Flea Market Finder Metrics", "Prometheus metrics for Flea Market Finder.", "/metrics")}
<link rel="stylesheet" href="/vendor/bootstrap.min.css">
<link rel="stylesheet" href="/assets/app.css">
</head>
<body>
<main class="container py-5" style="max-width:980px">
  <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-4">
    <a href="/" class="text-decoration-none fw-bold text-dark"><svg class="myna-icon" aria-hidden="true"><use href="/vendor/mynaui-sprite.svg#mynaui-arrow-left"></use></svg> Flea Market Finder</a>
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

> Find flea markets across the United States, DC and US territories by ZIP code and mile radius, with researched intel on when each market is open, entry and vendor costs, websites and social links. Get a live RSS feed, a plain HTML status page, advance market-open alerts, digests, optional Pro email alerts, and MCP event sending.

Canonical site: ${base}
Status page: ${base}/status
RSS feed: ${base}/rss?zip=90210&miles=25
Last updated: ${status.now}
Markets indexed: ${status.markets} across ${status.states} states/territory codes (50 states, DC, PR, GU, VI, AS, MP)

## What this service does

- Search ${status.markets} flea markets by US ZIP code and radius (1-500 miles; common choices 10, 25, 50, 100, 250, 500).
- Each listing carries market intel: machine-readable opening schedule and computed next open date/time in the market's local timezone, opening hours, admission cost, vendor space cost, website, social media links, and research sources. Unknown values are labelled "Not published" rather than guessed.
- Saved-search alerts notify you before every flea market in your area opens: default individual mode sends one notification per market occurrence 24 hours before it opens (user-configurable). Digest mode sends at most N digests per day or per week, each listing all upcoming flea markets in the next 24 hours or 7 days. These are settings in the account area, never questions at sign-up.
- Generate an RSS 2.0 feed for any ZIP + radius search, or a private token feed for a saved search.
- Publish a human-readable HTML status page and machine-readable health JSON.
- Send Web Push notifications to signed-up passkey users when new markets match their saved searches.
- Offer a paid Pro plan ($${escapeHtml(proPrice)}/year, Bitcoin via BTCPay Server at https://btcpayserver.grimtech.net) with up to 10 saved searches, optional email alerts, and personal access to the MCP server and its events.
- Run a stateless MCP (Model Context Protocol) server for agent access and event sending; Pro members get a personal MCP token.
- Provide Prometheus metrics at /metrics.

## Pages

- [Home](${base}/): interactive search, passkey account, saved searches, Pro checkout.
- [Status](${base}/status): simple HTML status page with component health, sync state and latest event.
- [Metrics](${base}/metrics): Prometheus metrics; send Accept: text/html for the human table, or scrape the default text exposition.
- [llms.txt](${base}/llms.txt): this file.
- [humans.txt](${base}/humans.txt): team credits (Chris Grimmett, chris@grimtech.net) and site standards including OpenGraph metadata.
- [Data sources](${base}/sources): provenance for every listing - OpenStreetMap elements and the curated market entries.
- [RSS example](${base}/rss?zip=90210&miles=25): RSS 2.0 for Beverly Hills, CA and 25 miles around it.
- [Health JSON](${base}/healthz): liveness and component configuration flags.

## JSON API

All API responses are JSON. No API key is needed for read-only market search.

- GET /api/markets?zip=90210&miles=25&limit=50
  Returns center (ZIP, city, state, lat/lon), count, markets sorted nearest first, and an rss_url.
  Each market: id, name, address, city, state, zip, lat, lon, distance_miles, schedule, opening_hours, schedule_rules,
  schedule_display, admission, vendor_fee, admission_display, vendor_fee_display, website, phone, social_links,
  intel_sources, timezone, next_open, upcoming_opens, schedule_known, description, indoor, source, source_id, source_url.
  next_open/upcoming_opens are computed in the market's local timezone; null next_open with schedule_known=false means no machine-readable schedule is published.
  source_url links to the exact OpenStreetMap node/way/relation for OSM listings, or to the matching entry on /sources for curated listings.
  Errors: 400 invalid_zip / invalid_miles, 404 zip_not_found.
- GET /api/status: JSON snapshot used by the status page.
- GET /rss?zip=90210&miles=25: RSS 2.0 feed (XML, not JSON).
- GET /feeds/{feed_token}.xml: RSS feed for a saved search; the token is shown to its owner.

## Accounts and passkeys

Accounts are passwordless and use WebAuthn passkeys (discoverable credentials supported). No passwords are stored. Passkey endpoints are browser-oriented; the site's JavaScript calls them with the @simplewebauthn/browser package.

- POST /api/auth/register/options {email, name} -> PublicKeyCredentialCreationOptions; sets a short-lived HttpOnly challenge cookie.
- POST /api/auth/register/verify {response} -> creates the account and a session cookie.
- POST /api/auth/login/options {email} -> PublicKeyCredentialRequestOptions.
- POST /api/auth/login/verify {response} -> session cookie.
- POST /api/auth/logout, GET /api/me.
- Saved searches (session required): GET/POST /api/searches, PATCH/DELETE /api/searches/{id}.
- Web Push (session required): GET /api/push/key, POST /api/push/subscribe, POST /api/push/unsubscribe, POST /api/push/test.
- Notification settings (session required, optional, never requested at sign-up):
  - GET /api/settings/notifications -> {enabled, mode, advance_hours, digest_frequency, digest_limit, last_digest_at}.
  - PATCH /api/settings/notifications with any of enabled (boolean), mode ("individual" | "digest"), advance_hours (1-336, default 24), digest_frequency ("daily" | "weekly"), digest_limit (1-24 per day, 1-28 per week).
  - Individual mode (default): one push notification for every upcoming flea market occurrence in your saved search areas, sent advance_hours before it opens. Each market occurrence alerts once.
  - Digest mode: at most digest_limit notifications per day or per week (minimum spacing = period / limit). Each digest lists all upcoming flea markets in your saved searches during the next 24 hours (daily) or 7 days (weekly). Digest emails are sent only to Pro accounts with Pro email alerts enabled on a saved search.
  - Delivery uses Web Push for all accounts. Email is optional and Pro-only: the Pro alert email is collected only when a Pro user adds one for email alerts, and email is sent only for saved searches with email_alerts=true.
- Sessions are HttpOnly, SameSite=Lax cookies valid for 30 days.
- No email is collected at signup. Signup asks only for a display name and creates a discoverable passkey. An email is stored only when an active Pro member adds one to turn on Pro email alerts. We never send marketing e-mail.

## Pro plan

- Price: $${escapeHtml(proPrice)} USD per year, paid in Bitcoin through btcpayserver.grimtech.net.
- Includes: up to 10 saved searches, optional email alerts per saved search, and MCP server access with its events (personal Pro MCP token). Free accounts get 2 saved searches and Web Push.
- POST /api/pro/checkout (session) creates a BTCPay invoice and returns {order_id, checkout_link}. Open checkout_link to pay.
- GET /api/pro/status?order={order_id} (session) refreshes and returns payment state.
- Instant activation: Pro is granted immediately when BTCPay reports a payment as Processing (seen on-chain, zero confirmations) or Settled. No confirmation wait.
- Bounce protection: if an activated invoice later becomes Invalid (or Expired after credit), the granted Pro days are removed automatically.
- GET /api/pro/orders (session) lists your orders.
- POST /api/pro/mcp-token (session, active Pro required) generates or rotates your personal MCP token. The plaintext token is shown once; only its hash is stored. Rotating invalidates the previous token immediately.
- POST /api/btcpay/webhook receives BTCPay events (HMAC-SHA256 verified when configured).
- Pro alert email (optional, Pro only): POST /api/pro/email {email} stores the address used for email alerts. It is requested only when a Pro member wants email alerts and can be changed later. We never send marketing e-mail.
- Email alerts are optional per saved search and require an active Pro account, a saved Pro alert email, and a saved search with email_alerts=true.

## MCP server and events

- Endpoint: ${base}/mcp (Streamable HTTP, stateless, JSON responses).
- Authentication: Authorization: Bearer <token>. Two kinds of bearer token are accepted:
  - Pro members: a personal token from POST /api/pro/mcp-token (shown once in the account area). Pro tokens work only while the account has active Pro.
  - Operator: the private MCP_API_KEY, never published here.
- Pro tokens can use every tool: find_flea_markets, get_status, list_recent_events, and send_event. send_event with a Pro token delivers only to the token owner's own notifications (their Web Push devices, plus email if they enabled email alerts on a saved search); it never broadcasts to other subscribers. Broadcast/targeted send_event is reserved for the operator key.
- Protocol: MCP JSON-RPC 2.0. Send Accept: application/json, text/event-stream.
- Tools:
  - find_flea_markets {zip, miles?, limit?} -> nearest flea markets plus RSS URL and source_url links.
  - get_status {} -> current service snapshot.
  - list_recent_events {limit?} -> latest notification events.
  - send_event {title, body, url?, target_zip?, target_miles?} -> Pro token: notifies only your own channels. Operator key: broadcasts or targets a ZIP + mile radius, sending Web Push to matching subscribers and email to matching Pro subscribers with alerts enabled.
- Example initialize request:
  curl -sS ${base}/mcp -H "Authorization: Bearer $MCP_API_KEY" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"example","version":"1.0"}}}'
- The backend also emits events automatically when its OpenStreetMap sync inserts new flea markets that fall inside saved searches.

## Data sources and attribution

- Flea market listings come from a bundled OpenStreetMap snapshot (© OpenStreetMap contributors, ODbL 1.0) plus curated entries.
- Every listing has a source_url. OSM listings link to the exact openstreetmap.org node/way/relation; curated listings link to their entry at ${base}/sources with its provenance note.
- Market intel (schedules, admission, vendor fees, social links) is merged from OpenStreetMap tags, the curated market list, and researched overlays with per-market intel_sources links. Unknown fees are not invented; they display "Not published - check with the market".
- The backend refreshes listings from the Overpass API and stores them in SQLite.
- ZIP centroids come from the public zipcodes dataset (GeoNames / Creative Commons Attribution 4.0).

## Configuration notes for operators

- Secrets live in .env locally and in Coolify environment variables in production (never in git).
- Stack: Bun, bun:sqlite, Alpine.js, Bootstrap CSS with the Bootswatch Sandstone theme, Myna UI Icons, Web Push (VAPID), Nodemailer, @simplewebauthn/server, official MCP SDK, BTCPay Greenfield API.
- A misconfigured optional component (push/email/BTCPay/MCP) does not break search or RSS; the status page reports each component.

## Contact

Questions, corrections or takedown requests: contact@grimtech.net
`;
}

export function renderRobotsTxt(baseUrl: string): string {
  return ["User-agent: *", "Allow: /", "Disallow: /api/", `Sitemap: ${baseUrl}/sitemap.xml`, ""].join("\n");
}

export function renderSitemapXml(baseUrl: string): string {
  const urls = ["/", "/status", "/sources", "/humans.txt", "/llms.txt", "/rss?zip=90210&miles=25"];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls
    .map((path) => `  <url><loc>${escapeHtml(baseUrl)}${escapeHtml(path)}</loc></url>`)
    .join("\n")}\n</urlset>\n`;
}

/** OpenGraph and Twitter card metadata for public pages. */
export function ogMetaTags(baseUrl: string, title: string, description: string, path: string, type = "website"): string {
  const url = `${baseUrl}${path}`;
  const image = `${baseUrl}/og-image.png`;
  return `<meta property="og:type" content="${escapeHtml(type)}">
<meta property="og:site_name" content="Flea Market Finder">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${escapeHtml(url)}">
<meta property="og:image" content="${escapeHtml(image)}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Flea Market Finder: flea markets by US ZIP code and radius">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escapeHtml(title)}">
<meta name="twitter:description" content="${escapeHtml(description)}">
<meta name="twitter:image" content="${escapeHtml(image)}">`;
}

export function renderHumansTxt(baseUrl: string): string {
  return `/* TEAM */
Developer: Chris Grimmett <chris@grimtech.net>
Contact: chris@grimtech.net
Role: Developer and operator of Flea Market Finder

/* SITE */
Name: Flea Market Finder
URL: ${baseUrl}
Language: English
Standards: HTML5, CSS3, JavaScript, RSS 2.0, llms.txt, OpenGraph (opengraph metadata)
OpenGraph: og:title, og:description, og:url, og:image, og:type and twitter:card on public pages
Theme: Bootswatch Sandstone
Icons: Myna UI Icons
Frontend: Alpine.js, Bootstrap CSS (Sandstone)
Backend: Bun, SQLite, Web Push (VAPID), WebAuthn passkeys, MCP server
Data: OpenStreetMap contributors (ODbL 1.0), curated and researched market intel
Source: https://github.com/insanity54/flea-market-finder
`;
}

export function renderSourcesPage(
  meta: { baseUrl: string; version: string },
  curated: Array<{
    id: string;
    name: string;
    address: string;
    city: string;
    state: string;
    zip: string;
    schedule: string;
    website: string;
    description: string;
  }>,
): string {
  const curatedRows = curated
    .map(
      (market) => `
      <article id="${escapeHtml(market.id)}" class="source-entry">
        <div class="d-flex flex-wrap justify-content-between align-items-start gap-2">
          <div>
            <h3 class="h5 mb-1">${escapeHtml(market.name)}</h3>
            <div class="small text-secondary">${escapeHtml([market.address, market.city, `${market.state} ${market.zip}`].filter(Boolean).join(", "))}</div>
          </div>
          <span class="badge badge-soft">Curated listing</span>
        </div>
        <p class="small mb-2 mt-2">${escapeHtml(market.description)}</p>
        <div class="small text-secondary d-flex flex-wrap gap-3">
          ${market.schedule ? `<span><strong>Typically open:</strong> ${escapeHtml(market.schedule)}</span>` : ""}
          ${market.website ? `<a href="${escapeHtml(market.website)}" target="_blank" rel="noopener nofollow">Market website <svg class="myna-icon" aria-hidden="true"><use href="/vendor/mynaui-sprite.svg#mynaui-arrow-up-right"></use></svg></a>` : ""}
        </div>
        <p class="source-note small mb-0 mt-2">Source: hand-curated by Flea Market Finder from public market information and the organizer's website. Hours and dates change seasonally.</p>
      </article>`,
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Data sources · Flea Market Finder</title>
<meta name="description" content="Where Flea Market Finder listings come from: OpenStreetMap and the hand-curated market list.">
${ogMetaTags(meta.baseUrl, "Flea Market Finder Data Sources", "Provenance and attribution for Flea Market Finder listings.", "/sources")}
<link rel="stylesheet" href="/vendor/bootstrap.min.css">
<link rel="stylesheet" href="/assets/app.css">
<style>
.source-entry{padding:1.1rem 0;border-top:1px solid var(--bs-border-color);scroll-margin-top:1rem}
.source-entry:first-of-type{border-top:0}
.source-entry:target{background:var(--bs-warning-bg-subtle);border-radius:var(--bs-border-radius);padding-left:.8rem;padding-right:.8rem}
.source-note{color:var(--bs-secondary-color);background:var(--bs-tertiary-bg);border-radius:var(--bs-border-radius);padding:.5rem .7rem}
</style>
</head>
<body>
<main class="container py-5" style="max-width:920px">
  <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-4">
    <a href="/" class="text-decoration-none fw-bold text-dark"><svg class="myna-icon" aria-hidden="true"><use href="/vendor/mynaui-sprite.svg#mynaui-arrow-left"></use></svg> Flea Market Finder</a>
    <span class="small text-secondary">Data sources · v${escapeHtml(meta.version)}</span>
  </div>
  <div class="panel p-4 p-md-5 mb-4">
    <div class="text-uppercase small fw-bold text-secondary" style="letter-spacing:.12em">Attribution & provenance</div>
    <h1 class="h2 mt-2">Where the listings come from</h1>
    <p class="text-secondary mb-0">Every flea market card has a <strong>Source</strong> link. OpenStreetMap listings link to the exact OSM node, way or relation; curated listings point to their entry on this page.</p>
  </div>

  <section class="panel p-4 p-md-5 mb-4" id="openstreetmap">
    <h2 class="h4">OpenStreetMap</h2>
    <p>Most listings come from the <a href="https://www.openstreetmap.org/" target="_blank" rel="noopener">OpenStreetMap</a> community, queried through the Overpass API for flea markets, swap meets, pulgueros and second-hand marketplaces across the United States, DC and US territories. Data is © OpenStreetMap contributors and available under the <a href="https://opendatacommons.org/licenses/odbl/" target="_blank" rel="noopener">Open Database License (ODbL) 1.0</a>.</p>
    <p class="mb-0">A card marked “Source: OpenStreetMap” opens the exact underlying element, for example <a href="https://www.openstreetmap.org/way/259715236" target="_blank" rel="noopener">way 259715236 (Shipshewana Auction &amp; Flea Market)</a>. Our backend periodically refreshes these records from the live Overpass API; see the <a href="/status">status page</a> for the last sync.</p>
  </section>

  <section class="panel p-4 p-md-5 mb-4" id="curated">
    <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
      <h2 class="h4 mb-0">Curated flea markets</h2>
      <span class="badge badge-soft">${curated.length} listings</span>
    </div>
    <p class="text-secondary">These well-known markets were added by hand where OpenStreetMap tagging was missing or incomplete. Each card marked “Source: curated listing” opens the matching entry below.</p>
    <div class="mt-3">${curatedRows}</div>
  </section>

  <section class="panel p-4 p-md-5" id="zip-data">
    <h2 class="h4">ZIP code centroids</h2>
    <p class="mb-0">US ZIP code coordinates, cities and states come from the public <code>zipcodes</code> dataset derived from <a href="https://www.geonames.org/" target="_blank" rel="noopener">GeoNames</a> data, licensed under <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener">CC BY 4.0</a>. Distances are straight-line great-circle miles from the ZIP centroid.</p>
  </section>

  <div class="d-flex flex-wrap gap-3 small mt-4">
    <a href="/">Search flea markets</a>
    <a href="/status">Status</a>
    <a href="/llms.txt">llms.txt</a>
    <a href="/metrics">Metrics</a>
  </div>
</main>
</body>
</html>`;
}
