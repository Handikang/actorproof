import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Result, StepExternalRef, StepRecord } from "../contracts.ts";
import type { UiIssue } from "../drivers/browser.ts";
import { DiagnosticError } from "./runner.ts";

export type TraceEntry = {
  timestamp: string;
  role: string;
  method: string;
  path: string;
  httpStatus?: number;
  bizCode?: string;
  bizMsg?: string;
  durationMs: number;
};

export type FailureErrorEntry = {
  stage: string;
  name: string;
  code?: string;
  message: string;
  stack?: string[];
};

export type FailureReport = {
  runId: string;
  caseId: string;
  caseName?: string;
  timestamp: string;
  result: Result;
  errors: FailureErrorEntry[];
  traces: TraceEntry[];
  steps?: StepRecord[];
  uiIssues: Record<string, readonly UiIssue[]>;
  screenshots: string[];
  unmanagedWrites?: string[];
};

export type ScreenshotTarget = {
  screenshot(opts: { path: string; fullPage?: boolean }): Promise<unknown>;
};

export type StepMeta = {
  id?: string;
  externalCaseIds?: readonly string[];
  externalRefs?: readonly StepExternalRef[];
  expected?: string;
};

export type PlannedStepSpec = {
  id?: string;
  name: string;
  externalCaseIds?: readonly string[];
  externalRefs?: readonly StepExternalRef[];
  expected?: string;
};

