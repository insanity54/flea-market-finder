#!/usr/bin/env bun
/** Copy browser dependencies into public/vendor so the site has no runtime CDN dependencies. */
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const out = join(root, "public", "vendor");
mkdirSync(out, { recursive: true });

const files: Array<[string, string]> = [
  ["node_modules/bootstrap/dist/css/bootstrap.min.css", "bootstrap.min.css"],
  ["node_modules/bootstrap/dist/js/bootstrap.bundle.min.js", "bootstrap.bundle.min.js"],
  ["node_modules/alpinejs/dist/cdn.min.js", "alpine.min.js"],
  ["node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js", "simplewebauthn.js"],
];

for (const [from, to] of files) {
  copyFileSync(join(root, from), join(out, to));
  console.log(`copied ${to}`);
}
