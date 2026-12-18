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
};
export type JournalRow = {
  marker: string;
  run: string;
  kind: string;
  owner: string;
  resource: string | null;
};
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
      CREATE TABLE IF NOT EXISTS locks(subject TEXT PRIMARY KEY, lease TEXT UNIQUE, run TEXT, status TEXT, heartbeat INTEGER);
      CREATE TABLE IF NOT EXISTS journal(marker TEXT PRIMARY KEY, run TEXT, kind TEXT, owner TEXT, resource TEXT);
    `);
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
      db.exec("BEGIN IMMEDIATE");
      try {
        const busy = new Set(
          db
            .prepare("SELECT subject FROM locks")
            .all()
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
        for (const l of Object.values(out))
          db.prepare("INSERT INTO locks VALUES(?,?,?,'active',?)").run(
            l.expectedSubject,
            l.leaseId,
            key(s),
            Date.now(),
          );
        db.exec("COMMIT");
        return out as Actors<R, Lease>;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    async renew(s, leases) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const stmt = db.prepare(
          "UPDATE locks SET heartbeat=? WHERE lease=? AND run=? AND status='active'",
        );
        const now = Date.now();
        const run = key(s);
        for (const l of leases) {
          if (!stmt.run(now, l.leaseId, run).changes) throw Error("lease lost");
        }
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    async release(s, leases, mode) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const sql =
          mode === "available"
            ? "DELETE FROM locks"
            : "UPDATE locks SET status='quarantine'";
        const stmt = db.prepare(
          sql + " WHERE lease=? AND run=? AND status='active'",
        );
        const run = key(s);
        for (const l of leases) {
          if (!stmt.run(l.leaseId, run).changes) throw Error("release lost");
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
  return {
    locks: state.db
      .prepare("SELECT subject, lease, run, status, heartbeat FROM locks")
      .all() as LockRow[],
    journal: state.db
      .prepare("SELECT marker, run, kind, owner, resource FROM journal")
      .all() as JournalRow[],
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
      .prepare("SELECT subject, run FROM locks")
      .all() as Array<{ subject: string; run: string }>;
    const targets = locks.filter((r) => matchRun(r.run, runMatch));
    const del = db.prepare("DELETE FROM locks WHERE subject=?");
    for (const t of targets) del.run(t.subject);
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
  return { deleted: Number(res.changes) };
}
