import { sourceUrlFor, type MarketWithDistance } from "./markets";
import { formatOccurrence, nextOccurrence } from "./schedule";
import type { ZipPlace } from "./util";
import { escapeHtml, escapeXml, xmlDate } from "./util";

export function renderRss(options: {
  origin: string;
  zip: string;
  miles: number;
  center: ZipPlace;
  markets: MarketWithDistance[];
  feedToken?: string;
  feedTitle?: string;
  now?: Date;
}): string {
  const { origin, zip, miles, center, markets, feedToken, feedTitle } = options;
  const now = options.now ?? new Date();
  const pageUrl = `${origin}/?zip=${zip}&miles=${miles}`;
  const selfUrl = feedToken ? `${origin}/feeds/${feedToken}.xml` : `${origin}/rss?zip=${zip}&miles=${miles}`;
  const title = feedTitle || `${center.city}, ${center.state} flea markets — ${miles} miles from ${zip}`;
  const description = `${markets.length} flea market${markets.length === 1 ? "" : "s"} within ${miles} miles of ZIP ${zip} (${center.city}, ${center.state}). Updated by Flea Market Finder.`;

  const items = markets
    .map((market) => {
      const link = market.website || `${pageUrl}#market-${encodeURIComponent(market.id)}`;
      const where = [market.address, market.city, market.state, market.zip].filter(Boolean).join(", ");
      const next = nextOccurrence(market, now);
      const socials = (market.social_links ?? [])
        .map((social) => `<a href="${escapeHtml(social.url)}">${escapeHtml(social.platform)}</a>`)
        .join(" · ");
      const details = [
        `<p><strong>${escapeHtml(market.name)}</strong> — ${market.distance_miles} mi from ${escapeHtml(zip)}</p>`,
        where ? `<p>${escapeHtml(where)}</p>` : "",
        next ? `<p><strong>Next open:</strong> ${escapeHtml(formatOccurrence(next))}</p>` : "",
        market.schedule ? `<p>Hours: ${escapeHtml(market.schedule)}</p>` : "",
        `<p>Admission: ${escapeHtml(market.admission || "Not published — check with the market")}</p>`,
        `<p>Vendor space: ${escapeHtml(market.vendor_fee || "Not published — check with the market")}</p>`,
        socials ? `<p>Social: ${socials}</p>` : "",
        market.description ? `<p>${escapeHtml(market.description)}</p>` : "",
        `<p><a href="${escapeHtml(link)}">View listing</a></p>`,
        market.source === "openstreetmap"
          ? `<p><a href="${escapeHtml(sourceUrlFor(market, origin))}">Source: OpenStreetMap</a></p>`
          : `<p><a href="${escapeHtml(sourceUrlFor(market, origin))}">Source: curated listing</a></p>`,
      ].join("");
      const published = new Date(market.updated_at || market.created_at || now.toISOString());
      const categories = [
        `<category>${escapeHtml(market.indoor ? "Indoor" : "Open-air")}</category>`,
        `<category>${escapeHtml(market.city)}</category>`,
      ].join("");
      return [
        "    <item>",
        `      <title>${escapeXml(`${market.name} — ${market.distance_miles} mi from ${zip}`)}</title>`,
        `      <link>${escapeXml(link)}</link>`,
        `      <guid isPermaLink="false">${escapeXml(`fmf:${market.id}`)}</guid>`,
        `      <pubDate>${xmlDate(published)}</pubDate>`,
        `      <description>${escapeXml(details)}</description>`,
        `      ${categories}`,
        `      <geo:lat>${market.lat}</geo:lat>`,
        `      <geo:long>${market.lon}</geo:long>`,
        "    </item>",
      ].join("\n");
    })
    .join("\n");

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:geo="http://www.w3.org/2003/01/geo/wgs84_pos#">`,
    "  <channel>",
    `    <title>${escapeXml(title)}</title>`,
    `    <link>${escapeXml(pageUrl)}</link>`,
    `    <description>${escapeXml(description)}</description>`,
    "    <language>en-us</language>",
    `    <lastBuildDate>${xmlDate(now)}</lastBuildDate>`,
    "    <ttl>60</ttl>",
    "    <generator>Flea Market Finder</generator>",
    `    <atom:link href="${escapeXml(selfUrl)}" rel="self" type="application/rss+xml" />`,
    items,
    "  </channel>",
    "</rss>",
    "",
  ]
    .filter((line) => line !== "")
    .join("\n");
}
