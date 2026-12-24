import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type RunStatus = "running" | "passed" | "failed" | "stopped";

export type DashboardRunOptions = {
  profile?: string;
  local?: boolean;
  direct?: boolean;
  keepOpen?: boolean;
  origin?: string;
  uiOrigin?: string;
  apiPrefix?: string;
};

export type DashboardRunRecord = {
  id: string;
  plugin: string;
  cases: string[];
  options: DashboardRunOptions;
  status: RunStatus;
  exitCode: number | null;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  log: string;
};

export type DashboardRunSummary = Omit<DashboardRunRecord, "log"> & {
  logLength: number;
};

export type RunStats = {
  total: number;
  passed: number;
  failed: number;
  stopped: number;
  running: number;
  passRate: number | null;
};

type RawRunRow = {
  id: string;
  plugin: string;
  cases_json: string;
  options_json: string;
  status: string;
  exit_code: number | null;
  started_at: number;
  finished_at: number | null;
  duration_ms: number | null;
  log: string;
};

type RawSummaryRow = Omit<RawRunRow, "log"> & {
  log_length: number;
};

const MAX_STORED_LOG_CHARS = 200_000;

function parseJsonArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw: string): DashboardRunOptions {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as DashboardRunOptions) : {};
  } catch {
    return {};
  }
}

function normalizeStatus(status: string): RunStatus {
  if (
    status === "running" ||
    status === "passed" ||
    status === "failed" ||
    status === "stopped"
  ) {
    return status;
  }
  return "failed";
}

function truncateLog(log: string): string {
  if (log.length <= MAX_STORED_LOG_CHARS) return log;
  const tail = log.slice(log.length - MAX_STORED_LOG_CHARS);
  return `[...truncated earlier output...]\n${tail}`;
}

export class RunHistoryStore {
  readonly db: DatabaseSync;

  constructor(file = ".state/runs.db") {
    if (file !== ":memory:" && !file.startsWith("file:")) {
      const dir = dirname(file);
      if (dir !== ".") mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS dashboard_runs(
        id TEXT PRIMARY KEY,
        plugin TEXT NOT NULL,
        cases_json TEXT NOT NULL,
        options_json TEXT NOT NULL,
        status TEXT NOT NULL,
        exit_code INTEGER,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        duration_ms INTEGER,
        log TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_dashboard_runs_started_at ON dashboard_runs(started_at DESC);
    `);
  }

  close(): void {
    this.db.close();
  }

  markOrphanedRunningAsStopped(): number {
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE dashboard_runs
         SET status = 'stopped', finished_at = ?, duration_ms = (? - started_at)
         WHERE status = 'running'`,
      )
      .run(now, now);
    return Number(res.changes);
  }

  createRun(input: {
    id: string;
    plugin: string;
    cases: readonly string[];
    options: DashboardRunOptions;
    startedAt?: number;
  }): DashboardRunRecord {
    const startedAt = input.startedAt ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO dashboard_runs
         (id, plugin, cases_json, options_json, status, exit_code, started_at, finished_at, duration_ms, log)
         VALUES (?, ?, ?, ?, 'running', NULL, ?, NULL, NULL, '')`,
      )
      .run(
        input.id,
        input.plugin,
        JSON.stringify([...input.cases]),
        JSON.stringify(input.options),
        startedAt,
      );
    return {
      id: input.id,
      plugin: input.plugin,
      cases: [...input.cases],
      options: { ...input.options },
      status: "running",
      exitCode: null,
      startedAt,
      finishedAt: null,
      durationMs: null,
      log: "",
    };
  }

  finishRun(input: {
    id: string;
    status: Exclude<RunStatus, "running">;
    exitCode: number | null;
    log: string;
    finishedAt?: number;
  }): void {
    const finishedAt = input.finishedAt ?? Date.now();
    const row = this.db
      .prepare("SELECT started_at FROM dashboard_runs WHERE id = ?")
      .get(input.id) as { started_at: number } | undefined;
    const durationMs = row ? Math.max(0, finishedAt - row.started_at) : null;
    this.db
      .prepare(
        `UPDATE dashboard_runs
         SET status = ?, exit_code = ?, finished_at = ?, duration_ms = ?, log = ?
         WHERE id = ?`,
      )
      .run(
        input.status,
        input.exitCode,
        finishedAt,
        durationMs,
        truncateLog(input.log),
        input.id,
      );
  }

  listRuns(limit = 30): DashboardRunSummary[] {
    const safeLimit = Math.min(200, Math.max(1, limit));
    const rows = this.db
      .prepare(
        `SELECT id, plugin, cases_json, options_json, status, exit_code,
                started_at, finished_at, duration_ms, length(log) AS log_length
         FROM dashboard_runs
         ORDER BY started_at DESC
         LIMIT ?`,
      )
      .all(safeLimit) as RawSummaryRow[];

    return rows.map((row) => ({
      id: row.id,
      plugin: row.plugin,
      cases: parseJsonArray(row.cases_json),
      options: parseJsonObject(row.options_json),
      status: normalizeStatus(row.status),
      exitCode: row.exit_code,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      durationMs: row.duration_ms,
      logLength: Number(row.log_length ?? 0),
    }));
  }

  getRun(id: string): DashboardRunRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, plugin, cases_json, options_json, status, exit_code,
                started_at, finished_at, duration_ms, log
         FROM dashboard_runs
         WHERE id = ?`,
      )
      .get(id) as RawRunRow | undefined;
    if (!row) return null;
    return {
      id: row.id,
      plugin: row.plugin,
      cases: parseJsonArray(row.cases_json),
      options: parseJsonObject(row.options_json),
      status: normalizeStatus(row.status),
      exitCode: row.exit_code,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      durationMs: row.duration_ms,
      log: row.log,
    };
  }

  getStats(): RunStats {
    const rows = this.db
      .prepare("SELECT status, COUNT(*) AS cnt FROM dashboard_runs GROUP BY status")
      .all() as Array<{ status: string; cnt: number }>;

    let passed = 0;
    let failed = 0;
    let stopped = 0;
    let running = 0;
    for (const row of rows) {
      const count = Number(row.cnt);
      if (row.status === "passed") passed = count;
      else if (row.status === "failed") failed = count;
      else if (row.status === "stopped") stopped = count;
      else if (row.status === "running") running = count;
    }
    const total = passed + failed + stopped + running;
    const completed = passed + failed;
    const passRate =
      completed > 0 ? Math.round((passed / completed) * 1000) / 10 : null;
    return { total, passed, failed, stopped, running, passRate };
  }
}
