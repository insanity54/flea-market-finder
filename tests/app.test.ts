import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as webpush from "web-push";
import { createApp, type App } from "../src/app";
import { placeholderEmail } from "../src/auth";
import { loadConfig, type AppConfig } from "../src/config";
import { nowIso, tx } from "../src/db";
import { sha256Hex } from "../src/util";

const BASE = "http://localhost:3999";
const ADMIN_EMAIL = "admin@example.test";
const ADMIN_CODE = "test-admin-code";

type Invoice = { id: string; status: string; checkoutLink: string; amount: string; currency: string; metadata: Record<string, unknown> };
let invoiceSeq = 0;
let stub: ReturnType<typeof Bun.serve>;
let pushStub: ReturnType<typeof Bun.serve>;
let app: App;
let config: AppConfig;
let pushRequests = 0;
let overpassPayload: { elements: unknown[] } = { elements: [] };

function makeStub() {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/api/v1/stores/teststore/invoices") {
        const body = (await req.json()) as Record<string, any>;
        invoiceSeq += 1;
        const invoice: Invoice = {
          id: `inv_${invoiceSeq}`,
          status: "New",
          checkoutLink: `http://localhost/checkout/inv_${invoiceSeq}`,
          amount: String(body.amount ?? "9.00"),
          currency: String(body.currency ?? "USD"),
          metadata: body.metadata ?? {},
        };
        stubInvoices.set(invoice.id, invoice);
        return Response.json(invoice, { status: 200 });
      }
      const invoiceMatch = /^\/api\/v1\/stores\/teststore\/invoices\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && invoiceMatch) {
        const invoice = stubInvoices.get(invoiceMatch[1]);
        if (!invoice) return Response.json({ message: "not found" }, { status: 404 });
        return Response.json(invoice);
      }
      if (req.method === "POST" && url.pathname === "/overpass") {
        await req.text();
        return Response.json(overpassPayload);
      }
      return new Response("not found", { status: 404 });
    },
  });
}

const stubInvoices = new Map<string, Invoice>();

