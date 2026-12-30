#!/usr/bin/env bun
/**
 * Generate brand assets from the Bootswatch Sandstone palette and the Myna UI
 * "store" icon: favicon.svg, multi-size favicon.ico, PWA/app icons, and the
 * 1200x630 OpenGraph card. Run with: bun run brand-assets
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";

const ROOT = join(import.meta.dir, "..");
const PUBLIC = join(ROOT, "public");

// Bootswatch Sandstone palette (matches public/vendor/bootstrap.min.css).
const PALETTE = {
  primary: "#325d88",
  success: "#93c54b",
  info: "#29abe0",
  warning: "#f47c3c",
  danger: "#d9534f",
  light: "#f8f5f0",
  dark: "#3e3f3a",
  body: "#3e3f3a",
  border: "#dfd7ca",
  white: "#ffffff",
};

type IconSet = {
  width: number;
  height: number;
  icons: Record<string, { body: string }>;
};

const iconSet = JSON.parse(
  readFileSync(join(ROOT, "node_modules/@iconify-json/mynaui/icons.json"), "utf8"),
) as IconSet;
const storeIcon = iconSet.icons.store;
if (!storeIcon) throw new Error("Myna UI store icon not found");

const iconViewBox = `0 0 ${iconSet.width} ${iconSet.height}`;
const fontBase64 = readFileSync(join(PUBLIC, "vendor/fonts/roboto-latin.woff2")).toString("base64");

/** Rounded-square mark: Sandstone primary tile with the Myna UI store glyph. */
function markSvg(size: number, radius: number) {
  const scale = size / 32;
  const offset = size / 2 - 12 * scale;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <rect width="${size}" height="${size}" rx="${radius}" fill="${PALETTE.primary}"/>
  <g transform="translate(${offset} ${offset}) scale(${scale})" color="${PALETTE.light}">${storeIcon.body}</g>
</svg>`;
}

const faviconSvg = markSvg(64, 14);
writeFileSync(join(PUBLIC, "favicon.svg"), `${faviconSvg}\n`);
console.log("wrote favicon.svg");

// Inline store glyph for the OG card badge.
function storeGlyph(size: number, color: string) {
  return `<svg width="${size}" height="${size}" viewBox="${iconViewBox}" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" color="${color}">${storeIcon.body}</svg>`;
}

const ogHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<style>
  @font-face {
    font-family: Roboto;
    font-style: normal;
    font-weight: 100 900;
    src: url(data:font/woff2;base64,${fontBase64}) format("woff2");
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; width: 1200px; height: 630px; overflow: hidden; }
  body {
    position: relative;
    font-family: Roboto, sans-serif;
    background: ${PALETTE.primary};
    color: ${PALETTE.white};
  }
  .glow-info {
    position: absolute; right: -170px; top: -190px; width: 520px; height: 520px;
    border-radius: 50%; background: ${PALETTE.info}; opacity: 0.16;
  }
  .glow-success {
    position: absolute; left: -130px; top: 330px; width: 360px; height: 360px;
    border-radius: 50%; background: ${PALETTE.success}; opacity: 0.14;
  }
  .top-rule {
    position: absolute; inset: 0 0 auto 0; height: 10px; display: flex;
  }
  .top-rule span { flex: 1; }
  .wrap { position: relative; padding: 64px 80px 0; }
  .brand { display: flex; align-items: center; gap: 32px; }
  .badge {
    width: 148px; height: 148px; border-radius: 50%; background: ${PALETTE.light};
    display: grid; place-items: center; box-shadow: 0 14px 36px rgba(0, 0, 0, 0.22);
    flex: none;
  }
  h1 {
    margin: 0; font-size: 76px; line-height: 1.02; font-weight: 800; letter-spacing: -1.8px;
  }
  .tagline {
    margin: 46px 0 0; font-size: 35px; line-height: 1.2; font-weight: 700;
  }
  .sub {
    margin: 16px 0 0; font-size: 23px; line-height: 1.35; color: ${PALETTE.border};
  }
  .pill {
    display: inline-flex; align-items: center; gap: 10px; margin-top: 24px;
    padding: 9px 18px; border-radius: 999px; font-size: 20px; font-weight: 600;
    background: rgba(248, 245, 240, 0.14); border: 1px solid rgba(248, 245, 240, 0.35);
    color: ${PALETTE.light};
  }
  .pill i {
    width: 10px; height: 10px; border-radius: 50%; background: ${PALETTE.success};
    display: inline-block;
  }
  .palette-bar {
    position: absolute; left: 0; right: 0; bottom: 86px; height: 8px; display: flex;
  }
  .palette-bar span { flex: 1; }
  footer {
    position: absolute; left: 0; right: 0; bottom: 0; height: 86px;
    background: ${PALETTE.dark}; display: flex; align-items: center;
    justify-content: space-between; padding: 0 80px;
  }
  .url { font-size: 27px; font-weight: 700; color: ${PALETTE.light}; letter-spacing: 0.1px; }
  .credit { font-size: 20px; font-weight: 500; color: ${PALETTE.border}; }
