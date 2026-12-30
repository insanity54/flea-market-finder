import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import zipcodes from "zipcodes";

export class HttpError extends Error {
  status: number;
  code: string;
  extra?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, "cache-control": "no-store", ...headers },
  });
}

export function text(
  body: string,
  status = 200,
  contentType = "text/plain; charset=utf-8",
  headers: Record<string, string> = {},
): Response {
  return new Response(body, { status, headers: { "content-type": contentType, ...headers } });
}

export function apiError(
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): Response {
  return json({ error: code, message, ...extra }, status);
}

export function errorResponse(error: unknown): Response {
  if (error instanceof HttpError) {
    return apiError(error.status, error.code, error.message, error.extra ?? {});
  }
  console.error("[unhandled]", error);
  return apiError(500, "internal_error", "Something went wrong on our side.");
}

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function escapeXml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function cleanText(value: unknown, maxLength: number): string {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .trim()
    .slice(0, maxLength);
}

export function isValidEmail(value: string): boolean {
  if (value.length > 254) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

export function isZip(value: unknown): value is string {
  return typeof value === "string" && /^\d{5}$/.test(value.trim());
}

export function normalizeZip(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const zip = value.trim().slice(0, 5);
  return isZip(zip) ? zip : null;
}

export function parseMiles(value: unknown, fallback = 50): number | null {
  const raw = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(raw)) return fallback;
  const rounded = Math.trunc(raw);
  if (rounded < 1 || rounded > 500) return null;
  return rounded;
}

export type ZipPlace = {
  zip: string;
  latitude: number;
  longitude: number;
  city: string;
  state: string;
  country: string;
};

export function lookupZip(zip: string): ZipPlace | null {
  const place = zipcodes.lookup(zip) as ZipPlace | undefined;
  if (!place) return null;
  return {
    zip: place.zip,
    latitude: Number(place.latitude),
    longitude: Number(place.longitude),
    city: place.city,
    state: place.state,
    country: place.country,
  };
}

export function haversineMiles(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const earthRadiusMiles = 3958.7613;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * earthRadiusMiles * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function boundingBox(lat: number, lon: number, miles: number) {
  const latDelta = miles / 69.0;
  const cos = Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  const lonDelta = Math.min(180, miles / (69.0 * cos));
  return {
    minLat: lat - latDelta,
    maxLat: lat + latDelta,
    minLon: lon - lonDelta,
    maxLon: lon + lonDelta,
  };
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const raw = part.slice(index + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(raw);
    } catch {
      out[key] = raw;
    }
  }
  return out;
}

export function serializeCookie(
  name: string,
  value: string,
  options: { maxAge?: number; secure?: boolean; httpOnly?: boolean; sameSite?: string; path?: string } = {},
): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${options.path ?? "/"}`];
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(options.maxAge)}`);
  if (options.httpOnly !== false) parts.push("HttpOnly");
  parts.push(`SameSite=${options.sameSite ?? "Lax"}`);
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

export function getCookie(req: Request, name: string): string | null {
  return parseCookies(req.headers.get("cookie"))[name] ?? null;
}

export function appendSetCookie(headers: Headers, cookie: string): void {
  headers.append("set-cookie", cookie);
}

export async function readJson<T = Record<string, unknown>>(req: Request, maxBytes = 64 * 1024): Promise<T> {
  const length = Number.parseInt(req.headers.get("content-length") || "0", 10);
  if (Number.isFinite(length) && length > maxBytes) {
    throw new HttpError(413, "payload_too_large", "Request body is too large.");
  }
  const raw = await req.text();
  if (raw.length > maxBytes) throw new HttpError(413, "payload_too_large", "Request body is too large.");
  if (!raw.trim()) return {} as T;
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") {
      throw new Error("not an object");
    }
    return parsed as T;
  } catch {
    throw new HttpError(400, "invalid_json", "Request body must be valid JSON.");
  }
}

export function clientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim().slice(0, 64) || "unknown";
  const real = req.headers.get("x-real-ip");
  if (real) return real.trim().slice(0, 64);
  return "local";
}

export function xmlDate(date: Date | string | number = new Date()): string {
  const d = date instanceof Date ? date : new Date(date);
  return d.toUTCString();
}

export function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function formatDateShort(value: string | null | undefined): string {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
    timeZoneName: "short",
  });
}

export function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain || local.length <= 2) return email;
  return `${local[0]}${"•".repeat(Math.min(4, local.length - 2))}${local.at(-1)}@${domain}`;
}

export const MILES_OPTIONS = [10, 25, 50, 100, 250, 500];

export function normalizeMilesChoice(value: unknown): number {
  const parsed = parseMiles(value, 25);
  if (parsed === null) return 25;
  const nearest = MILES_OPTIONS.reduce((best, option) =>
    Math.abs(option - parsed) < Math.abs(best - parsed) ? option : best,
  );
  return nearest;
}
