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
Object.assign(env, Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined)));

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
const SKIP_PREFIXES = ["COOLIFY_", "BUNNY_", "GIT_"];
const overrides: Record<string, string> = {
  NODE_ENV: "production",
  PORT: "3000",
  DB_PATH: "/app/storage/flea-market-finder.db",
  SEED_PATH: "/app/data/seed-markets.json",
};
const desired: Record<string, string> = { ...overrides };
for (const [key, value] of Object.entries(env)) {
  if (SKIP_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
  if (key in overrides) continue;
  if (["DB_PATH", "SEED_PATH", "PORT", "NODE_ENV"].includes(key)) continue;
  if (!value) continue;
  desired[key] = value;
}
const existingEnvs = await coolify<any[]>(`/applications/${appUuid}/envs`);
const have = new Map((Array.isArray(existingEnvs) ? existingEnvs : []).map((e) => [e.key, e]));
let envChanged = 0;
for (const [key, value] of Object.entries(desired)) {
  if (have.has(key)) {
    await coolify(`/applications/${appUuid}/envs`, "PATCH", { key, value });
  } else {
    await coolify(`/applications/${appUuid}/envs`, "POST", { key, value });
  }
  envChanged += 1;
}
console.log(`environment: ${envChanged} variables synced (${Object.keys(desired).length} desired)`);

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
const deployResponse = await coolify<any>(`/deploy?uuid=${encodeURIComponent(appUuid)}&force=true`);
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

let healthy = false;
let lastStatus = "";
for (let attempt = 0; attempt < 60; attempt += 1) {
  await Bun.sleep(5000);
  let appStatus = "";
  try {
    const app = await coolify<any>(`/applications/${appUuid}`);
    appStatus = app.status || "";
    if (appStatus !== lastStatus) {
      console.log(`[${(attempt + 1) * 5}s] coolify status: ${appStatus}`);
      lastStatus = appStatus;
    }
  } catch (error) {
    console.log(`[${(attempt + 1) * 5}s] status check failed: ${(error as Error).message.slice(0, 160)}`);
  }
  const health = await publicHealth();
  if (health && health.status === 200 && health.body?.ok === true) {
    console.log("LIVE:", JSON.stringify(health.body));
    console.log(`edge: server=${health.headers.get("server") || "?"} pullzone=${health.headers.get("cdn-pullzone") || "?"} cache=${health.headers.get("cdn-cache") || "?"}`);
    healthy = true;
    break;
  }
  if (attempt % 6 === 5) {
    console.log(`[${(attempt + 1) * 5}s] public health: ${health ? `${health.status} ${JSON.stringify(health.body).slice(0, 120)}` : "unreachable"}`);
  }
}
if (!healthy) {
  console.log("application status object:", JSON.stringify(await coolify(`/applications/${appUuid}`)).slice(0, 800));
  throw new Error("Deployment did not become healthy within 5 minutes; check Coolify deployment logs.");
}

// 7. Verify Bunny pull zone
if (env.BUNNY_API_KEY && env.BUNNY_PULL_ZONE_ID) {
  const pzRes = await fetch(`https://api.bunny.net/pullzone/${env.BUNNY_PULL_ZONE_ID}`, { headers: { AccessKey: env.BUNNY_API_KEY, accept: "application/json" } });
  if (pzRes.ok) {
    const pz = (await pzRes.json()) as any;
    console.log(`bunny: pullzone ${pz.Id} (${pz.Name}) origin=${pz.OriginUrl} hostnames=${(pz.Hostnames ?? []).map((h: any) => h.Value).join(", ")}`);
    if (!(pz.Hostnames ?? []).some((h: any) => h.Value === new URL(DOMAIN).hostname)) {
      console.warn("WARNING: hostname is not attached to the pull zone");
    }
  } else {
    console.warn(`bunny: could not read pull zone (${pzRes.status})`);
  }
}
const finalHealth = await publicHealth();
const finalHome = await fetch(`${DOMAIN}/`, { headers: { "cache-control": "no-cache" } });
console.log(`final: health=${finalHealth?.status} home=${finalHome.status} cdn-pullzone=${finalHome.headers.get("cdn-pullzone")} server=${finalHome.headers.get("server")}`);
