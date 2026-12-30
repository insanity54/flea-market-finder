#!/usr/bin/env bun
/**
 * Copy browser assets into public/vendor so the site has no runtime CDN dependencies.
 * Theme: Bootswatch Sandstone. Icons: Myna UI (via @iconify-json/mynaui).
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const out = join(root, "public", "vendor");
mkdirSync(out, { recursive: true });

// Bootswatch Sandstone. Strip the Google Fonts @import; Roboto is self-hosted in /vendor/fonts.
const sandstone = readFileSync(join(root, "node_modules/bootswatch/dist/sandstone/bootstrap.min.css"), "utf8")
  .replace(/@import url\(https:\/\/fonts\.googleapis\.com[^)]*\);/g, "");
writeFileSync(join(out, "bootstrap.min.css"), sandstone);
console.log("wrote bootstrap.min.css (Bootswatch Sandstone)");

const files: Array<[string, string]> = [
  ["node_modules/bootstrap/dist/js/bootstrap.bundle.min.js", "bootstrap.bundle.min.js"],
  ["node_modules/alpinejs/dist/cdn.min.js", "alpine.min.js"],
  ["node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js", "simplewebauthn.js"],
];
for (const [from, to] of files) {
  copyFileSync(join(root, from), join(out, to));
  console.log(`copied ${to}`);
}

// Myna UI icon subset: one sprite for <use> references and individual SVGs for CSS masks.
const ICONS = [
  "search", "map-pin", "calendar", "clock", "ticket", "dollar", "store", "bell", "bell-on", "mail", "bitcoin",
  "link", "globe", "arrow-up-right", "arrow-left", "arrow-right", "external-link", "copy", "trash", "plus",
  "refresh", "settings", "shield-check", "user", "users", "menu", "x", "info", "danger-triangle", "check",
  "check-circle", "sparkles", "star", "tag", "rss", "compass", "filter", "credit-card", "inbox",
  "facebook", "instagram", "pinterest", "twitter", "x-twitter", "youtube", "linkedin",
];
const set = JSON.parse(readFileSync(join(root, "node_modules/@iconify-json/mynaui/icons.json"), "utf8")) as {
  width: number;
  height: number;
  icons: Record<string, { body: string }>;
  aliases?: Record<string, { parent: string }>;
};
const iconDir = join(root, "public", "icons", "mynaui");
mkdirSync(iconDir, { recursive: true });
const symbols: string[] = [];
const PICKS: Record<string, string> = { clock: "clock-5", settings: "cog" };
for (const name of ICONS) {
  const source = PICKS[name] ?? name;
  let entry = set.icons[source];
  if (!entry && set.aliases?.[source]) entry = set.icons[set.aliases[source].parent];
  if (!entry) throw new Error(`Myna UI icon not found: ${name}`);
  const viewBox = `0 0 ${set.width} ${set.height}`;
  symbols.push(`  <symbol id="mynaui-${name}" viewBox="${viewBox}">${entry.body}</symbol>`);
  writeFileSync(
    join(iconDir, `${name}.svg`),
    `<svg xmlns="http://www.w3.org/2000/svg" width="${set.width}" height="${set.height}" viewBox="${viewBox}" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5">${entry.body}</svg>\n`,
  );
}
writeFileSync(
  join(out, "mynaui-sprite.svg"),
  `<svg xmlns="http://www.w3.org/2000/svg">\n${symbols.join("\n")}\n</svg>\n`,
);
console.log(`wrote mynaui-sprite.svg and ${ICONS.length} Myna UI icons`);
