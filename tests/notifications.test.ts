import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as webpush from "web-push";
import { createApp, type App } from "../src/app";
import { loadConfig, type AppConfig } from "../src/config";
import { nowIso } from "../src/db";
import { sha256Hex } from "../src/util";

const BASE = "http://localhost:3998";
const NOW = new Date("2027-01-15T16:00:00.000Z"); // Fri 11:00 America/New_York
let pushStub: ReturnType<typeof Bun.serve>;
let pushRequests = 0;
let app: App;
let config: AppConfig;

function makePushStub() {
  const certDir = "/tmp/fmf-notif-tls";
  mkdirSync(certDir, { recursive: true });
  const keyPath = join(certDir, "key.pem");
  const certPath = join(certDir, "cert.pem");
  const gen = Bun.spawnSync([
    "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath,
    "-days", "2", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
  ]);
  if (gen.exitCode !== 0) throw new Error(`openssl failed: ${gen.stderr.toString()}`);
  return Bun.serve({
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
}

beforeAll(() => {
  pushStub = makePushStub();
  const vapid = webpush.generateVAPIDKeys();
  const seedPath = "/tmp/fmf-scheduler-test-seed.json";
  writeFileSync(
    seedPath,
    JSON.stringify({
      count: 1,
      markets: [
        {
          id: "sched-test-market",
          name: "Scheduler Test Market",
          address: "1 Test Way",
          city: "New York",
          state: "NY",
          zip: "10001",
          lat: 40.7128,
          lon: -74.006,
          schedule: "Daily, 10am–4pm",
          opening_hours: "Mo-Su 10:00-16:00",
          schedule_rules: "",
          admission: "$5",
          vendor_fee: "$50",
          social_links: [],
          intel_sources: [],
          website: "https://example.test/",
          phone: "",
          description: "Daily test market for the notification scheduler.",
          indoor: false,
          source: "curated",
          source_id: "sched-test-market",
        },
      ],
    }),
  );
  config = loadConfig({
    NODE_ENV: "test",
    PORT: "3998",
    PUBLIC_BASE_URL: BASE,
    RP_ID: "localhost",
    DB_PATH: ":memory:",
    SEED_PATH: seedPath,
    INTEL_PATH: "/tmp/fmf-no-intel-file.json",
    ADMIN_EMAILS: "admin@example.test",
    ADMIN_SIGNUP_CODE: "test-admin-code",
    VAPID_PUBLIC_KEY: vapid.publicKey,
    VAPID_PRIVATE_KEY: vapid.privateKey,
    VAPID_SUBJECT: "mailto:test@example.test",
    PUSH_INSECURE_TLS: "true",
    SMTP_TRANSPORT: "json",
    SMTP_FROM: "finder@example.test",
    MCP_API_KEY: "mcp_test_key",
    OSM_SYNC_ENABLED: "false",
    OSM_SYNC_ON_START: "false",
  });
  app = createApp(config);
});

afterAll(() => {
  app.close();
  pushStub.stop(true);
});

function cookieFor(userId: string): string {
  const token = randomBytes(24).toString("base64url");
  app.db
    .query("INSERT INTO sessions (token_hash, user_id, created_at, expires_at, user_agent) VALUES (?, ?, ?, ?, ?)")
    .run(sha256Hex(token), userId, nowIso(), new Date(Date.now() + 86400_000).toISOString(), "test");
  return `fmf_session=${token}`;
}

function createUser(name: string, opts: { proDays?: number; email?: string } = {}) {
  const id = crypto.randomUUID();
  const now = nowIso();
  const email = opts.email ?? `${id}@passkey.invalid`;
  const proUntil = opts.proDays ? new Date(Date.now() + opts.proDays * 86400_000).toISOString() : null;
  app.db
    .query("INSERT INTO users (id, email, name, role, pro_until, created_at, updated_at) VALUES (?, ?, ?, 'user', ?, ?, ?)")
    .run(id, email, name, proUntil, now, now);
  return { id, name, email, cookie: cookieFor(id) };
}

async function call(path: string, init: { method?: string; body?: unknown; cookie?: string } = {}) {
  const headers: Record<string, string> = {};
  if (init.cookie) headers.cookie = init.cookie;
  let body: string | undefined;
  if (init.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  return app.fetch(new Request(`${BASE}${path}`, { method: init.method ?? "GET", headers, body }));
}

async function subscribePush(cookie: string) {
  const ecdh = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const raw = await crypto.subtle.exportKey("raw", ecdh.publicKey);
  const subscription = {
    endpoint: `https://127.0.0.1:${pushStub.port}/push/${randomBytes(4).toString("hex")}`,
    keys: { p256dh: Buffer.from(raw).toString("base64url"), auth: randomBytes(16).toString("base64url") },
  };
  const res = await call("/api/push/subscribe", { method: "POST", cookie, body: { subscription } });
  expect(res.status).toBe(201);
}

async function addSearch(cookie: string, emailAlerts = false) {
  const res = await call("/api/searches", { method: "POST", cookie, body: { label: "NYC", zip: "10001", miles: 25, email_alerts: emailAlerts } });
  expect(res.status).toBe(201);
}

function deliveries(userId: string, channel = "push") {
  return app.db
    .query<{ n: number }, [string, string]>("SELECT COUNT(*) AS n FROM notification_deliveries WHERE user_id = ? AND channel = ? AND status = 'sent'")
    .get(userId, channel)!.n;
}

function individualLogs(userId: string) {
  return app.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM market_notification_log WHERE user_id = ?").get(userId)!.n;
}

describe("notification settings API", () => {
  test("defaults are individual mode, 24h advance notice, no digest; validation is strict", async () => {
    const user = createUser("Settings Tester");
    const res = await call("/api/settings/notifications", { cookie: user.cookie });
    expect(res.status).toBe(200);
    expect((await res.json()).settings).toEqual({
      enabled: true,
      mode: "individual",
      advance_hours: 24,
      digest_frequency: "daily",
      digest_limit: 1,
      last_digest_at: null,
    });
    const me = await (await call("/api/me", { cookie: user.cookie })).json();
    expect(me.notifications.advance_hours).toBe(24);
    expect(me.notifications.mode).toBe("individual");

    for (const body of [
      { mode: "everything" },
      { advance_hours: 0 },
      { advance_hours: 337 },
      { advance_hours: 12.5 },
      { digest_frequency: "monthly" },
      { digest_frequency: "daily", digest_limit: 25 },
      { digest_frequency: "weekly", digest_limit: 29 },
      { enabled: "maybe" },
    ]) {
      const bad = await call("/api/settings/notifications", { method: "PATCH", cookie: user.cookie, body });
      expect(bad.status).toBe(400);
    }
    const ok = await call("/api/settings/notifications", { method: "PATCH", cookie: user.cookie, body: { advance_hours: 48 } });
    expect(ok.status).toBe(200);
    expect((await ok.json()).settings.advance_hours).toBe(48);
    const anon = await call("/api/settings/notifications");
    expect(anon.status).toBe(401);
  });
});

describe("individual notifications (default)", () => {
  test("every upcoming flea market in the search area is notified once, 24h before it opens, and reruns do not duplicate", async () => {
    const bob = createUser("Bob Individual");
    await addSearch(bob.cookie);
    await subscribePush(bob.cookie);
    const before = pushRequests;
    const first = await app.notifications.runNotificationScheduler(NOW);
    expect(pushRequests).toBe(before + 1);
    expect(first.push_sent).toBeGreaterThanOrEqual(1);
    expect(deliveries(bob.id)).toBe(1);
    expect(individualLogs(bob.id)).toBe(1);
    // The same run again must not repeat the same market occurrence.
    const repeat = await app.notifications.runNotificationScheduler(NOW);
    expect(repeat.individual_notifications).toBe(0);
    expect(deliveries(bob.id)).toBe(1);
    expect(pushRequests).toBe(before + 1);
    // The next day's occurrence gets its own notification when it enters the 24h window.
    await app.notifications.runNotificationScheduler(new Date("2027-01-16T16:01:00.000Z"));
    expect(deliveries(bob.id)).toBe(2);
    expect(individualLogs(bob.id)).toBe(2);
  });

  test("advance_hours is user-configurable and notifications_enabled can pause alerts", async () => {
    const carol = createUser("Carol Six Hours");
    await call("/api/settings/notifications", { method: "PATCH", cookie: carol.cookie, body: { advance_hours: 6 } });
    await addSearch(carol.cookie);
    await subscribePush(carol.cookie);
    await app.notifications.runNotificationScheduler(NOW); // 23h before open, outside Carol's 6h window
    expect(deliveries(carol.id)).toBe(0);
    await app.notifications.runNotificationScheduler(new Date("2027-01-16T10:00:00.000Z")); // 5h before open
    expect(deliveries(carol.id)).toBe(1);
    expect(individualLogs(carol.id)).toBe(1);

    const dave = createUser("Dave Paused");
    await call("/api/settings/notifications", { method: "PATCH", cookie: dave.cookie, body: { enabled: false, advance_hours: 48 } });
    await addSearch(dave.cookie);
    await subscribePush(dave.cookie);
    await app.notifications.runNotificationScheduler(NOW);
    expect(deliveries(dave.id)).toBe(0);
    expect(individualLogs(dave.id)).toBe(0);
  });
});

describe("digest notifications", () => {
  test("daily digest limit N=1 allows one digest per day and groups upcoming markets", async () => {
    const erin = createUser("Erin Daily Digest");
    const patched = await call("/api/settings/notifications", { method: "PATCH", cookie: erin.cookie, body: { mode: "digest", digest_frequency: "daily", digest_limit: 1 } });
    expect(patched.status).toBe(200);
    await addSearch(erin.cookie);
    await subscribePush(erin.cookie);
    await app.notifications.runNotificationScheduler(NOW);
    expect(deliveries(erin.id)).toBe(1);
    let last = app.db.query<{ last_digest_at: string | null }, [string]>("SELECT last_digest_at FROM users WHERE id = ?").get(erin.id)!.last_digest_at;
    expect(last).toBe(NOW.toISOString());
    // 23h later is still inside the 24h minimum spacing for N=1/day.
    await app.notifications.runNotificationScheduler(new Date(NOW.getTime() + 23 * 3600_000));
    expect(deliveries(erin.id)).toBe(1);
    // After 24h the next daily digest can go out.
    await app.notifications.runNotificationScheduler(new Date(NOW.getTime() + 24 * 3600_000 + 60_000));
    expect(deliveries(erin.id)).toBe(2);
    last = app.db.query<{ last_digest_at: string | null }, [string]>("SELECT last_digest_at FROM users WHERE id = ?").get(erin.id)!.last_digest_at;
    expect(last).toBe(new Date(NOW.getTime() + 24 * 3600_000 + 60_000).toISOString());
  });

  test("daily digest limit N=2 spaces digests 12h apart", async () => {
    const frank = createUser("Frank Twice Daily");
    await call("/api/settings/notifications", { method: "PATCH", cookie: frank.cookie, body: { mode: "digest", digest_frequency: "daily", digest_limit: 2 } });
    await addSearch(frank.cookie);
    await subscribePush(frank.cookie);
    await app.notifications.runNotificationScheduler(NOW);
    expect(deliveries(frank.id)).toBe(1);
    await app.notifications.runNotificationScheduler(new Date(NOW.getTime() + 11 * 3600_000));
    expect(deliveries(frank.id)).toBe(1); // less than 12h since last digest
    await app.notifications.runNotificationScheduler(new Date(NOW.getTime() + 12 * 3600_000 + 60_000));
    expect(deliveries(frank.id)).toBe(2);
    await app.notifications.runNotificationScheduler(new Date(NOW.getTime() + 13 * 3600_000));
    expect(deliveries(frank.id)).toBe(2); // still inside the next 12h interval
  });

  test("weekly digest limit N=1 sends once a week; N=2 spaces digests 3.5 days apart", async () => {
    const gina = createUser("Gina Weekly");
    await call("/api/settings/notifications", { method: "PATCH", cookie: gina.cookie, body: { mode: "digest", digest_frequency: "weekly", digest_limit: 1 } });
    await addSearch(gina.cookie);
    await subscribePush(gina.cookie);
    await app.notifications.runNotificationScheduler(NOW);
    expect(deliveries(gina.id)).toBe(1);
    await app.notifications.runNotificationScheduler(new Date(NOW.getTime() + 3 * 86400_000));
    expect(deliveries(gina.id)).toBe(1);

    const hank = createUser("Hank Weekly Twice");
    await call("/api/settings/notifications", { method: "PATCH", cookie: hank.cookie, body: { mode: "digest", digest_frequency: "weekly", digest_limit: 2 } });
    await addSearch(hank.cookie);
    await subscribePush(hank.cookie);
    await app.notifications.runNotificationScheduler(NOW);
    expect(deliveries(hank.id)).toBe(1);
    await app.notifications.runNotificationScheduler(new Date(NOW.getTime() + 86400_000));
    expect(deliveries(hank.id)).toBe(1);
    await app.notifications.runNotificationScheduler(new Date(NOW.getTime() + Math.floor(3.5 * 86400_000) + 60_000));
    expect(deliveries(hank.id)).toBe(2);
  });
});

describe("email integration", () => {
  test("Pro user with email alerts gets individual emails and digest emails; free users and non-alert searches do not", async () => {
    const ivy = createUser("Ivy Pro", { proDays: 30, email: "ivy-pro@example.test" });
    await addSearch(ivy.cookie, true);
    await subscribePush(ivy.cookie);
    const mailBefore = app.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM email_log").get()!.n;
    await app.notifications.runNotificationScheduler(NOW);
    expect(deliveries(ivy.id, "email")).toBe(1);
    const mail = app.db.query<{ to_email: string; subject: string; status: string }, []>("SELECT to_email, subject, status FROM email_log ORDER BY id DESC LIMIT 1").get()!;
    expect(mail.to_email).toBe("ivy-pro@example.test");
    expect(mail.subject).toContain("Scheduler Test Market opens soon");
    expect(mail.status).toBe("sent");

    // Weekly digest email includes all upcoming markets.
    await call("/api/settings/notifications", { method: "PATCH", cookie: ivy.cookie, body: { mode: "digest", digest_frequency: "weekly", digest_limit: 1 } });
    await app.notifications.runNotificationScheduler(new Date(NOW.getTime() + 86400_000));
    expect(deliveries(ivy.id, "email")).toBe(2);
    const digestMail = app.db.query<{ subject: string }, []>("SELECT subject FROM email_log ORDER BY id DESC LIMIT 1").get()!;
    expect(digestMail.subject).toMatch(/upcoming flea market.*next 7 days/);

    const jack = createUser("Jack Pro No Alerts", { proDays: 30, email: "jack-pro@example.test" });
    await addSearch(jack.cookie, false);
    await subscribePush(jack.cookie);
    const countBefore = app.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM email_log WHERE to_email = ?").get("jack-pro@example.test")!.n;
    await app.notifications.runNotificationScheduler(NOW);
    const countAfter = app.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM email_log WHERE to_email = ?").get("jack-pro@example.test")!.n;
    expect(countBefore).toBe(0);
    expect(countAfter).toBe(0);
    expect(deliveries(jack.id, "push")).toBe(1);
    expect(app.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM email_log").get()!.n).toBeGreaterThan(mailBefore);
  });
});
