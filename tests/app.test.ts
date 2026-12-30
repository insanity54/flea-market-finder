import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as webpush from "web-push";
import { createApp, type App } from "../src/app";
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
    expect(body.markets).toBeGreaterThanOrEqual(505);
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
    const distances = body.markets.map((m: any) => m.distance_miles);
    expect([...distances].sort((a, b) => a - b)).toEqual(distances);
    expect(body.rss_url).toBe(`${BASE}/rss?zip=46565&miles=50`);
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
    for (const needle of ["# Flea Market Finder", "/api/markets", "/rss", "/status", "/metrics", "/mcp", "send_event", "passkey", "Pro", "BTCPay", "ADMIN_SIGNUP_CODE", "/llms.txt"]) {
      expect(body).toContain(needle);
    }
    expect(body).not.toContain(config.mcpApiKey);
    expect(body).not.toContain(config.adminSignupCode);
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

  test("admin page redirects anonymous visitors", async () => {
    const res = await call("/admin");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/?admin=1");
  });
});

describe("passkey endpoints, sessions and saved searches", () => {
  test("registration options require a real email and gate admin emails with the setup code", async () => {
    const ok = await call("/api/auth/register/options", { method: "POST", body: { email: "new-user@example.test", name: "New User" } });
    expect(ok.status).toBe(200);
    const data = await ok.json();
    expect(data.options.rp.id).toBe("localhost");
    expect(data.options.challenge.length).toBeGreaterThan(20);
    expect(data.options.user.name).toBe("new-user@example.test");
    expect(ok.headers.get("set-cookie")).toContain("fmf_wa=");
    expect(ok.headers.get("set-cookie")).toContain("HttpOnly");

    const noCode = await call("/api/auth/register/options", { method: "POST", body: { email: ADMIN_EMAIL, name: "Admin" } });
    expect(noCode.status).toBe(403);
    expect((await noCode.json()).error).toBe("admin_code_required");
    const wrongCode = await call("/api/auth/register/options", { method: "POST", body: { email: ADMIN_EMAIL, name: "Admin", admin_code: "nope" } });
    expect(wrongCode.status).toBe(403);
    expect((await wrongCode.json()).error).toBe("invalid_admin_code");
    const goodCode = await call("/api/auth/register/options", { method: "POST", body: { email: ADMIN_EMAIL, name: "Admin", admin_code: ADMIN_CODE } });
    expect(goodCode.status).toBe(200);

    const badEmail = await call("/api/auth/register/options", { method: "POST", body: { email: "not-an-email", name: "X" } });
    expect(badEmail.status).toBe(400);

    const missing = await call("/api/auth/register/verify", { method: "POST", body: { response: { id: "x" } } });
    expect(missing.status).toBe(400);

    const loginMissing = await call("/api/auth/login/options", { method: "POST", body: { email: "nobody@example.test" } });
    expect(loginMissing.status).toBe(404);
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

  test("repeat subscription upserts instead of duplicating", async () => {
    const again = await call("/api/push/subscribe", { method: "POST", cookie: proUser.cookie, body: { subscription: pushSub } });
    expect(again.status).toBe(201);
    expect((await again.json()).subscriptions).toBe(1);
  });

  test("BTCPay checkout uses a stub Greenfield API and Pro activates only when Settled, idempotently", async () => {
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

    stubInvoices.get(payment.invoice_id)!.status = "Settled";
    const settled = await call(`/api/pro/status?order=${order.order_id}`, { cookie: proUser.cookie });
    const settledBody = await settled.json();
    expect(settledBody.order.credited).toBe(true);
    expect(settledBody.order.status).toBe("Settled");
    expect(settledBody.user.pro).toBe(true);
    const extended = new Date(settledBody.user.pro_until).getTime() - new Date(before).getTime();
    expect(extended).toBeGreaterThan(364 * 86400_000);
    expect(extended).toBeLessThan(366 * 86400_000);

    const repeat = await (await call(`/api/pro/status?order=${order.order_id}`, { cookie: proUser.cookie })).json();
    expect(repeat.user.pro_until).toBe(settledBody.user.pro_until);
    const orders = await (await call("/api/pro/orders", { cookie: proUser.cookie })).json();
    expect(orders.orders.some((o: any) => o.order_id === order.order_id && o.credited)).toBe(true);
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
