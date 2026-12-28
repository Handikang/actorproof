import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Actors, Lease, Pool, Roles, Scope } from "../contracts.ts";

export type Account = {
  ref: string;
  subject: string;
  capabilities: string[];
  group?: string;
};
export type LockRow = {
  subject: string;
  lease: string;
  run: string;
  status: string;
  heartbeat: number;
  target?: string;
};
export type JournalRow = {
  marker: string;
  run: string;
  kind: string;
  owner: string;
  resource: string | null;
  handlerVersion?: string | null;
  deploymentId?: string | null;
  dependsOn?: readonly string[];
  meta?: Readonly<Record<string, unknown>> | null;
  createdAt?: number | null;
  legacy?: boolean;
};

function targetFromRun(run: string): string {
  try {
    const parsed = JSON.parse(run);
    if (Array.isArray(parsed) && parsed.length >= 3) {
      return JSON.stringify([parsed[0], parsed[1], parsed[2]]);
    }
  } catch {
    // fallback to empty target
  }
  return "";
}

export function targetKey(s: Scope): string {
  return JSON.stringify([
    s.target.project,
    s.target.environment,
    s.target.origin,
  ]);
}

function parseJsonArray(raw: unknown): readonly string[] | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : undefined;
  } catch {
    return undefined;
  }
}

