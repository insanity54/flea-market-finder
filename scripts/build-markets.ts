#!/usr/bin/env bun
/**
 * Build data/seed-markets.json from the saved OpenStreetMap Overpass snapshot
 * (data/osm-snapshot-*.json) plus data/curated-markets.json.
 *
 * Run with: bun scripts/build-markets.ts
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import zipcodes from "zipcodes";

type OsmElement = {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
};

export type SeedMarket = {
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
  indoor: boolean;
  source: "openstreetmap" | "curated";
  source_id: string;
};

const ROOT = join(import.meta.dir, "..");
const DATA = join(ROOT, "data");
const NAME_BAD = /(bar\s*&\s*grill|restaurant|rv park|campground|mobile home|apartments|former|permanently closed|\bclosed\b)/i;
const NON_POI_KEYS = new Set(["highway", "place", "waterway", "railway", "boundary", "route", "aeroway"]);
const BAD_AMENITY = new Set(["restaurant", "bar", "pub", "fast_food", "cafe", "ice_cream", "nightclub"]);
const STATE_CODES = new Set(
  "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY".split(" "),
);

const norm = (value: string) =>
  value.toLowerCase().replace(/&/g, "and").replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

function cleanWebsite(raw: string | undefined): string {
  if (!raw) return "";
  let value = raw.trim().split(";")[0].trim();
  if (!value || value.includes(" ")) return "";
  if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol)) return "";
    return url.toString();
  } catch {
    return "";
  }
}

function cleanPhone(raw: string | undefined): string {
  if (!raw) return "";
  const value = raw.trim().split(";")[0].trim();
  return value.length <= 32 ? value : "";
}

function buildOsm(elements: OsmElement[]): SeedMarket[] {
  const filtered: Array<SeedMarket & { _norm: string }> = [];
  for (const element of elements) {
    const tags = element.tags ?? {};
    const name = (tags.name ?? "").trim().replace(/\s+/g, " ");
    if (!name || name.length > 95 || NAME_BAD.test(name)) continue;
    if (Object.keys(tags).some((key) => NON_POI_KEYS.has(key))) continue;
    if (BAD_AMENITY.has(tags.amenity ?? "")) continue;
    if (!/flea|swap\s*meet|swapmeet|second.?hand|bargain/i.test(name) && tags.amenity !== "marketplace") continue;
    const lat = element.lat ?? element.center?.lat;
    const lon = element.lon ?? element.center?.lon;
    if (typeof lat !== "number" || typeof lon !== "number") continue;
    if (lat < 18 || lat > 72 || lon < -180 || lon > -65) continue;

    const near = zipcodes.lookupByCoords(lat, lon);
    let state = (tags["addr:state"] ?? "").trim().toUpperCase();
    let zip = (tags["addr:postcode"] ?? "").trim().slice(0, 5);
    if (!STATE_CODES.has(state) || !/^\d{5}$/.test(zip)) {
      if (near) {
        if (!STATE_CODES.has(state)) state = near.state;
        if (!/^\d{5}$/.test(zip)) zip = near.zip;
      }
    }
    if (!STATE_CODES.has(state)) continue;
    const city = (tags["addr:city"] ?? "").trim() || near?.city || "";
    if (!city) continue;
    const address = [tags["addr:housenumber"], tags["addr:street"]].filter(Boolean).join(" ").trim();
    const indoor = Boolean(tags.building && tags.building !== "no") || tags.indoor === "yes" || /indoor/i.test(name);
    const descriptionBits: string[] = [];
    if (/swap\s*meet|swapmeet/i.test(name)) descriptionBits.push("Swap meet");
    else if (/flea/i.test(name)) descriptionBits.push("Flea market");
    else descriptionBits.push("Second-hand marketplace");
    if (indoor) descriptionBits.push("indoor or covered");
    else descriptionBits.push("open-air");
    if (tags.second_hand === "only") descriptionBits.push("second-hand only");
    const description = `${descriptionBits.join(", ")} in ${city}, ${state}. Listing data from OpenStreetMap.`;

    filtered.push({
      id: `osm-${element.type}-${element.id}`,
      name,
      address,
      city,
      state,
      zip,
      lat: Number(lat.toFixed(6)),
      lon: Number(lon.toFixed(6)),
      schedule: (tags.opening_hours ?? "").trim().slice(0, 160),
      website: cleanWebsite(tags.website ?? tags["contact:website"]),
      phone: cleanPhone(tags.phone ?? tags["contact:phone"]),
      description,
      indoor,
      source: "openstreetmap",
      source_id: `${element.type}/${element.id}`,
      _norm: norm(name),
    });
  }

  // Merge duplicate OSM entries (same normalized name within ~0.5 miles), keeping the richer tags.
  const merged: Array<SeedMarket & { _norm: string }> = [];
  for (const market of filtered) {
    const existing = merged.find((candidate) => {
      if (candidate._norm !== market._norm) return false;
      const miles = Math.hypot(
        (candidate.lat - market.lat) * 69,
        (candidate.lon - market.lon) * 69 * Math.cos((market.lat * Math.PI) / 180),
      );
      return miles < 0.5;
    });
    if (!existing) {
      merged.push(market);
      continue;
    }
    if (!existing.address && market.address) existing.address = market.address;
    if (!existing.schedule && market.schedule) existing.schedule = market.schedule;
    if (!existing.website && market.website) existing.website = market.website;
    if (!existing.phone && market.phone) existing.phone = market.phone;
    if (existing.description.length < market.description.length) existing.description = market.description;
    existing.indoor = existing.indoor || market.indoor;
  }

  return merged.map(({ _norm, ...market }) => market);
}

function main() {
  const snapshotName = readdirSync(DATA).filter((f) => /^osm-snapshot-.*\.json$/.test(f)).sort().at(-1);
  if (!snapshotName) throw new Error("No data/osm-snapshot-*.json found");
  const snapshot = JSON.parse(readFileSync(join(DATA, snapshotName), "utf8")) as { elements: OsmElement[] };
  const osm = buildOsm(snapshot.elements);
  const curated = JSON.parse(readFileSync(join(DATA, "curated-markets.json"), "utf8")) as Array<
    Omit<SeedMarket, "indoor" | "source" | "source_id">
  >;

  const all: SeedMarket[] = osm.map((market) => ({ ...market }));
  for (const entry of curated) {
    const duplicate = all.find((market) => {
      if (norm(market.name) !== norm(entry.name)) return false;
      return Math.hypot((market.lat - entry.lat) * 69, (market.lon - entry.lon) * 69 * Math.cos((entry.lat * Math.PI) / 180)) < 0.75;
    });
    if (duplicate) continue;
    all.push({
      ...entry,
      phone: entry.phone ?? "",
      address: entry.address ?? "",
      schedule: entry.schedule ?? "",
      website: entry.website ?? "",
      indoor: /indoor/i.test(entry.description),
      source: "curated",
      source_id: entry.id,
    });
  }

  all.sort((a, b) => a.state.localeCompare(b.state) || a.city.localeCompare(b.city) || a.name.localeCompare(b.name));
  const output = {
    generated_at: new Date().toISOString(),
    osm_snapshot: snapshotName,
    attribution: "© OpenStreetMap contributors, ODbL 1.0. Curated entries by Flea Market Finder.",
    count: all.length,
    markets: all,
  };
  writeFileSync(join(DATA, "seed-markets.json"), `${JSON.stringify(output, null, 2)}\n`);
  const states = new Set(all.map((m) => m.state));
  console.log(`Built ${all.length} markets (${osm.length} OSM + ${all.length - osm.length} curated) across ${states.size} states/DC.`);
  const missing = [...STATE_CODES].filter((state) => !states.has(state));
  console.log(missing.length ? `Missing: ${missing.join(", ")}` : "All 50 states + DC covered.");
}

main();
