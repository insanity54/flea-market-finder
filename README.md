# Flea Market Finder

Find flea markets across the United States by US ZIP code and mile radius. Built with **Bun**, **SQLite**, **Alpine.js** and **Bootstrap CSS**, and deployed at [fleamarketfinder.grimtech.net](https://fleamarketfinder.grimtech.net).

## What it does

- **Search:** ZIP + radius (1–500 miles) over a nationwide SQLite index of 507 flea markets, swap meets and second-hand markets across all 50 states + DC. Data is a bundled OpenStreetMap snapshot plus curated independent markets.
- **Market intel:** each card shows **next open date/time in the market's local timezone**, opening hours, admission cost, vendor space cost (if available), website, social media links and research sources. Schedules are computed from OSM `opening_hours`, curated rules (e.g. Paris Flea Market Livermore: Thursday–Sunday of the second weekend monthly; CDA Flea: second + last Sundays May–September) and explicit dates. Unknown fees are labelled “Not published” rather than invented.
- **Alerts:** saved-search alerts default to **one notification per upcoming flea market occurrence, 24 hours before it opens**. Users can change the advance window (1–336 hours) in account settings. **Digest mode** sends at most N digests per day or per week, each covering all upcoming markets in the next 24 hours or 7 days; minimum spacing is period ÷ N. Settings are never requested during signup.
- **RSS:** `/rss?zip=90210&miles=25` returns an RSS 2.0 feed for any search. Saved searches get private token feeds at `/feeds/{token}.xml`.
- **Status page:** `/status` is a simple server-rendered HTML page with component health, index stats, last sync and latest event. `/healthz` is the JSON health check.
- **Notifications:**
  - Web Push (VAPID) to signed-up passkey users for their saved searches; a background scheduler runs every 5 minutes.
  - Optional Pro email alerts per saved search (SMTP / Nodemailer); individual and digest emails follow the same user settings.
  - User settings: `GET/PATCH /api/settings/notifications` (enabled, mode, advance_hours, digest_frequency, digest_limit).
  - MCP server at `/mcp` (Streamable HTTP, stateless) with `find_flea_markets`, `get_status`, `list_recent_events` and `send_event` tools.
  - The backend syncs OpenStreetMap Overpass and emits a `market_added` event when new markets land inside saved searches.
- **Passkey accounts:** WebAuthn via `@simplewebauthn/server` and `@simplewebauthn/browser`. No passwords. HttpOnly session cookies.
- **Pro:** $9/year USD, paid in Bitcoin through BTCPay Server (`btcpayserver.grimtech.net`) using the Greenfield API. Unlocks up to 10 saved searches, optional email alerts, and a personal MCP token for the MCP server and its events. Pro activates immediately when BTCPay reports a payment (`Processing` or `Settled`) with no confirmation wait, and is cancelled automatically if the invoice later bounces (`Invalid`/`Expired`).
- **Listing sources:** every market card links to its source — the exact OpenStreetMap element, or the curated listing entry on `/sources`.
- **Operator tools:** private, passkey-protected tooling exists for site operations and is not advertised publicly.
- **Metrics:** `/metrics` serves Prometheus text exposition; browsers (or `?format=html`) get a readable metrics page.
- **llms.txt:** `/llms.txt` documents the service, API, passkeys, Pro, MCP and data sources for all users and agents.

## Stack

| Layer | Choice |
| --- | --- |
| Runtime | Bun 1.4 (`Bun.serve`, native TypeScript) — no Node/npm scripts |
| Database | `bun:sqlite` (WAL), persistent volume at `/app/storage` |
| Frontend | Alpine.js + Bootstrap 5, vendored locally in `public/vendor` (no runtime CDN JS/CSS dependencies) |
| Push | `web-push` VAPID + service worker `public/sw.js` |
| Email | Nodemailer (SMTP; `SMTP_TRANSPORT=json` for tests) |
| Passkeys | `@simplewebauthn/server` + browser UMD bundle |
| MCP | `@modelcontextprotocol/sdk` + Zod |
| Edge/CDN | Bunny.net pull zone in front of Coolify (DNS already accelerated) |

## Local development

```bash
bun install
bun run vendor            # copy Alpine, Bootstrap and SimpleWebAuthn into public/vendor
cp .env.example .env      # fill secrets; generate VAPID with: bun run vapid
bun run dev               # http://localhost:3000
```

For local passkey testing, run with `PUBLIC_BASE_URL=http://localhost:3100 RP_ID=localhost PORT=3100` (WebAuthn RP ID must match the browser origin).

## Environment

Secrets live in `.env` locally and in Coolify environment variables in production. `.env` is git-ignored; `.env.example` documents every key. Important variables:

- `PUBLIC_BASE_URL`, `RP_ID`, `RP_NAME`, `DB_PATH`, `SEED_PATH`
- `ADMIN_EMAILS`, `ADMIN_SIGNUP_CODE` (operator setup), `SESSION_DAYS`
- `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`
- `SMTP_HOST/PORT/SECURE/USER/PASS/FROM/FROM_NAME/REPLY_TO`
- `BTCPAY_URL`, `BTCPAY_STORE_ID`, `BTCPAY_API_KEY` (needs `btcpay.store.cancreateinvoice` and `btcpay.store.canviewinvoices` for the store), `BTCPAY_WEBHOOK_SECRET`, `PRO_PRICE_USD`, `PRO_DAYS`
- `MCP_API_KEY`, optional `METRICS_TOKEN`
- `OSM_SYNC_ENABLED`, `OSM_SYNC_ON_START`, `OSM_SYNC_INTERVAL_HOURS`, `OVERPASS_URL`
- Deployment helpers: `COOLIFY_*`, `BUNNY_*`

## Commands

```bash
bun run dev            # watch mode server
bun run start          # production server
bun test               # integration tests (search, RSS, sources, push, email, BTCPay, Pro MCP, operator tools)
bunx tsc --noEmit      # typecheck
bun run markets:build  # rebuild data/seed-markets.json from the OSM snapshot + curated list
bun run markets:sync   # one live Overpass sync
bun run vapid          # print a fresh VAPID key pair
bun run deploy         # Coolify deploy + env sync + Bunny checks (reads credentials from .env)
```

Browser E2E with a virtual WebAuthn authenticator lives in `tests/e2e-browser.ts` (it expects a local server with a matching test operator setup code).

## API overview

- `GET /api/markets?zip=90210&miles=25&limit=50` → nearest-first markets + `rss_url`
- `GET /rss?zip=90210&miles=25` or `/feeds/{token}.xml` → RSS 2.0
- `GET /api/status`, `GET /status`, `GET /healthz`
- `GET /metrics` (Prometheus text; `Accept: text/html` for HTML)
- `GET /llms.txt`, `GET /robots.txt`, `GET /sitemap.xml`
- Passkey auth: `POST /api/auth/register/options`, `/register/verify`, `/login/options`, `/login/verify`, `/logout`; `GET /api/me`
- Saved searches: `GET/POST /api/searches`, `PATCH/DELETE /api/searches/{id}`, `POST /api/searches/{id}/test-email`
- Notification settings: `GET/PATCH /api/settings/notifications` (mode `individual`/`digest`, `advance_hours` default 24, `digest_frequency` daily/weekly, `digest_limit` N per period)
- Push: `GET /api/push/key`, `POST /api/push/subscribe`, `POST /api/push/unsubscribe`, `POST /api/push/test`
- Pro: `POST /api/pro/checkout`, `GET /api/pro/status?order=...`, `GET /api/pro/orders`, `POST /api/pro/mcp-token`, `POST /api/btcpay/webhook`
- MCP: `POST /mcp` with `Authorization: Bearer <token>` — a Pro member's personal token (search, status, events, self-scoped events) or the private operator key (broadcast/targeted events)
- Sources: `GET /sources` lists provenance for curated listings; every market carries a `source_url`

## Deployment

Coolify builds the `Dockerfile`, mounts a persistent volume at `/app/storage` (SQLite lives at `/app/storage/flea-market-finder.db`), sets the runtime env vars, and routes `https://fleamarketfinder.grimtech.net`. Bunny pull zone `7285114` proxies to the origin with `AddHostHeader` so Coolify's Traefik routes by hostname.

`bun run deploy` (see `scripts/deploy.ts`) creates/reuses the Coolify project application, syncs env vars and storage, triggers a deployment, and verifies the site through Coolify and the Bunny CDN.

## Data attribution

Market listings: © OpenStreetMap contributors, ODbL 1.0, plus curated entries. ZIP centroids: public `zipcodes` dataset (GeoNames, CC BY 4.0). Always confirm market hours before traveling.
