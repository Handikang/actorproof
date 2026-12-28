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
export type RecoveryClaimRow = {
  run: string;
  claimId: string;
  owner: string;
  claimedAt: number;
  leaseUntil: number;
};
export type RecoveryClaimOptions = {
  owner?: string;
  leaseMs?: number;
  staleHeartbeatMs?: number;
  maxClockSkewMs?: number;
  now?: number;
};
export type RecoveryClaimResult =
  | { ok: true; claimId: string; leaseUntil: number }
  | { ok: false; reason: string };

export const DEFAULT_STALE_HEARTBEAT_MS = 20_000;
export const DEFAULT_RECOVERY_CLAIM_LEASE_MS = 30_000;
export const DEFAULT_MAX_CLOCK_SKEW_MS = 5_000;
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
      CREATE TABLE IF NOT EXISTS recovery_claims(
        run TEXT PRIMARY KEY,
        claim_id TEXT NOT NULL,
        owner TEXT NOT NULL,
        claimed_at INTEGER NOT NULL,
        lease_until INTEGER NOT NULL
      );
    `);
    this.migrateLocksTableIfNeeded();
    this.db
      .prepare(
        "INSERT OR REPLACE INTO schema_meta(key, value) VALUES('schema_version', '3')",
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
        const now = Date.now();
        const run = key(s);
        const claimed = db
          .prepare(
            "SELECT claim_id FROM recovery_claims WHERE run=? AND lease_until > ?",
          )
          .get(run, now) as { claim_id?: string } | undefined;
        if (claimed?.claim_id) throw Error("lease lost");
        const stmt = db.prepare(
          "UPDATE locks SET heartbeat=? WHERE lease=? AND run=? AND target=? AND status IN ('active', 'cleaning')",
        );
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
    async beginCleanup(s, leases) {
      const target = targetKey(s);
      db.exec("BEGIN IMMEDIATE");
      try {
        const now = Date.now();
        const run = key(s);
        const claimed = db
          .prepare(
            "SELECT claim_id FROM recovery_claims WHERE run=? AND lease_until > ?",
          )
          .get(run, now) as { claim_id?: string } | undefined;
        if (claimed?.claim_id) throw Error("lease lost");
        const stmt = db.prepare(
          "UPDATE locks SET status='cleaning', heartbeat=? WHERE lease=? AND run=? AND target=? AND status IN ('active', 'cleaning')",
        );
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
        const now = Date.now();
        const run = key(s);
        const claimed = db
          .prepare(
            "SELECT claim_id FROM recovery_claims WHERE run=? AND lease_until > ?",
          )
          .get(run, now) as { claim_id?: string } | undefined;
        if (claimed?.claim_id) throw Error("release lost");
        const sql =
          mode === "available"
            ? "DELETE FROM locks"
            : "UPDATE locks SET status='quarantine'";
        const stmt = db.prepare(
          sql +
            " WHERE lease=? AND run=? AND target=? AND status IN ('active', 'cleaning')",
        );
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

export function inspectRecoveryClaims(state: State): RecoveryClaimRow[] {
  const rows = state.db
    .prepare(
      "SELECT run, claim_id, owner, claimed_at, lease_until FROM recovery_claims",
    )
    .all() as Array<{
    run: string;
    claim_id: string;
    owner: string;
    claimed_at: number;
    lease_until: number;
  }>;
  return rows.map((r) => ({
    run: String(r.run),
    claimId: String(r.claim_id),
    owner: String(r.owner),
    claimedAt: Number(r.claimed_at),
    leaseUntil: Number(r.lease_until),
  }));
}

function checkLockLivenessForTakeover(
  locks: readonly { status: unknown; heartbeat: unknown }[],
  now: number,
  staleHeartbeatMs: number,
  maxClockSkewMs: number,
): string | null {
  for (const lock of locks) {
    const status = typeof lock.status === "string" ? lock.status : "";
    if (status === "quarantine") continue;
    if (status !== "active" && status !== "cleaning") {
      return `UNKNOWN_LOCK_STATUS:${status || "empty"}`;
    }
    const hb = Number(lock.heartbeat);
    if (
      !Number.isFinite(hb) ||
      hb <= 0 ||
      hb > now + maxClockSkewMs
    ) {
      return `ABNORMAL_LOCK_HEARTBEAT:${String(lock.heartbeat ?? "")}`;
    }
    if (now - hb < staleHeartbeatMs) {
      return status === "cleaning"
        ? "RUN_CLEANING_IN_PROGRESS"
        : "RUN_STILL_ACTIVE";
    }
  }
  return null;
}

/**
 * Atomically claims exclusive recovery ownership for a single persisted run.
 * Performs liveness/heartbeat checks and conditional claim insertion/takeover
 * within one short SQLite IMMEDIATE transaction (no network I/O inside).
 */
export function claimRunForRecovery(
  state: State,
  run: string,
  options: RecoveryClaimOptions = {},
): RecoveryClaimResult {
  const db = state.db;
  const now = options.now ?? Date.now();
  const leaseMs = Math.max(1, options.leaseMs ?? DEFAULT_RECOVERY_CLAIM_LEASE_MS);
  const staleHeartbeatMs = Math.max(
    0,
    options.staleHeartbeatMs ?? DEFAULT_STALE_HEARTBEAT_MS,
  );
  const maxClockSkewMs = Math.max(
    0,
    options.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS,
  );
  const owner = options.owner?.trim() || `pid:${process.pid}`;
  const claimId = randomUUID();
  const leaseUntil = now + leaseMs;

  db.exec("BEGIN IMMEDIATE");
  try {
    const locks = db
      .prepare("SELECT status, heartbeat FROM locks WHERE run=?")
      .all(run) as Array<{ status: unknown; heartbeat: unknown }>;
    const livenessBlock = checkLockLivenessForTakeover(
      locks,
      now,
      staleHeartbeatMs,
      maxClockSkewMs,
    );
    if (livenessBlock) {
      db.exec("COMMIT");
      return { ok: false, reason: livenessBlock };
    }

    const existing = db
      .prepare("SELECT claim_id, owner, lease_until FROM recovery_claims WHERE run=?")
      .get(run) as
      | { claim_id: string; owner: string; lease_until: number }
      | undefined;

    if (existing) {
      const existingUntil = Number(existing.lease_until);
      if (Number.isFinite(existingUntil) && existingUntil > now) {
        db.exec("COMMIT");
        return {
          ok: false,
          reason: `RECOVERY_ALREADY_CLAIMED:${existing.owner}`,
        };
      }
      const updated = db
        .prepare(
          "UPDATE recovery_claims SET claim_id=?, owner=?, claimed_at=?, lease_until=? WHERE run=? AND lease_until <= ?",
        )
        .run(claimId, owner, now, leaseUntil, run, now);
      if (!updated.changes) {
        db.exec("COMMIT");
        return { ok: false, reason: "RECOVERY_CLAIM_CONTENTION" };
      }
    } else {
      db.prepare(
        "INSERT INTO recovery_claims(run, claim_id, owner, claimed_at, lease_until) VALUES(?,?,?,?,?)",
      ).run(run, claimId, owner, now, leaseUntil);
    }

    // Freeze any stale active/cleaning locks for this run into quarantine so a revived original
    // process can no longer renew/release them under the shared state rules.
    db.prepare(
      "UPDATE locks SET status='quarantine' WHERE run=? AND status IN ('active', 'cleaning')",
    ).run(run);

    db.exec("COMMIT");
    return { ok: true, claimId, leaseUntil };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function renewRecoveryClaim(
  state: State,
  run: string,
  claimId: string,
  leaseMs = DEFAULT_RECOVERY_CLAIM_LEASE_MS,
  now = Date.now(),
): { ok: true; leaseUntil: number } | { ok: false } {
  const db = state.db;
  const leaseUntil = now + Math.max(1, leaseMs);
  db.exec("BEGIN IMMEDIATE");
  try {
    const res = db
      .prepare(
        "UPDATE recovery_claims SET lease_until=? WHERE run=? AND claim_id=? AND lease_until > ?",
      )
      .run(leaseUntil, run, claimId, now);
    db.exec("COMMIT");
    return res.changes ? { ok: true, leaseUntil } : { ok: false };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function isRecoveryClaimActive(
  state: State,
  run: string,
  claimId: string,
  now = Date.now(),
): boolean {
  const row = state.db
    .prepare(
      "SELECT 1 AS ok FROM recovery_claims WHERE run=? AND claim_id=? AND lease_until > ?",
    )
    .get(run, claimId, now) as { ok?: number } | undefined;
  return Boolean(row?.ok);
}

export function purgeJournalIfClaimed(
  state: State,
  run: string,
  claimId: string,
  marker: string,
  now = Date.now(),
): { ok: true; deleted: number } | { ok: false; reason: string } {
  const db = state.db;
  db.exec("BEGIN IMMEDIATE");
  try {
    const valid = db
      .prepare(
        "SELECT 1 AS ok FROM recovery_claims WHERE run=? AND claim_id=? AND lease_until > ?",
      )
      .get(run, claimId, now) as { ok?: number } | undefined;
    if (!valid?.ok) {
      db.exec("COMMIT");
      return { ok: false, reason: "RECOVERY_CLAIM_LOST" };
    }
    const res = db
      .prepare("DELETE FROM journal WHERE marker=? AND run=?")
      .run(marker, run);
    if (res.changes) {
      db.prepare("DELETE FROM journal_meta WHERE marker=?").run(marker);
    }
    db.exec("COMMIT");
    return { ok: true, deleted: Number(res.changes) };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function unlockRunIfClaimed(
  state: State,
  run: string,
  claimId: string,
  now = Date.now(),
): { ok: true; released: number } | { ok: false; reason: string } {
  const db = state.db;
  db.exec("BEGIN IMMEDIATE");
  try {
    const valid = db
      .prepare(
        "SELECT 1 AS ok FROM recovery_claims WHERE run=? AND claim_id=? AND lease_until > ?",
      )
      .get(run, claimId, now) as { ok?: number } | undefined;
    if (!valid?.ok) {
      db.exec("COMMIT");
      return { ok: false, reason: "RECOVERY_CLAIM_LOST" };
    }
    const remaining = db
      .prepare("SELECT COUNT(*) AS cnt FROM journal WHERE run=?")
      .get(run) as { cnt: number };
    if (Number(remaining?.cnt ?? 1) > 0) {
      db.exec("COMMIT");
      return { ok: false, reason: "UNRESOLVED_JOURNAL_EXISTS" };
    }
    const res = db.prepare("DELETE FROM locks WHERE run=?").run(run);
    db.exec("COMMIT");
    return { ok: true, released: Number(res.changes) };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function releaseRecoveryClaim(
  state: State,
  run: string,
  claimId: string,
): { released: number } {
  const res = state.db
    .prepare("DELETE FROM recovery_claims WHERE run=? AND claim_id=?")
    .run(run, claimId);
  return { released: Number(res.changes) };
}

export function unlockRun(
  state: State,
  runMatch: string,
  force = false,
  options?: { staleHeartbeatMs?: number; maxClockSkewMs?: number; now?: number },
): { released: number } {
  const db = state.db;
  const now = options?.now ?? Date.now();
  const staleHeartbeatMs = Math.max(
    0,
    options?.staleHeartbeatMs ?? DEFAULT_STALE_HEARTBEAT_MS,
  );
  const maxClockSkewMs = Math.max(
    0,
    options?.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS,
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    const journals = db
      .prepare("SELECT DISTINCT run FROM journal")
      .all() as Array<{ run: string }>;
    if (!force && journals.some((r) => matchRun(r.run, runMatch))) {
      throw Error("unresolved journal exists; reconcile or pass force");
    }
    const locks = db
      .prepare("SELECT target, subject, run, status, heartbeat FROM locks")
      .all() as Array<{
      target: string;
      subject: string;
      run: string;
      status: string;
      heartbeat: number;
    }>;
    const targets = locks.filter((r) => matchRun(r.run, runMatch));
    if (!force && targets.length) {
      const livenessBlock = checkLockLivenessForTakeover(
        targets,
        now,
        staleHeartbeatMs,
        maxClockSkewMs,
      );
      if (livenessBlock) {
        throw Error(`cannot unlock active run (${livenessBlock}); pass force to override`);
      }
      const distinctRuns = [...new Set(targets.map((t) => t.run))];
      for (const r of distinctRuns) {
        const claimed = db
          .prepare(
            "SELECT owner FROM recovery_claims WHERE run=? AND lease_until > ?",
          )
          .get(r, now) as { owner?: string } | undefined;
        if (claimed?.owner) {
          throw Error(
            `cannot unlock run under active recovery claim (${claimed.owner}); pass force to override`,
          );
        }
      }
    }
    const del = db.prepare("DELETE FROM locks WHERE target=? AND subject=?");
    for (const t of targets) del.run(t.target, t.subject);
    if (force) {
      const claims = db
        .prepare("SELECT run FROM recovery_claims")
        .all() as Array<{ run: string }>;
      const delClaim = db.prepare("DELETE FROM recovery_claims WHERE run=?");
      for (const c of claims) {
        if (matchRun(c.run, runMatch)) delClaim.run(c.run);
      }
    }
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