function parseJsonObject(
  raw: unknown,
): Readonly<Record<string, unknown>> | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export class State {
  db: DatabaseSync;
  constructor(file = ".state/runs.db") {
    if (file !== ":memory:" && !file.startsWith("file:")) {
      const dir = dirname(file);
      if (dir !== ".") mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS schema_meta(
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS locks(
        subject TEXT NOT NULL,
        lease TEXT UNIQUE,
        run TEXT,
        status TEXT,
        heartbeat INTEGER,
        target TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (target, subject)
      );
      CREATE TABLE IF NOT EXISTS journal(
        marker TEXT PRIMARY KEY,
        run TEXT,
        kind TEXT,
        owner TEXT,
        resource TEXT
      );
      CREATE TABLE IF NOT EXISTS journal_meta(
        marker TEXT PRIMARY KEY,
        handler_version TEXT,
        deployment_id TEXT,
        depends_on TEXT,
        meta TEXT,
        created_at INTEGER
      );
    `);
    this.migrateLocksTableIfNeeded();
    this.db
      .prepare(
        "INSERT OR REPLACE INTO schema_meta(key, value) VALUES('schema_version', '2')",
      )
      .run();
  }

  private migrateLocksTableIfNeeded() {
    const cols = this.db
      .prepare("PRAGMA table_info(locks)")
      .all() as Array<{ name: string }>;
    if (cols.some((c) => c.name === "target")) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare("SELECT subject, lease, run, status, heartbeat FROM locks")
        .all() as Array<{
        subject: string;
        lease: string;
        run: string;
        status: string;
        heartbeat: number;
      }>;
      this.db.exec("DROP TABLE locks");
      this.db.exec(`
        CREATE TABLE locks(
          subject TEXT NOT NULL,
          lease TEXT UNIQUE,
          run TEXT,
          status TEXT,
          heartbeat INTEGER,
          target TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (target, subject)
        );
      `);
      const ins = this.db.prepare(
        "INSERT INTO locks(subject, lease, run, status, heartbeat, target) VALUES(?,?,?,?,?,?)",
      );
      for (const row of existing) {
        ins.run(
          row.subject,
          row.lease,
          row.run,
          row.status,
          row.heartbeat,
          targetFromRun(row.run),
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  close() {
    this.db.close();
  }
}

export function key(s: Scope) {
  return JSON.stringify([
    s.target.project,
    s.target.environment,
    s.target.origin,
    s.runId,
    s.attempt,
    s.workerId,
  ]);
}

// Stale locks remain held until reconciliation. No automatic reuse on process death.
export function pool(state: State, accounts: Account[]): Pool {
  const db = state.db;
  if (
    new Set(accounts.map((a) => a.ref)).size !== accounts.length ||
    accounts.some((a) => !a.ref || !a.subject)
  )
    throw Error("invalid inventory");
  return {
    async acquire<R extends Roles>(s: Scope, roles: R) {
      const target = targetKey(s);
      db.exec("BEGIN IMMEDIATE");
      try {
        const busy = new Set(
          db
            .prepare("SELECT subject FROM locks WHERE target=?")
            .all(target)
            .map((r) => r.subject),
        );
        const names = Object.keys(roles);
        const out: Record<string, Lease> = Object.create(null);
        function match(i: number): boolean {
          if (i === names.length) return true;
          const name = names[i],
            need = roles[name];
          for (const a of accounts) {
            if (
              busy.has(a.subject) ||
              (need.group !== undefined && need.group !== a.group) ||
              !need.capabilities.every((c) => a.capabilities.includes(c))
            )
              continue;
            busy.add(a.subject);
            out[name] = {
              leaseId: randomUUID(),
              accountRef: a.ref,
              expectedSubject: a.subject,
            };
            if (match(i + 1)) return true;
            busy.delete(a.subject);
          }
          return false;
        }
        if (!match(0)) throw Error("pool unavailable");
        const ins = db.prepare(
          "INSERT INTO locks(subject, lease, run, status, heartbeat, target) VALUES(?,?,?,'active',?,?)",
        );
        for (const l of Object.values(out))
          ins.run(l.expectedSubject, l.leaseId, key(s), Date.now(), target);
        db.exec("COMMIT");
        return out as Actors<R, Lease>;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    async renew(s, leases) {
      const target = targetKey(s);
      db.exec("BEGIN IMMEDIATE");
      try {
        const stmt = db.prepare(
          "UPDATE locks SET heartbeat=? WHERE lease=? AND run=? AND target=? AND status='active'",
        );
        const now = Date.now();
        const run = key(s);
        for (const l of leases) {
          if (!stmt.run(now, l.leaseId, run, target).changes)
            throw Error("lease lost");
        }
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    async release(s, leases, mode) {
      const target = targetKey(s);
      db.exec("BEGIN IMMEDIATE");
      try {
        const sql =
          mode === "available"
            ? "DELETE FROM locks"
            : "UPDATE locks SET status='quarantine'";
        const stmt = db.prepare(
          sql + " WHERE lease=? AND run=? AND target=? AND status='active'",
        );
        const run = key(s);
        for (const l of leases) {
          if (!stmt.run(l.leaseId, run, target).changes)
            throw Error("release lost");
        }
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
}

function matchRun(run: string, target: string): boolean {
  if (run === target) return true;
  try {
    const parsed = JSON.parse(run);
    return Array.isArray(parsed) && parsed[3] === target;
  } catch {
    return false;
  }
}

export function inspectState(state: State): {
  locks: LockRow[];
  journal: JournalRow[];
} {
  const rawJournal = state.db
    .prepare(
      `SELECT j.marker, j.run, j.kind, j.owner, j.resource,
              m.handler_version, m.deployment_id, m.depends_on, m.meta, m.created_at
       FROM journal j
       LEFT JOIN journal_meta m ON m.marker = j.marker`,
    )
    .all() as Array<Record<string, unknown>>;

  return {
    locks: state.db
      .prepare("SELECT subject, lease, run, status, heartbeat, target FROM locks")
      .all() as LockRow[],
    journal: rawJournal.map((row) => {
      const handlerVersion =
        typeof row.handler_version === "string" ? row.handler_version : null;
      const deploymentId =
        typeof row.deployment_id === "string" ? row.deployment_id : null;
      const dependsOn = parseJsonArray(row.depends_on);
      const meta = parseJsonObject(row.meta);
      const createdAt =
        typeof row.created_at === "number" ? row.created_at : null;
      return {
        marker: String(row.marker),
        run: String(row.run),
        kind: String(row.kind),
        owner: String(row.owner),
        resource: row.resource === null || row.resource === undefined ? null : String(row.resource),
        ...(handlerVersion !== null ? { handlerVersion } : {}),
        ...(deploymentId !== null ? { deploymentId } : {}),
        ...(dependsOn ? { dependsOn } : {}),
        ...(meta ? { meta } : {}),
        ...(createdAt !== null ? { createdAt } : {}),
        legacy: createdAt === null && handlerVersion === null && meta === null,
      };
    }),
  };
}

export function unlockRun(
  state: State,
  runMatch: string,
  force = false,
): { released: number } {
  const db = state.db;
  db.exec("BEGIN IMMEDIATE");
  try {
    const journals = db
      .prepare("SELECT DISTINCT run FROM journal")
      .all() as Array<{ run: string }>;
    if (!force && journals.some((r) => matchRun(r.run, runMatch))) {
      throw Error("unresolved journal exists; reconcile or pass force");
    }
    const locks = db
      .prepare("SELECT target, subject, run FROM locks")
      .all() as Array<{ target: string; subject: string; run: string }>;
    const targets = locks.filter((r) => matchRun(r.run, runMatch));
    const del = db.prepare("DELETE FROM locks WHERE target=? AND subject=?");
    for (const t of targets) del.run(t.target, t.subject);
    db.exec("COMMIT");
    return { released: targets.length };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function purgeJournal(
  state: State,
  marker: string,
): { deleted: number } {
  const res = state.db
    .prepare("DELETE FROM journal WHERE marker=?")
    .run(marker);
  state.db.prepare("DELETE FROM journal_meta WHERE marker=?").run(marker);
  return { deleted: Number(res.changes) };
}
