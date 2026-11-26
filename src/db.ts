import Database, { type Database as DatabaseType } from "better-sqlite3";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

// Determine database path: DATABASE_PATH env var > ~/.markscrape/markscrape.db (for global MCP installs) > ./data/markscrape.db
function resolveDbPath(): string {
  if (process.env.DATABASE_PATH) {
    return path.resolve(process.env.DATABASE_PATH);
  }
  // For MCP stdio installs (no writable cwd), use home directory
  const dataDir = path.resolve(process.cwd(), "data");
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    // Test write access
    fs.accessSync(process.cwd(), fs.constants.W_OK);
    return path.join(dataDir, "markscrape.db");
  } catch {
    // Fall back to user home directory
    const homeDir = path.join(os.homedir(), ".markscrape");
    fs.mkdirSync(homeDir, { recursive: true });
    return path.join(homeDir, "markscrape.db");
  }
}

const dbPath = resolveDbPath();

export const db: DatabaseType = new Database(dbPath);

// Enable Write-Ahead Logging (WAL) for high performance and concurrency
db.pragma("journal_mode = WAL");
db.pragma("synchronous = NORMAL");
db.pragma("busy_timeout = 5000"); // Wait up to 5s when db is locked

// Initialize Schema
db.exec(`
  CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    key_prefix TEXT NOT NULL,
    hashed_key TEXT UNIQUE NOT NULL,
    tier TEXT NOT NULL DEFAULT 'free',
    request_limit INTEGER NOT NULL,
    requests_used INTEGER NOT NULL DEFAULT 0,
    billing_cycle_start TEXT NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1,
    customer_id TEXT,
    customer_email TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_api_keys_hashed ON api_keys(hashed_key);
  CREATE INDEX IF NOT EXISTS idx_api_keys_cust ON api_keys(customer_id, customer_email);

  CREATE TABLE IF NOT EXISTS scrape_cache (
    cache_key TEXT PRIMARY KEY,
    result_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS crawl_jobs (
    id TEXT PRIMARY KEY,
    root_url TEXT NOT NULL,
    api_key_id TEXT,
    status TEXT NOT NULL,
    total INTEGER NOT NULL DEFAULT 0,
    completed INTEGER NOT NULL DEFAULT 0,
    results_json TEXT NOT NULL DEFAULT '[]',
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS page_snapshots (
    url_hash TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    markdown TEXT NOT NULL,
    captured_at TEXT NOT NULL
  );
`);

try {
  db.exec(`ALTER TABLE crawl_jobs ADD COLUMN api_key_id TEXT`);
} catch {
  // Column already exists
}

// On startup, reconcile any crawl jobs that were left as 'running' (crashed process)
try {
  db.prepare(
    `UPDATE crawl_jobs SET status = 'failed', error = 'Server restarted while crawl was running', updated_at = ? WHERE status = 'running'`
  ).run(new Date().toISOString());
} catch {
  // Ignore reconciliation errors (e.g. table not yet created)
}

export interface DbApiKeyRecord {
  id: string;
  name: string;
  key_prefix: string;
  hashed_key: string;
  tier: string;
  request_limit: number;
  requests_used: number;
  billing_cycle_start: string;
  is_active: number; // 1 or 0 in SQLite
  customer_id: string | null;
  customer_email: string | null;
  created_at: string;
}

