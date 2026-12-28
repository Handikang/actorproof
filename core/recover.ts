import type {
  JournalEntry,
  JournalRecoveryItem,
  JournalRecoveryReport,
  ReconcileOutcome,
  Resource,
  Target,
} from "../contracts.ts";
import { ResourceRegistry } from "./resources.ts";
import {
  DiagnosticError,
  normalizeReconcileOutcome,
  sortJournalForCleanup,
} from "./runner.ts";
import {
  DEFAULT_MAX_CLOCK_SKEW_MS,
  DEFAULT_RECOVERY_CLAIM_LEASE_MS,
  DEFAULT_STALE_HEARTBEAT_MS,
  claimRunForRecovery,
  isRecoveryClaimActive,
  purgeJournalIfClaimed,
  releaseRecoveryClaim,
  renewRecoveryClaim,
  unlockRunIfClaimed,
  type State,
} from "./state.ts";

type PersistedRow = {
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

type ParsedRunKey = {
  project: string;
  environment: string;
  origin: string;
  runId: string;
};

function parseRunKey(rawRun: string): ParsedRunKey | null {
  try {
    const parsed = JSON.parse(rawRun);
    if (Array.isArray(parsed) && parsed.length >= 4) {
      return {
        project: String(parsed[0]),
        environment: String(parsed[1]),
        origin: String(parsed[2]),
        runId: String(parsed[3]),
      };
    }
  } catch {
    // malformed run key
  }
  return null;
}

function parseEntry(row: PersistedRow): JournalEntry {
  const handlerVersion =
    typeof row.handler_version === "string" && row.handler_version.trim()
      ? row.handler_version.trim()
      : null;
  const deploymentId =
    typeof row.deployment_id === "string" && row.deployment_id.trim()
      ? row.deployment_id.trim()
      : null;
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

function matchesRunFilter(rawRun: string, filter: string): boolean {
  if (rawRun === filter) return true;
  const parsed = parseRunKey(rawRun);
  return Boolean(parsed && parsed.runId === filter);
}

export type RecoveryDeploymentPolicy = "if-recorded" | "require" | "none";

export type RecoverJournalOptions<Ctx = unknown> = {
  target: Pick<Target, "project" | "environment" | "origin">;
  registry: ResourceRegistry<Ctx>;
  /**
   * Resolves a verified runtime context for the given persisted entry; throw or return `{ ok: false, reason }`
   * to block safely. The second `signal` parameter aborts when the caller cancels OR when recovery claim
   * ownership is lost, so multi-step handlers can stop subsequent write requests immediately.
   */
  resolveContext(
    entry: JournalEntry,
    signal: AbortSignal,
  ): Promise<
    | { ok: true; ctx: Ctx }
    | { ok: false; reason: string }
  >;
  expectedDeploymentId?: string;
  /**
   * Controls deployment fingerprint enforcement when `allowDeploymentMismatch` is not set:
   * - `"if-recorded"` (default): any journal row carrying a deploymentId MUST match `expectedDeploymentId`
   *   (missing current ID blocks); rows without deploymentId are only allowed when the current environment
   *   also has no deploymentId.
   * - `"require"`: both the current environment and every journal row MUST have matching deploymentIds
   *   (use for fingerprinted environments like Kiri).
   * - `"none"`: disables deploymentId matching (only for environments explicitly opting out).
   */
  deploymentPolicy?: RecoveryDeploymentPolicy;
  /**
   * Optional pre-flight deployment failure reason reported by the plugin (e.g. manifest missing,
   * invalid JSON, status=deploying/failed, or expectedDeploymentId vs manifest conflict).
   * When set (and `!allowDeploymentMismatch`), every target-matching row is blocked with this
   * exact reason and zero delete/purge/unlock calls occur.
   */
  deploymentCheckFailureReason?: string;
  allowDeploymentMismatch?: boolean;
  runMatch?: string;
  verifyTimeoutMs?: number;
  releaseResolvedRunLocks?: boolean;
  /** Heartbeat staleness threshold (ms) before an `active`/`cleaning` lock is considered dead. Default 20000ms. */
  staleHeartbeatMs?: number;
  /** Exclusive recovery claim lease TTL (ms). Default 30000ms. */
  claimLeaseMs?: number;
  /** Maximum tolerated future clock skew on lock heartbeats (ms). Default 5000ms. */
  maxClockSkewMs?: number;
  /** Human-readable identifier of the recovering process/worker. */
  recoveryOwner?: string;
  /** Automatically renew the recovery claim while long-running deletes execute. Default true. */
  autoRenewClaim?: boolean;
  /** Optional clock provider for deterministic testing. */
  now?: () => number;
  signal?: AbortSignal;
};

/**
 * Cross-process journal recovery engine.
 * Acquires exclusive per-run recovery ownership inside a short SQLite transaction
 * (rejecting active, cleaning, abnormal-heartbeat, or already-claimed runs), verifies
 * target environment, deployment fingerprint, handler version compatibility, and owner
 * identity before issuing any reconcile or delete request, and re-verifies claim ownership
 * before purging journal rows or releasing locks.
 */
export async function recoverPendingJournal<Ctx>(
  state: State,
  options: RecoverJournalOptions<Ctx>,
): Promise<JournalRecoveryReport> {
  const nowFn = options.now ?? (() => Date.now());
  const deploymentPolicy: RecoveryDeploymentPolicy =
    options.deploymentPolicy ?? "if-recorded";
  const claimLeaseMs = Math.max(
    1,
    options.claimLeaseMs ?? DEFAULT_RECOVERY_CLAIM_LEASE_MS,
  );
  const staleHeartbeatMs = Math.max(
    0,
    options.staleHeartbeatMs ?? DEFAULT_STALE_HEARTBEAT_MS,
  );
  const maxClockSkewMs = Math.max(
    0,
    options.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS,
  );
  const autoRenewClaim = options.autoRenewClaim ?? true;

  // Initial scan only discovers candidate runs; each run's journal rows are reloaded AFTER acquiring its claim.
  const candidateRows = state.db
    .prepare(
      `SELECT run, MAX(rowid) AS max_rowid
       FROM journal
       GROUP BY run
       ORDER BY max_rowid DESC`,
    )
    .all() as Array<{ run: string; max_rowid: number }>;

  const candidateRuns = options.runMatch
    ? candidateRows
        .map((r) => String(r.run))
        .filter((rawRun) => matchesRunFilter(rawRun, options.runMatch!))
    : candidateRows.map((r) => String(r.run));

  const loadRunRows = (rawRun: string): PersistedRow[] =>
    state.db
      .prepare(
        `SELECT j.rowid, j.marker, j.run, j.kind, j.owner, j.resource,
                m.handler_version, m.deployment_id, m.depends_on, m.meta, m.created_at
         FROM journal j
         LEFT JOIN journal_meta m ON m.marker = j.marker
         WHERE j.run=?
         ORDER BY j.rowid DESC`,
      )
      .all(rawRun) as PersistedRow[];

  const items: JournalRecoveryItem[] = [];
  let cleaned = 0;
  let blocked = 0;
  let failed = 0;
  let releasedLocks = 0;

  const pushBlocked = (entry: JournalEntry, reason: string) => {
    blocked++;
    items.push({
      marker: entry.marker,
      kind: entry.kind,
      ownerRef: entry.ownerRef,
      resourceId: entry.resourceId ?? null,
      handlerVersion: entry.handlerVersion ?? null,
      deploymentId: entry.deploymentId ?? null,
      status: "blocked",
      action: "skipped",
      reason,
    });
  };

  const pushFailed = (
    entry: JournalEntry,
    reason: string,
    action: "skipped" | "unknown",
  ) => {
    failed++;
    items.push({
      marker: entry.marker,
      kind: entry.kind,
      ownerRef: entry.ownerRef,
      resourceId: entry.resourceId ?? null,
      handlerVersion: entry.handlerVersion ?? null,
      deploymentId: entry.deploymentId ?? null,
      status: "failed",
      action,
      reason,
    });
  };

  for (const rawRun of candidateRuns) {
    options.signal?.throwIfAborted();
    const parsedRun = parseRunKey(rawRun);

    // 1. Target project / environment / origin must strictly match BEFORE claiming or issuing requests
    if (!parsedRun) {
      const currentRows = sortJournalForCleanup(loadRunRows(rawRun));
      for (const row of currentRows) pushBlocked(parseEntry(row), "MALFORMED_RUN_KEY");
      continue;
    }
    if (
      parsedRun.project !== options.target.project ||
      parsedRun.environment !== options.target.environment ||
      parsedRun.origin !== options.target.origin
    ) {
      const currentRows = sortJournalForCleanup(loadRunRows(rawRun));
      const reason = `TARGET_ENV_MISMATCH:journal=${parsedRun.project}/${parsedRun.environment}/${parsedRun.origin},current=${options.target.project}/${options.target.environment}/${options.target.origin}`;
      for (const row of currentRows) pushBlocked(parseEntry(row), reason);
      continue;
    }

    // 1b. Pre-flight deployment failure reported by environment/plugin (manifest missing/corrupt/deploying/failed/conflict)
    if (
      options.deploymentCheckFailureReason &&
      !options.allowDeploymentMismatch
    ) {
      const currentRows = sortJournalForCleanup(loadRunRows(rawRun));
      for (const row of currentRows) {
        pushBlocked(parseEntry(row), options.deploymentCheckFailureReason);
      }
      continue;
    }

    // 2. Acquire exclusive per-run recovery ownership in a short SQLite transaction
    const claim = claimRunForRecovery(state, rawRun, {
      owner: options.recoveryOwner,
      leaseMs: claimLeaseMs,
      staleHeartbeatMs,
      maxClockSkewMs,
      now: nowFn(),
    });
    if (!claim.ok) {
      const currentRows = sortJournalForCleanup(loadRunRows(rawRun));
      for (const row of currentRows) pushBlocked(parseEntry(row), claim.reason);
      continue;
    }

    const claimAbort = new AbortController();
    const effectiveSignal = options.signal
      ? AbortSignal.any([options.signal, claimAbort.signal])
      : claimAbort.signal;
    let claimLost = false;
    let renewTimer: NodeJS.Timeout | undefined;

    const ensureClaimStillValid = (): boolean => {
      if (claimLost || claimAbort.signal.aborted) {
        claimLost = true;
        return false;
      }
      if (!isRecoveryClaimActive(state, rawRun, claim.claimId, nowFn())) {
        claimLost = true;
        if (!claimAbort.signal.aborted) {
          claimAbort.abort(new DiagnosticError("RECOVERY_CLAIM_LOST"));
        }
        return false;
      }
      return true;
    };

    if (autoRenewClaim) {
      const renewEvery = Math.max(50, Math.floor(claimLeaseMs / 3));
      renewTimer = setInterval(() => {
        try {
          const renewed = renewRecoveryClaim(
            state,
            rawRun,
            claim.claimId,
            claimLeaseMs,
            nowFn(),
          );
          if (!renewed.ok) {
            claimLost = true;
            claimAbort.abort(new DiagnosticError("RECOVERY_CLAIM_LOST"));
          }
        } catch {
          claimLost = true;
          claimAbort.abort(new DiagnosticError("RECOVERY_CLAIM_LOST"));
        }
      }, renewEvery);
      renewTimer.unref?.();
    }

    try {
      // 2b. Reload latest journal + journal_meta AFTER acquiring exclusive ownership so stale snapshots never replay
      const freshRows = loadRunRows(rawRun);
      if (freshRows.length === 0) {
        continue;
      }
      const ordered = sortJournalForCleanup(freshRows);

      for (const row of ordered) {
        options.signal?.throwIfAborted();
        const entry = parseEntry(row);

        if (!ensureClaimStillValid()) {
          pushBlocked(entry, "RECOVERY_CLAIM_LOST");
          continue;
        }

        // 3. Legacy rows or rows missing handlerVersion cannot be auto-recovered safely
        if (entry.legacy || !entry.handlerVersion) {
          pushBlocked(entry, "LEGACY_OR_MISSING_HANDLER_VERSION");
          continue;
        }

        // 5. Deployment ID guard (strict default: recorded deployment ID must match current deployment ID)
        if (!options.allowDeploymentMismatch && deploymentPolicy !== "none") {
          const currentDepId = options.expectedDeploymentId?.trim() || undefined;
          const journalDepId = entry.deploymentId?.trim() || undefined;
          if (journalDepId) {
            if (!currentDepId) {
              pushBlocked(entry, "MISSING_CURRENT_DEPLOYMENT_ID");
              continue;
            }
            if (journalDepId !== currentDepId) {
              pushBlocked(
                entry,
                `DEPLOYMENT_ID_MISMATCH:journal=${journalDepId},current=${currentDepId}`,
              );
              continue;
            }
          } else if (deploymentPolicy === "require" || currentDepId) {
            pushBlocked(entry, "MISSING_JOURNAL_DEPLOYMENT_ID");
            continue;
          }
        }

        // 6. Handler version compatibility check BEFORE acquiring/sending requests
        if (!options.registry.has(entry.kind)) {
          pushBlocked(entry, `NO_RESOURCE_HANDLER:${entry.kind}`);
          continue;
        }
        const handler = options.registry.resolve(entry.kind, entry.handlerVersion);
        if (!handler) {
          pushBlocked(
            entry,
            `INCOMPATIBLE_HANDLER_VERSION:${entry.kind}@${entry.handlerVersion}`,
          );
          continue;
        }

        // 7. Re-acquire & verify runtime identity context for this entry (passing effectiveSignal)
        let ctx: Ctx;
        try {
          const resolved = await options.resolveContext(entry, effectiveSignal);
          if (!resolved.ok) {
            pushBlocked(entry, resolved.reason);
            continue;
          }
          ctx = resolved.ctx;
        } catch (err) {
          if (claimLost || claimAbort.signal.aborted) {
            claimLost = true;
            pushBlocked(entry, "RECOVERY_CLAIM_LOST");
            continue;
          }
          pushBlocked(
            entry,
            err instanceof DiagnosticError
              ? `${err.code}:${err.message}`
              : `IDENTITY_RESOLUTION_FAILED:${err instanceof Error ? err.message : String(err)}`,
          );
          continue;
        }

        // Re-verify claim ownership right before network reconcile/delete
        if (!ensureClaimStillValid()) {
          pushBlocked(entry, "RECOVERY_CLAIM_LOST");
          continue;
        }

        // 8. Execute reconcile (if unbound) and cleanup + verifyAbsent OUTSIDE any SQLite transaction
        let cleanupInvoked = false;
        try {
          let targetResource: Resource | null = null;
          if (entry.resourceId === null || entry.resourceId === undefined) {
            const outcome: ReconcileOutcome = normalizeReconcileOutcome(
              await options.registry.reconcile(
                ctx,
                entry.kind,
                {
                  marker: entry.marker,
                  ownerRef: entry.ownerRef,
                  meta: entry.meta,
                },
                {
                  handlerVersion: entry.handlerVersion,
                  signal: effectiveSignal,
                },
              ),
            );
            if (outcome.status === "unknown") {
              if (claimLost || claimAbort.signal.aborted) {
                claimLost = true;
                pushBlocked(entry, "RECOVERY_CLAIM_LOST");
              } else {
                pushBlocked(entry, outcome.reason ?? "RECONCILE_UNKNOWN");
              }
              continue;
            }
            if (outcome.status === "absent") {
              const purged = purgeJournalIfClaimed(
                state,
                rawRun,
                claim.claimId,
                entry.marker,
                nowFn(),
              );
              if (!purged.ok) {
                claimLost = true;
                pushBlocked(entry, purged.reason);
                continue;
              }
              cleaned++;
              items.push({
                marker: entry.marker,
                kind: entry.kind,
                ownerRef: entry.ownerRef,
                resourceId: null,
                handlerVersion: entry.handlerVersion,
                deploymentId: entry.deploymentId ?? null,
                status: "cleaned",
                action: "absent",
              });
              continue;
            }
            targetResource = outcome.resource;
          } else {
            targetResource = {
              kind: entry.kind,
              id: entry.resourceId,
              ownerRef: entry.ownerRef,
            };
          }

          if (
            !targetResource.id ||
            targetResource.kind !== entry.kind ||
            targetResource.ownerRef !== entry.ownerRef
          ) {
            pushBlocked(entry, "RECONCILED_RESOURCE_MISMATCH");
            continue;
          }

          // Re-verify cancellation signal and claim ownership AFTER reconcile and right BEFORE calling cleanup!
          options.signal?.throwIfAborted();
          if (!ensureClaimStillValid()) {
            pushBlocked(entry, "RECOVERY_CLAIM_LOST");
            continue;
          }

          cleanupInvoked = true;
          await options.registry.cleanup(ctx, targetResource, {
            handlerVersion: entry.handlerVersion,
            meta: entry.meta,
            verifyTimeoutMs: options.verifyTimeoutMs,
            signal: effectiveSignal,
          });

          // 9. Re-confirm claim ownership atomically before purging journal
          const purged = purgeJournalIfClaimed(
            state,
            rawRun,
            claim.claimId,
            entry.marker,
            nowFn(),
          );
          if (!purged.ok) {
            claimLost = true;
            // Cleanup was already invoked externally; report unknown outcome rather than skipped
            pushFailed(entry, "RECOVERY_CLAIM_LOST_AFTER_CLEANUP", "unknown");
            continue;
          }
          cleaned++;
          items.push({
            marker: entry.marker,
            kind: entry.kind,
            ownerRef: entry.ownerRef,
            resourceId: targetResource.id,
            handlerVersion: entry.handlerVersion,
            deploymentId: entry.deploymentId ?? null,
            status: "cleaned",
            action: "deleted",
          });
        } catch (err) {
          if (options.signal?.aborted) {
            throw err;
          }
          const lostClaim =
            claimLost ||
            claimAbort.signal.aborted ||
            !isRecoveryClaimActive(state, rawRun, claim.claimId, nowFn());
          if (lostClaim) {
            claimLost = true;
            if (!claimAbort.signal.aborted) {
              claimAbort.abort(new DiagnosticError("RECOVERY_CLAIM_LOST"));
            }
            if (!cleanupInvoked) {
              pushBlocked(entry, "RECOVERY_CLAIM_LOST");
            } else {
              pushFailed(entry, "RECOVERY_CLAIM_LOST_DURING_CLEANUP", "unknown");
            }
            continue;
          }
          const reason =
            err instanceof DiagnosticError
              ? `${err.code}:${err.message}`
              : err instanceof Error
                ? err.message
                : String(err);
          pushFailed(entry, reason, cleanupInvoked ? "unknown" : "skipped");
        }
      }

      // 10. Release locks for this run only while still holding valid exclusive recovery ownership
      if (options.releaseResolvedRunLocks !== false && !claimLost) {
        const unlocked = unlockRunIfClaimed(
          state,
          rawRun,
          claim.claimId,
          nowFn(),
        );
        if (unlocked.ok) {
          releasedLocks += unlocked.released;
        }
      }
    } finally {
      clearInterval(renewTimer);
      try {
        releaseRecoveryClaim(state, rawRun, claim.claimId);
      } catch {
        // ignore if DB already closed
      }
    }
  }

  return {
    ok: blocked === 0 && failed === 0,
    total: items.length,
    cleaned,
    blocked,
    failed,
    releasedLocks,
    items,
  };
}
