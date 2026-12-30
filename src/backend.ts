import type { AppConfig } from "./config";
import type { Db } from "./db";
import { nowIso, setSetting, tx } from "./db";
import type { Metrics } from "./metrics";
import type { NotificationService } from "./notifications";
import { fetchOsmMarkets, type SeedMarket } from "./osm";
import { applyIntelOverlays, loadIntelOverlays, type IntelOverlay } from "./intel";
import { countMarkets } from "./markets";
import { HttpError } from "./util";

export type SyncSummary = {
  ok: boolean;
  source: string;
  fetched: number;
  inserted: number;
  updated: number;
  duration_ms: number;
  error: string;
  notified: { push_sent: number; email_sent: number } | null;
};

const MARKET_FIELDS = [
  "name",
  "address",
  "city",
  "state",
  "zip",
  "lat",
  "lon",
  "schedule",
  "website",
  "phone",
  "description",
  "indoor",
  "opening_hours",
  "schedule_rules",
  "admission",
  "vendor_fee",
  "social_links",
  "intel_sources",
] as const;

function placeholders(count: number, prefix = "?"): string {
  return Array.from({ length: count }, () => prefix).join(", ");
}

const UPDATE_SQL = `UPDATE markets SET ${MARKET_FIELDS.map((field) => `${field} = ?`).join(", ")}, updated_at = ? WHERE id = ?`;
const INSERT_SQL = `INSERT INTO markets (id, ${MARKET_FIELDS.join(", ")}, source, source_id, created_at, updated_at) VALUES (?, ${placeholders(MARKET_FIELDS.length)}, ?, ?, ?, ?)`;

/** The nationwide backend: syncs OpenStreetMap flea-market listings into SQLite and emits events. */
export class MarketBackend {
  running = false;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private interval: ReturnType<typeof setInterval> | null = null;
  private overlays: IntelOverlay[];

  constructor(
    private db: Db,
    private config: AppConfig,
    private metrics: Metrics,
    private notifications: NotificationService,
  ) {
    this.overlays = loadIntelOverlays(config.intelPath);
  }

  async sync(source = "manual"): Promise<SyncSummary> {
    if (this.running) throw new HttpError(409, "sync_in_progress", "A market sync is already running.");
    this.running = true;
    const started = Date.now();
    const startedAt = nowIso();
    const run = this.db
      .query("INSERT INTO sync_runs (source, started_at) VALUES (?, ?)")
      .run(source, startedAt);
    const runId = Number(run.lastInsertRowid);
    let fetched = 0;
    let inserted = 0;
    let updated = 0;
    let error = "";
    let notified: SyncSummary["notified"] = null;

    try {
      const fetchedMarkets = await fetchOsmMarkets(this.config.osm.overpassUrl);
      const markets = applyIntelOverlays(fetchedMarkets, this.overlays);
      fetched = markets.length;
      const newMarkets: SeedMarket[] = [];
      const now = nowIso();
      const existingStmt = this.db.query<Record<string, unknown>, [string]>("SELECT * FROM markets WHERE id = ?");
      const insertStmt = this.db.query(INSERT_SQL);
      const updateStmt = this.db.query(UPDATE_SQL);

      tx(this.db, () => {
        for (const market of markets) {
          const existing = existingStmt.get(market.id);
          const values = [
            market.name,
            market.address,
            market.city,
            market.state,
            market.zip,
            market.lat,
            market.lon,
            market.schedule,
            market.website,
            market.phone,
            market.description,
            market.indoor ? 1 : 0,
            market.opening_hours ?? "",
            market.schedule_rules ?? "",
            market.admission ?? "",
            market.vendor_fee ?? "",
            JSON.stringify(market.social_links ?? []),
            JSON.stringify(market.intel_sources ?? []),
          ];
          if (!existing) {
            insertStmt.run(market.id, ...values, market.source, market.source_id, now, now);
            inserted += 1;
            newMarkets.push(market);
          } else {
            const changed = MARKET_FIELDS.some((field, index) => existing[field] !== values[index]);
            if (changed) {
              updateStmt.run(...values, now, market.id);
              updated += 1;
            }
          }
        }
      });

      if (newMarkets.length > 0) {
        try {
          const result = await this.notifications.notifyNewMarkets(newMarkets);
          notified = { push_sent: result.push_sent, email_sent: result.email_sent };
        } catch (notifyError) {
          console.error("[sync] notification dispatch failed:", notifyError);
        }
      }
    } catch (syncError) {
      error = syncError instanceof Error ? syncError.message.slice(0, 400) : String(syncError).slice(0, 400);
      console.error("[sync] failed:", error);
    } finally {
      const duration = Date.now() - started;
      const finishedAt = nowIso();
      const ok = error === "";
      this.db
        .query("UPDATE sync_runs SET finished_at = ?, ok = ?, fetched = ?, inserted = ?, updated = ?, error = ? WHERE id = ?")
        .run(finishedAt, ok ? 1 : 0, fetched, inserted, updated, error, runId);
      setSetting(this.db, "last_sync_at", finishedAt);
      setSetting(this.db, "last_sync_ok", ok ? "1" : "0");
      setSetting(this.db, "last_sync_error", error);
      setSetting(this.db, "last_sync_source", source);
      this.metrics.increment("fleamarketfinder_sync_runs_total", "Market backend sync runs.", { source, result: ok ? "ok" : "error" });
      this.running = false;
    }
    return {
      ok: error === "",
      source,
      fetched,
      inserted,
      updated,
      duration_ms: Date.now() - started,
      error,
      notified,
    };
  }

  startScheduler(): void {
    if (!this.config.osm.enabled) return;
    if (this.config.osm.onStart) {
      const timer = setTimeout(() => {
        void this.sync("startup").catch((error) => console.error("[sync] startup failed:", error));
      }, 6000);
      timer.unref?.();
      this.timers.push(timer);
    }
    this.interval = setInterval(
      () => {
        void this.sync("schedule").catch((error) => console.error("[sync] schedule failed:", error));
      },
      this.config.osm.intervalHours * 3600 * 1000,
    );
    this.interval.unref?.();
  }

  stopScheduler(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
  }

  latestRun() {
    return (
      this.db
        .query<
          { id: number; source: string; started_at: string; finished_at: string | null; ok: number; fetched: number; inserted: number; updated: number; error: string },
          []
        >("SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1")
        .get() ?? null
    );
  }

  totalMarkets(): number {
    return countMarkets(this.db);
  }
}
