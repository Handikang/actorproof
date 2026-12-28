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
import { purgeJournal, unlockRun, type State } from "./state.ts";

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

export type RecoverJournalOptions<Ctx = unknown> = {
  target: Pick<Target, "project" | "environment" | "origin">;
  registry: ResourceRegistry<Ctx>;
  /** Resolves a verified runtime context for the given persisted entry; throw or return `{ ok: false, reason }` to block safely. */
  resolveContext(
    entry: JournalEntry,
  ): Promise<
    | { ok: true; ctx: Ctx }
    | { ok: false; reason: string }
  >;
  expectedDeploymentId?: string;
  allowDeploymentMismatch?: boolean;
  runMatch?: string;
  verifyTimeoutMs?: number;
  releaseResolvedRunLocks?: boolean;
  signal?: AbortSignal;
};

/**
 * Cross-process journal recovery engine.
 * Reads persisted `journal` + `journal_meta` rows, verifies target environment,
 * deployment ID, handler version compatibility, and owner identity before issuing
 * any reconcile or delete request. Any mismatch or missing metadata blocks safely
 * with ZERO delete requests and preserves the original journal row.
 */
export async function recoverPendingJournal<Ctx>(
  state: State,
  options: RecoverJournalOptions<Ctx>,
): Promise<JournalRecoveryReport> {
  const rows = state.db
    .prepare(
      `SELECT j.rowid, j.marker, j.run, j.kind, j.owner, j.resource,
              m.handler_version, m.deployment_id, m.depends_on, m.meta, m.created_at
       FROM journal j
       LEFT JOIN journal_meta m ON m.marker = j.marker
       ORDER BY j.rowid DESC`,
    )
    .all() as PersistedRow[];

  const filtered = options.runMatch
    ? rows.filter((r) => matchesRunFilter(r.run, options.runMatch!))
    : rows;
  const ordered = sortJournalForCleanup(filtered);

  const items: JournalRecoveryItem[] = [];
  const touchedRuns = new Set<string>();
  let cleaned = 0;
  let blocked = 0;
  let failed = 0;

  for (const row of ordered) {
    options.signal?.throwIfAborted();
    const entry = parseEntry(row);
    const parsedRun = parseRunKey(row.run);
    touchedRuns.add(row.run);

    const recordBlocked = (reason: string) => {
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

    // 1. Target project / environment / origin must strictly match
    if (!parsedRun) {
      recordBlocked("MALFORMED_RUN_KEY");
      continue;
    }
    if (
      parsedRun.project !== options.target.project ||
      parsedRun.environment !== options.target.environment ||
      parsedRun.origin !== options.target.origin
    ) {
      recordBlocked(
        `TARGET_ENV_MISMATCH:journal=${parsedRun.project}/${parsedRun.environment}/${parsedRun.origin},current=${options.target.project}/${options.target.environment}/${options.target.origin}`,
      );
      continue;
    }

    // 2. Legacy rows or rows missing handlerVersion cannot be auto-recovered safely
    if (entry.legacy || !entry.handlerVersion) {
      recordBlocked("LEGACY_OR_MISSING_HANDLER_VERSION");
      continue;
    }

    // 3. Deployment ID guard (when caller specifies an active deployment)
    if (options.expectedDeploymentId && !options.allowDeploymentMismatch) {
      if (!entry.deploymentId) {
        recordBlocked("MISSING_DEPLOYMENT_ID");
        continue;
      }
      if (entry.deploymentId !== options.expectedDeploymentId) {
        recordBlocked(
          `DEPLOYMENT_ID_MISMATCH:journal=${entry.deploymentId},current=${options.expectedDeploymentId}`,
        );
        continue;
      }
    }

    // 4. Handler version compatibility check BEFORE acquiring/sending requests
    if (!options.registry.has(entry.kind)) {
      recordBlocked(`NO_RESOURCE_HANDLER:${entry.kind}`);
      continue;
    }
    const handler = options.registry.resolve(entry.kind, entry.handlerVersion);
    if (!handler) {
      recordBlocked(
        `INCOMPATIBLE_HANDLER_VERSION:${entry.kind}@${entry.handlerVersion}`,
      );
      continue;
    }

    // 5. Re-acquire & verify runtime identity context for this entry
    let ctx: Ctx;
    try {
      const resolved = await options.resolveContext(entry);
      if (!resolved.ok) {
        recordBlocked(resolved.reason);
        continue;
      }
      ctx = resolved.ctx;
    } catch (err) {
      recordBlocked(
        err instanceof DiagnosticError
          ? `${err.code}:${err.message}`
          : `IDENTITY_RESOLUTION_FAILED:${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    // 6. Execute reconcile (if unbound) and cleanup + verifyAbsent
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
            { handlerVersion: entry.handlerVersion },
          ),
        );
        if (outcome.status === "unknown") {
          recordBlocked(outcome.reason ?? "RECONCILE_UNKNOWN");
          continue;
        }
        if (outcome.status === "absent") {
          purgeJournal(state, entry.marker);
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
        recordBlocked("RECONCILED_RESOURCE_MISMATCH");
        continue;
      }

      await options.registry.cleanup(ctx, targetResource, {
        handlerVersion: entry.handlerVersion,
        meta: entry.meta,
        verifyTimeoutMs: options.verifyTimeoutMs,
        signal: options.signal,
      });
      purgeJournal(state, entry.marker);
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
      failed++;
      const reason =
        err instanceof DiagnosticError
          ? `${err.code}:${err.message}`
          : err instanceof Error
            ? err.message
            : String(err);
      items.push({
        marker: entry.marker,
        kind: entry.kind,
        ownerRef: entry.ownerRef,
        resourceId: entry.resourceId ?? null,
        handlerVersion: entry.handlerVersion,
        deploymentId: entry.deploymentId ?? null,
        status: "failed",
        action: "skipped",
        reason,
      });
    }
  }

  let releasedLocks = 0;
  if (options.releaseResolvedRunLocks !== false) {
    for (const rawRun of touchedRuns) {
      const remaining = state.db
        .prepare("SELECT COUNT(*) AS cnt FROM journal WHERE run=?")
        .get(rawRun) as { cnt: number };
      if (Number(remaining?.cnt ?? 1) === 0) {
        try {
          releasedLocks += unlockRun(state, rawRun, false).released;
        } catch {
          // ignore if locks already released or concurrent
        }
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
