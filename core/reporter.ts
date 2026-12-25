import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import type {
  BatchCaseReport,
  BatchRunReport,
  DeployManifest,
} from "../contracts.ts";
import type { FailureReport } from "./evidence.ts";
import { DiagnosticError } from "./runner.ts";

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
): void {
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

export function buildBatchReport(input: {
  batchId?: string;
  plugin: string;
  startedAt: number;
  finishedAt?: number;
  cases: readonly BatchCaseReport[];
  docSource?: string;
  expectCommit?: string;
  manifest?: DeployManifest;
}): BatchRunReport {
  const finishedAt = input.finishedAt ?? Date.now();
  const total = input.cases.length;
  let passedCount = 0;
  let failedCount = 0;
  let blockedCount = 0;
  let cleanupPending = 0;

  for (const item of input.cases) {
    if (item.result.cleanup === "pending") cleanupPending++;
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

  return {
    batchId: input.batchId ?? randomUUID(),
    plugin: input.plugin,
    startedAt: new Date(input.startedAt).toISOString(),
    finishedAt: new Date(finishedAt).toISOString(),
    durationMs: Math.max(0, finishedAt - input.startedAt),
    ok: total > 0 && passedCount === total && cleanupPending === 0,
    ...(input.docSource ? { docSource: input.docSource } : {}),
    ...(input.expectCommit ? { expectCommit: input.expectCommit } : {}),
    ...(input.manifest ? { manifest: input.manifest } : {}),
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
  return String(text ?? "-")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim() || "-";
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
    : report.summary.cleanupPending > 0
      ? "未通过 - 存在未清理资源 (CLEANUP PENDING)"
      : report.summary.failed > 0
        ? "未通过 (FAILED)"
        : "阻塞 (BLOCKED)";

  lines.push(`# ${report.plugin} 多账号端到端测试报告`);
  lines.push("");
  lines.push(`- **整体结论**：${overall}`);
  lines.push(`- **批次编号**：\`${report.batchId}\``);
  lines.push(`- **执行时间**：${report.startedAt} ~ ${report.finishedAt}（总耗时 ${report.durationMs} ms）`);
  lines.push(
    `- **执行统计**：共 ${report.summary.total} 条｜通过 ${report.summary.passed}｜失败 ${report.summary.failed}｜阻塞 ${report.summary.blocked}｜清理未完成 ${report.summary.cleanupPending}｜通过率 ${report.summary.passRate === null ? "N/A" : `${report.summary.passRate}%`}`,
  );
  if (report.docSource) {
    lines.push(`- **用例来源**：\`${report.docSource}\``);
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
    lines.push(`| 目标分支 | \`${mdCell(m.branch)}\` |`);
    lines.push(`| 部署 Commit | \`${mdCell(m.commitSha)}\` |`);
    lines.push(`| JAR 来源与 Commit | \`${mdCell(m.jarAction)}\` / \`${mdCell(m.jarCommitSha)}\` |`);
    lines.push(`| JAR SHA-256 | \`${mdCell(m.jarSha256)}\` |`);
    lines.push(`| 最新 SQL 迁移 | ${mdCell(m.latestMigration)}（增量 ${m.incrementalMigrationCount ?? 0} 条） |`);
    lines.push(`| 入口地址 / 前端 | \`${mdCell(m.entryOrigin)}\` / \`${mdCell(m.ui?.pcOrigin)}\` |`);
    if (m.features && Object.keys(m.features).length) {
      const featureText = Object.entries(m.features)
        .map(([k, v]) => `${k}=${v ? "on" : "off"}`)
        .join(", ");
      lines.push(`| 特性开关 | ${mdCell(featureText)} |`);
    }
    lines.push(`| 部署时间 | ${mdCell(m.deployedAt)} |`);
    lines.push("");
  }

  // External test case mapping (e.g. spreadsheet / tracker case IDs)
  type ExternalRow = {
    caseId: string;
    source: string;
    title: string;
    priority: string;
    autoCaseId: string;
    status: string;
    cleanup: string;
    evidence: string;
  };
  const externalRows: ExternalRow[] = [];
  for (const c of report.cases) {
    const stepByExt = new Map<string, "passed" | "failed" | "skipped">();
    for (const s of c.steps ?? []) {
      for (const extId of s.externalCaseIds ?? []) {
        const prev = stepByExt.get(extId);
        if (s.status === "failed" || !prev) {
          stepByExt.set(extId, s.status);
        }
      }
    }
    const seen = new Set<string>();
    for (const ref of c.externalRefs ?? []) {
      seen.add(ref.caseId);
      const stepState = stepByExt.get(ref.caseId);
      const status = stepState
        ? stepState.toUpperCase()
        : outcomeBadge(c);
      externalRows.push({
        caseId: ref.caseId,
        source: ref.source,
        title: ref.title ?? c.description ?? c.name,
        priority: ref.priority ?? "-",
        autoCaseId: c.id,
        status,
        cleanup: c.result.cleanup,
        evidence: c.evidencePath ? `\`${c.evidencePath}\`` : "-",
      });
    }
    for (const [extId, stepState] of stepByExt.entries()) {
      if (seen.has(extId)) continue;
      externalRows.push({
        caseId: extId,
        source: report.docSource ?? "-",
        title: c.description ?? c.name,
        priority: "-",
        autoCaseId: c.id,
        status: stepState.toUpperCase(),
        cleanup: c.result.cleanup,
        evidence: c.evidencePath ? `\`${c.evidencePath}\`` : "-",
      });
    }
  }

  if (externalRows.length) {
    lines.push("## 2. 文档测试用例覆盖矩阵");
    lines.push("");
    lines.push("| 文档用例号 | 优先级 | 用例标题 | 关联自动化用例 | 结论 | 清理状态 | 证据 |");
    lines.push("|---|---|---|---|---|---|---|");
    for (const r of externalRows) {
      lines.push(
        `| ${mdCell(r.caseId)} | ${mdCell(r.priority)} | ${mdCell(r.title)} | \`${mdCell(r.autoCaseId)}\` | ${mdCell(r.status)} | ${mdCell(r.cleanup)} | ${r.evidence} |`,
      );
    }
    lines.push("");
  }

  lines.push(`## ${externalRows.length ? "3" : "2"}. 自动化用例执行明细`);
  lines.push("");
  lines.push("| 用例 ID | 名称 | 模式 | 角色 | 结论 | 清理 | 耗时(ms) | 失败/阻塞原因 |");
  lines.push("|---|---|---|---|---|---|---|---|");
  for (const c of report.cases) {
    lines.push(
      `| \`${mdCell(c.id)}\` | ${mdCell(c.name)} | ${mdCell(c.mode)} | ${mdCell(c.roles?.join(","))} | ${mdCell(outcomeBadge(c))} | ${mdCell(c.result.cleanup)} | ${c.durationMs} | ${mdCell(c.result.reason)} |`,
    );
  }
  lines.push("");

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
        lines.push(
          `| \`${mdCell(s.id)}\` | ${mdCell(s.name)} | ${mdCell(s.externalCaseIds?.join(","))} | ${s.status.toUpperCase()} | ${mdCell(s.expected)} | ${mdCell(s.actual)} | ${s.durationMs} |`,
        );
      }
      lines.push("");
    }
  }

  // Failures / Blocked forensics section
  const nonPassed = report.cases.filter((c) => !c.passed);
  if (nonPassed.length) {
    lines.push(`## ${externalRows.length ? "4" : "3"}. 失败与阻塞取证详情`);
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
