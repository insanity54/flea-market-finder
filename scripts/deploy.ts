#!/usr/bin/env bun
/**
 * Deploy Flea Market Finder to Coolify and verify the Bunny CDN edge.
 * Reads credentials from .env. Run with: bun run deploy
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const env: Record<string, string> = {};
for (const line of readFileSync(join(ROOT, ".env"), "utf8").split(/\r?\n/)) {
  const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
  if (match) env[match[1]] = match[2];
}
for (const key of ["COOLIFY_URL", "COOLIFY_API_KEY", "COOLIFY_ADMIN_API_KEY", "COOLIFY_APP_UUID", "COOLIFY_PROJECT_UUID"]) {
  if (process.env[key]) env[key] = process.env[key]!;
}

const COOLIFY_URL = (env.COOLIFY_URL || "https://coolify.grimtech.net").replace(/\/+$/, "");
const COOLIFY_TOKEN = env.COOLIFY_ADMIN_API_KEY || env.COOLIFY_API_KEY;
const APP_NAME = env.COOLIFY_APP_NAME || "fleamarketfinder";
const DOMAIN = (env.PUBLIC_BASE_URL || "https://fleamarketfinder.grimtech.net").replace(/\/+$/, "");
const SERVER_UUID = env.COOLIFY_SERVER_UUID || "txmes1wymgjxfqv16ueb503l";
const DEST_UUID = env.COOLIFY_DESTINATION_UUID || "dh5gyyj4cgnkafzra59p1cco";

if (!COOLIFY_TOKEN) throw new Error("COOLIFY_ADMIN_API_KEY or COOLIFY_API_KEY is required in .env");

async function coolify<T = any>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(`${COOLIFY_URL}/api/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${COOLIFY_TOKEN}`,
      accept: "application/json",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(90_000),
  });
  const text = await response.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  if (!response.ok) {
    throw new Error(`Coolify ${method} ${path} failed (${response.status}): ${typeof parsed === "string" ? parsed.slice(0, 400) : JSON.stringify(parsed).slice(0, 500)}`);
  }
  return parsed as T;
}

// 1. Project
let projectUuid = env.COOLIFY_PROJECT_UUID || "";
if (!projectUuid) {
  const projects = await coolify<any[]>("/projects");
  const project = (Array.isArray(projects) ? projects : []).find((p) => p.name === APP_NAME || p.name === "fleamarketfinder");
  if (!project) throw new Error("Coolify project not found; set COOLIFY_PROJECT_UUID in .env");
  projectUuid = project.uuid;
}
console.log(`project: ${projectUuid}`);

// 2. Application (reuse or create)
let appUuid = env.COOLIFY_APP_UUID || "";
if (!appUuid) {
  const apps = await coolify<any[]>("/applications");
  const existing = (Array.isArray(apps) ? apps : []).find((a) => a.name === APP_NAME || a.fqdn === DOMAIN);
  if (existing) {
    appUuid = existing.uuid;
  } else {
    const created = await coolify<{ uuid: string }>("/applications/public", "POST", {
      project_uuid: projectUuid,
      environment_name: "production",
      server_uuid: SERVER_UUID,
      destination_uuid: DEST_UUID,
      git_repository: env.GIT_REPOSITORY || "https://github.com/insanity54/flea-market-finder",
      git_branch: env.GIT_BRANCH || "main",
      build_pack: "dockerfile",
      dockerfile_location: "/Dockerfile",
      base_directory: "/",
      ports_exposes: "3000",
      name: APP_NAME,
      description: "Flea Market Finder for fleamarketfinder.grimtech.net",
      domains: DOMAIN,
      instant_deploy: false,
    });
    appUuid = created.uuid;
  }
}
console.log(`application: ${appUuid}`);

// 3. Runtime settings / health check
await coolify(`/applications/${appUuid}`, "PATCH", {
  health_check_enabled: true,
  health_check_path: "/healthz",
  health_check_port: 3000,
  health_check_scheme: "http",
  health_check_method: "GET",
  health_check_return_code: 200,
  health_check_interval: 10,
  health_check_timeout: 5,
  health_check_retries: 3,
  health_check_start_period: 10,
  ports_exposes: "3000",
  limits_memory: "256M",
  description: "Flea Market Finder for fleamarketfinder.grimtech.net",
});
console.log("health check + limits updated");

// 4. Environment variables (runtime secrets come from .env; deployment-only keys are skipped)
const RUNTIME_KEYS = [
  "PUBLIC_BASE_URL", "RP_ID", "RP_NAME", "SESSION_DAYS", "COOKIE_SECURE",
  "ADMIN_EMAILS", "ADMIN_SIGNUP_CODE",
  "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT",
  "SMTP_HOST", "SMTP_PORT", "SMTP_SECURE", "SMTP_USER", "SMTP_PASS", "SMTP_FROM", "SMTP_FROM_NAME", "SMTP_REPLY_TO", "SMTP_TRANSPORT",
  "BTCPAY_URL", "BTCPAY_STORE_ID", "BTCPAY_API_KEY", "BTCPAY_WEBHOOK_SECRET", "PRO_PRICE_USD", "PRO_DAYS",
  "FREE_SEARCH_LIMIT", "PRO_SEARCH_LIMIT", "MCP_API_KEY", "METRICS_TOKEN",
  "OSM_SYNC_ENABLED", "OSM_SYNC_ON_START", "OSM_SYNC_INTERVAL_HOURS", "OVERPASS_URL",
];
const desired: Record<string, string> = {
  NODE_ENV: "production",
  PORT: "3000",
  DB_PATH: "/app/storage/flea-market-finder.db",
  SEED_PATH: "/app/data/seed-markets.json",
};
for (const key of RUNTIME_KEYS) {
  if (env[key]) desired[key] = env[key];
}
const existingEnvs = await coolify<any[]>(`/applications/${appUuid}/envs`);
const rows = Array.isArray(existingEnvs) ? existingEnvs : [];
const kept = new Map<string, any>();
for (const row of rows) {
  if (desired[row.key] === undefined) {
    await coolify(`/applications/${appUuid}/envs/${row.uuid}`, "DELETE");
    continue;
  }
  if (kept.has(row.key)) {
    // Remove duplicate rows for the same key, keeping the first.
    await coolify(`/applications/${appUuid}/envs/${row.uuid}`, "DELETE");
    continue;
  }
  kept.set(row.key, row);
}
let envChanged = 0;
for (const [key, value] of Object.entries(desired)) {
  if (kept.has(key)) {
    await coolify(`/applications/${appUuid}/envs`, "PATCH", { key, value });
  } else {
    await coolify(`/applications/${appUuid}/envs`, "POST", { key, value });
  }
  envChanged += 1;
}
// Guard against API versions that duplicate rows on create: keep one row per desired key.
const afterEnvs = await coolify<any[]>(`/applications/${appUuid}/envs`);
const seenKeys = new Set<string>();
let removedDuplicates = 0;
for (const row of Array.isArray(afterEnvs) ? afterEnvs : []) {
  if (!desired[row.key] || seenKeys.has(row.key)) {
    await coolify(`/applications/${appUuid}/envs/${row.uuid}`, "DELETE");
    removedDuplicates += 1;
    continue;
  }
  seenKeys.add(row.key);
}
console.log(`environment: ${envChanged} variables synced (${Object.keys(desired).length} desired, ${removedDuplicates} duplicate/extra rows removed)`);

// 5. Persistent volume for SQLite
const storages = await coolify<{ persistent_storages?: Array<{ mount_path: string }> }>(`/applications/${appUuid}/storages`);
const hasStorage = (storages.persistent_storages ?? []).some((s) => s.mount_path === "/app/storage");
if (!hasStorage) {
  await coolify(`/applications/${appUuid}/storages`, "POST", { type: "persistent", name: "fleamarketfinder-storage", mount_path: "/app/storage" });
  console.log("persistent storage created at /app/storage");
} else {
  console.log("persistent storage already present at /app/storage");
}

// 6. Trigger deployment and poll the public health endpoint.
const deployResponse = await coolify<any>(`/deploy?uuid=${encodeURIComponent(appUuid)}&force=true`, "POST", {});
console.log("deploy triggered:", JSON.stringify(deployResponse).slice(0, 300));

async function publicHealth(): Promise<{ status: number; body: any; headers: Headers } | null> {
  try {
    const response = await fetch(`${DOMAIN}/healthz?deploy=${Date.now()}`, { signal: AbortSignal.timeout(15_000), headers: { "cache-control": "no-cache" } });
    const text = await response.text();
    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = text.slice(0, 120);
    }
    return { status: response.status, body, headers: response.headers };
  } catch {
    return null;
  }
}

const deploymentUuid: string | undefined = deployResponse?.deployments?.[0]?.deployment_uuid;
let deployStatus = "queued";
let lastDeployStatus = "";
for (let attempt = 0; attempt < 72; attempt += 1) {
  await Bun.sleep(5000);
  if (!deploymentUuid) break;
  try {
    const deployment = await coolify<any>(`/deployments/${deploymentUuid}`);
    deployStatus = deployment.status || "";
    if (deployStatus !== lastDeployStatus) {
      console.log(`[${(attempt + 1) * 5}s] deployment ${deploymentUuid}: ${deployStatus}`);
      lastDeployStatus = deployStatus;
    }
    if (["finished", "failed", "cancelled"].includes(deployStatus)) break;
  } catch (error) {
    console.log(`[${(attempt + 1) * 5}s] deployment poll failed: ${(error as Error).message.slice(0, 160)}`);
  }
}
if (deployStatus !== "finished") {
  if (deploymentUuid) {
    try {
      const deployment = await coolify<any>(`/deployments/${deploymentUuid}`);
      let logs: any = deployment.logs;
      if (typeof logs === "string") {
        try {
          logs = JSON.parse(logs);
        } catch {
          logs = [];
        }
      }
      const lines = (Array.isArray(logs) ? logs : []).filter((l) => !l.hidden).slice(-25).map((l) => l.output);
      console.log("last deployment log lines:\n" + lines.join("\n"));
    } catch {
      /* ignore */
    }
  }
  throw new Error(`Deployment ${deploymentUuid || ""} did not finish successfully (status: ${deployStatus}).`);
}

