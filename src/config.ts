import { join } from "node:path";

export const APP_NAME = "Flea Market Finder";
export const APP_VERSION = "1.0.0";

export type SmtpMode = "smtp" | "json" | "disabled";

export type AppConfig = {
  appName: string;
  version: string;
  env: string;
  port: number;
  baseUrl: string;
  rpId: string;
  rpName: string;
  dbPath: string;
  seedPath: string;
  intelPath: string;
  sessionDays: number;
  secureCookies: boolean;
  vapid: {
    publicKey: string;
    privateKey: string;
    subject: string;
  };
  pushInsecureTls: boolean;
  smtp: {
    mode: SmtpMode;
    host: string;
    port: number;
    secure: boolean;
    user: string;
    pass: string;
    from: string;
    fromName: string;
    replyTo: string;
  };
  btcpay: {
    url: string;
    storeId: string;
    apiKey: string;
    webhookSecret: string;
    proPriceUsd: string;
    proDays: number;
  };
  mcpApiKey: string;
  adminEmails: Set<string>;
  adminSignupCode: string;
  freeSearchLimit: number;
  proSearchLimit: number;
  osm: {
    enabled: boolean;
    intervalHours: number;
    onStart: boolean;
    overpassUrl: string;
  };
  metricsToken: string;
};

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function int(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function cleanUrl(value: string | undefined, fallback: string): string {
  const raw = (value || fallback).trim().replace(/\/+$/, "");
  const url = new URL(raw);
  return url.toString().replace(/\/+$/, "");
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const baseUrl = cleanUrl(env.PUBLIC_BASE_URL, `http://localhost:${env.PORT || 3000}`);
  const hostname = new URL(baseUrl).hostname;
  const smtpHost = (env.SMTP_HOST || "").trim();
  const smtpMode: SmtpMode =
    env.SMTP_TRANSPORT === "json" ? "json" : smtpHost ? "smtp" : "disabled";
  const adminEmails = new Set(
    (env.ADMIN_EMAILS || "")
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  );

  return {
    appName: APP_NAME,
    version: APP_VERSION,
    env: env.NODE_ENV || "development",
    port: int(env.PORT, 3000, 1, 65535),
    baseUrl,
    rpId: (env.RP_ID || hostname).trim(),
    rpName: (env.RP_NAME || APP_NAME).trim(),
    dbPath: env.DB_PATH || join(process.cwd(), "var", "flea-market-finder.db"),
    seedPath: env.SEED_PATH || join(import.meta.dir, "..", "data", "seed-markets.json"),
    intelPath: env.INTEL_PATH || join(import.meta.dir, "..", "data", "market-intel.json"),
    sessionDays: int(env.SESSION_DAYS, 30, 1, 365),
    secureCookies: bool(env.COOKIE_SECURE, baseUrl.startsWith("https://")),
    vapid: {
      publicKey: (env.VAPID_PUBLIC_KEY || "").trim(),
      privateKey: (env.VAPID_PRIVATE_KEY || "").trim(),
      subject: (env.VAPID_SUBJECT || `mailto:admin@${hostname}`).trim(),
    },
    pushInsecureTls: bool(env.PUSH_INSECURE_TLS, false),
    smtp: {
      mode: smtpMode,
      host: smtpHost,
      port: int(env.SMTP_PORT, 2525, 1, 65535),
      secure: bool(env.SMTP_SECURE, false),
      user: env.SMTP_USER || "",
      pass: env.SMTP_PASS || "",
      from: env.SMTP_FROM || `notifications@${hostname}`,
      fromName: env.SMTP_FROM_NAME || APP_NAME,
      replyTo: env.SMTP_REPLY_TO || "",
    },
    btcpay: {
      url: cleanUrl(env.BTCPAY_URL, "https://btcpayserver.grimtech.net"),
      storeId: (env.BTCPAY_STORE_ID || "").trim(),
      apiKey: (env.BTCPAY_API_KEY || "").trim(),
      webhookSecret: (env.BTCPAY_WEBHOOK_SECRET || "").trim(),
      proPriceUsd: (env.PRO_PRICE_USD || "9.00").trim(),
      proDays: int(env.PRO_DAYS, 365, 1, 3660),
    },
    mcpApiKey: (env.MCP_API_KEY || "").trim(),
    adminEmails,
    adminSignupCode: env.ADMIN_SIGNUP_CODE || "",
    freeSearchLimit: int(env.FREE_SEARCH_LIMIT, 2, 1, 100),
    proSearchLimit: int(env.PRO_SEARCH_LIMIT, 10, 1, 500),
    osm: {
      enabled: bool(env.OSM_SYNC_ENABLED, false),
      intervalHours: int(env.OSM_SYNC_INTERVAL_HOURS, 24, 1, 168),
      onStart: bool(env.OSM_SYNC_ON_START, false),
      overpassUrl: env.OVERPASS_URL || "https://overpass-api.de/api/interpreter",
    },
    metricsToken: (env.METRICS_TOKEN || "").trim(),
  };
}

export function pushConfigured(config: AppConfig): boolean {
  return Boolean(config.vapid.publicKey && config.vapid.privateKey);
}

export function smtpConfigured(config: AppConfig): boolean {
  return config.smtp.mode !== "disabled";
}

export function btcpayConfigured(config: AppConfig): boolean {
  return Boolean(config.btcpay.url && config.btcpay.storeId && config.btcpay.apiKey);
}
