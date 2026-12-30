import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type Db = Database;

export function openDatabase(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  if (path !== ":memory:") {
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA synchronous = NORMAL;");
    } catch {
      // WAL is an optimisation; an exotic filesystem may refuse it.
    }
  }
  migrate(db);
  return db;
}

export function migrate(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS markets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      address TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL,
      state TEXT NOT NULL,
      zip TEXT NOT NULL,
      lat REAL NOT NULL,
      lon REAL NOT NULL,
      schedule TEXT NOT NULL DEFAULT '',
      website TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      indoor INTEGER NOT NULL DEFAULT 0,
      opening_hours TEXT NOT NULL DEFAULT '',
      schedule_rules TEXT NOT NULL DEFAULT '',
      admission TEXT NOT NULL DEFAULT '',
      vendor_fee TEXT NOT NULL DEFAULT '',
      social_links TEXT NOT NULL DEFAULT '[]',
      intel_sources TEXT NOT NULL DEFAULT '[]',
      source TEXT NOT NULL DEFAULT 'openstreetmap',
      source_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_markets_lat_lon ON markets(lat, lon);
    CREATE INDEX IF NOT EXISTS idx_markets_state ON markets(state);

    CREATE TABLE IF NOT EXISTS sync_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL DEFAULT 'schedule',
      started_at TEXT NOT NULL,
      finished_at TEXT,
      ok INTEGER NOT NULL DEFAULT 0,
      fetched INTEGER NOT NULL DEFAULT 0,
      inserted INTEGER NOT NULL DEFAULT 0,
      updated INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      pro_until TEXT,
      notification_mode TEXT NOT NULL DEFAULT 'individual',
      advance_hours INTEGER NOT NULL DEFAULT 24,
      digest_frequency TEXT NOT NULL DEFAULT 'daily',
      digest_limit INTEGER NOT NULL DEFAULT 1,
      last_digest_at TEXT,
      notifications_enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS market_notification_log (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      market_id TEXT NOT NULL,
      occurrence_start TEXT NOT NULL,
      sent_at TEXT NOT NULL,
      PRIMARY KEY (user_id, market_id, occurrence_start)
    );
    CREATE INDEX IF NOT EXISTS idx_market_notify_sent ON market_notification_log(sent_at);

    CREATE TABLE IF NOT EXISTS credentials (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      public_key TEXT NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      transports TEXT NOT NULL DEFAULT '[]',
      device_type TEXT NOT NULL DEFAULT 'singleDevice',
      backed_up INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      last_used_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_credentials_user ON credentials(user_id);

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      user_agent TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

    CREATE TABLE IF NOT EXISTS webauthn_challenges (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      challenge TEXT NOT NULL,
      user_id TEXT,
      email TEXT,
      name TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS saved_searches (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      label TEXT NOT NULL DEFAULT '',
      zip TEXT NOT NULL,
      miles INTEGER NOT NULL,
      email_alerts INTEGER NOT NULL DEFAULT 0,
      feed_token TEXT NOT NULL UNIQUE,
      last_notified_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_searches_user ON saved_searches(user_id);

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_agent TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      last_success_at TEXT,
      last_failure_at TEXT,
      failure_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);

    CREATE TABLE IF NOT EXISTS mcp_tokens (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      token_hint TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_used_at TEXT
    );

    CREATE TABLE IF NOT EXISTS email_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      to_email TEXT NOT NULL,
      subject TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      url TEXT NOT NULL DEFAULT '/',
      source TEXT NOT NULL,
      target_zip TEXT,
      target_miles INTEGER,
      push_sent INTEGER NOT NULL DEFAULT 0,
      push_failed INTEGER NOT NULL DEFAULT 0,
      email_sent INTEGER NOT NULL DEFAULT 0,
      email_failed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notification_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT,
      user_id TEXT,
      channel TEXT NOT NULL,
      status TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_deliveries_event ON notification_deliveries(event_id);

    CREATE TABLE IF NOT EXISTS payments (
      order_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      plan TEXT NOT NULL DEFAULT 'pro_yearly',
      amount TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      invoice_id TEXT,
      status TEXT NOT NULL DEFAULT 'New',
      checkout_link TEXT NOT NULL DEFAULT '',
      credited_at TEXT,
      revoked_at TEXT,
      pro_days INTEGER NOT NULL DEFAULT 365,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_payments_user ON payments(user_id);
    CREATE INDEX IF NOT EXISTS idx_payments_invoice ON payments(invoice_id);
  `);
  // Additive migrations for databases created by earlier versions.
  const addColumns = (table: string, columns: Array<[string, string]>) => {
    const have = new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((column) => column.name));
    for (const [name, ddl] of columns) {
      if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
    }
  };
  addColumns("payments", [["revoked_at", "TEXT"]]);
  addColumns("markets", [
    ["opening_hours", "TEXT NOT NULL DEFAULT ''"],
    ["schedule_rules", "TEXT NOT NULL DEFAULT ''"],
    ["admission", "TEXT NOT NULL DEFAULT ''"],
    ["vendor_fee", "TEXT NOT NULL DEFAULT ''"],
    ["social_links", "TEXT NOT NULL DEFAULT '[]'"],
    ["intel_sources", "TEXT NOT NULL DEFAULT '[]'"],
  ]);
  addColumns("users", [
    ["notification_mode", "TEXT NOT NULL DEFAULT 'individual'"],
    ["advance_hours", "INTEGER NOT NULL DEFAULT 24"],
    ["digest_frequency", "TEXT NOT NULL DEFAULT 'daily'"],
    ["digest_limit", "INTEGER NOT NULL DEFAULT 1"],
    ["last_digest_at", "TEXT"],
    ["notifications_enabled", "INTEGER NOT NULL DEFAULT 1"],
  ]);
}

export function getSetting(db: Db, key: string): string | null {
  const row = db.query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?").get(key);
  return row?.value ?? null;
}

export function setSetting(db: Db, key: string, value: string): void {
  db.query(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, new Date().toISOString());
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function tx<T>(db: Db, fn: () => T): T {
  return db.transaction(fn)();
}
