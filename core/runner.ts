import { randomUUID } from "node:crypto";
import { key, type State } from "./state.ts";
import type {
  Actors,
  Adapter,
  Journal,
  JournalEntry,
  JournalReserveOptions,
  Lease,
  Pool,
  ReconcileOutcome,
  Resource,
  Result,
  Roles,
  Runner,
  Scenario,
  Scope,
} from "../contracts.ts";

export class DiagnosticError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = "DiagnosticError";
    this.code = code;
  }
}
export type ErrorHandler = (stage: string, error: unknown) => void;

const SECRET_META_KEY =
  /(token|password|passwd|secret|authorization|cookie|api[_-]?key)/i;

function sanitizeJournalMeta(
  meta?: Readonly<Record<string, unknown>>,
): string | null {
  if (!meta) return null;
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (SECRET_META_KEY.test(k)) {
      throw new DiagnosticError(
        "SENSITIVE_JOURNAL_META",
        `Journal metadata key "${k}" must not store credentials`,
      );
    }
    if (v !== undefined) cleaned[k] = v;
  }
  return Object.keys(cleaned).length ? JSON.stringify(cleaned) : null;
}

export function normalizeReconcileOutcome(
  raw: Resource | ReconcileOutcome | null,
): ReconcileOutcome {
  if (raw === null || raw === undefined) {
    return { status: "absent" };
  }
  if ("status" in raw) {
    return raw;
  }
  return { status: "found", resource: raw };
}

type RawJournalRow = {
  rowid: number;
  marker: string;
  run: string;
  kind: string;
  owner: string;
  resource: string | null;
  handler_version?: string | null;
  deployment_id?: string | null;
  depends_on?: string | null;
  meta?: string | null;
  created_at?: number | null;
};

function toJournalEntry(row: RawJournalRow): JournalEntry {
  const handlerVersion =
    typeof row.handler_version === "string" ? row.handler_version : null;
  const deploymentId =
    typeof row.deployment_id === "string" ? row.deployment_id : null;
  let dependsOn: readonly string[] | undefined;
  if (typeof row.depends_on === "string" && row.depends_on.trim()) {
    try {
      const parsed = JSON.parse(row.depends_on);
      if (Array.isArray(parsed)) dependsOn = parsed.map(String);
    } catch {
      // ignore malformed depends_on
    }
  }
  let meta: Readonly<Record<string, unknown>> | null = null;
  if (typeof row.meta === "string" && row.meta.trim()) {
    try {
      const parsed = JSON.parse(row.meta);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        meta = parsed as Record<string, unknown>;
      }
    } catch {
      // ignore malformed meta
    }
  }
  const createdAt =
    typeof row.created_at === "number" ? row.created_at : null;
  return {
    marker: String(row.marker),
    kind: String(row.kind),
    ownerRef: String(row.owner),
    resourceId:
      row.resource === null || row.resource === undefined
        ? null
        : String(row.resource),
    ...(handlerVersion !== null ? { handlerVersion } : {}),
    ...(deploymentId !== null ? { deploymentId } : {}),
    ...(dependsOn ? { dependsOn } : {}),
    ...(meta ? { meta } : {}),
    ...(createdAt !== null ? { createdAt } : {}),
    legacy: createdAt === null && handlerVersion === null && meta === null,
  };
}

/**
 * Orders journal rows so dependent resources are cleaned BEFORE the resources
 * they depend on, breaking ties in reverse creation order (LIFO).
 */
export function sortJournalForCleanup<
  T extends { marker: string; depends_on?: string | null; rowid?: number },
>(rows: readonly T[]): T[] {
  if (rows.length <= 1) return [...rows];
  const byMarker = new Map<string, T>();
  const depsByMarker = new Map<string, string[]>();
  const dependentsCount = new Map<string, number>();

  for (const row of rows) {
    byMarker.set(row.marker, row);
    dependentsCount.set(row.marker, 0);
  }
  for (const row of rows) {
    let deps: string[] = [];
    if (typeof row.depends_on === "string" && row.depends_on.trim()) {
      try {
        const parsed = JSON.parse(row.depends_on);
        if (Array.isArray(parsed)) {
          deps = parsed
            .map(String)
            .filter((d) => d !== row.marker && byMarker.has(d));
        }
      } catch {
        // ignore malformed depends_on
      }
    }
    depsByMarker.set(row.marker, deps);
    for (const dep of deps) {
      dependentsCount.set(dep, (dependentsCount.get(dep) ?? 0) + 1);
    }
  }

  // Kahn's algorithm: pick nodes with 0 dependents (clean dependents first),
  // prioritizing highest rowid (most recently created) first.
  const ready = rows
    .filter((r) => (dependentsCount.get(r.marker) ?? 0) === 0)
    .sort((a, b) => (b.rowid ?? 0) - (a.rowid ?? 0));
  const out: T[] = [];
  const emitted = new Set<string>();

  while (ready.length) {
    const current = ready.shift()!;
    if (emitted.has(current.marker)) continue;
    emitted.add(current.marker);
    out.push(current);
    for (const dep of depsByMarker.get(current.marker) ?? []) {
      const nextCount = (dependentsCount.get(dep) ?? 1) - 1;
      dependentsCount.set(dep, nextCount);
      if (nextCount === 0 && !emitted.has(dep)) {
        ready.push(byMarker.get(dep)!);
        ready.sort((a, b) => (b.rowid ?? 0) - (a.rowid ?? 0));
      }
    }
  }

  // Fallback for cyclic graphs: append remaining rows in LIFO order
  for (const row of [...rows].sort((a, b) => (b.rowid ?? 0) - (a.rowid ?? 0))) {
    if (!emitted.has(row.marker)) out.push(row);
  }
  return out;
}