// Prepared Statements
const stmtInsertKey = db.prepare(`
  INSERT INTO api_keys (
    id, name, key_prefix, hashed_key, tier, request_limit,
    requests_used, billing_cycle_start, is_active, customer_id, customer_email, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const stmtGetByHash = db.prepare(`
  SELECT * FROM api_keys WHERE hashed_key = ? LIMIT 1
`);

const stmtGetById = db.prepare(`
  SELECT * FROM api_keys WHERE id = ? LIMIT 1
`);

const stmtGetByCustomer = db.prepare(`
  SELECT * FROM api_keys 
  WHERE (customer_id = ? AND customer_id IS NOT NULL)
     OR (customer_email = ? AND customer_email IS NOT NULL)
  ORDER BY created_at DESC LIMIT 1
`);

const stmtListKeys = db.prepare(`
  SELECT id, name, key_prefix, tier, request_limit, requests_used, billing_cycle_start, is_active, created_at
  FROM api_keys
  ORDER BY created_at DESC
`);

const stmtIncrementUsage = db.prepare(`
  UPDATE api_keys 
  SET requests_used = requests_used + ? 
  WHERE id = ?
`);

const stmtResetUsage = db.prepare(`
  UPDATE api_keys 
  SET requests_used = 0, billing_cycle_start = ? 
  WHERE id = ?
`);

const stmtUpdateTier = db.prepare(`
  UPDATE api_keys 
  SET tier = ?, request_limit = ? 
  WHERE id = ?
`);

const stmtRevokeKey = db.prepare(`
  UPDATE api_keys 
  SET is_active = 0 
  WHERE id = ?
`);

// Repository API
export const ApiKeyRepository = {
  create(record: Omit<DbApiKeyRecord, "is_active"> & { is_active: boolean }): void {
    stmtInsertKey.run(
      record.id,
      record.name,
      record.key_prefix,
      record.hashed_key,
      record.tier,
      record.request_limit,
      record.requests_used,
      record.billing_cycle_start,
      record.is_active ? 1 : 0,
      record.customer_id,
      record.customer_email,
      record.created_at
    );
  },

  findByHash(hashedKey: string): DbApiKeyRecord | null {
    const row = stmtGetByHash.get(hashedKey) as DbApiKeyRecord | undefined;
    return row || null;
  },

  findById(id: string): DbApiKeyRecord | null {
    const row = stmtGetById.get(id) as DbApiKeyRecord | undefined;
    return row || null;
  },

  findByCustomer(customerIdOrEmail: string): DbApiKeyRecord | null {
    const row = stmtGetByCustomer.get(customerIdOrEmail, customerIdOrEmail) as DbApiKeyRecord | undefined;
    return row || null;
  },

  listSanitized(): Array<Omit<DbApiKeyRecord, "hashed_key">> {
    return stmtListKeys.all() as any;
  },

  incrementUsage(id: string, amount = 1): void {
    stmtIncrementUsage.run(amount, id);
  },

  resetUsage(id: string, newCycleStart: string): void {
    stmtResetUsage.run(newCycleStart, id);
  },

  updateTier(id: string, tier: string, newLimit: number): void {
    stmtUpdateTier.run(tier, newLimit, id);
  },

  revoke(id: string): void {
    stmtRevokeKey.run(id);
  },
};

const stmtGetCache = db.prepare(`SELECT result_json, created_at FROM scrape_cache WHERE cache_key = ? LIMIT 1`);
const stmtSetCache = db.prepare(`
  INSERT INTO scrape_cache (cache_key, result_json, created_at) VALUES (?, ?, ?)
  ON CONFLICT(cache_key) DO UPDATE SET result_json = excluded.result_json, created_at = excluded.created_at
`);

export const ScrapeCacheRepository = {
  get<T>(cacheKey: string, maxAgeSeconds: number): T | null {
    if (maxAgeSeconds <= 0) return null;
    const row = stmtGetCache.get(cacheKey) as { result_json: string; created_at: number } | undefined;
    if (!row) return null;
    if (Date.now() - row.created_at > maxAgeSeconds * 1000) return null;
    try {
      return JSON.parse(row.result_json) as T;
    } catch {
      return null;
    }
  },

  set(cacheKey: string, result: unknown): void {
    stmtSetCache.run(cacheKey, JSON.stringify(result), Date.now());
  },
};

export interface DbCrawlJob {
  id: string;
  root_url: string;
  api_key_id?: string | null;
  status: "running" | "completed" | "failed";
  total: number;
  completed: number;
  results_json: string;
  error: string | null;
  created_at: string;
  updated_at: string;
}

const stmtInsertCrawl = db.prepare(`
  INSERT INTO crawl_jobs (id, root_url, api_key_id, status, total, completed, results_json, error, created_at, updated_at)
  VALUES (?, ?, ?, 'running', 0, 0, '[]', NULL, ?, ?)
`);
const stmtUpdateCrawl = db.prepare(`
  UPDATE crawl_jobs SET status = ?, total = ?, completed = ?, results_json = ?, error = ?, updated_at = ?
  WHERE id = ?
`);
const stmtGetCrawl = db.prepare(`SELECT * FROM crawl_jobs WHERE id = ? LIMIT 1`);

export const CrawlJobRepository = {
  create(id: string, rootUrl: string, apiKeyId?: string): void {
    const now = new Date().toISOString();
    stmtInsertCrawl.run(id, rootUrl, apiKeyId || null, now, now);
  },

  update(
    id: string,
    status: "running" | "completed" | "failed",
    total: number,
    completed: number,
    results: unknown[],
    error: string | null = null
  ): void {
    stmtUpdateCrawl.run(status, total, completed, JSON.stringify(results), error, new Date().toISOString(), id);
  },

  findById(id: string): DbCrawlJob | null {
    const row = stmtGetCrawl.get(id) as DbCrawlJob | undefined;
    return row || null;
  },
};

export interface DbPageSnapshot {
  url_hash: string;
  url: string;
  content_hash: string;
  markdown: string;
  captured_at: string;
}

const stmtGetSnapshot = db.prepare(`SELECT * FROM page_snapshots WHERE url_hash = ? LIMIT 1`);
const stmtUpsertSnapshot = db.prepare(`
  INSERT INTO page_snapshots (url_hash, url, content_hash, markdown, captured_at) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(url_hash) DO UPDATE SET content_hash = excluded.content_hash, markdown = excluded.markdown, captured_at = excluded.captured_at
`);

export const SnapshotRepository = {
  get(urlHash: string): DbPageSnapshot | null {
    const row = stmtGetSnapshot.get(urlHash) as DbPageSnapshot | undefined;
    return row || null;
  },

  save(urlHash: string, url: string, contentHash: string, markdown: string): void {
    stmtUpsertSnapshot.run(urlHash, url, contentHash, markdown, new Date().toISOString());
  },
};
