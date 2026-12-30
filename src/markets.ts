import { readFileSync } from "node:fs";
import type { Db } from "./db";
import { nowIso, tx } from "./db";
import type { SeedMarket } from "./osm";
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
  source: string;
  source_id: string;
  created_at: string;
  updated_at: string;
};

export type Market = Omit<MarketRow, "indoor"> & { indoor: boolean };
export type MarketWithDistance = Market & { distance_miles: number };

export type SearchResult = {
  zip: string;
  miles: number;
  center: ZipPlace;
  count: number;
  markets: MarketWithDistance[];
};

export function mapMarket(row: MarketRow): Market {
  return { ...row, indoor: Boolean(row.indoor) };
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

export function loadSeedMarkets(seedPath: string): SeedMarket[] {
  const payload = JSON.parse(readFileSync(seedPath, "utf8")) as { markets: SeedMarket[] };
  if (!Array.isArray(payload.markets) || payload.markets.length === 0) {
    throw new Error(`Seed data at ${seedPath} is empty or invalid`);
  }
  return payload.markets;
}

const MARKET_COLUMNS =
  "id, name, address, city, state, zip, lat, lon, schedule, website, phone, description, indoor, source, source_id, created_at, updated_at";
const MARKET_PLACEHOLDERS = MARKET_COLUMNS.split(", ").map(() => "?").join(", ");
const INSERT_MARKET = `INSERT OR IGNORE INTO markets (${MARKET_COLUMNS}) VALUES (${MARKET_PLACEHOLDERS})`;

/** Insert any seed entries not yet in SQLite. Existing rows are left alone so sync updates persist. */
export function seedMarkets(db: Db, seedPath: string): { inserted: number; total: number } {
  const markets = loadSeedMarkets(seedPath);
  const now = nowIso();
  const insert = db.query(INSERT_MARKET);
  const before = countMarkets(db);
  tx(db, () => {
    for (const m of markets) {
      insert.run(m.id, m.name, m.address ?? "", m.city, m.state, m.zip, m.lat, m.lon, m.schedule ?? "", m.website ?? "", m.phone ?? "", m.description ?? "", m.indoor ? 1 : 0, m.source, m.source_id, now, now);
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
