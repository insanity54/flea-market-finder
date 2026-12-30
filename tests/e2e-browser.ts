#!/usr/bin/env bun
/**
 * Browser E2E with a virtual WebAuthn authenticator (Chromium CDP):
 * search, passkey signup, saved search, Pro gating, logout, passkey sign-in,
 * admin-code-gated admin signup, /admin dashboard and event sending.
 *
 * Usage: BASE_URL=http://localhost:3100 ADMIN_SIGNUP_CODE=test-admin-code bun tests/e2e-browser.ts
 */
import { chromium } from "playwright-core";

const BASE_URL = process.env.BASE_URL || "http://localhost:3100";
const ADMIN_CODE = process.env.ADMIN_SIGNUP_CODE || "test-admin-code";
const stamp = Date.now();
const userEmail = `e2e-${stamp}@example.test`;
const adminEmail = "e2e-admin@example.test";
const results: string[] = [];
const failures: string[] = [];

function step(name: string) {
  results.push(name);
  console.log(`✓ ${name}`);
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
    // 401 before sign-in and 403 while probing the admin setup code are expected API answers.
    if (/Failed to load resource: the server responded with a status of (401|403)/.test(message.text())) return;
    consoleErrors.push(`console: ${message.text()}`);
  });

  // Virtual platform authenticator that auto-approves passkey prompts.
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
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
  const globals = await page.evaluate(() => ({
    alpine: typeof (window as any).Alpine,
    bootstrap: typeof (window as any).bootstrap,
    webauthn: typeof (window as any).SimpleWebAuthnBrowser,
    cards: document.querySelectorAll(".result-card").length,
  }));
  if (globals.alpine !== "object" || globals.bootstrap !== "object" || globals.webauthn !== "object") {
    throw new Error(`Frontend globals missing: ${JSON.stringify(globals)}`);
  }
  step("Home renders with Alpine.js, Bootstrap and SimpleWebAuthn loaded locally");

  await page.getByRole("button", { name: "Shipshewana, IN" }).click();
  await page.locator(".result-card").first().waitFor({ state: "visible" });
  const firstResult = await page.locator(".result-card").first().innerText();
  if (!firstResult.includes("Shipshewana Auction & Flea Market")) throw new Error(`Unexpected first result: ${firstResult.slice(0, 120)}`);
  const rssUrl = await page.locator(".feed-url").first().innerText();
  if (!rssUrl.includes("/rss?zip=46565&miles=50")) throw new Error(`Unexpected RSS URL: ${rssUrl}`);
  step("ZIP + radius search renders nearest-first Bootstrap result cards and RSS URL");
  await page.screenshot({ path: "/tmp/fmf-home.png", fullPage: false });

  // Sign up with a passkey.
  await page.locator("#signupName").fill("E2E Picker");
  await page.locator("#signupEmail").fill(userEmail);
  await page.getByRole("button", { name: "Create account with a passkey" }).click();
  await page.getByText("Signed in", { exact: true }).waitFor({ state: "visible", timeout: 15000 });
  const profileText = await page.locator("#account").innerText();
  if (!profileText.includes(userEmail)) throw new Error("Profile did not show the new account email");
  step("Passkey registration creates an account and session (virtual authenticator)");

  // Save a search and check the private RSS feed.
  await page.locator("#saveLabel").fill("Weekend loop");
  await page.locator("#saveZip").fill("46565");
  await page.locator("#saveMiles").selectOption("50");
  await page.locator("#saveEmail").isDisabled().then((disabled) => {
    if (!disabled) throw new Error("Email alerts checkbox should be disabled for free accounts");
  });
  await page.locator("#account form").last().getByRole("button", { name: "Save", exact: true }).click();
  const savedCard = page.locator(".saved-card", { hasText: "Weekend loop" });
  await savedCard.waitFor({ state: "visible", timeout: 10000 });
  const feedPath = (await savedCard.locator(".feed-url").innerText()).trim();
  if (!/^\/feeds\/[A-Za-z0-9_-]+\.xml$/.test(feedPath)) throw new Error(`Unexpected saved feed path: ${feedPath}`);
  const feedResponse = await context.request.get(feedPath);
  const feedXml = await feedResponse.text();
  if (feedResponse.status() !== 200 || !feedXml.includes("Weekend loop") || !feedXml.includes("<item>")) {
    throw new Error("Saved-search RSS feed did not render");
  }
  step("Saved search creates a private RSS feed that returns items");

  // Pro gating for email alerts on a free account.
  await savedCard.getByRole("button", { name: /Email alerts/ }).click();
  await page.locator("#pro").waitFor({ state: "visible" });
  const proPanelText = await page.locator("#pro").innerText();
  if (!proPanelText.includes("$9.00")) throw new Error("Pro price not shown");
  step("Email alerts are gated behind the Pro plan UI");

  // Logout and sign back in with the same passkey.
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByRole("button", { name: "Sign in", exact: true }).first().waitFor({ state: "visible" });
  await page.locator("#account").getByRole("tab", { name: "Sign in" }).click();
  await page.locator("#loginEmail").fill(userEmail);
  await page.getByRole("button", { name: "Sign in with passkey" }).click();
  await page.getByText("Signed in", { exact: true }).waitFor({ state: "visible", timeout: 15000 });
  step("Passkey sign-in succeeds after signing out");

  // Logout, then register the admin using the setup code gate.
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.locator("#account").getByRole("tab", { name: "Create account" }).click();
  await page.locator("#signupName").fill("E2E Operator");
  await page.locator("#signupEmail").fill(adminEmail);
  await page.getByRole("button", { name: "Create account with a passkey" }).click();
  await page.locator("#adminCode").waitFor({ state: "visible", timeout: 10000 });
  await page.locator("#adminCode").fill(ADMIN_CODE);
  await page.getByRole("button", { name: "Create account with a passkey" }).click();
  await page.getByText("Signed in", { exact: true }).waitFor({ state: "visible", timeout: 15000 });
  step("Admin registration requires and accepts the admin setup code");

  await page.goto("/admin", { waitUntil: "networkidle" });
  await page.locator("h1", { hasText: "Admin overview" }).waitFor({ state: "visible", timeout: 15000 });
  const adminText = await page.locator("main").innerText();
  if (!adminText.includes("Markets indexed") || !adminText.includes("Send a notification event")) {
    throw new Error("Admin page content missing");
  }
  await page.screenshot({ path: "/tmp/fmf-admin.png", fullPage: false });

  await page.locator("#evTitle").fill("Browser E2E event");
  await page.locator("#evBody").fill("Sent from the Playwright admin test.");
  await page.getByRole("button", { name: "Send event" }).click();
  await page.getByText(/Event queued/).waitFor({ state: "visible", timeout: 10000 });
  await page.locator("td", { hasText: "Browser E2E event" }).waitFor({ state: "visible", timeout: 10000 });
  step("Admin dashboard loads and sends a notification event");

  await page.goto("/status", { waitUntil: "networkidle" });
  const statusText = await page.locator("main").innerText();
  if (!statusText.includes("All systems operational") && !statusText.includes("Degraded")) throw new Error("Status page did not render");
  step("HTML status page loads in a real browser");

  // Remove the temporary admin authenticator only after finishing.
  await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });

  if (consoleErrors.length) {
    throw new Error(`Browser console errors:\n${consoleErrors.join("\n")}`);
  }
  console.log(`\nBROWSER E2E PASSED: ${results.length} steps`);
} catch (error) {
  failures.push(error instanceof Error ? error.stack || error.message : String(error));
  console.error("\nBROWSER E2E FAILED:", error);
  process.exitCode = 1;
} finally {
  await browser.close();
}
if (failures.length) process.exit(1);