let healthy = false;
for (let attempt = 0; attempt < 12; attempt += 1) {
  await Bun.sleep(attempt === 0 ? 2000 : 5000);
  const health = await publicHealth();
  if (health && health.status === 200 && health.body?.ok === true) {
    console.log("LIVE:", JSON.stringify(health.body));
    console.log(`edge: server=${health.headers.get("server") || "?"} pullzone=${health.headers.get("cdn-pullzone") || "?"} cache=${health.headers.get("cdn-cache") || "?"}`);
    healthy = true;
    break;
  }
  console.log(`[health ${attempt + 1}] ${health ? `${health.status} ${JSON.stringify(health.body).slice(0, 120)}` : "unreachable"}`);
}
if (!healthy) {
  throw new Error("Deployment finished but the public health endpoint did not return ok.");
}

// 7. Verify Bunny pull zone
if (env.BUNNY_API_KEY && env.BUNNY_PULL_ZONE_ID) {
  const pzRes = await fetch(`https://api.bunny.net/pullzone/${env.BUNNY_PULL_ZONE_ID}`, { headers: { AccessKey: env.BUNNY_API_KEY, accept: "application/json" } });
  if (pzRes.ok) {
    const pz = (await pzRes.json()) as any;
    console.log(`bunny: pullzone ${pz.Id} (${pz.Name}) origin=${pz.OriginUrl} hostnames=${(pz.Hostnames ?? []).map((h: any) => h.Value).join(", ")}`);
    const host = new URL(DOMAIN).hostname;
    const attached = (pz.Hostnames ?? []).find((h: any) => h.Value === host);
    if (!attached) {
      console.warn("WARNING: hostname is not attached to the pull zone");
    } else if (!attached.ForceSSL) {
      const ssl = await fetch(`https://api.bunny.net/pullzone/${env.BUNNY_PULL_ZONE_ID}/setForceSSL`, {
        method: "POST",
        headers: { AccessKey: env.BUNNY_API_KEY, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ Hostname: host, ForceSSL: true }),
      });
      console.log(`bunny: force HTTPS ${ssl.ok ? "enabled" : `failed (${ssl.status})`}`);
    }
    if (pz.IgnoreQueryStrings !== false) {
      const fix = await fetch(`https://api.bunny.net/pullzone/${env.BUNNY_PULL_ZONE_ID}`, {
        method: "POST",
        headers: { AccessKey: env.BUNNY_API_KEY, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ IgnoreQueryStrings: false, EnableQueryStringOrdering: false }),
      });
      console.log(`bunny: query-string cache key ${fix.ok ? "enabled (RSS per ZIP)" : `update failed (${fix.status})`}`);
    }
    const purge = await fetch(`https://api.bunny.net/pullzone/${env.BUNNY_PULL_ZONE_ID}/purgeCache`, {
      method: "POST",
      headers: { AccessKey: env.BUNNY_API_KEY, "content-type": "application/json" },
      body: "{}",
    });
    console.log(`bunny: cache purge ${purge.ok ? "requested" : `failed (${purge.status})`}`);
  } else {
    console.warn(`bunny: could not read pull zone (${pzRes.status})`);
  }
}
const finalHealth = await publicHealth();
const finalHome = await fetch(`${DOMAIN}/`, { headers: { "cache-control": "no-cache" } });
console.log(`final: health=${finalHealth?.status} home=${finalHome.status} cdn-pullzone=${finalHome.headers.get("cdn-pullzone")} server=${finalHome.headers.get("server")}`);
