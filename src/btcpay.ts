import { createHmac } from "node:crypto";
import type { AppConfig } from "./config";
import { btcpayConfigured } from "./config";
import type { Db } from "./db";
import { nowIso, setSetting, tx } from "./db";
import type { AuthService, UserRow } from "./auth";
import type { Metrics } from "./metrics";
import { HttpError, randomToken, safeEqual } from "./util";

export type PaymentRow = {
  order_id: string;
  user_id: string;
  plan: string;
  amount: string;
  currency: string;
  invoice_id: string | null;
  status: string;
  checkout_link: string;
  credited_at: string | null;
  revoked_at: string | null;
  pro_days: number;
  created_at: string;
  updated_at: string;
};

type BtcPayInvoice = {
  id: string;
  storeId?: string;
  amount?: string;
  currency?: string;
  status?: string;
  additionalStatus?: string;
  checkoutLink?: string;
  expirationTime?: number;
  createdTime?: number;
};

export function publicOrder(row: PaymentRow) {
  return {
    order_id: row.order_id,
    plan: row.plan,
    amount: row.amount,
    currency: row.currency,
    status: row.status,
    checkout_link: row.checkout_link,
    credited: Boolean(row.credited_at && !row.revoked_at),
    credited_at: row.credited_at,
    revoked_at: row.revoked_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export class BtcPayService {
  constructor(
    private db: Db,
    private config: AppConfig,
    private metrics: Metrics,
    private auth: AuthService,
  ) {}

  get configured(): boolean {
    return btcpayConfigured(this.config);
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    if (!this.configured) throw new HttpError(503, "btcpay_not_configured", "Bitcoin checkout is not configured yet.");
    let response: Response;
    try {
      response = await fetch(`${this.config.btcpay.url}/api/v1${path}`, {
        ...init,
        headers: {
          authorization: `token ${this.config.btcpay.apiKey}`,
          "content-type": "application/json",
          accept: "application/json",
          ...(init.headers ?? {}),
        },
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      this.metrics.increment("fleamarketfinder_btcpay_errors_total", "BTCPay upstream errors.", { operation: "network" });
      throw new HttpError(502, "btcpay_unavailable", "Bitcoin checkout could not be reached. Please try again in a moment.");
    }
    const raw = await response.text();
    let body: unknown = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    if (!response.ok) {
      const detail = (body as { message?: string; code?: string } | null)?.message || `HTTP ${response.status}`;
      console.error(`[btcpay] ${init.method || "GET"} ${path} failed: ${response.status} ${detail}`);
      this.metrics.increment("fleamarketfinder_btcpay_errors_total", "BTCPay upstream errors.", { operation: "api" });
      const code = response.status === 403 ? "btcpay_permission_denied" : "btcpay_upstream_error";
      const message =
        response.status === 403
          ? "Bitcoin checkout is temporarily unavailable because the BTCPay API key is missing invoice permission."
          : "Bitcoin checkout is temporarily unavailable. Please try again in a moment.";
      throw new HttpError(502, code, message);
    }
    return body as T;
  }

  async createInvoice(user: UserRow, plan = "pro_yearly") {
    if (plan !== "pro_yearly") throw new HttpError(400, "invalid_plan", "That Pro plan is not available.");
    const orderId = `fmf_${randomToken(9)}`;
    const now = nowIso();
    const amount = this.config.btcpay.proPriceUsd;
    const payload = {
      amount,
      currency: "USD",
      metadata: {
        itemDesc: "Flea Market Finder Pro — 12 months",
        orderId,
        userId: user.id,
        plan,
      },
      checkout: {
        redirectURL: `${this.config.baseUrl}/?pro=success&order=${encodeURIComponent(orderId)}`,
        redirectAutomatically: true,
      },
    };
    const invoice = await this.request<BtcPayInvoice>(`/stores/${encodeURIComponent(this.config.btcpay.storeId)}/invoices`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (!invoice?.id || !invoice?.checkoutLink) {
      throw new HttpError(502, "btcpay_invalid_response", "BTCPay did not return a checkout link.");
    }
    this.db
      .query(
        `INSERT INTO payments (order_id, user_id, plan, amount, currency, invoice_id, status, checkout_link, pro_days, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(orderId, user.id, plan, amount, "USD", invoice.id, invoice.status || "New", invoice.checkoutLink, this.config.btcpay.proDays, now, now);
    this.metrics.increment("fleamarketfinder_pro_checkouts_total", "Pro checkout invoices created.");
    return { order_id: orderId, checkout_link: invoice.checkoutLink, status: invoice.status || "New" };
  }

  private orderById(orderId: string): PaymentRow | null {
    return this.db.query<PaymentRow, [string]>("SELECT * FROM payments WHERE order_id = ?").get(orderId) ?? null;
  }

  private orderByInvoice(invoiceId: string): PaymentRow | null {
    return this.db.query<PaymentRow, [string]>("SELECT * FROM payments WHERE invoice_id = ?").get(invoiceId) ?? null;
  }

  /**
   * Instant activation policy: grant Pro as soon as BTCPay reports a payment
   * (Processing = seen on-chain/0-conf, or Settled). No confirmation wait.
   * Cancel that grant if the invoice later bounces (Invalid/Expired after credit).
   */
  private applyInvoiceStatus(orderId: string, status: string): void {
    const now = nowIso();
    const paid = status === "Processing" || status === "Settled";
    const bounced = status === "Invalid" || status === "Expired";
    tx(this.db, () => {
      const payment = this.orderById(orderId);
      if (!payment) return;
      const user = this.auth.getUserById(payment.user_id);
      if (!user) return;
      const currentMs = user.pro_until ? new Date(user.pro_until).getTime() : 0;
      if (paid) {
        if (payment.credited_at && !payment.revoked_at) return; // already active; idempotent
        const base = Math.max(Date.now(), Number.isFinite(currentMs) ? currentMs : 0);
        const proUntil = new Date(base + payment.pro_days * 86400 * 1000).toISOString();
        this.db
          .query("UPDATE payments SET credited_at = COALESCE(credited_at, ?), revoked_at = NULL, status = ?, updated_at = ? WHERE order_id = ?")
          .run(now, status, now, orderId);
        this.db.query("UPDATE users SET pro_until = ?, updated_at = ? WHERE id = ?").run(proUntil, now, user.id);
        setSetting(this.db, "last_pro_activation_at", now);
        this.metrics.increment(
          "fleamarketfinder_pro_activated_total",
          "Pro subscriptions activated from BTCPay payments (Processing or Settled).",
        );
      } else if (bounced) {
        if (!payment.credited_at || payment.revoked_at) return; // never granted, or already revoked
        const remainingMs = currentMs - payment.pro_days * 86400 * 1000;
        const newUntil = remainingMs > Date.now() ? new Date(remainingMs).toISOString() : null;
        this.db
          .query("UPDATE payments SET revoked_at = ?, status = ?, updated_at = ? WHERE order_id = ?")
          .run(now, status, now, orderId);
        this.db.query("UPDATE users SET pro_until = ?, updated_at = ? WHERE id = ?").run(newUntil, now, user.id);
        setSetting(this.db, "last_pro_revocation_at", now);
        this.metrics.increment("fleamarketfinder_pro_revoked_total", "Pro subscriptions cancelled after a BTCPay payment bounced or was invalidated.");
      }
    });
  }

  async syncOrder(orderId: string): Promise<PaymentRow | null> {
    const payment = this.orderById(orderId);
    if (!payment) return null;
    if (!payment.invoice_id) return payment;
    const invoice = await this.request<BtcPayInvoice>(
      `/stores/${encodeURIComponent(this.config.btcpay.storeId)}/invoices/${encodeURIComponent(payment.invoice_id)}`,
    );
    const status = invoice.status || payment.status;
    this.db
      .query("UPDATE payments SET status = ?, checkout_link = ?, updated_at = ? WHERE order_id = ?")
      .run(status, invoice.checkoutLink || payment.checkout_link, nowIso(), orderId);
    this.applyInvoiceStatus(orderId, status);
    return this.orderById(orderId);
  }

  async getOrderForUser(orderId: string, userId: string): Promise<PaymentRow | null> {
    let row = this.orderById(orderId);
    if (!row || row.user_id !== userId) return null;
    if (!["Settled", "Expired", "Invalid"].includes(row.status)) {
      try {
        row = (await this.syncOrder(orderId)) ?? row;
      } catch {
        // Return the stored state if BTCPay is unreachable; the poller retries.
      }
    }
    return row;
  }

  ordersForUser(userId: string) {
    return this.db
      .query<PaymentRow, [string]>("SELECT * FROM payments WHERE user_id = ? ORDER BY created_at DESC LIMIT 25")
      .all(userId)
      .map(publicOrder);
  }

  async refreshPending(): Promise<number> {
    if (!this.configured) return 0;
    const rows = this.db
      .query<PaymentRow, []>(
        "SELECT * FROM payments WHERE status NOT IN ('Settled', 'Expired', 'Invalid') ORDER BY created_at DESC LIMIT 20",
      )
      .all();
    let refreshed = 0;
    for (const row of rows) {
      try {
        await this.syncOrder(row.order_id);
        refreshed += 1;
      } catch {
        // Upstream outages are expected; the next poll tries again.
      }
    }
    return refreshed;
  }

  async handleWebhook(rawBody: string, signatureHeader: string | null): Promise<{ ok: boolean; processed: boolean; message: string }> {
    if (!this.config.btcpay.webhookSecret) {
      throw new HttpError(503, "btcpay_webhook_not_configured", "BTCPay webhook secret is not configured.");
    }
    const provided = (signatureHeader || "").trim().replace(/^sha256=/i, "").toLowerCase();
    const expected = createHmac("sha256", this.config.btcpay.webhookSecret).update(rawBody).digest("hex");
    if (!provided || !safeEqual(provided, expected)) {
      this.metrics.increment("fleamarketfinder_btcpay_errors_total", "BTCPay upstream errors.", { operation: "webhook_signature" });
      throw new HttpError(401, "invalid_signature", "Webhook signature does not match.");
    }
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(rawBody || "{}") as Record<string, unknown>;
    } catch {
      throw new HttpError(400, "invalid_json", "Webhook body is not valid JSON.");
    }
    const data = (payload.data ?? {}) as Record<string, unknown>;
    const invoiceId = String(payload.invoiceId ?? data.invoiceId ?? data.id ?? "");
    if (!invoiceId) return { ok: true, processed: false, message: "No invoice id in event." };
    const order = this.orderByInvoice(invoiceId);
    if (!order) return { ok: true, processed: false, message: "Invoice is not a Flea Market Finder order." };
    await this.syncOrder(order.order_id);
    this.metrics.increment("fleamarketfinder_btcpay_webhooks_total", "BTCPay webhook deliveries.", { type: String(payload.type ?? "unknown") });
    return { ok: true, processed: true, message: "Order refreshed." };
  }
}
