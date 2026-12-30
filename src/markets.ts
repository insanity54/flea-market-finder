import { readFileSync } from "node:fs";
import type { Db } from "./db";
import { nowIso, tx } from "./db";
import type { IntelSource, SeedMarket, SocialLink } from "./osm";
import { formatOccurrence, getOccurrences, timezoneFor, zoneAbbreviation, type Occurrence } from "./schedule";
import { boundingBox, haversineMiles, lookupZip, type ZipPlace } from "./util";

export type MarketRow = {
  id: string;
  name: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  lat: number;
  lon: number;
  schedule: string;
  website: string;
  phone: string;
  description: string;
  indoor: number;
  opening_hours: string;
  schedule_rules: string;
  admission: string;
  vendor_fee: string;
  social_links: string;
  intel_sources: string;
  source: string;
  source_id: string;
  created_at: string;
  updated_at: string;
};

export type Market = Omit<MarketRow, "indoor" | "social_links" | "intel_sources"> & {
  indoor: boolean;
  social_links: SocialLink[];
  intel_sources: IntelSource[];
};
export type MarketWithDistance = Market & { distance_miles: number };

export type SearchResult = {
  zip: string;
  miles: number;
  center: ZipPlace;
  count: number;
  markets: MarketWithDistance[];
};

function parseJsonArray<T>(value: string | null | undefined): T[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function mapMarket(row: MarketRow): Market {
  return {
    ...row,
    indoor: Boolean(row.indoor),
    social_links: parseJsonArray<SocialLink>(row.social_links),
    intel_sources: parseJsonArray<IntelSource>(row.intel_sources),
  };
}

/** Public link to where a listing came from: the exact OSM element, or the curated listing's source note. */
export function sourceUrlFor(
  market: Pick<MarketRow, "id" | "source" | "source_id">,
  baseUrl: string,
): string {
  if (market.source === "openstreetmap" && /^(node|way|relation)\/\d+$/.test(market.source_id)) {
    return `https://www.openstreetmap.org/${market.source_id}`;
  }
  return `${baseUrl}/sources#${market.id}`;
}

function occurrenceView(occ: Occurrence) {
  return {
    start: occ.start,
    end: occ.end,
    local_date: occ.local_date,
    local_start: occ.local_start,
    local_end: occ.local_end,
    timezone: occ.timezone,
    timezone_abbr: zoneAbbreviation(occ),
    label: formatOccurrence(occ),
  };
}

/** Add computed schedule/intel presentation fields used by the API, cards, MCP and RSS. */
export function presentMarket<T extends MarketWithDistance>(market: T, baseUrl: string, now: Date = new Date()) {
  const lookahead = new Date(now.getTime() + 200 * 86400_000);
  const upcoming = getOccurrences(market, now, lookahead, 3).map(occurrenceView);
  return {
    ...market,
    source_url: sourceUrlFor(market, baseUrl),
    timezone: timezoneFor(market.lat, market.lon),
    schedule_display: market.schedule || market.opening_hours || "Schedule not published",
    admission_display: market.admission || "Not published — check with the market",
    vendor_fee_display: market.vendor_fee || "Not published — check with the market",
    next_open: upcoming[0] ?? null,
    upcoming_opens: upcoming,
    schedule_known: Boolean(market.opening_hours || market.schedule_rules),
  };
}

export function loadSeedMarkets(seedPath: string): SeedMarket[] {
  const payload = JSON.parse(readFileSync(seedPath, "utf8")) as { markets: SeedMarket[] };
  if (!Array.isArray(payload.markets) || payload.markets.length === 0) {
    throw new Error(`Seed data at ${seedPath} is empty or invalid`);
  }
  return payload.markets;
}

const SEED_COLUMNS = [
  "id", "name", "address", "city", "state", "zip", "lat", "lon", "schedule", "opening_hours", "schedule_rules",
  "admission", "vendor_fee", "social_links", "intel_sources", "website", "phone", "description", "indoor",
  "source", "source_id", "created_at", "updated_at",
];
const SEED_UPDATE_COLUMNS = [
  "name", "address", "city", "state", "zip", "lat", "lon", "schedule", "opening_hours", "schedule_rules",
  "admission", "vendor_fee", "social_links", "intel_sources", "website", "phone", "description", "indoor", "updated_at",
];
const MARKET_PLACEHOLDERS = SEED_COLUMNS.map(() => "?").join(", ");
const SEED_UPSERT = `INSERT INTO markets (${SEED_COLUMNS.join(", ")}) VALUES (${MARKET_PLACEHOLDERS})
  ON CONFLICT(id) DO UPDATE SET ${SEED_UPDATE_COLUMNS.map((column) => `${column} = excluded.${column}`).join(", ")}`;

/** Insert new seed entries and refresh enrichment/intel on existing ones. */
export function seedMarkets(db: Db, seedPath: string): { inserted: number; total: number } {
  const markets = loadSeedMarkets(seedPath);
  const now = nowIso();
  const upsert = db.query(SEED_UPSERT);
  const before = countMarkets(db);
  tx(db, () => {
    for (const m of markets) {
      upsert.run(
        m.id, m.name, m.address ?? "", m.city, m.state, m.zip, m.lat, m.lon,
        m.schedule ?? "", m.opening_hours ?? "", m.schedule_rules ?? "",
        m.admission ?? "", m.vendor_fee ?? "",
        JSON.stringify(m.social_links ?? []), JSON.stringify(m.intel_sources ?? []),
        m.website ?? "", m.phone ?? "", m.description ?? "", m.indoor ? 1 : 0,
        m.source, m.source_id, now, now,
      );
    }
  });
  const total = countMarkets(db);
  return { inserted: Math.max(0, total - before), total };
}

export function countMarkets(db: Db): number {
  return db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM markets").get()?.n ?? 0;
}

export function countStates(db: Db): number {
  return db.query<{ n: number }, []>("SELECT COUNT(DISTINCT state) AS n FROM markets").get()?.n ?? 0;
}

export function getMarket(db: Db, id: string): Market | null {
  const row = db.query<MarketRow, [string]>("SELECT * FROM markets WHERE id = ?").get(id);
  return row ? mapMarket(row) : null;
}

export function matchMarkets(
  db: Db,
  lat: number,
  lon: number,
  miles: number,
  limit = 200,
): MarketWithDistance[] {
  const box = boundingBox(lat, lon, miles);
  const rows = db
    .query<MarketRow, [number, number, number, number]>(
      "SELECT * FROM markets WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?",
    )
    .all(box.minLat, box.maxLat, box.minLon, box.maxLon);
  const matched: MarketWithDistance[] = [];
  for (const row of rows) {
    const distance = haversineMiles(lat, lon, row.lat, row.lon);
    if (distance <= miles) {
      matched.push({ ...mapMarket(row), distance_miles: Math.round(distance * 10) / 10 });
    }
  }
  matched.sort((a, b) => a.distance_miles - b.distance_miles || a.name.localeCompare(b.name));
  return matched.slice(0, Math.max(0, limit));
}

export function searchMarkets(db: Db, zip: string, miles: number, limit = 200): SearchResult | null {
  const center = lookupZip(zip);
  if (!center) return null;
  const matches = matchMarkets(db, center.latitude, center.longitude, miles, Math.max(limit, 500));
  return {
    zip,
    miles,
    center,
    count: matches.length,
    markets: matches.slice(0, limit),
  };
}
