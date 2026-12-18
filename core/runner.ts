import { randomUUID } from "node:crypto";
import { key, type State } from "./state.ts";
import type {
  Actors,
  Adapter,
  Journal,
  Lease,
  Pool,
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
      const journal: Journal = {
        async reserve(kind, owner) {
          signal.throwIfAborted();
          if (
            !active ||
            scenario.mode !== "write" ||
            !leases.some((l) => l.accountRef === owner)
          )
            throw Error("invalid reservation");
          const marker = randomUUID();
          db.prepare("INSERT INTO journal VALUES(?,?,?,?,NULL)").run(
            marker,
            key(s),
            kind,
            owner,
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
      };
      const markers = () =>
        db
          .prepare("SELECT * FROM journal WHERE run=? ORDER BY rowid DESC")
          .all(key(s));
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
        }, 5000);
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
        const end = { ...s, signal: AbortSignal.timeout(cleanupMs) };
        const pending = () => {
          result.cleanup = "pending";
          quarantine = true;
        };
        if (interrupted && leases.length) pending();
        for (const row of markers()) {
          if (!owned.has(String(row.marker))) {
            result.cleanup = "pending";
            continue;
          }
          try {
            const marker = String(row.marker);
            const r: Resource | null =
              row.resource === null
                ? await bounded(end.signal, () =>
                    adapter.reconcile(end, marker),
                  )
                : {
                    id: String(row.resource),
                    kind: String(row.kind),
                    ownerRef: String(row.owner),
                  };
            if (r) {
              if (
                !owned.has(marker) ||
                !r.id ||
                r.ownerRef !== row.owner ||
                r.kind !== row.kind
              )
                throw Error();
              await bounded(end.signal, () => adapter.cleanup(end, r));
            }
            db.prepare("DELETE FROM journal WHERE marker=?").run(marker);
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
