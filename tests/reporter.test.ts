import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { EvidenceCollector, redactText } from "../core/evidence.ts";
import {
  buildBatchReport,
  loadDeployManifest,
  renderBatchReportMarkdown,
  verifyDeployManifest,
  writeBatchReports,
} from "../core/reporter.ts";
import { DiagnosticError } from "../core/runner.ts";
import type { DeployManifest } from "../contracts.ts";

test("redactText redacts JWT and quoted JSON secrets", () => {
  const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123signature";
  const redactedJwt = redactText(`token=${jwt}`);
  assert.ok(!redactedJwt.includes("eyJhbGci"));

  const jsonPayload = '{"accessToken": "secret-val-1", "refresh_token":"secret-val-2", "name":"ok"}';
  const redactedJson = redactText(jsonPayload);
  assert.ok(!redactedJson.includes("secret-val-1"));
  assert.ok(!redactedJson.includes("secret-val-2"));
  assert.ok(redactedJson.includes('"name":"ok"'));
});

test("EvidenceCollector.step records duration, externalCaseIds, and failure code", async () => {
  const ev = new EvidenceCollector();
  const val = await ev.step(
    "create project",
    async () => "proj-1",
    { externalCaseIds: ["TC-001"], expected: "project created" },
  );
  assert.equal(val, "proj-1");

  await assert.rejects(
    ev.step(
      "check denied",
      async () => {
        throw new DiagnosticError("EXPECTED_DENIED", "got 200 Bearer xyz");
      },
      { externalCaseIds: ["TC-002"], expected: "404 denied" },
    ),
    /EXPECTED_DENIED|got 200/,
  );

  const steps = ev.getSteps();
  assert.equal(steps.length, 2);
  assert.equal(steps[0].status, "passed");
  assert.equal(steps[0].actual, "proj-1");
  assert.deepEqual(steps[0].externalCaseIds, ["TC-001"]);
  assert.equal(steps[1].status, "failed");
  assert.equal(steps[1].errorCode, "EXPECTED_DENIED");
  assert.ok(!String(steps[1].actual).includes("xyz"));
});

test("verifyDeployManifest validates commit prefix and detects stale JAR", () => {
  const manifest: DeployManifest = {
    branch: "feature/demo",
    commitSha: "47868b30ad8f1017eca7246caefbfbb569c743fb",
    jarAction: "cache-hit",
    jarCommitSha: "47868b30ad8f1017eca7246caefbfbb569c743fb",
  };
  verifyDeployManifest(manifest, "47868b3");
  verifyDeployManifest(manifest, manifest.commitSha);

  assert.throws(
    () => verifyDeployManifest(undefined, "47868b3"),
    (e: unknown) => e instanceof DiagnosticError && e.code === "DEPLOY_MANIFEST_REQUIRED",
  );
  assert.throws(
    () => verifyDeployManifest(manifest, "deadbeef"),
    (e: unknown) => e instanceof DiagnosticError && e.code === "DEPLOY_REVISION_MISMATCH",
  );
  assert.throws(
    () =>
      verifyDeployManifest(
        {
          ...manifest,
          jarAction: "reuse-stale-allowed",
          jarCommitSha: "1111111111111111111111111111111111111111",
        },
        "47868b3",
      ),
    (e: unknown) => e instanceof DiagnosticError && e.code === "DEPLOY_STALE_JAR",
  );
});