</style>
</head>
<body>
  <div class="top-rule">
    <span style="background:${PALETTE.info}"></span>
    <span style="background:${PALETTE.success}"></span>
    <span style="background:${PALETTE.warning}"></span>
    <span style="background:${PALETTE.danger}"></span>
  </div>
  <div class="glow-info"></div>
  <div class="glow-success"></div>
  <div class="wrap">
    <div class="brand">
      <div class="badge">${storeGlyph(86, PALETTE.primary)}</div>
      <h1>Flea Market Finder</h1>
    </div>
    <p class="tagline">Find flea markets by US ZIP code and radius.</p>
    <p class="sub">Next open dates, admission, vendor fees, RSS, web push and digests.</p>
    <div class="pill"><i></i>All 50 states, DC and US territories</div>
  </div>
  <div class="palette-bar">
    <span style="background:${PALETTE.info}"></span>
    <span style="background:${PALETTE.success}"></span>
    <span style="background:${PALETTE.warning}"></span>
    <span style="background:${PALETTE.danger}"></span>
  </div>
  <footer>
    <div class="url">fleamarketfinder.grimtech.net</div>
    <div class="credit">OpenStreetMap + curated market listings</div>
  </footer>
</body>
</html>`;

/** Build a PNG-backed multi-size ICO (16, 32, 48 px). */
function buildIco(images: Array<{ size: number; png: Buffer }>) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(images.length, 4);
  const entries: Buffer[] = [];
  let offset = 6 + images.length * 16;
  for (const { size, png } of images) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt8(0, 2); // palette
    entry.writeUInt8(0, 3); // reserved
    entry.writeUInt16LE(1, 4); // color planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += png.length;
  }
  return Buffer.concat([header, ...entries, ...images.map((image) => image.png)]);
}

mkdirSync(PUBLIC, { recursive: true });

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

try {
  async function renderSvg(svg: string, width: number, height: number, transparent: boolean) {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    await page.setContent(
      `<!doctype html><html><head><style>html,body{margin:0;width:${width}px;height:${height}px;overflow:hidden;background:transparent}svg{display:block}</style></head><body>${svg}</body></html>`,
    );
    const png = await page.screenshot({ type: "png", omitBackground: transparent });
    await page.close();
    return png;
  }

  // Raster icons: app/PWA, Apple touch, notification badge, and ICO.
  const rasterTargets = [
    { file: "icon-192.png", size: 192, radius: 42 },
    { file: "icon-512.png", size: 512, radius: 112 },
    { file: "apple-touch-icon.png", size: 180, radius: 40 },
    { file: "badge-72.png", size: 72, radius: 16 },
  ];
  for (const target of rasterTargets) {
    const png = await renderSvg(markSvg(target.size, target.radius), target.size, target.size, true);
    writeFileSync(join(PUBLIC, target.file), png);
    console.log(`wrote ${target.file}`);
  }

  const icoImages: Array<{ size: number; png: Buffer }> = [];
  for (const size of [16, 32, 48]) {
    icoImages.push({ size, png: await renderSvg(markSvg(size, Math.round(size * 0.22)), size, size, true) });
  }
  writeFileSync(join(PUBLIC, "favicon.ico"), buildIco(icoImages));
  console.log("wrote favicon.ico (16, 32, 48)");

  const ogPage = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  await ogPage.setContent(ogHtml, { waitUntil: "load" });
  await ogPage.evaluate(() => document.fonts.ready);
  const ogPng = await ogPage.screenshot({ type: "png" });
  await ogPage.close();
  writeFileSync(join(PUBLIC, "og-image.png"), ogPng);
  console.log("wrote og-image.png (1200x630)");
} finally {
  await browser.close();
}
