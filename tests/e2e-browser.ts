#!/usr/bin/env bun
/**
 * Browser E2E with a virtual WebAuthn authenticator (Chromium CDP):
 * passkey-only signup (no email), source link on result cards, saved RSS,
 * Pro feature list with MCP access, discoverable passkey sign-in, private
 * first-time admin setup at /admin, admin sign-out and admin passkey sign-in.
 *
 * Usage: BASE_URL=http://localhost:3100 ADMIN_SIGNUP_CODE=test-admin-code bun tests/e2e-browser.ts
 */
import { chromium } from "playwright-core";

const BASE_URL = process.env.BASE_URL || "http://localhost:3100";
const ADMIN_CODE = process.env.ADMIN_SIGNUP_CODE || "test-admin-code";
const adminEmail = "e2e-admin@example.test";
const results: string[] = [];

function step(name: string) {
  results.push(name);
  console.log(`[ok] ${name}`);
}

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

try {
  const context = await browser.newContext({ baseURL: BASE_URL, viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const consoleErrors: string[] = [];
  page.on("pageerror", (error) => consoleErrors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    // 401 before sign-in and 403 while checking non-admin access are expected API answers.
    if (/Failed to load resource: the server responded with a status of (401|403)/.test(message.text())) return;
    consoleErrors.push(`console: ${message.text()}`);
  });

  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });

  await page.goto("/", { waitUntil: "networkidle" });
  await page.locator("h1", { hasText: "Treasure is" }).waitFor({ state: "visible" });
  const homeHtml = await page.content();
  if (/\/admin/.test(homeHtml) || /admin dashboard/i.test(homeHtml)) throw new Error("Main page must not mention /admin");
  const homeText = await page.locator("body").innerText();
  if (!homeText.includes("We never send marketing e-mail.")) throw new Error("Missing requested no-marketing copy");
  if (!homeHtml.includes("Only used when you turn on Pro email alerts. We never send marketing e-mail.")) throw new Error("Missing updated Pro alert email copy");
  if (/call ahead|before you drive/i.test(homeHtml)) throw new Error("Driving advice should not appear");
  const supportLink = page.locator('footer a[href="mailto:chris@grimtech.net?subject=fleamarketfinder"]');
  if ((await supportLink.count()) !== 1 || !(await supportLink.innerText()).includes("chris@grimtech.net")) throw new Error("Footer support mailto missing");
  if (await page.locator("#signupEmail").count()) throw new Error("Signup must not collect email");
  step("Home renders with no signup email field, no /admin mention, footer support mailto and updated copy");

  await page.getByRole("button", { name: "Shipshewana, IN" }).click();
  await page.locator(".result-card").first().waitFor({ state: "visible" });
  const firstCard = page.locator(".result-card").first();
  const sourceLink = firstCard.locator("a", { hasText: "Source: OpenStreetMap" });
  const sourceHref = await sourceLink.getAttribute("href");
  if (sourceHref !== "https://www.openstreetmap.org/way/259715236") throw new Error(`Unexpected source href: ${sourceHref}`);
  const firstResult = await firstCard.innerText();
  if (!firstResult.includes("Shipshewana Auction & Flea Market")) throw new Error(`Unexpected first result: ${firstResult.slice(0, 120)}`);
  const firstResultLower = firstResult.toLowerCase();
  for (const needle of ["next open", "hours", "entry", "vendor space", "intel sources", "free entry; parking $5"]) {
    if (!firstResultLower.includes(needle)) throw new Error(`Result card missing intel: ${needle}`);
  }
  const socialChip = firstCard.locator(".social-chip").first();
  if (!(await socialChip.count())) throw new Error("Result card missing social links");
  step("Result cards include source link, next-open date, hours, entry, vendor fee, socials and intel sources");

  // Policies: Bootswatch Sandstone theme, Myna UI icons, no em dashes, no hover lift.
  const theme = await page.evaluate(() => ({
    primary: getComputedStyle(document.documentElement).getPropertyValue("--bs-primary").trim(),
    bodyBg: getComputedStyle(document.body).backgroundColor,
    iconHref: document.querySelector("svg.myna-icon use")?.getAttribute("href") || "",
    iconBox: (() => {
      const svg = document.querySelector("svg.myna-icon");
      if (!svg) return null;
      const rect = svg.getBoundingClientRect();
      return { width: rect.width, height: rect.height };
    })(),
    text: document.body.innerText,
  }));
  if (theme.primary.toLowerCase() !== "#325d88") throw new Error(`Sandstone primary missing: ${theme.primary}`);
  if (theme.bodyBg !== "rgb(255, 255, 255)") throw new Error(`Sandstone body background missing: ${theme.bodyBg}`);
  if (!theme.iconHref.includes("mynaui-sprite.svg#mynaui-")) throw new Error(`Myna icon sprite not used: ${theme.iconHref}`);
  if (!theme.iconBox || theme.iconBox.width <= 0) throw new Error("Myna icon did not render");
  if (theme.text.includes(String.fromCharCode(0x2014))) throw new Error("Em dash found on the page");
  if (/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(theme.text)) throw new Error("Emoji found on the page");
  const card = page.locator(".result-card").first();
  await card.scrollIntoViewIfNeeded();
  await page.waitForTimeout(250);
  const cardBefore = await card.boundingBox();
  await card.hover();
  await page.waitForTimeout(350);
  const cardAfter = await card.boundingBox();
  const cardTransform = await card.evaluate((el) => getComputedStyle(el).transform);
  if (!cardBefore || !cardAfter || Math.abs(cardAfter.y - cardBefore.y) > 0.5 || cardTransform !== "none") {
    throw new Error(`Card moved on hover: transform=${cardTransform}`);
  }
  step("Policies verified: Sandstone theme, Myna UI icons, no em dashes, no emojis, no card hover movement");

  await page.locator("#signupName").fill("E2E Picker");
  await page.getByRole("button", { name: "Create account with a passkey" }).click();
  await page.getByText("Signed in", { exact: true }).waitFor({ state: "visible", timeout: 15000 });
  const accountText = await page.locator("#account").innerText();
  if (!accountText.includes("No email on file")) throw new Error("Passkey-only account should show no email on file");
  if (!accountText.includes("MCP server access")) throw new Error("Account area should show MCP panel");
  if (!accountText.includes("included with Pro")) throw new Error("MCP access should be gated behind Pro");
  if (!accountText.includes("Upcoming market alerts")) throw new Error("Notification settings panel missing after signup");
  const advanceValue = await page.locator("#notifyAdvance").inputValue();
  if (advanceValue !== "24") throw new Error(`Default advance notice should be 24h, got ${advanceValue}`);
  step("Passkey-only signup creates an account with no email; 24h advance default and Pro-gated MCP access shown");

  // Change notification settings (never asked at signup): 12h advance, then digest twice daily.
  await page.locator("#notifyAdvance").fill("12");
  await page.getByRole("button", { name: "Save notification settings" }).click();
  await page.getByText("Notification settings saved.").first().waitFor({ state: "visible", timeout: 10000 });
  await page.locator("#notifyMode").selectOption("digest");
  await page.locator("#notifyFreq").selectOption("daily");
  await page.locator("#notifyLimit").fill("2");
  await page.getByRole("button", { name: "Save notification settings" }).click();
  await page.getByText("Notification settings saved.").first().waitFor({ state: "visible", timeout: 10000 });
  const savedMode = await page.locator("#notifyMode").inputValue();
  if (savedMode !== "digest") throw new Error("Digest mode did not persist");
  step("Users can change advance notice and switch to a daily digest capped at N notifications per day");

  await page.locator("#saveLabel").fill("Weekend loop");
  await page.locator("#saveZip").fill("46565");
  await page.locator("#saveMiles").selectOption("50");
  await page.locator("#addSearchForm").getByRole("button", { name: "Save", exact: true }).click();
  const savedCard = page.locator(".saved-card", { hasText: "Weekend loop" });
  await savedCard.waitFor({ state: "visible", timeout: 10000 });
  const feedPath = (await savedCard.locator(".feed-url").innerText()).trim();
  const feedResponse = await context.request.get(feedPath);
  const feedXml = await feedResponse.text();
  if (feedResponse.status() !== 200 || !feedXml.includes("Weekend loop") || !feedXml.includes("<item>") || !feedXml.includes("Source: OpenStreetMap")) {
    throw new Error("Saved-search RSS feed did not render with source link");
  }
  step("Saved search creates a private RSS feed with source links");

  await savedCard.getByRole("button", { name: /Email alerts/ }).click();
  await page.locator("#pro").waitFor({ state: "visible" });
  const proPanelText = (await page.locator("#pro").innerText()).toLowerCase();
  for (const needle of ["$9.00", "best for power-shoppers", "mcp server access with a personal token", "optional email alerts", "without waiting for confirmations", "bounces"]) {
    if (!proPanelText.includes(needle)) throw new Error(`Pro panel missing: ${needle}`);
  }
  step("Pro feature list includes MCP server access + events, email alerts and instant activation copy");

  await page.getByRole("button", { name: "Sign out" }).click();
  await page.locator("#account").getByRole("tab", { name: "Sign in" }).click();
  if (await page.locator("#loginEmail").count()) throw new Error("Login must not ask for email");
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await page.getByText("Signed in", { exact: true }).waitFor({ state: "visible", timeout: 15000 });
  step("Discoverable passkey sign-in works without an email field");

  // All sessions are per cookie jar: sign out before visiting the private admin route.
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.goto("/admin", { waitUntil: "networkidle" });
  await page.locator("h1", { hasText: "Admin sign-in" }).waitFor({ state: "visible", timeout: 15000 });
  await page.locator("#adminSetupName").waitFor({ state: "visible", timeout: 10000 });
  await page.locator("#adminSetupName").fill("E2E Operator");
  await page.locator("#adminSetupEmail").fill(adminEmail);
  await page.locator("#adminSetupCode").fill(ADMIN_CODE);
  await page.getByRole("button", { name: "Create admin passkey" }).click();
  await page.locator("h1", { hasText: "Admin overview" }).waitFor({ state: "visible", timeout: 15000 });
  const adminText = await page.locator("main").innerText();
  if (!adminText.includes("Markets indexed") || !adminText.includes("Send a notification event")) throw new Error("Admin page content missing");
  step("First-time admin setup exists only at /admin and creates an admin passkey");

  await page.locator("#evTitle").fill("Browser E2E event");
  await page.locator("#evBody").fill("Sent from the Playwright admin test.");
  await page.getByRole("button", { name: "Send event" }).click();
  await page.getByText(/Event queued/).waitFor({ state: "visible", timeout: 10000 });
  await page.locator("td", { hasText: "Browser E2E event" }).waitFor({ state: "visible", timeout: 10000 });
  step("Admin dashboard sends a notification event");

  await page.getByRole("button", { name: "Run notification scheduler" }).click();
  await page.getByText(/Scheduler checked/).waitFor({ state: "visible", timeout: 15000 });
  step("Admin can run the market notification scheduler on demand");

  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByRole("button", { name: "Sign in with admin passkey" }).waitFor({ state: "visible", timeout: 10000 });
  await page.locator("#adminLoginEmail").fill(adminEmail);
  await page.getByRole("button", { name: "Sign in with admin passkey" }).click();
  await page.locator("h1", { hasText: "Admin overview" }).waitFor({ state: "visible", timeout: 15000 });
  step("Admin passkey sign-in works from the private /admin route after setup");

  await page.goto("/status", { waitUntil: "networkidle" });
  const statusText = await page.locator("main").innerText();
  if (!statusText.includes("All systems operational") && !statusText.includes("Degraded")) throw new Error("Status page did not render");
  step("HTML status page loads in a real browser");

  if (consoleErrors.length) throw new Error(`Browser console errors:\n${consoleErrors.join("\n")}`);
  console.log(`\nBROWSER E2E PASSED: ${results.length} steps`);
} catch (error) {
  console.error("\nBROWSER E2E FAILED:", error);
  process.exitCode = 1;
} finally {
  await browser.close();
}
