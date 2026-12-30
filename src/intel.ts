import { readFileSync } from "node:fs";
import type { IntelSource, SeedMarket, SocialLink } from "./osm";
import { normalizeMarketName } from "./osm";

export type IntelOverlay = {
  id?: string;
  name?: string;
  state?: string;
  city?: string;
  schedule?: string;
  opening_hours?: string;
  schedule_rules?: string;
  admission?: string;
  vendor_fee?: string;
  website?: string;
  phone?: string;
  description?: string;
  address?: string;
  zip?: string;
  lat?: number;
  lon?: number;
  social_links?: SocialLink[];
  intel_sources?: IntelSource[];
  [key: string]: unknown;
};

export function loadIntelOverlays(path: string): IntelOverlay[] {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(parsed) ? (parsed as IntelOverlay[]) : [];
  } catch {
    return [];
  }
}

function findTarget(markets: SeedMarket[], overlay: IntelOverlay): SeedMarket | undefined {
  if (overlay.id) {
    const byId = markets.find((market) => market.id === overlay.id);
    if (byId) return byId;
  }
  if (overlay.name && overlay.state) {
    const targetName = normalizeMarketName(overlay.name);
    return markets.find(
      (market) =>
        normalizeMarketName(market.name) === targetName &&
        market.state.toUpperCase() === overlay.state!.toUpperCase() &&
        (!overlay.city || normalizeMarketName(market.city).includes(normalizeMarketName(overlay.city))),
    );
  }
  return undefined;
}

function mergeLinks<T extends { url: string }>(existing: T[], incoming: T[] | undefined): T[] {
  if (!Array.isArray(incoming) || incoming.length === 0) return existing;
  const seen = new Set<string>();
  const out: T[] = [];
  for (const entry of [...existing, ...incoming]) {
    if (!entry || typeof entry.url !== "string") continue;
    const key = entry.url.replace(/\/+$/, "").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

/** Apply researched intel overlays (schedules, fees, socials, sources) onto market records. */
export function applyIntelOverlays(markets: SeedMarket[], overlays: IntelOverlay[]): SeedMarket[] {
  for (const overlay of overlays) {
    const target = findTarget(markets, overlay);
    if (!target) continue;
    for (const field of ["name", "schedule", "opening_hours", "schedule_rules", "admission", "vendor_fee", "website", "phone", "description", "address", "zip", "city", "state"] as const) {
      const value = overlay[field];
      if (typeof value === "string" && value.trim()) target[field] = value.trim();
    }
    if (typeof overlay.lat === "number" && Number.isFinite(overlay.lat)) target.lat = overlay.lat;
    if (typeof overlay.lon === "number" && Number.isFinite(overlay.lon)) target.lon = overlay.lon;
    target.social_links = mergeLinks<SocialLink>(target.social_links ?? [], overlay.social_links);
    target.intel_sources = mergeLinks<IntelSource>(target.intel_sources ?? [], overlay.intel_sources);
  }
  return markets;
}
