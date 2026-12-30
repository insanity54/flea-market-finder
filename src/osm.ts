import zipcodes from "zipcodes";

export type SocialLink = { platform: string; url: string };
export type IntelSource = { label: string; url: string };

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
  source: "openstreetmap" | "curated" | string;
  source_id: string;
  // Market intel
  opening_hours: string;
  schedule_rules: string;
  admission: string;
  vendor_fee: string;
  social_links: SocialLink[];
  intel_sources: IntelSource[];
};

const SOCIAL_TAG_KEYS: Array<{ platform: string; keys: string[]; build: (value: string) => string }> = [
  { platform: "facebook", keys: ["contact:facebook", "facebook"], build: (v) => (/^https?:\/\//i.test(v) ? v : `https://www.facebook.com/${v.replace(/^@/, "")}`) },
  { platform: "instagram", keys: ["contact:instagram", "instagram"], build: (v) => (/^https?:\/\//i.test(v) ? v : `https://www.instagram.com/${v.replace(/^@/, "").replace(/\/$/, "")}/`) },
  { platform: "twitter", keys: ["contact:twitter", "twitter", "contact:x", "x"], build: (v) => (/^https?:\/\//i.test(v) ? v : `https://x.com/${v.replace(/^@/, "")}`) },
  { platform: "youtube", keys: ["contact:youtube", "youtube"], build: (v) => (/^https?:\/\//i.test(v) ? v : `https://www.youtube.com/@${v.replace(/^@/, "")}`) },
  { platform: "tiktok", keys: ["contact:tiktok", "tiktok"], build: (v) => (/^https?:\/\//i.test(v) ? v : `https://www.tiktok.com/@${v.replace(/^@/, "")}`) },
  { platform: "pinterest", keys: ["contact:pinterest", "pinterest"], build: (v) => (/^https?:\/\//i.test(v) ? v : `https://www.pinterest.com/${v.replace(/^@/, "")}`) },
];

export function socialLinksFromTags(tags: Record<string, string>): SocialLink[] {
  const out: SocialLink[] = [];
  for (const config of SOCIAL_TAG_KEYS) {
    for (const key of config.keys) {
      const raw = (tags[key] ?? "").trim().split(";")[0].trim();
      if (!raw || raw.length > 180) continue;
      try {
        const url = config.build(raw.startsWith("http") ? raw : raw);
        const parsed = new URL(url);
        if (!/^https?:$/.test(parsed.protocol)) continue;
        if (!out.some((entry) => entry.platform === config.platform)) out.push({ platform: config.platform, url: parsed.toString() });
      } catch {
        /* skip malformed */
      }
      break;
    }
  }
  return out;
}

export type OsmElement = {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
};

export const US_OVERPASS_QUERY = `[out:json][timeout:180];
area["ISO3166-1"="US"][admin_level=2]->.us;
(
  nwr["amenity"="marketplace"]["name"~"flea|swap meet|swapmeet|swap-meet|pulguero|pulga",i](area.us);
  nwr["name"~"flea market|flea mkt|swap meet|swapmeet|pulguero|mercado de pulgas",i]["amenity"!="marketplace"](area.us);
  nwr["amenity"="marketplace"]["second_hand"="only"](area.us);
  nwr["amenity"="marketplace"]["marketplace"~"flea",i](area.us);
  nwr["name"~"flea|swap meet|swapmeet|pulguero|pulga|mercado de pulgas",i](17.7,-67.5,18.7,-65.1);
  nwr["name"~"flea|swap meet|swapmeet",i](13.2,144.5,13.8,145.1);
  nwr["name"~"flea|swap meet|swapmeet",i](17.5,-65.2,18.6,-64.4);
  nwr["name"~"flea|swap meet|swapmeet",i](-14.7,-171.3,-13.8,-168.0);
  nwr["name"~"flea|swap meet|swapmeet",i](13.9,144.7,15.5,146.2);
);
out center tags;`;

const NAME_BAD = /(bar\s*&\s*grill|restaurant|rv park|campground|mobile home|apartments|former|permanently closed|\bclosed\b)/i;
const NON_POI_KEYS = new Set(["highway", "place", "waterway", "railway", "boundary", "route", "aeroway"]);
const BAD_AMENITY = new Set(["restaurant", "bar", "pub", "fast_food", "cafe", "ice_cream", "nightclub"]);
const STATE_CODES = new Set(
  "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR GU VI AS MP".split(" "),
);

export const normalizeMarketName = (value: string) =>
  value.toLowerCase().replace(/&/g, "and").replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

export function cleanWebsite(raw: string | undefined): string {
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

/**
 * Turn raw Overpass elements into clean flea-market records. Shared by the
 * offline seed builder and the live backend sync.
 */
export function normalizeOsmElements(elements: OsmElement[]): SeedMarket[] {
  const filtered: Array<SeedMarket & { _norm: string }> = [];
  for (const element of elements) {
    const tags = element.tags ?? {};
    const name = (tags.name ?? "").trim().replace(/\s+/g, " ");
    if (!name || name.length > 95 || NAME_BAD.test(name)) continue;
    if (Object.keys(tags).some((key) => NON_POI_KEYS.has(key))) continue;
    if (BAD_AMENITY.has(tags.amenity ?? "")) continue;
    if (!/flea|swap\s*meet|swapmeet|second.?hand|bargain|pulguero|pulga/i.test(name) && tags.amenity !== "marketplace") continue;
    const lat = element.lat ?? element.center?.lat;
    const lon = element.lon ?? element.center?.lon;
    if (typeof lat !== "number" || typeof lon !== "number") continue;
    // Include the inhabited US territories: Guam and the Marianas are east longitude, American Samoa is south of the equator.
    if (lat < -15 || lat > 72 || lon < -180 || lon > 180) continue;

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
    const openingHours = (tags.opening_hours ?? "").trim().slice(0, 200);

    filtered.push({
      id: `osm-${element.type}-${element.id}`,
      name,
      address,
      city,
      state,
      zip,
      lat: Number(lat.toFixed(6)),
      lon: Number(lon.toFixed(6)),
      schedule: openingHours,
      opening_hours: openingHours,
      schedule_rules: "",
      admission: (tags.admission ?? tags["admission:fee"] ?? "").trim().slice(0, 120),
      vendor_fee: (tags.vendor_fee ?? tags["vendor:fee"] ?? tags["booth:fee"] ?? "").trim().slice(0, 160),
      social_links: socialLinksFromTags(tags),
      intel_sources: [],
      website: cleanWebsite(tags.website ?? tags["contact:website"]),
      phone: cleanPhone(tags.phone ?? tags["contact:phone"]),
      description,
      indoor,
      source: "openstreetmap",
      source_id: `${element.type}/${element.id}`,
      _norm: normalizeMarketName(name),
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

export async function fetchOsmMarkets(overpassUrl: string, timeoutMs = 190_000): Promise<SeedMarket[]> {
  const response = await fetch(overpassUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": "FleaMarketFinder/1.0 (https://fleamarketfinder.grimtech.net; contact@grimtech.net)",
      accept: "application/json",
    },
    body: `data=${encodeURIComponent(US_OVERPASS_QUERY)}`,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Overpass returned HTTP ${response.status}`);
  }
  const payload = (await response.json()) as { elements?: OsmElement[]; remark?: string };
  if (!Array.isArray(payload.elements)) {
    throw new Error("Overpass returned no elements array");
  }
  if (payload.remark && /error|timeout|out of memory/i.test(payload.remark)) {
    throw new Error(`Overpass: ${payload.remark.slice(0, 200)}`);
  }
  return normalizeOsmElements(payload.elements);
}
