import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Result } from "../contracts.ts";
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
  uiIssues: Record<string, readonly UiIssue[]>;
  screenshots: string[];
};

export type ScreenshotTarget = {
  screenshot(opts: { path: string; fullPage?: boolean }): Promise<unknown>;
};

export function redactText(text: string, maxLen = 400): string {
  return text
    .replace(/\bBearer\s+[^\s"']+/gi, "Bearer [REDACTED]")
    .replace(
      /(\b(?:token|password|secret|authorization|cookie|apiKey)\s*[=:]\s*)(?!Bearer\b)[^\s&,"']+/gi,
      "$1[REDACTED]",
    )
    .slice(0, maxLen);
}

export function sanitizePath(rawPath: string): string {
  const [pathname, query] = rawPath.split("?");
  if (!query) return pathname;
  const params = new URLSearchParams(query);
  for (const key of params.keys()) {
    if (/(token|password|secret|auth|cookie|key)/i.test(key)) {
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
  private readonly uiIssues: Record<string, readonly UiIssue[]> = {};

  constructor(maxTraces = 20) {
    this.maxTraces = maxTraces;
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
      uiIssues: { ...this.uiIssues },
      screenshots: [...(meta.screenshots ?? [])],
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