beforeAll(() => {
  stub = makeStub();
  const certDir = "/tmp/fmf-test-tls";
  Bun.spawnSync(["mkdir", "-p", certDir]);
  const keyPath = join(certDir, "key.pem");
  const certPath = join(certDir, "cert.pem");
  const gen = Bun.spawnSync([
    "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath,
    "-days", "2", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
  ]);
  if (gen.exitCode !== 0) throw new Error(`openssl failed: ${gen.stderr.toString()}`);
  pushStub = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls: { cert: readFileSync(certPath), key: readFileSync(keyPath) },
    async fetch(req) {
      if (req.method === "POST" && new URL(req.url).pathname.startsWith("/push")) {
        pushRequests += 1;
        await req.arrayBuffer();
        return new Response(null, { status: 201 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const port = stub.port;
  const vapid = webpush.generateVAPIDKeys();
  const env: Record<string, string> = {
    NODE_ENV: "test",
    PORT: "3999",
    PUBLIC_BASE_URL: BASE,
    RP_ID: "localhost",
    DB_PATH: ":memory:",
    SEED_PATH: join(import.meta.dir, "..", "data", "seed-markets.json"),
    ADMIN_EMAILS: ADMIN_EMAIL,
    ADMIN_SIGNUP_CODE: ADMIN_CODE,
    VAPID_PUBLIC_KEY: vapid.publicKey,
    VAPID_PRIVATE_KEY: vapid.privateKey,
    VAPID_SUBJECT: "mailto:test@example.test",
    PUSH_INSECURE_TLS: "true",
    SMTP_TRANSPORT: "json",
    SMTP_FROM: "finder@example.test",
    BTCPAY_URL: `http://127.0.0.1:${port}`,
    BTCPAY_STORE_ID: "teststore",
    BTCPAY_API_KEY: "test-key",
    BTCPAY_WEBHOOK_SECRET: "whsec_test",
    PRO_PRICE_USD: "9.00",
    PRO_DAYS: "365",
    MCP_API_KEY: "mcp_test_key",
    OSM_SYNC_ENABLED: "true",
    OSM_SYNC_ON_START: "false",
    OS_OVER_VAPID: "x",
    OVERPASS_URL: `http://127.0.0.1:${port}/overpass`,
  };
  config = loadConfig(env);
  app = createApp(config);
});

afterAll(() => {
  app.close();
  stub.stop(true);
  pushStub.stop(true);
});

function cookieFor(userId: string): string {
  const token = randomBytes(24).toString("base64url");
  app.db
    .query("INSERT INTO sessions (token_hash, user_id, created_at, expires_at, user_agent) VALUES (?, ?, ?, ?, ?)")
    .run(sha256Hex(token), userId, nowIso(), new Date(Date.now() + 86400_000).toISOString(), "test");
  return `fmf_session=${token}`;
}

function insertUser(email: string, name: string, opts: { role?: string; proDays?: number } = {}) {
  const id = crypto.randomUUID();
  const now = nowIso();
  const proUntil = opts.proDays ? new Date(Date.now() + opts.proDays * 86400_000).toISOString() : null;
  app.db
    .query("INSERT INTO users (id, email, name, role, pro_until, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, email, name, opts.role ?? "user", proUntil, now, now);
  return { id, email, name, cookie: cookieFor(id) };
}

async function call(path: string, init: { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.cookie) headers.cookie = init.cookie;
  let body: string | undefined;
  if (init.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  return app.fetch(new Request(`${BASE}${path}`, { method: init.method ?? "GET", headers, body }));
}

async function newPushKeys() {
  const ecdh = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const raw = await crypto.subtle.exportKey("raw", ecdh.publicKey);
  return {
    endpoint: `https://127.0.0.1:${pushStub.port}/push/${randomBytes(4).toString("hex")}`,
    keys: { p256dh: Buffer.from(raw).toString("base64url"), auth: randomBytes(16).toString("base64url") },
  };
}

describe("public search, RSS, status, metrics and llms.txt", () => {
  test("healthz reports the seeded nationwide index", async () => {
    const res = await call("/healthz");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.markets).toBeGreaterThanOrEqual(517);
    expect(body.app).toBe("fleamarketfinder");
    expect(body.components.push).toBe(true);
    expect(body.components.mcp).toBe(true);
  });

  test("market search returns nearest-first US flea markets", async () => {
    const res = await call("/api/markets?zip=46565&miles=50");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.center.city).toBe("Shipshewana");
    expect(body.center.state).toBe("IN");
    expect(body.count).toBeGreaterThanOrEqual(3);
    expect(body.markets[0].name).toContain("Shipshewana");
    expect(body.markets[0].source).toBe("openstreetmap");
    expect(body.markets[0].source_url).toBe("https://www.openstreetmap.org/way/259715236");
    expect(body.markets.every((m: any) => typeof m.source_url === "string" && m.source_url.length > 0)).toBe(true);
    const distances = body.markets.map((m: any) => m.distance_miles);
    expect([...distances].sort((a, b) => a - b)).toEqual(distances);
    expect(body.rss_url).toBe(`${BASE}/rss?zip=46565&miles=50`);
  });

  test("every card source is linkable: OSM elements and curated listings", async () => {
    const curatedSearch = await (await call("/api/markets?zip=99501&miles=25")).json();
    const anchorage = curatedSearch.markets.find((m: any) => m.name === "Anchorage Market");
    expect(anchorage.source).toBe("curated");
    expect(anchorage.source_url).toBe(`${BASE}/sources#curated-anchorage-market`);
    const osmSearch = await (await call("/api/markets?zip=90210&miles=25")).json();
    const roseBowl = osmSearch.markets.find((m: any) => m.name === "Rose Bowl Flea Market");
    expect(roseBowl.source_url).toMatch(/^https:\/\/www\.openstreetmap\.org\/(node|way|relation)\/\d+$/);
    const sources = await call("/sources");
    expect(sources.status).toBe(200);
    expect(sources.headers.get("content-type")).toContain("text/html");
    const html = await sources.text();
    expect(html).toContain("OpenStreetMap");
    expect(html).toContain("Curated flea markets");
    expect(html).toContain('id="curated-anchorage-market"');
    expect(html).toContain("Anchorage Market");
    expect(html).toContain("opendatacommons.org/licenses/odbl");
  });

  test("market intel includes next open dates, hours, admission, vendor fees, website, socials and sources", async () => {
    const livermore = await (await call("/api/markets?zip=94551&miles=25&limit=100")).json();
    const paris = livermore.markets.find((m: any) => m.name === "Paris Flea Market" && m.city === "Livermore");
    expect(paris).toBeTruthy();
    expect(paris.opening_hours).toBe("");
    expect(paris.schedule_rules).toContain("monthly_second_weekend");
    expect(paris.schedule_display).toContain("Second Thursday");
    expect(paris.admission_display).toBe("Free");
    expect(paris.vendor_fee_display).toContain("Not published");
    expect(paris.website).toBe("https://www.parisfleamarket.com/");
    expect(paris.social_links.map((s: any) => s.platform).sort()).toEqual(["facebook", "instagram", "pinterest"]);
    expect(paris.intel_sources.length).toBeGreaterThanOrEqual(2);
    expect(paris.next_open).toBeTruthy();
    expect(["15:00", "16:00"]).toContain(paris.next_open.local_start);
    expect(paris.next_open.local_date.endsWith("-07") || paris.next_open.local_date.endsWith("-08") || paris.next_open.local_date.endsWith("-09") || paris.next_open.local_date.endsWith("-10") || paris.next_open.local_date.endsWith("-11") || paris.next_open.local_date.endsWith("-12")).toBe(true);
    expect(paris.upcoming_opens.length).toBe(3);
    expect(paris.upcoming_opens[0].label).toContain("-");

    const cda = await (await call("/api/markets?zip=83814&miles=25&limit=100")).json();
    const cdaFlea = cda.markets.find((m: any) => m.name.includes("CDA Flea"));
    expect(cdaFlea).toBeTruthy();
    expect(cdaFlea.vendor_fee_display).toContain("$80");
    expect(cdaFlea.social_links.map((s: any) => s.platform).sort()).toEqual(["facebook", "instagram"]);
    expect(cdaFlea.website).toBe("https://www.cdaflea.com/");
    const cdaParis = cda.markets.find((m: any) => m.name === "Paris Flea Market");
    expect(cdaParis.admission_display).toBe("Free");
    expect(cdaParis.phone).toBe("+1 208-659-3121");
    expect(cdaParis.next_open).toBeTruthy(); // open daily, with day-specific hours

    const ships = await (await call("/api/markets?zip=46565&miles=50")).json();
    const shipshewana = ships.markets.find((m: any) => m.name.includes("Shipshewana Auction"));
    expect(shipshewana.schedule_display).toContain("Tue & Wed");
    expect(shipshewana.admission_display).toContain("parking $5");
    expect(shipshewana.social_links.length).toBe(4);

    const la = await (await call("/api/markets?zip=90210&miles=25&limit=100")).json();
    const rose = la.markets.find((m: any) => m.name === "Rose Bowl Flea Market");
    expect(rose.admission_display).toContain("$15");
    expect(rose.vendor_fee_display).toContain("$125");
    expect(rose.next_open.local_start).toBe("05:00");
    expect(rose.social_links.some((s: any) => s.platform === "instagram")).toBe(true);
  });

  test("all 50 states, DC and the five inhabited US territories have markets and searchable ZIPs", async () => {
    const status = await (await call("/api/status")).json();
    expect(status.markets).toBeGreaterThanOrEqual(517);
    expect(status.states).toBe(56);
    const present = (
      app.db.query<{ state: string }, []>("SELECT DISTINCT state FROM markets ORDER BY state").all()
    ).map((row) => row.state);
    for (const code of ["PR", "GU", "VI", "AS", "MP"]) expect(present).toContain(code);
    expect(present.length).toBe(56);

    const pr = await (await call("/api/markets?zip=00909&miles=25&limit=100")).json();
    expect(pr.center.state).toBe("PR");
    const bayamon = pr.markets.find((m: any) => m.name === "Pulguero de Bayamon");
    expect(bayamon).toBeTruthy();
    expect(bayamon.state).toBe("PR");
    expect(bayamon.opening_hours).toBe("Sa,Su 09:00-18:00");
    expect(bayamon.next_open.local_start).toBe("09:00");
    expect(bayamon.phone).toBe("+1 787-607-3975");
    expect(pr.markets.some((m: any) => m.name === "El Pulguero Santurce")).toBe(true);
    const sabana = await (await call("/api/markets?zip=00637&miles=25&limit=100")).json();
    const granPulguero = sabana.markets.find((m: any) => m.name === "Gran Pulguero de Sabana Grande");
    expect(granPulguero).toBeTruthy();
    expect(granPulguero.state).toBe("PR");
    expect(granPulguero.next_open.local_start).toBe("07:00");

    const guam = await (await call("/api/markets?zip=96910&miles=50&limit=100")).json();
    const dededo = guam.markets.find((m: any) => m.name === "Dededo Flea Market");
    expect(dededo).toBeTruthy();
    expect(dededo.state).toBe("GU");
    expect(dededo.next_open.local_start).toBe("05:30");
    expect(dededo.admission_display).toBe("Free");
    expect(dededo.website).toContain("visitguam.com");

    const usvi = await (await call("/api/markets?zip=00802&miles=25&limit=100")).json();
    expect(usvi.center.state).toBe("VI");
    const vendors = usvi.markets.find((m: any) => m.name === "Vendors Plaza");
    expect(vendors).toBeTruthy();
    expect(vendors.state).toBe("VI");
    expect(vendors.next_open.local_start).toBe("07:00");
    expect(usvi.markets.some((m: any) => m.name === "Rothschild Francis Market Square")).toBe(true);

    const samoa = await (await call("/api/markets?zip=96799&miles=25&limit=100")).json();
    expect(samoa.center.state).toBe("AS");
    const fagatogo = samoa.markets.find((m: any) => m.name === "Fagatogo Market");
    expect(fagatogo).toBeTruthy();
    expect(fagatogo.next_open.local_start).toBe("06:00");
    expect(fagatogo.opening_hours).toBe("Mo-Sa 06:00-15:00");
    expect(fagatogo.timezone).toMatch(/^Pacific\//);

    const cnmi = await (await call("/api/markets?zip=96950&miles=25&limit=100")).json();
    expect(cnmi.center.state).toBe("MP");
    const saipan = cnmi.markets.find((m: any) => m.name === "Saturday Flea Market");
    expect(saipan).toBeTruthy();
    expect(saipan.state).toBe("MP");
    expect(saipan.next_open.local_start).toBe("06:00");
    expect(saipan.next_open.local_end).toBe("12:00");
  });

  test("search validates ZIP and radius", async () => {
    expect((await call("/api/markets?zip=abc&miles=25")).status).toBe(400);
    expect((await call("/api/markets?zip=00000&miles=25")).status).toBe(404);
    expect((await call("/api/markets?zip=90210&miles=0")).status).toBe(400);
    expect((await call("/api/markets?zip=90210&miles=9999")).status).toBe(400);
  });

  test("RSS is well-formed XML with escaped entities and items", async () => {
    const res = await call("/rss?zip=46565&miles=50");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/rss+xml");
    const xml = await res.text();
    expect(xml).toContain('<rss version="2.0"');
    expect(xml).toContain("<channel>");
    expect(xml).toContain("Shipshewana Auction &amp; Flea Market");
    expect(xml).toContain("<guid isPermaLink=\"false\">");
    expect(xml).toContain("<geo:lat>");
    expect(xml).toContain("Source: OpenStreetMap");
    expect(xml).toContain("https://www.openstreetmap.org/way/259715236");
    expect((xml.match(/<item>/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect((await call("/rss?zip=nope")).status).toBe(400);
  });

  test("HTML status page is simple, complete and public", async () => {
    const res = await call("/status");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("All systems operational");
    expect(html).toContain("Market backend &amp; index");
    expect(html).toContain("Web push notifications");
    expect(html).toContain("Pro email alerts");
    expect(html).toContain("MCP event server");
    expect(html).toContain("/rss?zip=90210&amp;miles=25");
  });

  test("Prometheus metrics text and HTML page both work", async () => {
    const textRes = await call("/metrics");
    expect(textRes.status).toBe(200);
    expect(textRes.headers.get("content-type")).toContain("text/plain");
    const exposition = await textRes.text();
    expect(exposition).toContain("# TYPE fleamarketfinder_markets_total gauge");
    expect(exposition).toMatch(/fleamarketfinder_markets_total \d+/);
    expect(exposition).toMatch(/fleamarketfinder_component_enabled\{component="push"\} 1/);
    expect(exposition).toContain("fleamarketfinder_http_requests_total");
    expect(exposition).toContain("fleamarketfinder_process_resident_memory_bytes");
    const htmlRes = await call("/metrics", { headers: { accept: "text/html" } });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    expect(await htmlRes.text()).toContain("Prometheus metrics");
  });

  test("llms.txt is public and documents every interface", async () => {
    const res = await call("/llms.txt");
    expect(res.status).toBe(200);
    const body = await res.text();
    for (const needle of ["# Flea Market Finder", "/api/markets", "/rss", "/status", "/metrics", "/mcp", "send_event", "passkey", "Pro", "BTCPay", "/llms.txt", "/sources", "Pro MCP token", "/api/pro/mcp-token", "immediately"]) {
      expect(body).toContain(needle);
    }
    expect(body).not.toContain(config.mcpApiKey);
    expect(body).not.toContain(config.adminSignupCode);
    expect(body).not.toContain("/admin");
    expect(body).not.toContain("ADMIN_SIGNUP_CODE");
  });

  test("main page does not advertise the admin dashboard", async () => {
    const html = await (await call("/")).text();
    expect(html).not.toMatch(/\/admin/);
    expect(html.toLowerCase()).not.toContain("admin dashboard");
  });

  test("humans.txt credits Chris Grimmett and documents OpenGraph; public pages expose OG metadata", async () => {
    const humans = await call("/humans.txt");
    expect(humans.status).toBe(200);
    expect(humans.headers.get("content-type")).toContain("text/plain");
    const text = await humans.text();
    expect(text).toContain("Chris Grimmett <chris@grimtech.net>");
    expect(text).toContain("OpenGraph");
    expect(text).toContain("og:image");
    expect(text).toContain("Bootswatch Sandstone");
    expect(text).toContain("Myna UI Icons");

    const home = await (await call("/")).text();
    expect(home).toContain('property="og:title"');
    expect(home).toContain('property="og:image"');
    expect(home).toContain("/og-image.png");
    expect(home).toContain('href="/humans.txt"');
    expect(home).toContain('rel="author" href="https://fleamarketfinder.grimtech.net/humans.txt"');
    for (const path of ["/status", "/sources", "/metrics"]) {
      const html = await (await call(path, { headers: { accept: "text/html" } })).text();
      expect(html).toContain('property="og:title"');
      expect(html).toContain('property="og:image"');
      expect(html).toContain(`${BASE}/og-image.png`);
    }
    const og = await call("/og-image.png");
    expect(og.status).toBe(200);
    expect(og.headers.get("content-type")).toContain("image/png");
    expect((await og.arrayBuffer()).byteLength).toBeGreaterThan(10000);

    const favicon = await call("/favicon.svg");
    expect(favicon.status).toBe(200);
    expect(favicon.headers.get("content-type")).toContain("image/svg+xml");
    const faviconSvg = await favicon.text();
    expect(faviconSvg).toContain("#325d88");
    expect(faviconSvg).toContain("M19.996 10.621V19");
    const ico = await call("/favicon.ico");
    expect(ico.status).toBe(200);
    expect(ico.headers.get("content-type")).toContain("image/x-icon");
  });

  test("security headers and origin checks are applied", async () => {
    const res = await call("/");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    const blocked = await call("/api/auth/logout", { method: "POST", headers: { origin: "https://evil.example" } });
    expect(blocked.status).toBe(403);
    expect((await blocked.json()).error).toBe("invalid_origin");
  });

  test("admin page loads its own private auth panel instead of redirecting to the home page", async () => {
    const res = await call("/admin");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("Admin sign-in");
    expect(html).toContain("setupRequired");
    expect(html).not.toContain("/?admin=1");
  });
});

describe("passkey endpoints, sessions and saved searches", () => {
  test("signup is passkey-only (no email), login is discoverable, and admin setup lives only under /api/admin", async () => {
    const ok = await call("/api/auth/register/options", { method: "POST", body: { name: "New User" } });
    expect(ok.status).toBe(200);
    const data = await ok.json();
    expect(data.options.rp.id).toBe("localhost");
    expect(data.options.challenge.length).toBeGreaterThan(20);
    expect(data.options.user.name).toBe("New User");
    expect(data.options.user.displayName).toBe("New User");
    expect(ok.headers.get("set-cookie")).toContain("fmf_wa=");
    expect(ok.headers.get("set-cookie")).toContain("HttpOnly");

    expect((await call("/api/auth/register/options", { method: "POST", body: {} })).status).toBe(400);
    expect((await call("/api/auth/register/verify", { method: "POST", body: { response: { id: "x" } } })).status).toBe(400);

    // Discoverable sign-in needs no email and offers no allowCredentials list.
    const loginDiscoverable = await call("/api/auth/login/options", { method: "POST", body: {} });
    expect(loginDiscoverable.status).toBe(200);
    const loginData = await loginDiscoverable.json();
    expect(loginData.options.challenge.length).toBeGreaterThan(20);
    expect(loginData.options.allowCredentials ?? []).toEqual([]);
    expect(loginDiscoverable.headers.get("set-cookie")).toContain("fmf_wa=");
    const loginMissing = await call("/api/auth/login/options", { method: "POST", body: { email: "nobody@example.test" } });
    expect(loginMissing.status).toBe(404);

    // Main signup never creates an admin, even when ADMIN_EMAIL is supplied as extra data.
    const signupAsAdminEmail = await call("/api/auth/register/options", { method: "POST", body: { email: ADMIN_EMAIL, name: "Sneaky", admin_code: ADMIN_CODE } });
    expect(signupAsAdminEmail.status).toBe(200);
    const sneaky = await signupAsAdminEmail.json();
    expect(sneaky.options.user.name).toBe("Sneaky");

    // First-time admin setup is a separate endpoint under /api/admin.
    const setupStatus = await (await call("/api/admin/setup-status")).json();
    expect(setupStatus).toEqual({ setup_required: true, admin_configured: false });
    const wrongCode = await call("/api/admin/setup/options", { method: "POST", body: { email: ADMIN_EMAIL, name: "Operator", code: "nope" } });
    expect(wrongCode.status).toBe(403);
    expect((await wrongCode.json()).error).toBe("invalid_admin_code");
    const wrongEmail = await call("/api/admin/setup/options", { method: "POST", body: { email: "someone@example.test", name: "Operator", code: ADMIN_CODE } });
    expect(wrongEmail.status).toBe(403);
    expect((await wrongEmail.json()).error).toBe("admin_email_not_allowed");
    const goodSetup = await call("/api/admin/setup/options", { method: "POST", body: { email: ADMIN_EMAIL, name: "Operator", code: ADMIN_CODE } });
    expect(goodSetup.status).toBe(200);
    expect((await goodSetup.json()).options.user.name).toBe(ADMIN_EMAIL);
    expect(goodSetup.headers.get("set-cookie")).toContain("fmf_wa=");
  });

  test("protected endpoints reject anonymous callers", async () => {
    expect((await call("/api/me")).status).toBe(401);
    expect((await call("/api/searches")).status).toBe(401);
    expect((await call("/api/admin/overview")).status).toBe(401);
    expect((await call("/api/pro/checkout", { method: "POST", body: {} })).status).toBe(401);
  });

  let freeUser: ReturnType<typeof insertUser>;
  let proUser: ReturnType<typeof insertUser>;
  let feedPath = "";

  test("free account saves two searches, gets private RSS and is blocked from email alerts and a third search", async () => {
    freeUser = insertUser("free@example.test", "Free Hunter");
    const me = await call("/api/me", { cookie: freeUser.cookie });
    expect(me.status).toBe(200);
    const profile = await me.json();
    expect(profile.user.email).toBe("free@example.test");
    expect(profile.user.pro).toBe(false);
    expect(profile.limits).toEqual({ saved_searches: 2, email_alerts: false });

    const first = await call("/api/searches", { method: "POST", cookie: freeUser.cookie, body: { label: "Home patch", zip: "46565", miles: 50, email_alerts: false } });
    expect(first.status).toBe(201);
    const firstData = await first.json();
    feedPath = firstData.search.feed_path;
    expect(firstData.search.feed_url).toBe(`${BASE}${feedPath}`);
    expect(firstData.search.feed_token.length).toBeGreaterThan(12);

    const feed = await call(feedPath);
    expect(feed.status).toBe(200);
    const rss = await feed.text();
    expect(rss).toContain("Home patch");
    expect(rss).toContain("Shipshewana Auction &amp; Flea Market");

    const proOnly = await call("/api/searches", { method: "POST", cookie: freeUser.cookie, body: { zip: "90210", miles: 25, email_alerts: true } });
    expect(proOnly.status).toBe(403);
    expect((await proOnly.json()).error).toBe("pro_required");

    const second = await call("/api/searches", { method: "POST", cookie: freeUser.cookie, body: { zip: "90210", miles: 25 } });
    expect(second.status).toBe(201);
    const third = await call("/api/searches", { method: "POST", cookie: freeUser.cookie, body: { zip: "10001", miles: 25 } });
    expect(third.status).toBe(403);
    expect((await third.json()).error).toBe("search_limit");

    const badZip = await call("/api/searches", { method: "POST", cookie: freeUser.cookie, body: { zip: "99999", miles: 25 } });
    expect(badZip.status).toBe(404);
  });

  test("owner can update and delete a saved search, and cannot touch someone else's", async () => {
    const mine = (await (await call("/api/me", { cookie: freeUser.cookie })).json()).searches;
    const target = mine[1];
    const patched = await call(`/api/searches/${target.id}`, { method: "PATCH", cookie: freeUser.cookie, body: { label: "SoCal loop" } });
    expect(patched.status).toBe(200);
    expect((await patched.json()).search.label).toBe("SoCal loop");
    const patchedEmail = await call(`/api/searches/${target.id}`, { method: "PATCH", cookie: freeUser.cookie, body: { email_alerts: true } });
    expect(patchedEmail.status).toBe(403);

    const other = insertUser("other@example.test", "Other Person");
    const foreign = await call(`/api/searches/${target.id}`, { method: "DELETE", cookie: other.cookie });
    expect(foreign.status).toBe(404);

    const removed = await call(`/api/searches/${target.id}`, { method: "DELETE", cookie: freeUser.cookie });
    expect(removed.status).toBe(200);
    expect((await call(feedPath)).status).toBe(200);
  });
});

describe("web push, Pro email, BTCPay and admin events", () => {
  let proUser: ReturnType<typeof insertUser>;
  let proSearchId = "";
  let pushSub: Awaited<ReturnType<typeof newPushKeys>>;

  test("free text push setup: key is public, subscribe requires a session", async () => {
    const key = await call("/api/push/key");
    expect(key.status).toBe(200);
    const keyBody = await key.json();
    expect(keyBody.enabled).toBe(true);
    expect(keyBody.publicKey).toBe(config.vapid.publicKey);
    const anon = await call("/api/push/subscribe", { method: "POST", body: { subscription: await newPushKeys() } });
    expect(anon.status).toBe(401);
  });

  test("pro user saves an email-alert search and receives test push + test email", async () => {
    proUser = insertUser("pro@example.test", "Pro Picker", { proDays: 30 });
    const created = await call("/api/searches", { method: "POST", cookie: proUser.cookie, body: { label: "Pro feed", zip: "46565", miles: 50, email_alerts: true } });
    expect(created.status).toBe(201);
    proSearchId = (await created.json()).search.id;

    pushSub = await newPushKeys();
    const subscribed = await call("/api/push/subscribe", { method: "POST", cookie: proUser.cookie, body: { subscription: pushSub } });
    expect(subscribed.status).toBe(201);
    expect((await subscribed.json()).subscriptions).toBe(1);

    const before = pushRequests;
    const testPush = await call("/api/push/test", { method: "POST", cookie: proUser.cookie });
    expect(testPush.status).toBe(200);
    const testPushBody = await testPush.json();
    expect(testPushBody.sent).toBe(1);
    expect(pushRequests).toBe(before + 1);

    const testEmail = await call(`/api/searches/${proSearchId}/test-email`, { method: "POST", cookie: proUser.cookie });
    expect(testEmail.status).toBe(200);
    const emailRow = app.db.query<{ status: string; to_email: string }, []>("SELECT status, to_email FROM email_log ORDER BY id DESC LIMIT 1").get();
    expect(emailRow?.status).toBe("sent");
    expect(emailRow?.to_email).toBe("pro@example.test");
  });

  test("a Pro account has no email until it adds one for email alerts", async () => {
    const noEmail = insertUser("temporary@example.test", "No Email Pro", { proDays: 30 });
    app.db.query("UPDATE users SET email = ? WHERE id = ?").run(placeholderEmail(noEmail.id), noEmail.id);
    const me = await (await call("/api/me", { cookie: noEmail.cookie })).json();
    expect(me.user.email).toBeNull();
    expect(me.user.pro).toBe(true);

    const refused = await call("/api/searches", { method: "POST", cookie: noEmail.cookie, body: { zip: "46565", miles: 50, email_alerts: true } });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toBe("email_required");

    const plain = await call("/api/searches", { method: "POST", cookie: noEmail.cookie, body: { zip: "46565", miles: 50 } });
    expect(plain.status).toBe(201);
    const searchId = (await plain.json()).search.id;
    const patchRefused = await call(`/api/searches/${searchId}`, { method: "PATCH", cookie: noEmail.cookie, body: { email_alerts: true } });
    expect(patchRefused.status).toBe(400);
    expect((await patchRefused.json()).error).toBe("email_required");

    expect((await call("/api/pro/email", { method: "POST", cookie: noEmail.cookie, body: { email: "nope" } })).status).toBe(400);
    expect((await call("/api/pro/email", { method: "POST", cookie: noEmail.cookie, body: { email: "pro@example.test" } })).status).toBe(409);
    const saved = await call("/api/pro/email", { method: "POST", cookie: noEmail.cookie, body: { email: "alerts-pro@example.test" } });
    expect(saved.status).toBe(200);
    expect((await saved.json()).user.email).toBe("alerts-pro@example.test");

    const patched = await call(`/api/searches/${searchId}`, { method: "PATCH", cookie: noEmail.cookie, body: { email_alerts: true } });
    expect(patched.status).toBe(200);
    expect((await patched.json()).search.email_alerts).toBe(true);
    const testEmail = await call(`/api/searches/${searchId}/test-email`, { method: "POST", cookie: noEmail.cookie });
    expect(testEmail.status).toBe(200);
    const lastMail = app.db.query<{ to_email: string }, []>("SELECT to_email FROM email_log ORDER BY id DESC LIMIT 1").get()!;
    expect(lastMail.to_email).toBe("alerts-pro@example.test");

    const free = await call("/api/pro/email", { method: "POST", cookie: freeUserCookie(), body: { email: "free-alert@example.test" } });
    expect(free.status).toBe(403);
  });

  test("repeat subscription upserts instead of duplicating", async () => {
    const again = await call("/api/push/subscribe", { method: "POST", cookie: proUser.cookie, body: { subscription: pushSub } });
    expect(again.status).toBe(201);
    expect((await again.json()).subscriptions).toBe(1);
  });

  test("BTCPay Pro activates immediately on Processing, revokes on bounce, and never double-credits on Settled", async () => {
    const before = (await (await call("/api/me", { cookie: proUser.cookie })).json()).user.pro_until;
    const checkout = await call("/api/pro/checkout", { method: "POST", cookie: proUser.cookie, body: { plan: "pro_yearly" } });
    expect(checkout.status).toBe(201);
    const order = await checkout.json();
    expect(order.checkout_link).toContain("http://localhost/checkout/");
    const payment = app.db.query<{ invoice_id: string; status: string; amount: string }, [string]>("SELECT invoice_id, status, amount FROM payments WHERE order_id = ?").get(order.order_id)!;
    expect(payment.status).toBe("New");
    expect(payment.amount).toBe("9.00");

    const pending = await call(`/api/pro/status?order=${order.order_id}`, { cookie: proUser.cookie });
    expect(pending.status).toBe(200);
    expect((await pending.json()).order.credited).toBe(false);

    // Payment seen in mempool (0-conf): Pro is granted immediately.
    stubInvoices.get(payment.invoice_id)!.status = "Processing";
    const processing = await (await call(`/api/pro/status?order=${order.order_id}`, { cookie: proUser.cookie })).json();
    expect(processing.order.credited).toBe(true);
    expect(processing.order.status).toBe("Processing");
    expect(processing.user.pro).toBe(true);
    const extended = new Date(processing.user.pro_until).getTime() - new Date(before).getTime();
    expect(extended).toBeGreaterThan(364 * 86400_000);
    expect(extended).toBeLessThan(366 * 86400_000);

    // The payment bounces: the granted days are removed again.
    stubInvoices.get(payment.invoice_id)!.status = "Invalid";
    const bounced = await (await call(`/api/pro/status?order=${order.order_id}`, { cookie: proUser.cookie })).json();
    expect(bounced.order.credited).toBe(false);
    expect(bounced.order.revoked_at).toBeTruthy();
    expect(bounced.order.status).toBe("Invalid");
    expect(Math.abs(new Date(bounced.user.pro_until).getTime() - new Date(before).getTime())).toBeLessThan(2000);
    const bouncedAgain = await (await call(`/api/pro/status?order=${order.order_id}`, { cookie: proUser.cookie })).json();
    expect(bouncedAgain.user.pro_until).toBe(bounced.user.pro_until);

    // Second order: Processing grants once, Settled does not grant again.
    const checkout2 = await (await call("/api/pro/checkout", { method: "POST", cookie: proUser.cookie, body: { plan: "pro_yearly" } })).json();
    const invoiceId2 = app.db.query<{ invoice_id: string }, [string]>("SELECT invoice_id FROM payments WHERE order_id = ?").get(checkout2.order_id)!.invoice_id;
    stubInvoices.get(invoiceId2)!.status = "Processing";
    const granted = await (await call(`/api/pro/status?order=${checkout2.order_id}`, { cookie: proUser.cookie })).json();
    expect(granted.order.credited).toBe(true);
    stubInvoices.get(invoiceId2)!.status = "Settled";
    const settled = await (await call(`/api/pro/status?order=${checkout2.order_id}`, { cookie: proUser.cookie })).json();
    expect(settled.order.status).toBe("Settled");
    expect(settled.order.credited).toBe(true);
    expect(settled.user.pro_until).toBe(granted.user.pro_until);
    const orders = await (await call("/api/pro/orders", { cookie: proUser.cookie })).json();
    expect(orders.orders.some((o: any) => o.order_id === checkout2.order_id && o.credited)).toBe(true);
  });

  test("BTCPay webhook verifies HMAC signatures and credits the order", async () => {
    const checkout = await call("/api/pro/checkout", { method: "POST", cookie: freeUserCookie(), body: { plan: "pro_yearly" } });
    expect(checkout.status).toBe(201);
    const order = await checkout.json();
    const payment = app.db.query<{ invoice_id: string }, [string]>("SELECT invoice_id FROM payments WHERE order_id = ?").get(order.order_id)!;
    stubInvoices.get(payment.invoice_id)!.status = "Settled";
    const raw = JSON.stringify({ type: "InvoiceSettled", invoiceId: payment.invoice_id, storeId: "teststore" });
    const sig = createHmac("sha256", "whsec_test").update(raw).digest("hex");
    const bad = await app.fetch(new Request(`${BASE}/api/btcpay/webhook`, { method: "POST", headers: { "content-type": "application/json", "btcpay-sig": "sha256=deadbeef" }, body: raw }));
    expect(bad.status).toBe(401);
    const good = await app.fetch(new Request(`${BASE}/api/btcpay/webhook`, { method: "POST", headers: { "content-type": "application/json", "btcpay-sig": `sha256=${sig}` }, body: raw }));
    expect(good.status).toBe(200);
    expect((await good.json()).processed).toBe(true);
    const row = app.db.query<{ credited_at: string | null; status: string }, [string]>("SELECT credited_at, status FROM payments WHERE order_id = ?").get(order.order_id)!;
    expect(row.credited_at).toBeTruthy();
    expect(row.status).toBe("Settled");

    // Bounce webhook: an already-credited invoice becomes Invalid and Pro is cancelled.
    stubInvoices.get(payment.invoice_id)!.status = "Invalid";
    const rawInvalid = JSON.stringify({ type: "InvoiceInvalid", invoiceId: payment.invoice_id, storeId: "teststore" });
    const sigInvalid = createHmac("sha256", "whsec_test").update(rawInvalid).digest("hex");
    const invalidRes = await app.fetch(new Request(`${BASE}/api/btcpay/webhook`, { method: "POST", headers: { "content-type": "application/json", "btcpay-sig": `sha256=${sigInvalid}` }, body: rawInvalid }));
    expect(invalidRes.status).toBe(200);
    expect((await invalidRes.json()).processed).toBe(true);
    const revoked = app.db.query<{ credited_at: string | null; revoked_at: string | null; status: string }, [string]>("SELECT credited_at, revoked_at, status FROM payments WHERE order_id = ?").get(order.order_id)!;
    expect(revoked.status).toBe("Invalid");
    expect(revoked.revoked_at).toBeTruthy();
    const userRow = app.db.query<{ pro_until: string | null }, []>("SELECT pro_until FROM users WHERE email = 'free@example.test'").get()!;
    expect(userRow.pro_until).toBeNull();
  });

  test("admin overview is forbidden for normal users and allowed for admins", async () => {
    const forbidden = await call("/api/admin/overview", { cookie: proUser.cookie });
    expect(forbidden.status).toBe(403);
    const admin = insertUser(ADMIN_EMAIL, "Operator", { role: "admin" });
    const ok = await call("/api/admin/overview", { cookie: admin.cookie });
    expect(ok.status).toBe(200);
    const overview = await ok.json();
    expect(overview.counts.markets).toBeGreaterThanOrEqual(505);
    expect(overview.counts.users).toBeGreaterThanOrEqual(4);
    expect(overview.components.btcpay).toBe(true);
    expect(overview.components.push).toBe(true);
    expect(overview.recent_payments.length).toBeGreaterThanOrEqual(2);
  });
});

function freeUserCookie(): string {
  const row = app.db.query<{ id: string }, []>("SELECT id FROM users WHERE email = 'free@example.test'").get()!;
  return cookieFor(row.id);
}

describe("market backend sync, events and MCP", () => {
  let adminCookie: string;

  beforeAll(() => {
    const row = app.db.query<{ id: string }, [string]>("SELECT id FROM users WHERE email = ?").get(ADMIN_EMAIL)!;
    adminCookie = cookieFor(row.id);
  });

  test("admin setup is closed once an admin already exists; status endpoint reports it", async () => {
    const status = await (await call("/api/admin/setup-status")).json();
    expect(status.setup_required).toBe(false);
    expect(status.admin_configured).toBe(true);
    const again = await call("/api/admin/setup/options", { method: "POST", body: { email: ADMIN_EMAIL, name: "Second Admin", code: ADMIN_CODE } });
    expect(again.status).toBe(409);
    expect((await again.json()).error).toBe("admin_exists");
  });

  test("admin sync pulls new OSM markets, stores them and emits notifications", async () => {
    overpassPayload = {
      elements: [
        {
          type: "node",
          id: 990001,
          lat: 41.671,
          lon: -85.579,
          tags: {
            name: "Shipshewana Test Flea Market",
            amenity: "marketplace",
            "addr:housenumber": "42",
            "addr:street": "Test Lane",
            "addr:city": "Shipshewana",
            "addr:state": "IN",
            "addr:postcode": "46565",
            opening_hours: "Sa 08:00-15:00",
            website: "shipshewanatest.example",
          },
        },
        {
          type: "node",
          id: 990002,
          lat: 41.6712,
          lon: -85.5792,
          tags: { name: "Shipshewana Test Flea Market", amenity: "marketplace", "addr:state": "IN", "addr:postcode": "46565", "addr:city": "Shipshewana", building: "yes" },
        },
      ],
    };
    const pushBefore = pushRequests;
    const res = await call("/api/admin/sync", { method: "POST", cookie: adminCookie });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.ok).toBe(true);
    expect(body.result.fetched).toBe(1);
    expect(body.result.inserted).toBe(1);
    expect(body.result.notified.push_sent).toBeGreaterThanOrEqual(1);
    expect(body.result.notified.email_sent).toBeGreaterThanOrEqual(1);
    expect(pushRequests).toBeGreaterThan(pushBefore);

    const search = await (await call("/api/markets?zip=46565&miles=50")).json();
    const added = search.markets.find((m: any) => m.name === "Shipshewana Test Flea Market");
    expect(added).toBeTruthy();
    expect(added.indoor).toBe(true);
    expect(added.address).toBe("42 Test Lane");
    expect(added.website).toBe("https://shipshewanatest.example/");

    const event = app.db.query<{ type: string; push_sent: number; email_sent: number }, []>("SELECT type, push_sent, email_sent FROM events ORDER BY created_at DESC LIMIT 1").get()!;
    expect(event.type).toBe("market_added");
    expect(event.push_sent).toBeGreaterThanOrEqual(1);
    expect(event.email_sent).toBeGreaterThanOrEqual(1);

    const again = await (await call("/api/admin/sync", { method: "POST", cookie: adminCookie })).json();
    expect(again.result.inserted).toBe(0);
    expect(again.result.updated).toBe(0);
  });

  test("admin can send a targeted announcement; only matching subscribers are notified", async () => {
    const outsider = insertUser("outsider@example.test", "Outsider", { proDays: 30 });
    await call("/api/searches", { method: "POST", cookie: outsider.cookie, body: { zip: "10001", miles: 10, email_alerts: true } });
    const before = pushRequests;
    const res = await call("/api/admin/events", {
      method: "POST",
      cookie: adminCookie,
      body: { title: "Shipshewana sidewalk sale", body: "Extra vendors this Saturday only.", url: "/?zip=46565&miles=50", target_zip: "46565", target_miles: 50 },
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.result.push_sent).toBeGreaterThanOrEqual(1);
    expect(body.result.push_failed).toBe(0);
    expect(body.result.email_sent).toBeGreaterThanOrEqual(1);
    expect(pushRequests).toBe(before + body.result.push_sent);
    const deliveries = app.db.query<{ user_id: string }, [string]>("SELECT user_id FROM notification_deliveries WHERE event_id = ? AND channel = 'email'").all(body.result.id);
    expect(deliveries.length).toBeGreaterThanOrEqual(1);
    expect(deliveries.some((d) => d.user_id === outsider.id)).toBe(false);

    const badTarget = await call("/api/admin/events", { method: "POST", cookie: adminCookie, body: { title: "x", body: "y", target_zip: "abc" } });
    expect(badTarget.status).toBe(400);
    const anon = await call("/api/admin/events", { method: "POST", body: { title: "x", body: "y" } });
    expect(anon.status).toBe(401);
  });

  test("admin can grant and revoke Pro", async () => {
    const user = insertUser("grantee@example.test", "Grantee");
    const grant = await call(`/api/admin/users/${user.id}/pro`, { method: "POST", cookie: adminCookie, body: { action: "grant", days: 30 } });
    expect(grant.status).toBe(200);
    expect((await grant.json()).user.pro).toBe(true);
    const revoke = await call(`/api/admin/users/${user.id}/pro`, { method: "POST", cookie: adminCookie, body: { action: "revoke" } });
    expect(revoke.status).toBe(200);
    expect((await revoke.json()).user.pro).toBe(false);
  });

  test("MCP server authenticates, lists tools and searches markets", async () => {
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0" } } };
    const noAuth = await call("/mcp", { method: "POST", body: init, headers: { accept: "application/json, text/event-stream" } });
    expect(noAuth.status).toBe(401);
    const authHeaders = { authorization: "Bearer mcp_test_key", accept: "application/json, text/event-stream" };
    const ok = await call("/mcp", { method: "POST", body: init, headers: authHeaders });
    expect(ok.status).toBe(200);
    const initBody = await ok.json();
    expect(initBody.result.serverInfo.name).toBe("flea-market-finder");
    const list = await (await call("/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, headers: authHeaders })).json();
    const names = list.result.tools.map((t: any) => t.name).sort();
    expect(names).toEqual(["find_flea_markets", "get_status", "list_recent_events", "send_event"]);
    const found = await (await call("/mcp", {
      method: "POST",
      body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "find_flea_markets", arguments: { zip: "46565", miles: 50, limit: 3 } } },
      headers: authHeaders,
    })).json();
    const payload = JSON.parse(found.result.content[0].text);
    expect(payload.markets.length).toBe(3);
    expect(payload.rss_url).toContain("/rss?zip=46565&miles=50");
  });

  test("MCP send_event emits notifications and is visible in recent events", async () => {
    const authHeaders = { authorization: "Bearer mcp_test_key", accept: "application/json, text/event-stream" };
    const before = pushRequests;
    const sent = await (await call("/mcp", {
      method: "POST",
      body: { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "send_event", arguments: { title: "MCP says hi", body: "Sent by an agent through MCP.", url: "/?zip=46565&miles=50" } } },
      headers: authHeaders,
    })).json();
    const result = JSON.parse(sent.result.content[0].text);
    expect(result.ok).toBe(true);
    expect(result.push_sent).toBeGreaterThanOrEqual(1);
    expect(pushRequests).toBeGreaterThan(before);
    const events = await (await call("/mcp", {
      method: "POST",
      body: { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "list_recent_events", arguments: { limit: 5 } } },
      headers: authHeaders,
    })).json();
    const recent = JSON.parse(events.result.content[0].text);
    expect(recent.events.some((e: any) => e.title === "MCP says hi" && e.source === "mcp")).toBe(true);
  });
});

describe("Pro MCP access and self-scoped events", () => {
  let proUser: ReturnType<typeof insertUser>;
  let token = "";
  let pushSub: Awaited<ReturnType<typeof newPushKeys>>;

  beforeAll(async () => {
    proUser = insertUser("mcp-pro@example.test", "MCP Pro", { proDays: 30 });
    pushSub = await newPushKeys();
    await call("/api/push/subscribe", { method: "POST", cookie: proUser.cookie, body: { subscription: pushSub } });
    await call("/api/searches", { method: "POST", cookie: proUser.cookie, body: { label: "MCP watch", zip: "46565", miles: 50, email_alerts: true } });
  });

  test("free accounts cannot generate an MCP token", async () => {
    const res = await call("/api/pro/mcp-token", { method: "POST", cookie: freeUserCookie() });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("pro_required");
  });

  test("Pro accounts get a one-time MCP token; /api/me only exposes a hint", async () => {
    const res = await call("/api/pro/mcp-token", { method: "POST", cookie: proUser.cookie });
    expect(res.status).toBe(201);
    const body = await res.json();
    token = body.token;
    expect(token.startsWith("fmf_pro_")).toBe(true);
    expect(body.hint).toContain("…");
    expect(body.endpoint).toBe(`${BASE}/mcp`);
    expect(body.notice).toContain("Copy this token now");
    const me = await call("/api/me", { cookie: proUser.cookie });
    const meText = await me.text();
    expect(meText).not.toContain(token);
    const meBody = JSON.parse(meText);
    expect(meBody.mcp.available).toBe(true);
    expect(meBody.mcp.endpoint).toBe(`${BASE}/mcp`);
    expect(meBody.mcp.token.hint).toBe(body.hint);
    const stored = app.db.query<{ token_hash: string }, [string]>("SELECT token_hash FROM mcp_tokens WHERE user_id = ?").get(proUser.id)!;
    expect(stored.token_hash).toBe(sha256Hex(token));
  });

  test("Pro token authenticates MCP and send_event notifies only the token owner", async () => {
    const headers = { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" };
    const init = await call("/mcp", {
      method: "POST",
      headers,
      body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "pro-agent", version: "1.0" } } },
    });
    expect(init.status).toBe(200);
    const list = await (await call("/mcp", { method: "POST", headers, body: { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} } })).json();
    const sendTool = list.result.tools.find((t: any) => t.name === "send_event");
    expect(sendTool.description).toContain("your own");
    const before = pushRequests;
    const sent = await (await call("/mcp", {
      method: "POST",
      headers,
      body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "send_event", arguments: { title: "Pro agent ping", body: "Only MCP Pro should receive this.", url: "/#account" } } },
    })).json();
    const result = JSON.parse(sent.result.content[0].text);
    expect(result.ok).toBe(true);
    expect(result.self_only).toBe(true);
    expect(result.push_sent).toBe(1);
    expect(result.email_sent).toBe(1);
    expect(pushRequests).toBe(before + 1);
    const event = app.db.query<{ source: string; type: string; target_zip: string | null }, [string]>("SELECT source, type, target_zip FROM events WHERE id = ?").get(result.id)!;
    expect(event.source).toBe("mcp_pro");
    expect(event.type).toBe("pro_mcp_event");
    expect(event.target_zip).toBeNull();
    const deliveryUsers = app.db.query<{ user_id: string; channel: string }, [string]>("SELECT DISTINCT user_id, channel FROM notification_deliveries WHERE event_id = ?").all(result.id);
    expect(deliveryUsers.length).toBeGreaterThanOrEqual(2);
    expect(deliveryUsers.every((d) => d.user_id === proUser.id)).toBe(true);
    const read = await (await call("/mcp", { method: "POST", headers, body: { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_recent_events", arguments: { limit: 5 } } } })).json();
    expect(JSON.parse(read.result.content[0].text).events.some((e: any) => e.id === result.id)).toBe(true);
  });

  test("rotating the MCP token invalidates the old token", async () => {
    const rotated = await (await call("/api/pro/mcp-token", { method: "POST", cookie: proUser.cookie })).json();
    expect(rotated.token).not.toBe(token);
    const oldHeaders = { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" };
    const oldRes = await call("/mcp", { method: "POST", headers: oldHeaders, body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } });
    expect(oldRes.status).toBe(401);
    token = rotated.token;
    const newHeaders = { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" };
    const newRes = await call("/mcp", { method: "POST", headers: newHeaders, body: { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} } });
    expect(newRes.status).toBe(200);
  });

  test("a Pro MCP token stops working when Pro expires or is revoked", async () => {
    app.db.query("UPDATE users SET pro_until = NULL WHERE id = ?").run(proUser.id);
    const headers = { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" };
    const res = await call("/mcp", { method: "POST", headers, body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("pro_required");
    const tokenRes = await call("/api/pro/mcp-token", { method: "POST", cookie: proUser.cookie });
    expect(tokenRes.status).toBe(403);
  });
});
