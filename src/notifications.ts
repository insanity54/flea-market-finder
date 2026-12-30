import https from "node:https";
import * as webpush from "web-push";
import nodemailer, { type Transporter } from "nodemailer";
import type { AppConfig } from "./config";
import { pushConfigured, smtpConfigured } from "./config";
import type { Db } from "./db";
import { nowIso } from "./db";
import type { AuthService, UserRow } from "./auth";
import { contactEmail, isPro } from "./auth";
import type { Metrics } from "./metrics";
import { searchMarkets, type MarketWithDistance } from "./markets";
import { formatOccurrence, getOccurrences, nextOccurrence, type Occurrence } from "./schedule";
import { escapeHtml, formatDateShort, lookupZip, haversineMiles, HttpError } from "./util";

export type PushPayload = {
  title: string;
  body: string;
  url: string;
  tag?: string;
  icon?: string;
  badge?: string;
};

type PushRow = {
  id: number;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  failure_count: number;
};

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

export class PushService {
  readonly configured: boolean;
  private reason = "";
  private agent: https.Agent | undefined;

  constructor(private config: AppConfig) {
    this.configured = pushConfigured(config);
    if (config.pushInsecureTls) this.agent = new https.Agent({ rejectUnauthorized: false });
    if (this.configured) {
      try {
        webpush.setVapidDetails(config.vapid.subject, config.vapid.publicKey, config.vapid.privateKey);
      } catch (error) {
        this.configured = false;
        this.reason = error instanceof Error ? error.message : "Invalid VAPID keys";
        console.error("[push] VAPID configuration failed:", this.reason);
      }
    }
  }

  get disabledReason(): string {
    return this.reason || (this.configured ? "" : "Web push is not configured (VAPID keys missing).");
  }

  async send(subscription: { endpoint: string; keys: { p256dh: string; auth: string } }, payload: PushPayload) {
    const body = JSON.stringify({
      icon: "/icon-192.png",
      badge: "/badge-72.png",
      ...payload,
    });
    try {
      await webpush.sendNotification(subscription, body, { TTL: 86400, urgency: "normal", ...(this.agent ? { agent: this.agent } : {}) });
      return { ok: true as const, status: 201, error: "" };
    } catch (error) {
      const status = Number((error as { statusCode?: number }).statusCode ?? 0);
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false as const, status, error: message.slice(0, 300), gone: status === 404 || status === 410 };
    }
  }
}

export type MailInput = { to: string; subject: string; html: string; text: string };

export class EmailService {
  readonly configured: boolean;
  readonly mode: "smtp" | "json" | "disabled";
  private transporter: Transporter | null = null;

  constructor(private config: AppConfig) {
    this.configured = smtpConfigured(config);
    this.mode = config.smtp.mode;
    if (config.smtp.mode === "json") {
      this.transporter = nodemailer.createTransport({ jsonTransport: true });
    } else if (config.smtp.mode === "smtp") {
      this.transporter = nodemailer.createTransport({
        host: config.smtp.host,
        port: config.smtp.port,
        secure: config.smtp.secure,
        auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 15_000,
      });
    }
  }

  async send(mail: MailInput): Promise<{ ok: boolean; error: string }> {
    if (!this.transporter) return { ok: false, error: "SMTP is not configured." };
    try {
      await this.transporter.sendMail({
        from: { name: this.config.smtp.fromName, address: this.config.smtp.from },
        to: mail.to,
        replyTo: this.config.smtp.replyTo || undefined,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      });
      return { ok: true, error: "" };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[email] send failed:", message);
      return { ok: false, error: message.slice(0, 300) };
    }
  }
}

export type DeliveryCounts = { push_sent: number; push_failed: number; email_sent: number; email_failed: number };

export type NotificationMode = "individual" | "digest";
export type DigestFrequency = "daily" | "weekly";

export type NotificationSettings = {
  enabled: boolean;
  mode: NotificationMode;
  advance_hours: number;
  digest_frequency: DigestFrequency;
  digest_limit: number;
  last_digest_at: string | null;
};

export type SchedulerSummary = {
  ran_at: string;
  users_checked: number;
  individual_notifications: number;
  digest_notifications: number;
  push_sent: number;
  push_failed: number;
  email_sent: number;
  email_failed: number;
};