export function redactText(text: string, maxLen = 400): string {
  return text
    .replace(/\bBearer\s+[^\s"']+/gi, "Bearer [REDACTED]")
    .replace(
      /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*\b/g,
      "[REDACTED_JWT]",
    )
    .replace(
      /("?(?:access[_-]?token|refresh[_-]?token|id[_-]?token|token|password|passwd|secret|authorization|cookie|api[_-]?key|x-api-key|session[_-]?id)"?\s*:\s*")([^"]*)(")/gi,
      "$1[REDACTED]$3",
    )
    .replace(
      /(\b(?:access[_-]?token|refresh[_-]?token|id[_-]?token|token|password|passwd|secret|authorization|cookie|api[_-]?key|session[_-]?id)\s*[=:]\s*)(?!Bearer\b)(?!["'])[^\s&,"']+/gi,
      "$1[REDACTED]",
    )
    .slice(0, maxLen);
}

export function sanitizePath(rawPath: string): string {
  const [pathname, query] = rawPath.split("?");
  if (!query) return pathname;
  const params = new URLSearchParams(query);
  for (const key of params.keys()) {
    if (/(token|password|passwd|secret|auth|cookie|session|(?:^|[_-])key$|api[_-]?key)/i.test(key)) {
      params.set(key, "[REDACTED]");
    }
  }
  const qs = params.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

export class EvidenceCollector {
  private readonly maxTraces: number;
  private readonly traces: TraceEntry[] = [];
  private readonly errors: FailureErrorEntry[] = [];
  private readonly steps: StepRecord[] = [];
  private readonly plannedSteps: PlannedStepSpec[] = [];
  private readonly unmanagedWrites: string[] = [];
  private readonly uiIssues: Record<string, readonly UiIssue[]> = {};
  private stepSeq = 0;

  constructor(maxTraces = 20) {
    this.maxTraces = maxTraces;
  }

  planSteps(specs: readonly PlannedStepSpec[]): void {
    for (const s of specs) {
      this.plannedSteps.push({
        ...s,
        externalCaseIds: s.externalCaseIds ? [...s.externalCaseIds] : undefined,
        externalRefs: s.externalRefs
          ? s.externalRefs.map((r) => ({ ...r }))
          : undefined,
      });
    }
  }

  finalizeUnrunSteps(
    status: "skipped" | "not_run" = "skipped",
    reason = "前序步骤失败，未执行",
  ): void {
    if (!this.plannedSteps.length) return;
    const seenIds = new Set(this.steps.map((s) => s.id));
    const seenNames = new Set(this.steps.map((s) => s.name));
    for (const spec of this.plannedSteps) {
      if ((spec.id && seenIds.has(spec.id)) || seenNames.has(spec.name)) {
        continue;
      }
      const id = spec.id ?? `step-${++this.stepSeq}`;
      seenIds.add(id);
      seenNames.add(spec.name);
      this.recordStep({
        id,
        name: spec.name,
        externalCaseIds: spec.externalCaseIds,
        ...(spec.externalRefs?.length
          ? { externalRefs: spec.externalRefs.map((r) => ({ ...r })) }
          : {}),
        status,
        expected: spec.expected,
        actual: reason,
        durationMs: 0,
      });
    }
  }

  recordUnmanagedWrite(description: string): void {
    const clean = redactText(description, 200).trim();
    if (clean && !this.unmanagedWrites.includes(clean)) {
      this.unmanagedWrites.push(clean);
    }
  }

  getUnmanagedWrites(): readonly string[] {
    return [...this.unmanagedWrites];
  }

  recordTrace(entry: TraceEntry): void {
    this.traces.push({
      ...entry,
      path: sanitizePath(entry.path),
      bizMsg: entry.bizMsg ? redactText(entry.bizMsg, 200) : undefined,
    });
    if (this.traces.length > this.maxTraces) {
      this.traces.shift();
    }
  }

  recordError(stage: string, error: unknown): void {
    if (error instanceof Error) {
      this.errors.push({
        stage,
        name: error.name,
        code: error instanceof DiagnosticError ? error.code : undefined,
        message: redactText(error.message),
        stack: error.stack
          ? error.stack
              .split(/\r?\n/)
              .slice(0, 8)
              .map((line) => redactText(line, 240))
          : undefined,
      });
      return;
    }
    this.errors.push({
      stage,
      name: "UnknownError",
      message: redactText(String(error)),
    });
  }

  recordStep(step: StepRecord): void {
    this.steps.push({
      ...step,
      expected: step.expected ? redactText(step.expected, 200) : undefined,
      actual: step.actual ? redactText(step.actual, 200) : undefined,
    });
  }

  async step<T>(
    name: string,
    fn: () => Promise<T>,
    meta?: StepMeta,
  ): Promise<T> {
    const id = meta?.id ?? `step-${++this.stepSeq}`;
    const started = Date.now();
    try {
      const value = await fn();
      this.recordStep({
        id,
        name,
        externalCaseIds: meta?.externalCaseIds
          ? [...meta.externalCaseIds]
          : undefined,
        ...(meta?.externalRefs?.length
          ? { externalRefs: meta.externalRefs.map((r) => ({ ...r })) }
          : {}),
        status: "passed",
        expected: meta?.expected,
        actual:
          typeof value === "string" ||
          typeof value === "number" ||
          typeof value === "boolean"
            ? String(value)
            : undefined,
        durationMs: Math.max(0, Date.now() - started),
      });
      return value;
    } catch (err) {
      const errorCode =
        err instanceof DiagnosticError
          ? err.code
          : err instanceof Error
            ? err.name
            : "ERROR";
      const actual =
        err instanceof Error ? redactText(err.message, 200) : redactText(String(err), 200);
      this.recordStep({
        id,
        name,
        externalCaseIds: meta?.externalCaseIds
          ? [...meta.externalCaseIds]
          : undefined,
        ...(meta?.externalRefs?.length
          ? { externalRefs: meta.externalRefs.map((r) => ({ ...r })) }
          : {}),
        status: "failed",
        expected: meta?.expected,
        actual,
        durationMs: Math.max(0, Date.now() - started),
        errorCode,
      });
      throw err;
    }
  }

  getSteps(): readonly StepRecord[] {
    return [...this.steps];
  }

  getTraces(): readonly TraceEntry[] {
    return [...this.traces];
  }

  getErrors(): readonly FailureErrorEntry[] {
    return [...this.errors];
  }

  getUiIssues(): Record<string, readonly UiIssue[]> {
    return { ...this.uiIssues };
  }

  setUiIssues(role: string, issues: readonly UiIssue[]): void {
    if (issues.length) {
      this.uiIssues[role] = [...issues];
    }
  }

  async captureScreenshot(
    dir: string,
    role: string,
    page: ScreenshotTarget,
  ): Promise<string | undefined> {
    try {
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `ui-${role}.png`);
      await page.screenshot({ path: file, fullPage: true });
      return file;
    } catch {
      return undefined;
    }
  }

  async flush(meta: {
    runId: string;
    caseId: string;
    caseName?: string;
    result: Result;
    baseDir?: string;
    screenshots?: readonly string[];
  }): Promise<string> {
    const dir = join(meta.baseDir ?? ".state/failures", meta.runId);
    mkdirSync(dir, { recursive: true });
    const report: FailureReport = {
      runId: meta.runId,
      caseId: meta.caseId,
      caseName: meta.caseName,
      timestamp: new Date().toISOString(),
      result: meta.result,
      errors: [...this.errors],
      traces: [...this.traces],
      ...(this.steps.length ? { steps: [...this.steps] } : {}),
      uiIssues: { ...this.uiIssues },
      screenshots: [...(meta.screenshots ?? [])],
      ...(this.unmanagedWrites.length
        ? { unmanagedWrites: [...this.unmanagedWrites] }
        : {}),
    };
    const file = join(dir, "report.json");
    writeFileSync(file, JSON.stringify(report, null, 2), "utf8");
    return file;
  }
}

export function listFailures(
  baseDir = ".state/failures",
  limit = 10,
): Array<{
  runId: string;
  caseId: string;
  caseName?: string;
  timestamp: string;
  outcome: Result["outcome"];
  cleanup: Result["cleanup"];
  reason?: string;
  reportPath: string;
  screenshots: string[];
}> {
  if (!existsSync(baseDir)) return [];
  const items: Array<{
    runId: string;
    caseId: string;
    caseName?: string;
    timestamp: string;
    outcome: Result["outcome"];
    cleanup: Result["cleanup"];
    reason?: string;
    reportPath: string;
    screenshots: string[];
  }> = [];

  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const reportPath = join(baseDir, entry.name, "report.json");
    if (!existsSync(reportPath)) continue;
    try {
      const report = JSON.parse(readFileSync(reportPath, "utf8")) as FailureReport;
      items.push({
        runId: report.runId,
        caseId: report.caseId,
        caseName: report.caseName,
        timestamp: report.timestamp,
        outcome: report.result.outcome,
        cleanup: report.result.cleanup,
        reason: report.result.reason,
        reportPath,
        screenshots: report.screenshots ?? [],
      });
    } catch {
      // ignore malformed report files
    }
  }

  return items
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
    .slice(0, limit);
}