test("buildBatchReport & writeBatchReports render Chinese markdown with external case matrix and failure forensics", async () => {
  const dir = mkdtempSync(join(tmpdir(), "actorproof-report-"));
  try {
    const manifestFile = join(dir, "deploy-manifest.json");
    writeFileSync(
      manifestFile,
      JSON.stringify({
        branch: "release/v2.0.0",
        commitSha: "abcdef1234567890",
        jarAction: "maven-build",
        jarCommitSha: "abcdef1234567890",
        jarSha256: "sha256-demo",
        incrementalMigrationCount: 12,
        latestMigration: "0042_add_items_table.sql",
        entryOrigin: "http://127.0.0.1:8080",
        features: { previewBridge: true },
        ui: { pcOrigin: "http://127.0.0.1:5173" },
        deployedAt: "2026-12-25T10:00:00+08:00",
      }),
    );
    const manifest = loadDeployManifest(manifestFile);

    const failPath = join(dir, "failures", "run-2", "report.json");
    const ev = new EvidenceCollector();
    ev.recordTrace({
      timestamp: "2026-12-25T10:00:01Z",
      role: "B",
      method: "GET",
      path: "/api/v1/projects/1?token=secret",
      httpStatus: 200,
      bizCode: "200",
      durationMs: 12,
    });
    ev.recordError("scenario", new DiagnosticError("EXPECTED_DENIED", "non-member got 200"));
    ev.setUiIssues("B", [{ kind: "console", detail: "Uncaught error" }]);
    await ev.flush({
      runId: "run-2",
      caseId: "CASE-2",
      caseName: "member-isolation",
      result: {
        outcome: "failed",
        cleanup: "clean",
        runId: "run-2",
        attempt: 1,
        reason: "scenario:EXPECTED_DENIED",
      },
      baseDir: join(dir, "failures"),
      screenshots: [join(dir, "failures", "run-2", "ui-B.png")],
    });

    const report = buildBatchReport({
      plugin: "demo-saas",
      startedAt: Date.now() - 500,
      docSource: "tracker:SUITE-1",
      expectCommit: "abcdef12",
      manifest,
      cases: [
        {
          id: "CASE-1",
          name: "create-project",
          mode: "write",
          roles: ["A"],
          externalRefs: [
            { source: "tracker:SUITE-1", caseId: "TC-001", title: "创建项目", priority: "P0" },
          ],
          passed: true,
          durationMs: 120,
          result: { outcome: "passed", cleanup: "clean", runId: "run-1", attempt: 1 },
          steps: [
            {
              id: "step-1",
              name: "A 创建项目",
              externalCaseIds: ["TC-001"],
              status: "passed",
              expected: "200",
              actual: "proj-1",
              durationMs: 100,
            },
          ],
        },
        {
          id: "CASE-2",
          name: "member-isolation",
          mode: "write",
          roles: ["A", "B"],
          externalRefs: [
            { source: "tracker:SUITE-1", caseId: "TC-002", title: "权限隔离", priority: "P0" },
          ],
          passed: false,
          durationMs: 240,
          result: {
            outcome: "failed",
            cleanup: "clean",
            runId: "run-2",
            attempt: 1,
            reason: "scenario:EXPECTED_DENIED",
          },
          evidencePath: failPath,
          steps: [
            {
              id: "step-1",
              name: "B 越权访问",
              externalCaseIds: ["TC-002"],
              status: "failed",
              expected: "404",
              actual: "non-member got 200",
              durationMs: 80,
              errorCode: "EXPECTED_DENIED",
            },
          ],
        },
      ],
    });

    assert.equal(report.ok, false);
    assert.equal(report.summary.total, 2);
    assert.equal(report.summary.passed, 1);
    assert.equal(report.summary.failed, 1);
    assert.equal(report.summary.passRate, 50);

    const out = writeBatchReports(report, {
      jsonPath: join(dir, "reports", "batch.json"),
      mdPath: join(dir, "reports", "batch.md"),
    });
    assert.ok(out.jsonPath && existsSync(out.jsonPath));
    assert.ok(out.mdPath && existsSync(out.mdPath));

    const md = readFileSync(out.mdPath!, "utf8");
    assert.ok(md.includes("部署环境指纹"));
    assert.ok(md.includes("文档测试用例覆盖矩阵"));
    assert.ok(md.includes("TC-001"));
    assert.ok(md.includes("TC-002"));
    assert.ok(md.includes("EXPECTED_DENIED"));
    assert.ok(md.includes("ui-B.png"));
    assert.ok(!md.includes("token=secret"));
    assert.equal(renderBatchReportMarkdown(report).includes("release/v2.0.0"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI run supports --manifest, --expect-commit, --report-json and --report-md end-to-end", () => {
  const dir = mkdtempSync(join(tmpdir(), "actorproof-cli-rep-"));
  try {
    const manifestPath = join(dir, "deploy-manifest.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({
        branch: "main",
        commitSha: "1234567890abcdef",
        jarAction: "cache-hit",
        jarCommitSha: "1234567890abcdef",
      }),
    );
    const jsonPath = join(dir, "out.json");
    const mdPath = join(dir, "out.md");

    execFileSync(
      process.execPath,
      [
        resolve("core/cli.ts"),
        "run",
        "demo-saas",
        "approve",
        "--manifest",
        manifestPath,
        "--expect-commit",
        "12345678",
        "--doc-source",
        "tracker:DEMO",
        "--report-json",
        jsonPath,
        "--report-md",
        mdPath,
      ],
      { encoding: "utf8" },
    );

    assert.ok(existsSync(jsonPath));
    assert.ok(existsSync(mdPath));
    const parsed = JSON.parse(readFileSync(jsonPath, "utf8"));
    assert.equal(parsed.ok, true);
    assert.equal(parsed.docSource, "tracker:DEMO");
    assert.equal(parsed.manifest.commitSha, "1234567890abcdef");
    assert.equal(parsed.cases.length, 1);

    // Mismatched commit must fail fast with non-zero exit code
    assert.throws(() =>
      execFileSync(
        process.execPath,
        [
          resolve("core/cli.ts"),
          "run",
          "demo-saas",
          "DEMO-001",
          "--manifest",
          manifestPath,
          "--expect-commit",
          "ffffffff",
        ],
        { encoding: "utf8", stdio: "pipe" },
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
