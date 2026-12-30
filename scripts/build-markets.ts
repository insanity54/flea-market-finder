#!/usr/bin/env bun
/**
 * Build data/seed-markets.json from the saved OpenStreetMap Overpass snapshot
 * (data/osm-snapshot-*.json), data/curated-markets.json and the researched
 * data/market-intel.json overlays.
 *
 * Run with: bun scripts/build-markets.ts
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyIntelOverlays, loadIntelOverlays } from "../src/intel";
import { normalizeMarketName, normalizeOsmElements, type OsmElement, type SeedMarket } from "../src/osm";

const ROOT = join(import.meta.dir, "..");
const DATA = join(ROOT, "data");
const STATE_CODES = new Set(
  "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR GU VI AS MP".split(" "),
);

function defaults(entry: Partial<SeedMarket> & { id: string; name: string; city: string; state: string }): SeedMarket {
  return {
    id: entry.id,
    name: entry.name,
    address: entry.address ?? "",
    city: entry.city,
    state: entry.state,
    zip: entry.zip ?? "",
    lat: Number(entry.lat ?? 0),
    lon: Number(entry.lon ?? 0),
    schedule: entry.schedule ?? "",
    opening_hours: entry.opening_hours ?? "",
    schedule_rules: entry.schedule_rules ?? "",
    admission: entry.admission ?? "",
    vendor_fee: entry.vendor_fee ?? "",
    social_links: Array.isArray(entry.social_links) ? entry.social_links : [],
    intel_sources: Array.isArray(entry.intel_sources) ? entry.intel_sources : [],
    website: entry.website ?? "",
    phone: entry.phone ?? "",
    description: entry.description ?? "",
    indoor: Boolean(entry.indoor),
    source: entry.source ?? "curated",
    source_id: entry.source_id ?? entry.id,
  };
}

function main() {
  const snapshotNames = readdirSync(DATA).filter((f) => /^osm-snapshot-.*\.json$/.test(f)).sort();
  if (snapshotNames.length === 0) throw new Error("No data/osm-snapshot-*.json found");
  const elementsByKey = new Map<string, OsmElement>();
  for (const name of snapshotNames) {
    const snapshot = JSON.parse(readFileSync(join(DATA, name), "utf8")) as { elements: OsmElement[] };
    for (const element of snapshot.elements ?? []) elementsByKey.set(`${element.type}/${element.id}`, element);
  }
  const osm = normalizeOsmElements([...elementsByKey.values()]);
  const curatedRaw = JSON.parse(readFileSync(join(DATA, "curated-markets.json"), "utf8")) as Array<Partial<SeedMarket> & { id: string; name: string; city: string; state: string }>;

  const all: SeedMarket[] = osm.map((market) => ({ ...market }));
  for (const raw of curatedRaw) {
    const entry = defaults(raw);
    if (!STATE_CODES.has(entry.state) || !Number.isFinite(entry.lat) || !Number.isFinite(entry.lon)) {
      throw new Error(`Curated market ${entry.id} is missing a valid state or coordinates`);
    }
    const duplicate = all.find((market) => {
      if (normalizeMarketName(market.name) !== normalizeMarketName(entry.name)) return false;
      return Math.hypot((market.lat - entry.lat) * 69, (market.lon - entry.lon) * 69 * Math.cos((entry.lat * Math.PI) / 180)) < 0.75;
    });
    if (duplicate) continue;
    all.push(entry);
  }

  applyIntelOverlays(all, loadIntelOverlays(join(DATA, "market-intel.json")));
  all.sort((a, b) => a.state.localeCompare(b.state) || a.city.localeCompare(b.city) || a.name.localeCompare(b.name));
  const output = {
    generated_at: new Date().toISOString(),
    osm_snapshots: snapshotNames,
    attribution: "© OpenStreetMap contributors, ODbL 1.0. Curated entries and market intel by Flea Market Finder.",
    count: all.length,
    markets: all,
  };
  writeFileSync(join(DATA, "seed-markets.json"), `${JSON.stringify(output, null, 2)}\n`);
  const states = new Set(all.map((m) => m.state));
  const withSchedule = all.filter((m) => m.opening_hours || m.schedule_rules).length;
  const withFees = all.filter((m) => m.admission || m.vendor_fee).length;
  const withSocial = all.filter((m) => m.social_links.length > 0).length;
  console.log(`Built ${all.length} markets (${osm.length} OSM + ${all.length - osm.length} curated) across ${states.size} states, DC and territories.`);
  console.log(`Intel: ${withSchedule} with machine-readable schedules, ${withFees} with fee data, ${withSocial} with social links, ${all.filter((m) => m.website).length} with websites.`);
  const missing = [...STATE_CODES].filter((state) => !states.has(state));
  console.log(missing.length ? `Missing: ${missing.join(", ")}` : "All 50 states, DC and 5 US territories (PR, GU, VI, AS, MP) covered.");
}

main();