type UpcomingEntry = {
  market: MarketWithDistance;
  search: SearchRow;
  occurrence: Occurrence;
  email_alerts: boolean;
};

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function settingsFromUser(user: Pick<UserRow, "notifications_enabled" | "notification_mode" | "advance_hours" | "digest_frequency" | "digest_limit" | "last_digest_at">): NotificationSettings {
  const frequency: DigestFrequency = user.digest_frequency === "weekly" ? "weekly" : "daily";
  return {
    enabled: user.notifications_enabled !== 0,
    mode: user.notification_mode === "digest" ? "digest" : "individual",
    advance_hours: clampInt(user.advance_hours, 24, 1, 336),
    digest_frequency: frequency,
    digest_limit: clampInt(user.digest_limit, 1, 1, frequency === "weekly" ? 28 : 24),
    last_digest_at: user.last_digest_at ?? null,
  };
}

export class NotificationService {
  constructor(
    private db: Db,
    private config: AppConfig,
    private metrics: Metrics,
    private auth: AuthService,
    readonly pushService: PushService,
    readonly emailService: EmailService,
  ) {}

  private logDelivery(eventId: string | null, userId: string | null, channel: string, status: string, detail = ""): void {
    this.db
      .query("INSERT INTO notification_deliveries (event_id, user_id, channel, status, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(eventId, userId, channel, status, detail.slice(0, 400), nowIso());
  }

  async sendPushToUser(
    userId: string,
    payload: PushPayload,
    eventId: string | null = null,
  ): Promise<{ sent: number; failed: number }> {
    const rows = this.db.query<PushRow, [string]>("SELECT * FROM push_subscriptions WHERE user_id = ?").all(userId);
    let sent = 0;
    let failed = 0;
    for (const row of rows) {
      const result = await this.pushService.send(
        { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
        { ...payload, tag: payload.tag ?? eventId ?? "fmf" },
      );
      if (result.ok) {
        sent += 1;
        this.db
          .query("UPDATE push_subscriptions SET last_success_at = ?, failure_count = 0 WHERE id = ?")
          .run(nowIso(), row.id);
        this.logDelivery(eventId, userId, "push", "sent");
        this.metrics.increment("fleamarketfinder_notifications_sent_total", "Notifications sent by channel.", { channel: "push" });
      } else {
        failed += 1;
        if (result.gone) {
          this.db.query("DELETE FROM push_subscriptions WHERE id = ?").run(row.id);
        } else {
          this.db
            .query("UPDATE push_subscriptions SET last_failure_at = ?, failure_count = failure_count + 1 WHERE id = ?")
            .run(nowIso(), row.id);
        }
        this.logDelivery(eventId, userId, "push", "failed", result.error);
        this.metrics.increment("fleamarketfinder_notifications_failed_total", "Notifications that failed by channel.", { channel: "push" });
      }
    }
    return { sent, failed };
  }

  async sendEmailToUser(
    user: Pick<UserRow, "id" | "email" | "name">,
    subject: string,
    html: string,
    text: string,
    eventId: string | null = null,
  ): Promise<boolean> {
    const result = await this.emailService.send({ to: user.email, subject, html, text });
    this.db
      .query("INSERT INTO email_log (user_id, to_email, subject, status, error, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(user.id, user.email, subject, result.ok ? "sent" : "failed", result.error, nowIso());
    this.logDelivery(eventId, user.id, "email", result.ok ? "sent" : "failed", result.error);
    if (result.ok) {
      this.metrics.increment("fleamarketfinder_notifications_sent_total", "Notifications sent by channel.", { channel: "email" });
    } else {
      this.metrics.increment("fleamarketfinder_notifications_failed_total", "Notifications that failed by channel.", { channel: "email" });
    }
    return result.ok;
  }

  emailHtml(title: string, intro: string, bodyHtml: string, ctaUrl: string, ctaLabel: string): string {
    const base = this.config.baseUrl;
    return `<!doctype html><html><body style="margin:0;background:#f7f1e3;font-family:Georgia,'Times New Roman',serif;color:#1f2a24">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f7f1e3;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fffdf7;border:1px solid #e2d7c3;border-radius:14px;overflow:hidden">
<tr><td style="background:#1f2a24;color:#fffdf7;padding:20px 28px;font-size:20px;font-weight:bold">Flea Market Finder</td></tr>
<tr><td style="padding:28px">
<h1 style="margin:0 0 12px;font-size:26px;line-height:1.2">${escapeHtml(title)}</h1>
<p style="margin:0 0 18px;font-size:16px;line-height:1.55;color:#46534b;font-family:system-ui,sans-serif">${escapeHtml(intro)}</p>
${bodyHtml}
<p style="margin:24px 0 8px"><a href="${escapeHtml(ctaUrl)}" style="display:inline-block;background:#c94f2d;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-family:system-ui,sans-serif;font-weight:600">${escapeHtml(ctaLabel)}</a></p>
</td></tr>
<tr><td style="padding:16px 28px;background:#f3ead8;color:#6b6257;font-size:12px;font-family:system-ui,sans-serif">
You are receiving this because you enabled email alerts on your Flea Market Finder Pro account.
<a href="${escapeHtml(base)}/llms.txt" style="color:#2f6b63">How this service works</a>.
</td></tr></table></td></tr></table></body></html>`;
  }

  private safeUrl(url: string): string {
    return url.startsWith("/") && !url.startsWith("//") ? url.slice(0, 300) : "/";
  }

  async dispatchAnnouncement(input: {
    title: string;
    body: string;
    url?: string;
    type?: string;
    source?: string;
    target_zip?: string | null;
    target_miles?: number | null;
  }) {
    const title = input.title.trim().slice(0, 140);
    const body = input.body.trim().slice(0, 1200);
    if (!title || !body) throw new HttpError(400, "invalid_event", "An event needs a title and a message.");
    let targetCenter: { lat: number; lon: number; zip: string } | null = null;
    let targetMiles: number | null = null;
    if (input.target_zip) {
      const place = lookupZip(input.target_zip);
      if (!place) throw new HttpError(400, "invalid_zip", "The target ZIP code was not found.");
      targetMiles = Math.max(1, Math.min(500, Math.trunc(Number(input.target_miles) || 25)));
      targetCenter = { lat: place.latitude, lon: place.longitude, zip: place.zip };
    }
    const eventId = crypto.randomUUID();
    const url = this.safeUrl(input.url || "/");
    const now = nowIso();
    this.db
      .query(
        "INSERT INTO events (id, type, title, body, url, source, target_zip, target_miles, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(eventId, input.type || "announcement", title, body, url, input.source || "admin", targetCenter?.zip ?? null, targetMiles, now);

    const users = this.db.query<UserRow, []>("SELECT * FROM users ORDER BY created_at").all();
    const searches = this.db.query<SearchRow, []>("SELECT * FROM saved_searches").all();
    let pushSent = 0;
    let pushFailed = 0;
    let emailSent = 0;
    let emailFailed = 0;
    const paragraphs = body.split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px;font-size:16px;line-height:1.55;font-family:system-ui,sans-serif">${escapeHtml(p).replace(/\n/g, "<br>")}</p>`).join("");
    for (const user of users) {
      const userSearches = searches.filter((s) => s.user_id === user.id);
      const inArea = (search: SearchRow) => {
        if (!targetCenter) return true;
        const place = lookupZip(search.zip);
        return Boolean(place && haversineMiles(place.latitude, place.longitude, targetCenter.lat, targetCenter.lon) <= targetMiles!);
      };
      if (targetCenter && !userSearches.some(inArea)) continue;
      const push = await this.sendPushToUser(user.id, { title, body, url, tag: eventId }, eventId);
      pushSent += push.sent;
      pushFailed += push.failed;
      const wantsEmail = isPro(user) && Boolean(contactEmail(user)) && userSearches.some((s) => s.email_alerts === 1 && inArea(s));
      if (wantsEmail) {
        const html = this.emailHtml(title, body.split("\n")[0], paragraphs, `${this.config.baseUrl}${url}`, "Open Flea Market Finder");
        const ok = await this.sendEmailToUser(user, title, html, `${title}\n\n${body}\n\n${this.config.baseUrl}${url}`, eventId);
        if (ok) emailSent += 1;
        else emailFailed += 1;
      }
    }
    this.db
      .query("UPDATE events SET push_sent = ?, push_failed = ?, email_sent = ?, email_failed = ? WHERE id = ?")
      .run(pushSent, pushFailed, emailSent, emailFailed, eventId);
    return { id: eventId, push_sent: pushSent, push_failed: pushFailed, email_sent: emailSent, email_failed: emailFailed };
  }

  async notifyNewMarkets(newMarkets: Array<{ name: string; city: string; state: string; lat: number; lon: number; address?: string }>) {
    if (newMarkets.length === 0) return { id: null, push_sent: 0, push_failed: 0, email_sent: 0, email_failed: 0 };
    const searches = this.db.query<SearchRow, []>("SELECT * FROM saved_searches").all();
    const matches: Array<{ search: SearchRow; markets: Array<{ item: (typeof newMarkets)[number]; distance: number }> }> = [];
    for (const search of searches) {
      const place = lookupZip(search.zip);
      if (!place) continue;
      const hit = newMarkets
        .map((item) => ({ item, distance: Math.round(haversineMiles(place.latitude, place.longitude, item.lat, item.lon) * 10) / 10 }))
        .filter((entry) => entry.distance <= search.miles)
        .sort((a, b) => a.distance - b.distance);
      if (hit.length) matches.push({ search, markets: hit });
    }
    if (matches.length === 0) return { id: null, push_sent: 0, push_failed: 0, email_sent: 0, email_failed: 0 };

    const eventId = crypto.randomUUID();
    const total = newMarkets.length;
    const title = `${total} new flea market${total === 1 ? "" : "s"} added to the index`;
    const body = `Fresh listings from the nationwide flea market backend: ${matches.map((m) => m.markets[0].item.name).slice(0, 4).join(", ")}${matches.length > 4 ? "…" : ""}.`;
    const now = nowIso();
    this.db
      .query("INSERT INTO events (id, type, title, body, url, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(eventId, "market_added", title, body, "/", "sync", now);
    let pushSent = 0;
    let pushFailed = 0;
    let emailSent = 0;
    let emailFailed = 0;

    for (const match of matches) {
      const { search, markets } = match;
      const user = this.auth.getUserById(search.user_id);
      if (!user) continue;
      const nearest = markets[0];
      const pushTitle = `${markets.length} new flea market${markets.length === 1 ? "" : "s"} near ${search.zip}`;
      const pushBody = `${nearest.item.name} (${nearest.distance} mi) in ${nearest.item.city}, ${nearest.item.state}${markets.length > 1 ? ` + ${markets.length - 1} more` : ""}`;
      const url = `/?zip=${search.zip}&miles=${search.miles}`;
      const push = await this.sendPushToUser(user.id, { title: pushTitle, body: pushBody, url, tag: eventId }, eventId);
      pushSent += push.sent;
      pushFailed += push.failed;

      if (search.email_alerts === 1 && isPro(user) && contactEmail(user)) {
        const rowsHtml = markets
          .map(
            (entry) =>
              `<tr><td style="padding:10px 0;border-bottom:1px solid #eee5d5"><strong style="font-size:16px">${escapeHtml(entry.item.name)}</strong><br><span style="color:#5d6a61;font-family:system-ui,sans-serif;font-size:14px">${entry.distance} mi away · ${escapeHtml([entry.item.address, entry.item.city, entry.item.state].filter(Boolean).join(", "))}</span></td><td align="right" style="font-family:system-ui,sans-serif;color:#c94f2d;font-weight:600">${entry.distance} mi</td></tr>`,
          )
          .join("");
        const html = this.emailHtml(
          `New flea markets near ${search.zip}`,
          `Good hunting! ${markets.length} new listing${markets.length === 1 ? "" : "s"} just landed within ${search.miles} miles of ${search.zip}.`,
          `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rowsHtml}</table>
           <p style="margin:16px 0 0;font-size:14px;font-family:system-ui,sans-serif;color:#46534b">Prefer a reader? Your RSS feed: <a href="${escapeHtml(this.config.baseUrl)}/feeds/${escapeHtml(search.feed_token)}.xml" style="color:#2f6b63">${escapeHtml(this.config.baseUrl)}/feeds/${escapeHtml(search.feed_token)}.xml</a></p>`,
          `${this.config.baseUrl}${url}`,
          "See them on the map",
        );
        const text = [
          `New flea markets near ${search.zip} (within ${search.miles} miles)`,
          "",
          ...markets.map((entry) => `- ${entry.item.name} — ${entry.distance} mi — ${[entry.item.address, entry.item.city, entry.item.state].filter(Boolean).join(", ")}`),
          "",
          `View: ${this.config.baseUrl}${url}`,
          `RSS: ${this.config.baseUrl}/feeds/${search.feed_token}.xml`,
        ].join("\n");
        const ok = await this.sendEmailToUser(user, `New flea markets near ${search.zip}`, html, text, eventId);
        if (ok) emailSent += 1;
        else emailFailed += 1;
      }
      this.db.query("UPDATE saved_searches SET last_notified_at = ? WHERE id = ?").run(now, search.id);
    }
    this.db
      .query("UPDATE events SET push_sent = ?, push_failed = ?, email_sent = ?, email_failed = ? WHERE id = ?")
      .run(pushSent, pushFailed, emailSent, emailFailed, eventId);
    return { id: eventId, push_sent: pushSent, push_failed: pushFailed, email_sent: emailSent, email_failed: emailFailed };
  }

  /**
   * Pro MCP token event: delivers only to the token owner's own channels, never broadcasts
   * to other subscribers. Broadcast sending remains reserved for the operator MCP key.
   */
  async dispatchSelfEvent(
    user: UserRow,
    input: { title: string; body: string; url?: string },
  ) {
    const title = input.title.trim().slice(0, 140);
    const body = input.body.trim().slice(0, 1200);
    if (!title || !body) throw new HttpError(400, "invalid_event", "An event needs a title and a message.");
    const url = this.safeUrl(input.url || "/");
    const eventId = crypto.randomUUID();
    const now = nowIso();
    this.db
      .query("INSERT INTO events (id, type, title, body, url, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(eventId, "pro_mcp_event", title, body, url, "mcp_pro", now);
    const push = await this.sendPushToUser(user.id, { title, body, url, tag: eventId }, eventId);
    let emailSent = 0;
    let emailFailed = 0;
    const wantsEmail =
      isPro(user) &&
      Boolean(contactEmail(user)) &&
      this.db
        .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM saved_searches WHERE user_id = ? AND email_alerts = 1")
        .get(user.id)!.n > 0;
    if (wantsEmail) {
      const paragraphs = body
        .split(/\n{2,}/)
        .map((p) => `<p style="margin:0 0 14px;font-size:16px;line-height:1.55;font-family:system-ui,sans-serif">${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
        .join("");
      const html = this.emailHtml(title, body.split("\n")[0], paragraphs, `${this.config.baseUrl}${url}`, "Open Flea Market Finder");
      const ok = await this.sendEmailToUser(user, title, html, `${title}\n\n${body}\n\n${this.config.baseUrl}${url}`, eventId);
      if (ok) emailSent += 1;
      else emailFailed += 1;
    }
    this.db
      .query("UPDATE events SET push_sent = ?, push_failed = ?, email_sent = ?, email_failed = ? WHERE id = ?")
      .run(push.sent, push.failed, emailSent, emailFailed, eventId);
    return {
      ok: true,
      id: eventId,
      self_only: true,
      push_sent: push.sent,
      push_failed: push.failed,
      email_sent: emailSent,
      email_failed: emailFailed,
      created_at: now,
    };
  }

  getNotificationSettings(userId: string): NotificationSettings {
    const user = this.auth.getUserById(userId);
    if (!user) throw new HttpError(404, "user_not_found", "User not found.");
    return settingsFromUser(user);
  }

  updateNotificationSettings(userId: string, input: Record<string, unknown>): NotificationSettings {
    const user = this.auth.getUserById(userId);
    if (!user) throw new HttpError(404, "user_not_found", "User not found.");
    const current = settingsFromUser(user);
    let mode: NotificationMode = current.mode;
    if (input.mode !== undefined) {
      if (input.mode !== "individual" && input.mode !== "digest") throw new HttpError(400, "invalid_mode", "Notification mode must be individual or digest.");
      mode = input.mode;
    }
    let enabled = current.enabled;
    if (input.enabled !== undefined) {
      if (![true, false, 1, 0, "true", "false"].includes(input.enabled as any)) throw new HttpError(400, "invalid_enabled", "enabled must be true or false.");
      enabled = input.enabled === true || input.enabled === 1 || input.enabled === "true";
    }
    let advanceHours = current.advance_hours;
    if (input.advance_hours !== undefined) {
      const parsed = Number(input.advance_hours);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 336) throw new HttpError(400, "invalid_advance_hours", "Advance notice must be a whole number of hours between 1 and 336.");
      advanceHours = parsed;
    }
    let frequency: DigestFrequency = current.digest_frequency;
    if (input.digest_frequency !== undefined) {
      if (input.digest_frequency !== "daily" && input.digest_frequency !== "weekly") throw new HttpError(400, "invalid_digest_frequency", "Digest frequency must be daily or weekly.");
      frequency = input.digest_frequency;
    }
    const maxLimit = frequency === "weekly" ? 28 : 24;
    let limit = Math.min(current.digest_limit, maxLimit);
    if (input.digest_limit !== undefined) {
      const parsed = Number(input.digest_limit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > maxLimit) throw new HttpError(400, "invalid_digest_limit", `Digest limit must be between 1 and ${maxLimit} per ${frequency === "weekly" ? "week" : "day"}.`);
      limit = parsed;
    }
    const resetDigest = frequency !== current.digest_frequency || limit !== current.digest_limit;
    const now = nowIso();
    this.db
      .query(
        `UPDATE users SET notifications_enabled = ?, notification_mode = ?, advance_hours = ?, digest_frequency = ?, digest_limit = ?,
           last_digest_at = CASE WHEN ? = 1 THEN NULL ELSE last_digest_at END, updated_at = ? WHERE id = ?`,
      )
      .run(enabled ? 1 : 0, mode, advanceHours, frequency, limit, resetDigest ? 1 : 0, now, userId);
    return this.getNotificationSettings(userId);
  }

  private upcomingForUser(userId: string, from: Date, to: Date, maxEntries = 80): UpcomingEntry[] {
    const searches = this.db.query<SearchRow, [string]>("SELECT * FROM saved_searches WHERE user_id = ? ORDER BY created_at").all(userId);
    const byKey = new Map<string, UpcomingEntry>();
    for (const search of searches) {
      const result = searchMarkets(this.db, search.zip, search.miles, 500);
      if (!result) continue;
      for (const market of result.markets) {
        const occurrences = getOccurrences(market, from, to, 8);
        for (const occurrence of occurrences) {
          const key = `${market.id}|${occurrence.start}`;
          const existing = byKey.get(key);
          if (existing) {
            if (search.email_alerts === 1) existing.email_alerts = true;
            continue;
          }
          byKey.set(key, { market, search, occurrence, email_alerts: search.email_alerts === 1 });
        }
      }
    }
    return [...byKey.values()].sort((a, b) => a.occurrence.start.localeCompare(b.occurrence.start)).slice(0, maxEntries);
  }

  private shouldEmail(user: UserRow, entries: UpcomingEntry[]): boolean {
    return isPro(user) && Boolean(contactEmail(user)) && entries.some((entry) => entry.email_alerts);
  }

  /** Individual mode (default): one notification per matching market occurrence, advance_hours before it opens. */
  private async runIndividualForUser(user: UserRow, now: Date): Promise<Omit<SchedulerSummary, "ran_at" | "users_checked">> {
    const out = { individual_notifications: 0, digest_notifications: 0, push_sent: 0, push_failed: 0, email_sent: 0, email_failed: 0 };
    const advanceHours = clampInt(user.advance_hours, 24, 1, 336);
    const to = new Date(now.getTime() + advanceHours * 3600_000);
    const entries = this.upcomingForUser(user.id, now, to, 100);
    const logCheck = this.db.query<{ x: number }, [string, string, string]>(
      "SELECT 1 AS x FROM market_notification_log WHERE user_id = ? AND market_id = ? AND occurrence_start = ?",
    );
    const logInsert = this.db.query("INSERT OR IGNORE INTO market_notification_log (user_id, market_id, occurrence_start, sent_at) VALUES (?, ?, ?, ?)");
    for (const entry of entries) {
      if (logCheck.get(user.id, entry.market.id, entry.occurrence.start)) continue;
      const when = formatOccurrence(entry.occurrence);
      const admission = entry.market.admission || "Not published";
      const url = `/?zip=${entry.search.zip}&miles=${entry.search.miles}#market-${entry.market.id}`;
      const title = `${entry.market.name} opens soon`;
      const body = `${when} · ${entry.market.distance_miles} mi from ${entry.search.zip} · Entry: ${admission}`;
      const push = await this.sendPushToUser(user.id, { title, body, url, tag: `market-${entry.market.id}-${entry.occurrence.start}` }, null);
      let emailSent = 0;
      let emailFailed = 0;
      if (this.shouldEmail(user, [entry])) {
        const bodyHtml = `<p style="margin:0 0 12px;font-family:system-ui,sans-serif"><strong>${escapeHtml(when)}</strong><br>${escapeHtml(entry.market.name)} · ${entry.market.distance_miles} mi from ${escapeHtml(entry.search.zip)}<br>${escapeHtml([entry.market.address, entry.market.city, entry.market.state].filter(Boolean).join(", "))}</p>
          <p style="margin:0 0 6px;font-family:system-ui,sans-serif"><strong>Admission:</strong> ${escapeHtml(admission)}</p>
          <p style="margin:0 0 6px;font-family:system-ui,sans-serif"><strong>Vendor space:</strong> ${escapeHtml(entry.market.vendor_fee || "Not published")}</p>
          ${entry.market.website ? `<p style="margin:0;font-family:system-ui,sans-serif"><a href="${escapeHtml(entry.market.website)}">Market website</a></p>` : ""}`;
        const html = this.emailHtml(title, `A flea market in your saved search opens in about ${advanceHours} hour${advanceHours === 1 ? "" : "s"}.`, bodyHtml, `${this.config.baseUrl}${url}`, "Open market details");
        const ok = await this.sendEmailToUser(user, title, html, `${title}\n${body}\n${this.config.baseUrl}${url}`, null);
        if (ok) emailSent = 1;
        else emailFailed = 1;
      }
      out.push_sent += push.sent;
      out.push_failed += push.failed;
      out.email_sent += emailSent;
      out.email_failed += emailFailed;
      if (push.sent > 0 || emailSent > 0) {
        logInsert.run(user.id, entry.market.id, entry.occurrence.start, now.toISOString());
        out.individual_notifications += 1;
      }
    }
    return out;
  }

  /** Digest mode: at most digest_limit digests per day/week, each covering all upcoming markets in that period. */
  private async runDigestForUser(user: UserRow, now: Date): Promise<Omit<SchedulerSummary, "ran_at" | "users_checked">> {
    const out = { individual_notifications: 0, digest_notifications: 0, push_sent: 0, push_failed: 0, email_sent: 0, email_failed: 0 };
    const frequency: DigestFrequency = user.digest_frequency === "weekly" ? "weekly" : "daily";
    const periodMs = frequency === "weekly" ? 7 * 86400_000 : 86400_000;
    const maxLimit = frequency === "weekly" ? 28 : 24;
    const limit = clampInt(user.digest_limit, 1, 1, maxLimit);
    const minInterval = Math.floor(periodMs / limit);
    if (user.last_digest_at) {
      const last = new Date(user.last_digest_at).getTime();
      if (Number.isFinite(last) && now.getTime() - last < minInterval) return out;
    }
    const entries = this.upcomingForUser(user.id, now, new Date(now.getTime() + periodMs), 100);
    if (entries.length === 0) return out;
    const windowLabel = frequency === "weekly" ? "next 7 days" : "next 24 hours";
    const unit = frequency === "weekly" ? "week" : "day";
    const count = entries.length;
    const title = `${count} upcoming flea market${count === 1 ? "" : "s"} — ${windowLabel}`;
    const shown = entries.slice(0, 10);
    const pushLines = shown.map((entry) => `• ${entry.market.name} — ${formatOccurrence(entry.occurrence)} (${entry.market.distance_miles} mi)`);
    if (count > shown.length) pushLines.push(`+ ${count - shown.length} more in your saved searches`);
    let pushBody = pushLines.join("\n");
    if (pushBody.length > 1100) pushBody = `${pushBody.slice(0, 1080)}…`;
    const first = entries[0];
    const url = `/?zip=${first.search.zip}&miles=${first.search.miles}#upcoming`;
    const push = await this.sendPushToUser(user.id, { title, body: pushBody, url, tag: `digest-${user.id}-${now.toISOString().slice(0, 13)}` }, null);
    let emailSent = 0;
    let emailFailed = 0;
    if (this.shouldEmail(user, entries)) {
      const rows = entries
        .slice(0, 50)
        .map(
          (entry) =>
            `<tr><td style="padding:10px 8px 10px 0;border-bottom:1px solid #eee5d5;vertical-align:top"><strong>${escapeHtml(entry.market.name)}</strong><br><span style="color:#5d6a61;font-size:14px;font-family:system-ui,sans-serif">${escapeHtml(formatOccurrence(entry.occurrence))} · ${entry.market.distance_miles} mi from ${escapeHtml(entry.search.zip)}</span><br><span style="color:#5d6a61;font-size:13px;font-family:system-ui,sans-serif">Entry: ${escapeHtml(entry.market.admission || "Not published")} · Vendor: ${escapeHtml(entry.market.vendor_fee || "Not published")}</span></td></tr>`,
        )
        .join("");
      const html = this.emailHtml(
        title,
        `Your ${frequency} digest of upcoming flea markets (${windowLabel}). You receive at most ${limit} digest${limit === 1 ? "" : "s"} per ${unit}.`,
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table>`,
        `${this.config.baseUrl}${url}`,
        "See upcoming flea markets",
      );
      const text = [title, "", ...entries.map((entry) => `- ${entry.market.name} — ${formatOccurrence(entry.occurrence)} (${entry.market.distance_miles} mi from ${entry.search.zip})`), "", `${this.config.baseUrl}${url}`].join("\n");
      const ok = await this.sendEmailToUser(user, title, html, text, null);
      if (ok) emailSent = 1;
      else emailFailed = 1;
    }
    out.push_sent += push.sent;
    out.push_failed += push.failed;
    out.email_sent += emailSent;
    out.email_failed += emailFailed;
    if (push.sent > 0 || emailSent > 0) {
      this.db.query("UPDATE users SET last_digest_at = ? WHERE id = ?").run(now.toISOString(), user.id);
      out.digest_notifications += 1;
    }
    return out;
  }

  async runNotificationScheduler(now: Date = new Date()): Promise<SchedulerSummary> {
    const users = this.db.query<UserRow, []>("SELECT * FROM users ORDER BY created_at").all();
    const summary: SchedulerSummary = {
      ran_at: now.toISOString(),
      users_checked: users.length,
      individual_notifications: 0,
      digest_notifications: 0,
      push_sent: 0,
      push_failed: 0,
      email_sent: 0,
      email_failed: 0,
    };
    for (const user of users) {
      if (user.notifications_enabled === 0) continue;
      const hasSearch = this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM saved_searches WHERE user_id = ?").get(user.id)?.n ?? 0;
      if (hasSearch === 0) continue;
      const result = user.notification_mode === "digest" ? await this.runDigestForUser(user, now) : await this.runIndividualForUser(user, now);
      summary.individual_notifications += result.individual_notifications;
      summary.digest_notifications += result.digest_notifications;
      summary.push_sent += result.push_sent;
      summary.push_failed += result.push_failed;
      summary.email_sent += result.email_sent;
      summary.email_failed += result.email_failed;
    }
    this.metrics.increment("fleamarketfinder_notification_scheduler_runs_total", "Market notification scheduler runs.");
    if (summary.individual_notifications + summary.digest_notifications > 0) {
      this.metrics.increment("fleamarketfinder_market_notifications_total", "Individual market notifications sent.", {}, summary.individual_notifications);
      this.metrics.increment("fleamarketfinder_digest_notifications_total", "Digest notifications sent.", {}, summary.digest_notifications);
    }
    return summary;
  }

  async sendTestPush(userId: string) {
    if (!this.pushService.configured) throw new HttpError(503, "push_not_configured", this.pushService.disabledReason);
    return this.sendPushToUser(userId, {
      title: "Flea Market Finder test",
      body: "Web push is working. We will ping you when new flea markets match your saved searches.",
      url: "/#account",
      tag: `test-${Date.now()}`,
    });
  }

  async sendTestEmail(user: UserRow, search: SearchRow) {
    if (!isPro(user)) throw new HttpError(403, "pro_required", "Email alerts are a Pro feature.");
    if (!contactEmail(user)) throw new HttpError(400, "email_required", "Add an email address for Pro alerts first.");
    if (!this.emailService.configured) throw new HttpError(503, "email_not_configured", "Email delivery is not configured yet.");
    const subject = `Flea Market Finder email test — ${search.label || search.zip}`;
    const html = this.emailHtml(
      "Email alerts are ready",
      `This is a test for your saved search “${search.label || `${search.miles} miles around ${search.zip}`}”. New market drops in that area will arrive here.`,
      `<p style="margin:0;font-family:system-ui,sans-serif">Your RSS feed: <a href="${escapeHtml(this.config.baseUrl)}/feeds/${escapeHtml(search.feed_token)}.xml" style="color:#2f6b63">${escapeHtml(this.config.baseUrl)}/feeds/${escapeHtml(search.feed_token)}.xml</a></p>`,
      `${this.config.baseUrl}/?zip=${search.zip}&miles=${search.miles}`,
      "Open your search",
    );
    const ok = await this.sendEmailToUser(user, subject, html, `Email alerts are ready for ${search.zip} (${search.miles} mi).`, null);
    if (!ok) throw new HttpError(502, "email_failed", "The email could not be sent. Check SMTP settings.");
    return { ok: true };
  }
}