function bounded<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return work();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", cancel));
  });
}
export function runner(
  state: State,
  timeout = 60000,
  cleanupMs = 10000,
  onError?: ErrorHandler,
  heartbeatMs = 5000,
): Runner {
  return {
    async execute<R extends Roles, A>(
      input: Scope,
      pool: Pool,
      adapter: Adapter<A>,
      scenario: Scenario<R, A>,
    ) {
      const cancel = new AbortController();
      const signal = AbortSignal.any([
        input.signal,
        AbortSignal.timeout(timeout),
        cancel.signal,
      ]);
      const s = { ...input, signal },
        db = state.db;
      const result: Result = {
        outcome: "blocked",
        cleanup: "clean",
        runId: s.runId,
        attempt: s.attempt,
      };
      const actors: Record<string, A> = Object.create(null);
      let leases: Lease[] = [],
        stage = "target",
        quarantine = false,
        active = false;
      let heartbeat: NodeJS.Timeout | undefined;
      const owned = new Set<string>();
      const updateMetaSyncImpl = (
        marker: string,
        patch: Readonly<Record<string, unknown>>,
      ) => {
        signal.throwIfAborted();
        if (!active || !owned.has(marker)) {
          throw Error("invalid meta update");
        }
        const existingRow = db
          .prepare("SELECT meta FROM journal_meta WHERE marker=?")
          .get(marker) as { meta?: string | null } | undefined;
        let current: Record<string, unknown> = {};
        if (typeof existingRow?.meta === "string" && existingRow.meta.trim()) {
          try {
            const parsed = JSON.parse(existingRow.meta);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              current = { ...(parsed as Record<string, unknown>) };
            }
          } catch {
            // ignore malformed prior meta
          }
        }
        const merged = { ...current, ...patch };
        const metaJson = sanitizeJournalMeta(merged);
        const updated = db
          .prepare("UPDATE journal_meta SET meta=? WHERE marker=?")
          .run(metaJson, marker);
        if (!updated.changes) {
          db.prepare(
            "INSERT OR REPLACE INTO journal_meta(marker, handler_version, deployment_id, depends_on, meta, created_at) VALUES(?,NULL,NULL,NULL,?,?)",
          ).run(marker, metaJson, Date.now());
        }
      };
      const journal: Journal = {
        async reserve(kind, owner, options?: JournalReserveOptions) {
          signal.throwIfAborted();
          if (
            !active ||
            scenario.mode !== "write" ||
            !leases.some((l) => l.accountRef === owner)
          )
            throw Error("invalid reservation");
          const marker = randomUUID();
          const metaJson = sanitizeJournalMeta(options?.meta);
          const dependsJson = options?.dependsOn?.length
            ? JSON.stringify([...options.dependsOn])
            : null;
          db.prepare("INSERT INTO journal VALUES(?,?,?,?,NULL)").run(
            marker,
            key(s),
            kind,
            owner,
          );
          db.prepare(
            "INSERT OR REPLACE INTO journal_meta(marker, handler_version, deployment_id, depends_on, meta, created_at) VALUES(?,?,?,?,?,?)",
          ).run(
            marker,
            options?.handlerVersion ?? null,
            options?.deploymentId ?? null,
            dependsJson,
            metaJson,
            Date.now(),
          );
          owned.add(marker);
          return marker;
        },
        async bind(marker, r) {
          signal.throwIfAborted();
          if (
            !active ||
            !owned.has(marker) ||
            !r.id ||
            !db
              .prepare(
                "UPDATE journal SET resource=? WHERE marker=? AND run=? AND kind=? AND owner=? AND resource IS NULL",
              )
              .run(r.id, marker, key(s), r.kind, r.ownerRef).changes
          )
            throw Error("invalid binding");
        },
        async updateMeta(marker, patch) {
          updateMetaSyncImpl(marker, patch);
        },
        updateMetaSync(marker, patch) {
          updateMetaSyncImpl(marker, patch);
        },
      };
      const markers = () =>
        db
          .prepare(
            `SELECT j.rowid, j.marker, j.run, j.kind, j.owner, j.resource,
                    m.handler_version, m.deployment_id, m.depends_on, m.meta, m.created_at
             FROM journal j
             LEFT JOIN journal_meta m ON m.marker = j.marker
             WHERE j.run=?
             ORDER BY j.rowid DESC`,
          )
          .all(key(s)) as RawJournalRow[];
      try {
        if (
          !Object.keys(scenario.roles).length ||
          (scenario.mode === "write" && s.target.mode !== "write") ||
          markers().length
        )
          throw Error();
        await bounded(signal, () => adapter.verifyTarget(s));
        stage = "pool";
        signal.throwIfAborted();
        const assigned = await pool.acquire(s, scenario.roles);
        leases = Object.values(assigned);
        heartbeat = setInterval(() => {
          pool.renew(s, leases).catch(() => cancel.abort());
        }, Math.max(50, heartbeatMs));
        stage = "identity";
        const seen = new Set<string>();
        for (const role of Object.keys(scenario.roles)) {
          const l = assigned[role];
          const actor = await bounded(signal, () =>
            adapter.open(s, l, journal),
          );
          actors[role] = actor;
          const id = await bounded(signal, () => adapter.subject(s, actor));
          if (!id || id !== l.expectedSubject || seen.has(id)) throw Error();
          seen.add(id);
        }
        stage = "scenario";
        active = true;
        await bounded(signal, () =>
          scenario.run(actors as Actors<R, A>, signal),
        );
        result.outcome = "passed";
      } catch (err) {
        onError?.(stage, err);
        result.reason = signal.aborted
          ? "cancelled"
          : err instanceof DiagnosticError && err.code
            ? `${stage}:${err.code}`
            : stage;
        result.outcome = stage === "scenario" ? "failed" : "blocked";
        quarantine = stage === "identity" || signal.aborted;
      } finally {
        active = false;
        clearInterval(heartbeat);
        const interrupted = signal.aborted;
        cancel.abort();
        const cleanupCancel = new AbortController();
        const cleanupSignal = AbortSignal.any([
          AbortSignal.timeout(cleanupMs),
          cleanupCancel.signal,
        ]);
        const end = { ...s, signal: cleanupSignal };
        const pending = () => {
          result.cleanup = "pending";
          quarantine = true;
        };
        let cleanupLeaseValid = true;
        let cleanupHeartbeat: NodeJS.Timeout | undefined;
        if (leases.length) {
          try {
            if (pool.beginCleanup) {
              await pool.beginCleanup(end, leases);
            } else {
              await pool.renew(end, leases);
            }
            cleanupHeartbeat = setInterval(() => {
              pool.renew(end, leases).catch((err) => {
                cleanupLeaseValid = false;
                onError?.("cleanup", err);
                cleanupCancel.abort(err);
              });
            }, Math.max(50, heartbeatMs));
          } catch (err) {
            cleanupLeaseValid = false;
            onError?.("cleanup", err);
            pending();
          }
        }
        try {
          if (interrupted && leases.length) pending();
          for (const row of sortJournalForCleanup(markers())) {
            if (!cleanupLeaseValid) {
              pending();
              continue;
            }
            if (!owned.has(String(row.marker))) {
              result.cleanup = "pending";
              continue;
            }
            try {
              const marker = String(row.marker);
              const entry = toJournalEntry(row);
              let resourceToClean: Resource | null = null;
              if (row.resource === null) {
                const rawOutcome = await bounded(end.signal, () =>
                  adapter.reconcile(end, marker, entry),
                );
                const outcome = normalizeReconcileOutcome(rawOutcome);
                if (outcome.status === "unknown") {
                  onError?.(
                    "cleanup",
                    new DiagnosticError(
                      "RECONCILE_UNKNOWN",
                      outcome.reason ??
                        `Unable to prove absence of reserved ${row.kind} (${marker})`,
                    ),
                  );
                  pending();
                  continue;
                }
                if (outcome.status === "found") {
                  resourceToClean = outcome.resource;
                }
              } else {
                resourceToClean = {
                  id: String(row.resource),
                  kind: String(row.kind),
                  ownerRef: String(row.owner),
                };
              }
              if (resourceToClean) {
                if (
                  !owned.has(marker) ||
                  !resourceToClean.id ||
                  resourceToClean.ownerRef !== row.owner ||
                  resourceToClean.kind !== row.kind
                )
                  throw Error();
                const targetResource = resourceToClean;
                await bounded(end.signal, () =>
                  adapter.cleanup(end, targetResource, entry),
                );
              }
              if (!cleanupLeaseValid) {
                throw new DiagnosticError(
                  "CLEANUP_LEASE_LOST",
                  "Account lease lost during cleanup",
                );
              }
              db.prepare("DELETE FROM journal WHERE marker=?").run(marker);
              db.prepare("DELETE FROM journal_meta WHERE marker=?").run(marker);
            } catch (err) {
              onError?.("cleanup", err);
              pending();
              continue;
            }
          }
          for (const a of Object.values(actors).reverse()) {
            try {
              await bounded(end.signal, () => adapter.close(end, a));
            } catch (err) {
              onError?.("close", err);
              pending();
            }
          }
        } finally {
          clearInterval(cleanupHeartbeat);
        }
        if (leases.length)
          try {
            await pool.release(
              end,
              leases,
              quarantine ? "quarantine" : "available",
            );
          } catch (err) {
            onError?.("release", err);
            pending();
          }
      }
      return result;
    },
  };
}
export const passed = (r: Result) =>
  r.outcome === "passed" && r.cleanup === "clean";
