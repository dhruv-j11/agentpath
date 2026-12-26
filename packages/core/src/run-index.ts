import { chmod, lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

/** Derived, rebuildable listing cache. Canonical run files remain the source of truth. */
export const INDEX_DIRECTORY = ".index";
export const INDEX_VERSION = 1;
const INDEX_FILE = `runs-v${INDEX_VERSION}.sqlite`;

export type IndexRecord = "passed" | "failed" | "cancelled" | "unfinished" | "unreadable";
export interface IndexRow {
  runId: string;
  taskId?: string;
  startedAt?: string;
  record: IndexRecord;
  durationMs?: number;
  signature: string;
}
export interface IndexPageQuery {
  records?: IndexRecord[];
  taskId?: string;
  since?: string;
  until?: string;
  after?: { k: string; id: string };
  limit: number;
}

type Sqlite = typeof import("node:sqlite");
let sqlite: Promise<Sqlite | undefined> | undefined;

/** Loads the built-in binding lazily so an unsupported runtime falls back to a directory scan. */
function binding() {
  sqlite ??= import("node:sqlite").catch(() => undefined);
  return sqlite;
}

/** Errors other than lock contention mean the index file cannot be trusted and should be rebuilt. */
export function isIndexCorruption(error: unknown) {
  const code = (error as { errcode?: number })?.errcode;
  return typeof code === "number" && ![5, 6].includes(code & 0xff);
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY,
    task_id TEXT,
    started_at TEXT,
    sort_key TEXT NOT NULL,
    record TEXT NOT NULL CHECK (record IN ('passed', 'failed', 'cancelled', 'unfinished', 'unreadable')),
    duration_ms REAL,
    signature TEXT NOT NULL,
    indexed_at TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS runs_order ON runs (sort_key DESC, run_id DESC);
  CREATE INDEX IF NOT EXISTS runs_task ON runs (task_id, sort_key DESC, run_id DESC);
  CREATE INDEX IF NOT EXISTS runs_record ON runs (record, sort_key DESC, run_id DESC);
`;

export class RunIndex {
  #closed = false;
  private constructor(private readonly db: DatabaseSync) {}

  static path(root: string) {
    return join(root, INDEX_DIRECTORY, INDEX_FILE);
  }

  /**
   * Opens the index for one operation. Returns undefined when the runs root is absent or is not a real
   * directory, or when the runtime has no SQLite binding.
   */
  static async open(root: string): Promise<RunIndex | undefined> {
    const module = await binding();
    if (!module) return;
    try {
      if (!(await lstat(root)).isDirectory()) return;
    } catch {
      return;
    }
    const directory = join(root, INDEX_DIRECTORY);
    await mkdir(directory, { mode: 0o700, recursive: true });
    if (!(await lstat(directory)).isDirectory()) return;
    // Create the file owner-only first; SQLite gives its -wal and -shm files the same mode.
    await writeFile(RunIndex.path(root), "", { flag: "a", mode: 0o600 });
    await chmod(RunIndex.path(root), 0o600).catch(() => {});
    try {
      return RunIndex.connect(module, root);
    } catch (error) {
      if (!isIndexCorruption(error)) throw error;
      // A corrupt or incompatible file is discarded: every row can be derived again from the run directories.
      await RunIndex.destroy(root);
      await writeFile(RunIndex.path(root), "", { flag: "a", mode: 0o600 });
      return RunIndex.connect(module, root);
    }
  }

  private static connect(module: Sqlite, root: string) {
    const db = new module.DatabaseSync(RunIndex.path(root));
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
      const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      if (version !== 0 && version !== INDEX_VERSION) {
        throw Object.assign(new Error("Unsupported run index version."), { errcode: 26 });
      }
      db.exec(SCHEMA);
      db.exec(`PRAGMA user_version = ${INDEX_VERSION}`);
      return new RunIndex(db);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  /** Removes the index and its SQLite journal files. */
  static async destroy(root: string) {
    const path = RunIndex.path(root);
    await Promise.all(["", "-wal", "-shm", "-journal"].map((suffix) => rm(path + suffix, { force: true })));
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.db.close();
  }

  signatures(): Map<string, { record: IndexRecord; signature: string }> {
    const rows = this.db.prepare("SELECT run_id, record, signature FROM runs").all() as
      { run_id: string; record: IndexRecord; signature: string }[];
    return new Map(rows.map((row) => [row.run_id, { record: row.record, signature: row.signature }]));
  }

  /** Applies changes in one transaction, so an interrupted update leaves the previous state intact. */
  apply(upserts: IndexRow[], deletes: string[] = [], replace = false) {
    const insert = this.db.prepare(`
      INSERT INTO runs (run_id, task_id, started_at, sort_key, record, duration_ms, signature, indexed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (run_id) DO UPDATE SET task_id = excluded.task_id, started_at = excluded.started_at,
        sort_key = excluded.sort_key, record = excluded.record, duration_ms = excluded.duration_ms,
        signature = excluded.signature, indexed_at = excluded.indexed_at`);
    const remove = this.db.prepare("DELETE FROM runs WHERE run_id = ?");
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (replace) this.db.exec("DELETE FROM runs");
      for (const id of deletes) remove.run(id);
      for (const row of upserts) {
        insert.run(row.runId, row.taskId ?? null, row.startedAt ?? null, row.startedAt ?? "", row.record,
          row.durationMs ?? null, row.signature, now);
      }
      this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('updatedAt', ?)").run(now);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  count() {
    return (this.db.prepare("SELECT COUNT(*) AS count FROM runs").get() as { count: number }).count;
  }

  /** Keyset page ordered by start time (missing times last), then run ID, both descending. */
  page(query: IndexPageQuery): IndexRow[] {
    const where: string[] = [];
    const values: (string | number)[] = [];
    if (query.records?.length) {
      where.push(`record IN (${query.records.map(() => "?").join(", ")})`);
      values.push(...query.records);
    }
    if (query.taskId) { where.push("task_id = ?"); values.push(query.taskId); }
    if (query.since) { where.push("sort_key >= ?"); values.push(query.since); }
    if (query.until) { where.push("sort_key <> '' AND sort_key < ?"); values.push(query.until); }
    if (query.after) {
      // A row value lets SQLite seek in runs_order; the equivalent OR form scanned the index from the top on every
      // page, so a page 250 deep in 50,000 runs took 39 ms in SQL instead of under 1 ms.
      where.push("(sort_key, run_id) < (?, ?)");
      values.push(query.after.k, query.after.id);
    }
    values.push(query.limit);
    const rows = this.db.prepare(`SELECT run_id, task_id, started_at, record, duration_ms, signature FROM runs
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY sort_key DESC, run_id DESC LIMIT ?`).all(...values) as {
      run_id: string; task_id: string | null; started_at: string | null; record: IndexRecord; duration_ms: number | null; signature: string;
    }[];
    return rows.map((row) => ({
      runId: row.run_id, record: row.record, signature: row.signature,
      ...(row.task_id === null ? {} : { taskId: row.task_id }),
      ...(row.started_at === null ? {} : { startedAt: row.started_at }),
      ...(row.duration_ms === null ? {} : { durationMs: row.duration_ms }),
    }));
  }
}
