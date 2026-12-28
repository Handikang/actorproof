import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import type {
  BatchCaseReport,
  BatchRunReport,
  CleanupVerification,
  DeployManifest,
  DocSnapshotMeta,
  EvidenceLevel,
  ExternalCoverageRow,
  ExternalCoverageStatus,
  ExternalCoverageSummary,
  StepStatus,
} from "../contracts.ts";
import type { FailureReport } from "./evidence.ts";
import { DiagnosticError } from "./runner.ts";

export type VerifyManifestOptions = {
  requireUiPc?: boolean;
  requireUiMobile?: boolean;
  allowDrift?: boolean;
};

export function loadDeployManifest(manifestPath: string): DeployManifest {
  const fullPath = resolve(manifestPath);
  if (!existsSync(fullPath)) {
    throw new DiagnosticError(
      "DEPLOY_MANIFEST_NOT_FOUND",
      `Deploy manifest not found: ${fullPath}`,
    );
  }
  try {
    return JSON.parse(readFileSync(fullPath, "utf8")) as DeployManifest;
  } catch (err) {
    throw new DiagnosticError(
      "DEPLOY_MANIFEST_INVALID",
      `Failed to parse deploy manifest ${fullPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function loadDocSnapshot(snapshotPath: string): DocSnapshotMeta {
  const fullPath = resolve(snapshotPath);
  if (!existsSync(fullPath)) {
    throw new DiagnosticError(
      "DOC_SNAPSHOT_NOT_FOUND",
      `Document snapshot not found: ${fullPath}`,
    );
  }
  try {
    const parsed = JSON.parse(readFileSync(fullPath, "utf8")) as Partial<DocSnapshotMeta>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.source !== "string") {
      throw new Error("missing required field: source");
    }
    const truncated =
      typeof parsed.truncated === "boolean" || parsed.truncated === "unknown"
        ? parsed.truncated
        : "unknown";
    return {
      source: parsed.source,
      method: parsed.method ?? "unknown",
      totalRows: parsed.totalRows,
      lastRowId: parsed.lastRowId,
      truncated,
      note: parsed.note,
      capturedAt: parsed.capturedAt,
      sha256: parsed.sha256,
    };
  } catch (err) {
    throw new DiagnosticError(
      "DOC_SNAPSHOT_INVALID",
      `Failed to parse document snapshot ${fullPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function commitMatches(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  const a = actual.trim().toLowerCase();
  const e = expected.trim().toLowerCase();
  if (!a || !e) return false;
  return a === e || a.startsWith(e) || e.startsWith(a);
}

export function verifyDeployManifest(
  manifest: DeployManifest | undefined,
  expectCommit?: string,
  options?: VerifyManifestOptions,
): void {
  if (manifest?.status === "deploying" || manifest?.status === "failed") {
    throw new DiagnosticError(
      "DEPLOY_NOT_READY",
      `Deploy manifest status is "${manifest.status}"; refusing to run against non-ready environment`,
    );
  }
  if (manifest?.migrationDrift?.drifted && !options?.allowDrift) {
    const detail = [
      ...(manifest.migrationDrift.modified ?? []).map((f) => `modified:${f}`),
      ...(manifest.migrationDrift.missing ?? []).map((f) => `missing:${f}`),
    ].join(", ");
    throw new DiagnosticError(
      "DEPLOY_MIGRATION_DRIFT",
      `Database migration drift detected in manifest${detail ? ` (${detail})` : ""}`,
    );
  }
  if (options?.requireUiPc && manifest?.ui?.pcAction === "skipped-stale") {
    throw new DiagnosticError(
      "DEPLOY_STALE_UI_PC",
      "Deployed PC UI is skipped-stale; rebuild or sync PC UI before running PC UI tests",
    );
  }
  if (options?.requireUiMobile && manifest?.ui?.mobileAction === "skipped-stale") {
    throw new DiagnosticError(
      "DEPLOY_STALE_UI_MOBILE",
      "Deployed Mobile UI is skipped-stale; rebuild or sync Mobile UI before running Mobile UI tests",
    );
  }

  if (!expectCommit?.trim()) return;
  if (!manifest) {
    throw new DiagnosticError(
      "DEPLOY_MANIFEST_REQUIRED",
      `--expect-commit (${expectCommit}) requires --manifest <path> to verify deployed revision`,
    );
  }
  if (!commitMatches(manifest.commitSha, expectCommit)) {
    throw new DiagnosticError(
      "DEPLOY_REVISION_MISMATCH",
      `Deployed commit (${manifest.commitSha ?? "unknown"}) does not match expected commit (${expectCommit})`,
    );
  }
  if (
    manifest.jarCommitSha &&
    manifest.jarAction === "reuse-stale-allowed" &&
    !commitMatches(manifest.jarCommitSha, expectCommit)
  ) {
    throw new DiagnosticError(
      "DEPLOY_STALE_JAR",
      `Deployed JAR commit (${manifest.jarCommitSha}) is stale vs expected (${expectCommit})`,
    );
  }
}

function resolveStatusFromStepStates(
  states: readonly StepStatus[],
): ExternalCoverageStatus {
  if (states.includes("failed")) return "FAILED";
  const hasPassed = states.includes("passed");
  const hasUnrun = states.includes("skipped") || states.includes("not_run");
  if (hasPassed && hasUnrun) return "PARTIAL";
  if (hasPassed) return "PASSED";
  if (states.includes("skipped")) return "SKIPPED";
  return "NOT_RUN";
}

function combineEvidenceLevels(
  levels: readonly (EvidenceLevel | undefined)[],
): EvidenceLevel | undefined {
  const unique = [...new Set(levels.filter((x): x is EvidenceLevel => Boolean(x)))];
  if (!unique.length) return undefined;
  if (unique.length === 1) return unique[0];
  return "mixed";
}

function combineCoverageStatuses(
  statuses: readonly ExternalCoverageStatus[],
): ExternalCoverageStatus {
  if (statuses.includes("FAILED")) return "FAILED";
  if (statuses.includes("PARTIAL")) return "PARTIAL";
  const hasPassed = statuses.includes("PASSED");
  const hasIncomplete = statuses.some(
    (s) => s === "SKIPPED" || s === "NOT_RUN" || s === "BLOCKED",
  );
  if (hasPassed && hasIncomplete) return "PARTIAL";
  if (hasPassed) return "PASSED";
  if (statuses.includes("BLOCKED")) return "BLOCKED";
  if (statuses.includes("SKIPPED")) return "SKIPPED";
  return "NOT_RUN";
}

export function normalizeCoverageSource(source: string, sheet?: string): string {
  const base = source.trim() || "-";
  const cleanSheet = sheet?.trim();
  if (!cleanSheet) return base;
  if (base.endsWith(`#${cleanSheet}`)) return base;
  return `${base}#${cleanSheet}`;
}

export function coverageKey(source: string, caseId: string, sheet?: string): string {
  return JSON.stringify([normalizeCoverageSource(source, sheet), caseId]);
}

export function computeExternalCoverage(
  cases: readonly BatchCaseReport[],
  docSource?: string,
): ExternalCoverageSummary | undefined {
  type Agg = {
    caseId: string;
    source: string;
    title: string;
    priority: string;
    autoCaseIds: string[];
    statuses: ExternalCoverageStatus[];
    cleanups: Array<BatchCaseReport["result"]["cleanup"]>;
    evidenceLevels: Array<EvidenceLevel | undefined>;
    evidences: string[];
    notes: string[];
  };
  const byKey = new Map<string, Agg>();
  const ambiguities: string[] = [];

  const touch = (
    source: string,
    caseId: string,
    defaults: { title: string; priority: string },
  ): Agg => {
    const normSource = normalizeCoverageSource(source);
    const k = coverageKey(normSource, caseId);
    let agg = byKey.get(k);
    if (!agg) {
      agg = {
        caseId,
        source: normSource,
        title: defaults.title,
        priority: defaults.priority,
        autoCaseIds: [],
        statuses: [],
        cleanups: [],
        evidenceLevels: [],
        evidences: [],
        notes: [],
      };
      byKey.set(k, agg);
    } else {
      if (agg.priority === "-" && defaults.priority !== "-") {
        agg.priority = defaults.priority;
      }
      if (!agg.title && defaults.title) {
        agg.title = defaults.title;
      }
    }
    return agg;
  };

  for (const c of cases) {
    const steps = c.steps ?? [];
    const normalizedRefs = (c.externalRefs ?? []).map((ref) => ({
      ref,
      source: normalizeCoverageSource(ref.source, ref.sheet),
      key: coverageKey(ref.source, ref.caseId, ref.sheet),
    }));
    const uniqueCaseSources = [...new Set(normalizedRefs.map((r) => r.source))];
    const refSourcesByCaseId = new Map<string, string[]>();
    for (const nr of normalizedRefs) {
      const list = refSourcesByCaseId.get(nr.ref.caseId) ?? [];
      if (!list.includes(nr.source)) list.push(nr.source);
      refSourcesByCaseId.set(nr.ref.caseId, list);
    }

    const stepStatesByKey = new Map<
      string,
      { source: string; caseId: string; states: StepStatus[] }
    >();
    const ambiguousKeys = new Map<string, string[]>();
    let anyStepHasExtRef = false;

    const addStepState = (source: string, caseId: string, status: StepStatus) => {
      const normSource = normalizeCoverageSource(source);
      const k = coverageKey(normSource, caseId);
      let entry = stepStatesByKey.get(k);
      if (!entry) {
        entry = { source: normSource, caseId, states: [] };
        stepStatesByKey.set(k, entry);
      }
      entry.states.push(status);
    };

    for (const s of steps) {
      if (s.externalRefs?.length) {
        anyStepHasExtRef = true;
        for (const extRef of s.externalRefs) {
          addStepState(
            normalizeCoverageSource(extRef.source, extRef.sheet),
            extRef.caseId,
            s.status,
          );
        }
      }
      for (const extId of s.externalCaseIds ?? []) {
        anyStepHasExtRef = true;
        const candidateSources = refSourcesByCaseId.get(extId) ?? [];
        if (candidateSources.length === 1) {
          addStepState(candidateSources[0], extId, s.status);
        } else if (candidateSources.length > 1) {
          const msg = `用例 ${c.id} 步骤 "${s.name}" 的裸编号 "${extId}" 同时匹配多个来源 (${candidateSources.join(", ")})，无法消歧；请改用结构化 externalRefs`;
          if (!ambiguities.includes(msg)) ambiguities.push(msg);
          for (const src of candidateSources) {
            const k = coverageKey(src, extId);
            const notes = ambiguousKeys.get(k) ?? [];
            if (!notes.includes(msg)) notes.push(msg);
            ambiguousKeys.set(k, notes);
          }
        } else if (uniqueCaseSources.length === 1) {
          addStepState(uniqueCaseSources[0], extId, s.status);
        } else if (uniqueCaseSources.length > 1) {
          const msg = `用例 ${c.id} 步骤 "${s.name}" 的裸编号 "${extId}" 未声明来源，且当前场景关联多个文档 (${uniqueCaseSources.join(", ")})，存在映射歧义`;
          if (!ambiguities.includes(msg)) ambiguities.push(msg);
          for (const src of uniqueCaseSources) {
            const k = coverageKey(src, extId);
            const notes = ambiguousKeys.get(k) ?? [];
            if (!notes.includes(msg)) notes.push(msg);
            ambiguousKeys.set(k, notes);
          }
        } else {
          addStepState(docSource ?? "-", extId, s.status);
        }
      }
    }

    const hadStepFailure = steps.some((s) => s.status === "failed");
    const seenInCase = new Set<string>();

    const record = (
      source: string,
      caseId: string,
      meta: { title: string; priority: string },
      status: ExternalCoverageStatus,
      notes?: readonly string[],
    ) => {
      const agg = touch(source, caseId, meta);
      if (!agg.autoCaseIds.includes(c.id)) agg.autoCaseIds.push(c.id);
      agg.statuses.push(status);
      agg.cleanups.push(c.result.cleanup);
      agg.evidenceLevels.push(c.evidenceLevel);
      if (
        c.evidencePath &&
        (status === "FAILED" || status === "BLOCKED") &&
        !agg.evidences.includes(c.evidencePath)
      ) {
        agg.evidences.push(c.evidencePath);
      }
      for (const note of notes ?? []) {
        if (note && !agg.notes.includes(note)) {
          agg.notes.push(note);
        }
      }
    };

    for (const nr of normalizedRefs) {
      seenInCase.add(nr.key);
      const ambigNotes = ambiguousKeys.get(nr.key);
      const mapped = stepStatesByKey.get(nr.key);
      let status: ExternalCoverageStatus;
      const notes: string[] = [];
      if (ambigNotes?.length) {
        status = "BLOCKED";
        notes.push(...ambigNotes);
      } else if (mapped?.states.length) {
        status = resolveStatusFromStepStates(mapped.states);
      } else if (steps.length > 0 && anyStepHasExtRef) {
        // Steps exist with explicit external references, but this planned ref never executed.
        if (c.result.outcome === "blocked") {
          status = "BLOCKED";
          notes.push("用例前置阻塞，未执行");
        } else if (hadStepFailure) {
          status = "SKIPPED";
          notes.push("前序步骤失败，未执行");
        } else {
          status = "NOT_RUN";
          notes.push("已声明但未执行对应检查步骤");
        }
      } else if (c.passed) {
        status = "PASSED";
      } else if (c.result.outcome === "blocked") {
        status = "BLOCKED";
      } else {
        status = "FAILED";
      }
      record(
        nr.source,
        nr.ref.caseId,
        {
          title: nr.ref.title ?? c.description ?? c.name,
          priority: nr.ref.priority ?? "-",
        },
        status,
        notes,
      );
    }

    for (const [k, mapped] of stepStatesByKey.entries()) {
      if (seenInCase.has(k)) continue;
      seenInCase.add(k);
      record(
        mapped.source,
        mapped.caseId,
        {
          title: c.description ?? c.name,
          priority: "-",
        },
        resolveStatusFromStepStates(mapped.states),
      );
    }

    // Ensure undeclared ambiguous step references still appear as BLOCKED rows so they are never silently dropped
    for (const [k, ambigNotes] of ambiguousKeys.entries()) {
      if (seenInCase.has(k)) continue;
      const [src, cid] = JSON.parse(k) as [string, string];
      record(
        src,
        cid,
        {
          title: c.description ?? c.name,
          priority: "-",
        },
        "BLOCKED",
        ambigNotes,
      );
    }
  }

  if (!byKey.size) return undefined;

  const rows: ExternalCoverageRow[] = [];
  let passed = 0;
  let failed = 0;
  let blocked = 0;
  let skipped = 0;
  let notRun = 0;
  let partial = 0;

  for (const agg of byKey.values()) {
    const status = combineCoverageStatuses(agg.statuses);
    const cleanup = agg.cleanups.includes("pending") ? "pending" : "clean";
    const evidenceLevel = combineEvidenceLevels(agg.evidenceLevels);
    if (status === "PASSED") passed++;
    else if (status === "FAILED") failed++;
    else if (status === "BLOCKED") blocked++;
    else if (status === "SKIPPED") skipped++;
    else if (status === "NOT_RUN") notRun++;
    else if (status === "PARTIAL") partial++;

    rows.push({
      caseId: agg.caseId,
      source: agg.source,
      title: agg.title,
      priority: agg.priority,
      autoCaseIds: agg.autoCaseIds,
      status,
      cleanup,
      ...(evidenceLevel ? { evidenceLevel } : {}),
      ...(agg.evidences.length ? { evidence: agg.evidences.join(", ") } : {}),
      ...(agg.notes.length ? { note: agg.notes.join("; ") } : {}),
    });
  }

  const total = rows.length;
  const executed = passed + failed + partial;
  const passRate =
    executed > 0 ? Math.round((passed / executed) * 1000) / 10 : null;
  const executedRate =
    total > 0 ? Math.round((executed / total) * 1000) / 10 : null;

  return {
    total,
    passed,
    failed,
    blocked,
    skipped,
    notRun,
    partial,
    passRate,
    executedRate,
    ...(ambiguities.length ? { ambiguities } : {}),
    rows,
  };
}

export function buildBatchReport(input: {
  batchId?: string;
  plugin: string;
  startedAt: number;
  finishedAt?: number;
  cases: readonly BatchCaseReport[];
  docSource?: string;
  docSnapshot?: DocSnapshotMeta;
  expectCommit?: string;
  manifest?: DeployManifest;
}): BatchRunReport {
  const finishedAt = input.finishedAt ?? Date.now();
  const total = input.cases.length;
  let passedCount = 0;
  let failedCount = 0;
  let blockedCount = 0;
  let cleanupPending = 0;
  let unmanagedWriteCases = 0;
  let unauditedWriteCases = 0;
  const evidenceSet = new Set<EvidenceLevel>();

  for (const item of input.cases) {
    if (item.result.cleanup === "pending") cleanupPending++;
    if (item.unmanagedWrites?.length) unmanagedWriteCases++;
    if (item.mode === "write" && item.cleanupAudit === "unaudited") {
      unauditedWriteCases++;
    }
    if (item.evidenceLevel) evidenceSet.add(item.evidenceLevel);
    if (item.passed) {
      passedCount++;
    } else if (item.result.outcome === "blocked") {
      blockedCount++;
    } else {
      failedCount++;
    }
  }

  const completed = passedCount + failedCount;
  const passRate =
    completed > 0 ? Math.round((passedCount / completed) * 1000) / 10 : null;

  const coverage = computeExternalCoverage(
    input.cases,
    input.docSource ?? input.docSnapshot?.source,
  );
  const coverageIncomplete = Boolean(
    input.docSnapshot && input.docSnapshot.truncated !== false,
  );
  const cleanupVerification: CleanupVerification =
    cleanupPending > 0
      ? "pending"
      : unmanagedWriteCases > 0 || unauditedWriteCases > 0
        ? "unverified"
        : "verified";
  const evidenceLevels = [...evidenceSet];

  const allExternalCovered =
    !coverage ||
    (coverage.failed === 0 &&
      coverage.blocked === 0 &&
      coverage.skipped === 0 &&
      coverage.notRun === 0 &&
      coverage.partial === 0 &&
      !(coverage.ambiguities && coverage.ambiguities.length > 0));

  return {
    schemaVersion: 2,
    batchId: input.batchId ?? randomUUID(),
    plugin: input.plugin,
    startedAt: new Date(input.startedAt).toISOString(),
    finishedAt: new Date(finishedAt).toISOString(),
    durationMs: Math.max(0, finishedAt - input.startedAt),
    ok:
      total > 0 &&
      passedCount === total &&
      cleanupPending === 0 &&
      cleanupVerification === "verified" &&
      !coverageIncomplete &&
      allExternalCovered,
    ...(input.docSource ? { docSource: input.docSource } : {}),
    ...(input.docSnapshot ? { docSnapshot: input.docSnapshot } : {}),
    ...(coverageIncomplete ? { coverageIncomplete: true } : {}),
    cleanupVerification,
    ...(evidenceLevels.length ? { evidenceLevels } : {}),
    ...(unmanagedWriteCases > 0 ? { unmanagedWriteCases } : {}),
    ...(unauditedWriteCases > 0 ? { unauditedWriteCases } : {}),
    ...(input.expectCommit ? { expectCommit: input.expectCommit } : {}),
    ...(input.manifest ? { manifest: input.manifest } : {}),
    ...(coverage ? { coverage } : {}),
    summary: {
      total,
      passed: passedCount,
      failed: failedCount,
      blocked: blockedCount,
      cleanupPending,
      passRate,
    },
    cases: [...input.cases],
  };
}

function mdCell(text: string | undefined | null): string {
  return (
    String(text ?? "-")
      .replace(/\|/g, "\\|")
      .replace(/\r?\n/g, " ")
      .trim() || "-"
  );
}

function outcomeBadge(item: BatchCaseReport): string {
  if (item.passed) return "PASSED";
  if (item.result.cleanup === "pending") {
    return `${item.result.outcome.toUpperCase()} (清理未完成)`;
  }
  return item.result.outcome.toUpperCase();
}

function readFailureDetails(evidencePath?: string): FailureReport | undefined {
  if (!evidencePath || !existsSync(evidencePath)) return undefined;
  try {
    return JSON.parse(readFileSync(evidencePath, "utf8")) as FailureReport;
  } catch {
    return undefined;
  }
}

export function renderBatchReportMarkdown(
  report: BatchRunReport,
  baseDir?: string,
): string {
  const lines: string[] = [];
  const overall = report.ok
    ? "通过 (PASSED)"
    : report.coverageIncomplete
      ? "未通过 - 文档快照不完整/被截断 (COVERAGE INCOMPLETE)"
      : report.summary.cleanupPending > 0
        ? "未通过 - 存在未清理资源 (CLEANUP PENDING)"
        : report.cleanupVerification === "unverified"
          ? "未通过 - 存在未受控写入 (CLEANUP UNVERIFIED)"
          : report.summary.failed > 0
            ? "未通过 (FAILED)"
            : report.coverage &&
                (report.coverage.skipped > 0 ||
                  report.coverage.notRun > 0 ||
                  report.coverage.partial > 0)
              ? "部分通过 (PARTIAL)"
              : "阻塞 (BLOCKED)";

  const unverifiedReasons: string[] = [];
  if (report.unmanagedWriteCases) {
    unverifiedReasons.push(`${report.unmanagedWriteCases} 条含未受控写入用例`);
  }
  if (report.unauditedWriteCases) {
    unverifiedReasons.push(`${report.unauditedWriteCases} 条未完成清理核查写入用例`);
  }
  const cleanupLabel =
    report.cleanupVerification === "pending"
      ? `待清理 (pending=${report.summary.cleanupPending})`
      : report.cleanupVerification === "unverified"
        ? `未核验 (unverified；存在 ${unverifiedReasons.join("、") || "未核验写入"})`
        : "已核验 (verified)";

  lines.push(`# ${report.plugin} 多账号端到端测试报告`);
  lines.push("");
  lines.push(`- **整体结论**：${overall}`);
  lines.push(`- **清理核验结论**：${cleanupLabel}`);
  if (report.evidenceLevels?.length) {
    lines.push(`- **验证等级**：\`${report.evidenceLevels.join(", ")}\``);
  }
  lines.push(`- **批次编号**：\`${report.batchId}\``);
  lines.push(
    `- **执行时间**：${report.startedAt} ~ ${report.finishedAt}（总耗时 ${report.durationMs} ms）`,
  );
  lines.push(
    `- **执行统计**：共 ${report.summary.total} 条｜通过 ${report.summary.passed}｜失败 ${report.summary.failed}｜阻塞 ${report.summary.blocked}｜清理未完成 ${report.summary.cleanupPending}｜通过率 ${report.summary.passRate === null ? "N/A" : `${report.summary.passRate}%`}`,
  );
  if (report.docSource) {
    lines.push(`- **用例来源**：\`${report.docSource}\``);
  }
  if (report.docSnapshot) {
    const snap = report.docSnapshot;
    const truncLabel =
      snap.truncated === false
        ? "完整（未截断）"
        : snap.truncated === true
          ? "⚠️ 已截断（覆盖不完整，禁止判全通过）"
          : "⚠️ 未知（未确认完整性，禁止判全通过）";
    lines.push(
      `- **文档快照完整性**：${truncLabel}｜方式 \`${snap.method ?? "unknown"}\`${snap.totalRows !== undefined ? `｜总行数 ${snap.totalRows}` : ""}${snap.lastRowId ? `｜末行 ${snap.lastRowId}` : ""}${snap.note ? `｜${snap.note}` : ""}`,
    );
  }
  if (report.expectCommit) {
    lines.push(`- **目标 Commit**：\`${report.expectCommit}\``);
  }
  lines.push("");

  if (report.manifest) {
    const m = report.manifest;
    lines.push("## 1. 部署环境指纹");
    lines.push("");
    lines.push("| 项目 | 值 |");
    lines.push("|---|---|");
    if (m.deploymentId) {
      lines.push(`| 部署 ID / 状态 | \`${mdCell(m.deploymentId)}\` / \`${mdCell(m.status ?? "ready")}\` |`);
    }
    if (m.verificationLevel) {
      lines.push(`| 验证级别 | \`${mdCell(m.verificationLevel)}\` |`);
    }
    lines.push(`| 目标分支 | \`${mdCell(m.branch)}\` |`);
    lines.push(`| 部署 Commit | \`${mdCell(m.commitSha)}\` |`);
    lines.push(
      `| JAR 来源与 Commit | \`${mdCell(m.jarAction)}\` / \`${mdCell(m.jarCommitSha)}\`${m.jarSourceVerified === false ? " (unverified)" : ""} |`,
    );
    lines.push(`| JAR SHA-256 | \`${mdCell(m.jarSha256)}\` |`);
    const driftText = m.migrationDrift?.drifted
      ? `⚠️ 漂移 (modified=${m.migrationDrift.modified?.length ?? 0}, missing=${m.migrationDrift.missing?.length ?? 0})`
      : "无漂移";
    lines.push(
      `| 最新 SQL 迁移 | ${mdCell(m.latestMigration)}（增量 ${m.incrementalMigrationCount ?? 0} 条｜${driftText}） |`,
    );
    const uiParts = [
      m.ui?.pcOrigin ? `PC=${m.ui.pcOrigin}${m.ui.pcAction ? ` (${m.ui.pcAction})` : ""}` : null,
      m.ui?.mobileOrigin
        ? `Mobile=${m.ui.mobileOrigin}${m.ui.mobileAction ? ` (${m.ui.mobileAction})` : ""}`
        : null,
    ].filter(Boolean);
    lines.push(
      `| 入口地址 / 前端 | \`${mdCell(m.entryOrigin)}\` / \`${mdCell(uiParts.length ? uiParts.join(", ") : m.ui?.pcOrigin)}\` |`,
    );
    if (m.features && Object.keys(m.features).length) {
      const featureText = Object.entries(m.features)
        .map(([k, v]) => `${k}=${v ? "on" : "off"}`)
        .join(", ");
      lines.push(`| 特性开关 | ${mdCell(featureText)} |`);
    }
    lines.push(`| 部署时间 | ${mdCell(m.deployedAt)} |`);
    lines.push("");
  }

  const coverage =
    report.coverage ??
    computeExternalCoverage(report.cases, report.docSource ?? report.docSnapshot?.source);
  const hasCoverage = Boolean(coverage && coverage.rows.length > 0);

  if (hasCoverage && coverage) {
    lines.push("## 2. 文档测试用例覆盖矩阵");
    lines.push("");
    lines.push(
      `> 文档项统计：共 ${coverage.total} 项｜通过 ${coverage.passed}｜失败 ${coverage.failed}｜部分通过 ${coverage.partial}｜跳过 ${coverage.skipped}｜未执行 ${coverage.notRun}｜阻塞 ${coverage.blocked}｜执行覆盖率 ${coverage.executedRate === null ? "N/A" : `${coverage.executedRate}%`}｜已执行通过率 ${coverage.passRate === null ? "N/A" : `${coverage.passRate}%`}`,
    );
    lines.push("");
    if (coverage.ambiguities?.length) {
      lines.push("> ⚠️ **检测到文档用例映射歧义**（以下项已阻塞，禁止自动归入通过）：");
      for (const amb of coverage.ambiguities) {
        lines.push(`> - ${mdCell(amb)}`);
      }
      lines.push("");
    }
    const uniqueSources = new Set(coverage.rows.map((r) => r.source));
    const showSourceColumn = uniqueSources.size > 1;
    if (showSourceColumn) {
      lines.push(
        "| 文档来源 | 文档用例号 | 优先级 | 用例标题 | 关联自动化用例 | 验证等级 | 结论 | 清理状态 | 证据 / 说明 |",
      );
      lines.push("|---|---|---|---|---|---|---|---|---|");
    } else {
      lines.push(
        "| 文档用例号 | 优先级 | 用例标题 | 关联自动化用例 | 验证等级 | 结论 | 清理状态 | 证据 / 说明 |",
      );
      lines.push("|---|---|---|---|---|---|---|---|");
    }
    for (const r of coverage.rows) {
      const evParts = [
        r.evidence ? `\`${r.evidence}\`` : null,
        r.note ? mdCell(r.note) : null,
      ].filter(Boolean);
      const cols = [
        ...(showSourceColumn ? [`\`${mdCell(r.source)}\``] : []),
        mdCell(r.caseId),
        mdCell(r.priority),
        mdCell(r.title),
        `\`${mdCell(r.autoCaseIds.join(", "))}\``,
        mdCell(r.evidenceLevel),
        mdCell(r.status),
        mdCell(r.cleanup),
        evParts.length ? evParts.join("；") : "-",
      ];
      lines.push(`| ${cols.join(" | ")} |`);
    }
    lines.push("");
  }

  lines.push(`## ${hasCoverage ? "3" : "2"}. 自动化用例执行明细`);
  lines.push("");
  lines.push(
    "| 用例 ID | 名称 | 模式 | 角色 | 验证等级 | 结论 | 清理 | 耗时(ms) | 失败/阻塞原因 |",
  );
  lines.push("|---|---|---|---|---|---|---|---|---|");
  for (const c of report.cases) {
    const cleanupFlags: string[] = [];
    if (c.unmanagedWrites?.length) {
      cleanupFlags.push(`未受控写入:${c.unmanagedWrites.length}`);
    }
    if (c.mode === "write" && c.cleanupAudit === "unaudited") {
      cleanupFlags.push("未核查清理范围");
    }
    const cleanupCell = cleanupFlags.length
      ? `${c.result.cleanup} (${cleanupFlags.join("；")})`
      : c.result.cleanup;
    lines.push(
      `| \`${mdCell(c.id)}\` | ${mdCell(c.name)} | ${mdCell(c.mode)} | ${mdCell(c.roles?.join(","))} | ${mdCell(c.evidenceLevel)} | ${mdCell(outcomeBadge(c))} | ${mdCell(cleanupCell)} | ${c.durationMs} | ${mdCell(c.result.reason)} |`,
    );
  }
  lines.push("");

  // Unmanaged or unaudited write details for strict verification transparency
  const unverifiedCases = report.cases.filter(
    (c) =>
      Boolean(c.unmanagedWrites?.length) ||
      (c.mode === "write" && c.cleanupAudit === "unaudited"),
  );
  if (unverifiedCases.length) {
    lines.push("### 清理未核验明细 (unverified)");
    lines.push("");
    lines.push("| 用例 ID | 名称 | 类型 | 涉及资源与原因 |");
    lines.push("|---|---|---|---|");
    for (const c of unverifiedCases) {
      if (c.unmanagedWrites?.length) {
        for (const item of c.unmanagedWrites) {
          lines.push(
            `| \`${mdCell(c.id)}\` | ${mdCell(c.name)} | 未受控写入 | ${mdCell(item)} |`,
          );
        }
      }
      if (c.mode === "write" && c.cleanupAudit === "unaudited") {
        lines.push(
          `| \`${mdCell(c.id)}\` | ${mdCell(c.name)} | 未完成清理核查 | 该写入用例尚未声明 cleanupAudit=audited，默认保持未核验 |`,
        );
      }
    }
    lines.push("");
  }

  // Step details if any case recorded steps
  const withSteps = report.cases.filter((c) => c.steps && c.steps.length > 0);
  if (withSteps.length) {
    lines.push("### 步骤级证据明细");
    lines.push("");
    for (const c of withSteps) {
      lines.push(`#### ${c.id} (${c.name})`);
      lines.push("");
      lines.push("| 步骤 ID | 步骤名称 | 映射用例号 | 状态 | 预期 | 实际 | 耗时(ms) |");
      lines.push("|---|---|---|---|---|---|---|");
      for (const s of c.steps ?? []) {
        const refLabels = [
          ...(s.externalRefs?.map(
            (r) => `${normalizeCoverageSource(r.source, r.sheet)}:${r.caseId}`,
          ) ?? []),
          ...(s.externalCaseIds ?? []),
        ];
        lines.push(
          `| \`${mdCell(s.id)}\` | ${mdCell(s.name)} | ${mdCell(refLabels.join(","))} | ${s.status.toUpperCase()} | ${mdCell(s.expected)} | ${mdCell(s.actual)} | ${s.durationMs} |`,
        );
      }
      lines.push("");
    }
  }

  // Failures / Blocked forensics section
  const nonPassed = report.cases.filter((c) => !c.passed);
  if (nonPassed.length) {
    lines.push(`## ${hasCoverage ? "4" : "3"}. 失败与阻塞取证详情`);
    lines.push("");
    for (const c of nonPassed) {
      lines.push(`### ${c.id} (${c.name}) — ${outcomeBadge(c)}`);
      lines.push("");
      lines.push(`- **运行 ID**：\`${c.result.runId}\``);
      lines.push(`- **原因码**：\`${c.result.reason ?? "-"}\``);
      lines.push(`- **清理状态**：\`${c.result.cleanup}\``);
      if (c.evidencePath) {
        const displayPath = baseDir
          ? relative(baseDir, c.evidencePath).replace(/\\/g, "/")
          : c.evidencePath;
        lines.push(`- **完整取证报告**：\`${displayPath}\``);
      }
      const detail = readFailureDetails(c.evidencePath);
      if (detail?.errors?.length) {
        lines.push("- **错误摘要**：");
        for (const e of detail.errors.slice(0, 5)) {
          lines.push(
            `  - \`[${e.stage}] ${e.code ?? e.name}\`: ${mdCell(e.message)}`,
          );
        }
      }
      const uiRoles = Object.entries(detail?.uiIssues ?? {});
      if (uiRoles.length) {
        lines.push("- **前端 UI 运行时异常**：");
        for (const [role, issues] of uiRoles) {
          for (const iss of issues.slice(0, 5)) {
            lines.push(`  - 角色 \`${role}\` \`[${iss.kind}]\`: ${mdCell(iss.detail)}`);
          }
        }
      }
      if (detail?.traces?.length) {
        lines.push("- **最近脱敏请求轨迹（末 5 条）**：");
        for (const t of detail.traces.slice(-5)) {
          lines.push(
            `  - \`[${t.role}] ${t.method} ${t.path}\` -> HTTP ${t.httpStatus ?? "ERR"} bizCode=${t.bizCode ?? "-"} (${t.durationMs}ms)${t.bizMsg ? ` ${mdCell(t.bizMsg)}` : ""}`,
          );
        }
      }
      const shots = detail?.screenshots ?? c.screenshots ?? [];
      if (shots.length) {
        lines.push("- **失败截图**：");
        for (const s of shots) {
          const displayShot = baseDir
            ? relative(baseDir, s).replace(/\\/g, "/")
            : s;
          lines.push(`  - \`${displayShot}\``);
        }
      }
      lines.push("");
    }
  }

  return lines.join("\n") + "\n";
}

export function writeBatchReports(
  report: BatchRunReport,
  targets: { jsonPath?: string; mdPath?: string },
): { jsonPath?: string; mdPath?: string } {
  const out: { jsonPath?: string; mdPath?: string } = {};
  if (targets.jsonPath) {
    const abs = resolve(targets.jsonPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, JSON.stringify(report, null, 2) + "\n", "utf8");
    out.jsonPath = abs;
  }
  if (targets.mdPath) {
    const abs = resolve(targets.mdPath);
    mkdirSync(dirname(abs), { recursive: true });
    const md = renderBatchReportMarkdown(report, dirname(abs));
    writeFileSync(abs, md, "utf8");
    out.mdPath = abs;
  }
  return out;
}
