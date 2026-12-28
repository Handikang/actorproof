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
  computeExternalCoverage,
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

test("external coverage marks unexecuted subsequent refs as SKIPPED instead of FAILED, and guards truncated doc snapshots", () => {
  const cases = [
    {
      id: "AUTO-1",
      name: "multi-step",
      mode: "write" as const,
      roles: ["A"],
      evidenceLevel: "api" as const,
      externalRefs: [
        { source: "doc:1", caseId: "Row-1", title: "第一步", priority: "P0" },
        { source: "doc:1", caseId: "Row-2", title: "第二步失败", priority: "P0" },
        { source: "doc:1", caseId: "Row-3", title: "后续未执行", priority: "P0" },
      ],
      passed: false,
      durationMs: 100,
      result: {
        outcome: "failed" as const,
        cleanup: "clean" as const,
        runId: "r-1",
        attempt: 1,
        reason: "scenario:STEP2_ERR",
      },
      steps: [
        {
          id: "step-1",
          name: "Row-1",
          externalCaseIds: ["Row-1"],
          status: "passed" as const,
          durationMs: 20,
        },
        {
          id: "step-2",
          name: "Row-2",
          externalCaseIds: ["Row-2"],
          status: "failed" as const,
          errorCode: "STEP2_ERR",
          durationMs: 30,
        },
      ],
    },
  ];

  const cov = computeExternalCoverage(cases, "doc:1")!;
  assert.equal(cov.passed, 1);
  assert.equal(cov.failed, 1);
  assert.equal(cov.skipped, 1);
  assert.equal(cov.rows.find((r) => r.caseId === "Row-3")?.status, "SKIPPED");

  // Truncated doc snapshot must prevent overall ok=true even when executed cases pass
  const truncatedReport = buildBatchReport({
    plugin: "demo",
    startedAt: Date.now() - 10,
    docSnapshot: {
      source: "doc:1",
      method: "mcp",
      totalRows: 103,
      lastRowId: "Row-103",
      truncated: true,
    },
    cases: [
      {
        id: "AUTO-OK",
        name: "ok-case",
        mode: "read",
        evidenceLevel: "ui-mock",
        passed: true,
        durationMs: 10,
        result: { outcome: "passed", cleanup: "clean", runId: "r-2", attempt: 1 },
      },
    ],
  });
  assert.equal(truncatedReport.coverageIncomplete, true);
  assert.equal(truncatedReport.ok, false);
  const md = renderBatchReportMarkdown(truncatedReport);
  assert.ok(md.includes("已截断"));
  assert.ok(md.includes("ui-mock"));

  // Unmanaged writes downgrade cleanupVerification to unverified, list concrete details in MD, and fail strict ok
  const unmanagedReport = buildBatchReport({
    plugin: "demo",
    startedAt: Date.now() - 10,
    cases: [
      {
        id: "AUTO-UNM",
        name: "unmanaged",
        mode: "write",
        cleanupAudit: "audited",
        passed: true,
        durationMs: 10,
        result: { outcome: "passed", cleanup: "clean", runId: "r-3", attempt: 1 },
        unmanagedWrites: ["POST /feedback (no delete endpoint)"],
      },
      {
        id: "AUTO-UNAUD",
        name: "legacy-write",
        mode: "write",
        cleanupAudit: "unaudited",
        passed: true,
        durationMs: 10,
        result: { outcome: "passed", cleanup: "clean", runId: "r-4", attempt: 1 },
      },
    ],
  });
  assert.equal(unmanagedReport.cleanupVerification, "unverified");
  assert.equal(unmanagedReport.unmanagedWriteCases, 1);
  assert.equal(unmanagedReport.unauditedWriteCases, 1);
  assert.equal(unmanagedReport.ok, false);
  const unmMd = renderBatchReportMarkdown(unmanagedReport);
  assert.ok(unmMd.includes("unverified"));
  assert.ok(unmMd.includes("POST /feedback (no delete endpoint)"));
  assert.ok(unmMd.includes("AUTO-UNAUD"));

  // CLI --doc-method mcp without --doc-complete must treat truncation as unknown and exit non-zero
  assert.throws(() =>
    execFileSync(
      process.execPath,
      [
        resolve("core/cli.ts"),
        "run",
        "demo-saas",
        "approve",
        "--doc-method",
        "mcp",
      ],
      { encoding: "utf8", stdio: "pipe" },
    ),
  );
});

test("verifyDeployManifest v2 blocks deploying/failed status, migration drift, and stale UI", () => {
  const base: DeployManifest = {
    version: 2,
    deploymentId: "dep-123",
    status: "ready",
    verificationLevel: "artifact-only",
    commitSha: "abcdef123456",
    jarAction: "cache-hit",
    jarCommitSha: "abcdef123456",
    migrationDrift: { drifted: false, modified: [], missing: [] },
    ui: { pcOrigin: "http://127.0.0.1:8081", pcAction: "reuse-runtime" },
  };
  verifyDeployManifest(base, "abcdef1", { requireUiPc: true });

  assert.throws(
    () => verifyDeployManifest({ ...base, status: "deploying" }, "abcdef1"),
    (e: unknown) => e instanceof DiagnosticError && e.code === "DEPLOY_NOT_READY",
  );
  assert.throws(
    () =>
      verifyDeployManifest(
        {
          ...base,
          migrationDrift: { drifted: true, modified: ["001.sql"] },
        },
        "abcdef1",
      ),
    (e: unknown) =>
      e instanceof DiagnosticError && e.code === "DEPLOY_MIGRATION_DRIFT",
  );
  assert.throws(
    () =>
      verifyDeployManifest(
        { ...base, ui: { ...base.ui, pcAction: "skipped-stale" } },
        "abcdef1",
        { requireUiPc: true },
      ),
    (e: unknown) =>
      e instanceof DiagnosticError && e.code === "DEPLOY_STALE_UI_PC",
  );
});

test("Review2 Issue 3: multi-doc and multi-sheet same caseId stay separate, same-doc multi-step yields PARTIAL, and cross-doc bare caseId reports ambiguity", () => {
  // 1) Two docs (A & B) both have Row-1 and both pass -> 2 rows, 2 passed, independent sources
  const bothPassReport = buildBatchReport({
    plugin: "demo",
    startedAt: Date.now() - 100,
    cases: [
      {
        id: "AUTO-A",
        name: "doc-a-row1",
        mode: "read",
        externalRefs: [{ source: "doc:A", caseId: "Row-1", title: "A 的用例", priority: "P0" }],
        passed: true,
        durationMs: 10,
        result: { outcome: "passed", cleanup: "clean", runId: "r-a", attempt: 1 },
        steps: [
          { id: "s1", name: "check A", externalCaseIds: ["Row-1"], status: "passed", durationMs: 5 },
        ],
      },
      {
        id: "AUTO-B",
        name: "doc-b-row1",
        mode: "read",
        externalRefs: [{ source: "doc:B", caseId: "Row-1", title: "B 的用例", priority: "P1" }],
        passed: true,
        durationMs: 12,
        result: { outcome: "passed", cleanup: "clean", runId: "r-b", attempt: 1 },
        steps: [
          { id: "s1", name: "check B", externalCaseIds: ["Row-1"], status: "passed", durationMs: 6 },
        ],
      },
    ],
  });
  assert.equal(bothPassReport.ok, true);
  assert.equal(bothPassReport.coverage?.total, 2);
  assert.equal(bothPassReport.coverage?.passed, 2);
  assert.deepEqual(
    bothPassReport.coverage?.rows.map((r) => [r.source, r.caseId, r.autoCaseIds]),
    [
      ["doc:A", "Row-1", ["AUTO-A"]],
      ["doc:B", "Row-1", ["AUTO-B"]],
    ],
  );
  const multiMd = renderBatchReportMarkdown(bothPassReport);
  assert.ok(multiMd.includes("| 文档来源 | 文档用例号 |"));
  assert.ok(multiMd.includes("`doc:A`"));
  assert.ok(multiMd.includes("`doc:B`"));

  // 2) Doc A passes, Doc B fails -> independent statuses & independent evidence
  const mixedCov = computeExternalCoverage([
    {
      id: "AUTO-A",
      name: "doc-a-pass",
      mode: "read",
      externalRefs: [{ source: "doc:A", caseId: "Row-1", title: "A 通过", priority: "P0" }],
      passed: true,
      durationMs: 10,
      result: { outcome: "passed", cleanup: "clean", runId: "r-a2", attempt: 1 },
      steps: [{ id: "s1", name: "A", externalCaseIds: ["Row-1"], status: "passed", durationMs: 5 }],
    },
    {
      id: "AUTO-B",
      name: "doc-b-fail",
      mode: "read",
      externalRefs: [{ source: "doc:B", caseId: "Row-1", title: "B 失败", priority: "P0" }],
      passed: false,
      durationMs: 15,
      evidencePath: "/tmp/fail-b/report.json",
      result: { outcome: "failed", cleanup: "clean", runId: "r-b2", attempt: 1, reason: "scenario:ERR" },
      steps: [{ id: "s1", name: "B", externalCaseIds: ["Row-1"], status: "failed", durationMs: 8 }],
    },
  ])!;
  assert.equal(mixedCov.total, 2);
  assert.equal(mixedCov.passed, 1);
  assert.equal(mixedCov.failed, 1);
  const rowA = mixedCov.rows.find((r) => r.source === "doc:A")!;
  const rowB = mixedCov.rows.find((r) => r.source === "doc:B")!;
  assert.equal(rowA.status, "PASSED");
  assert.equal(rowA.evidence, undefined);
  assert.equal(rowB.status, "FAILED");
  assert.equal(rowB.evidence, "/tmp/fail-b/report.json");

  // 3) Same workbook with different sheets stays separate
  const sheetCov = computeExternalCoverage([
    {
      id: "AUTO-S1",
      name: "sheet1",
      mode: "read",
      externalRefs: [{ source: "workbook:W1", sheet: "PC", caseId: "Row-1", priority: "P0" }],
      passed: true,
      durationMs: 10,
      result: { outcome: "passed", cleanup: "clean", runId: "r-s1", attempt: 1 },
    },
    {
      id: "AUTO-S2",
      name: "sheet2",
      mode: "read",
      externalRefs: [{ source: "workbook:W1", sheet: "Mobile", caseId: "Row-1", priority: "P0" }],
      passed: true,
      durationMs: 10,
      result: { outcome: "passed", cleanup: "clean", runId: "r-s2", attempt: 1 },
    },
  ])!;
  assert.equal(sheetCov.total, 2);
  assert.deepEqual(
    sheetCov.rows.map((r) => r.source),
    ["workbook:W1#PC", "workbook:W1#Mobile"],
  );

  // 4) Same doc Row-1 with two planned steps, only one executed -> PARTIAL
  const ev = new EvidenceCollector();
  ev.planSteps([
    { id: "st-1", name: "step one", externalCaseIds: ["Row-1"] },
    { id: "st-2", name: "step two", externalCaseIds: ["Row-1"] },
  ]);
  ev.recordStep({
    id: "st-1",
    name: "step one",
    externalCaseIds: ["Row-1"],
    status: "passed",
    durationMs: 5,
  });
  ev.finalizeUnrunSteps("not_run", "未执行第二步");
  const partialReport = buildBatchReport({
    plugin: "demo",
    startedAt: Date.now() - 20,
    cases: [
      {
        id: "AUTO-PARTIAL",
        name: "partial-case",
        mode: "read",
        externalRefs: [{ source: "doc:A", caseId: "Row-1", title: "双步骤用例", priority: "P0" }],
        passed: true,
        durationMs: 10,
        result: { outcome: "passed", cleanup: "clean", runId: "r-p1", attempt: 1 },
        steps: ev.getSteps(),
      },
    ],
  });
  assert.equal(partialReport.coverage?.total, 1);
  assert.equal(partialReport.coverage?.partial, 1);
  assert.equal(partialReport.coverage?.rows[0].status, "PARTIAL");
  assert.equal(partialReport.ok, false);
  // Single-source report keeps concise header without redundant source column
  const singleMd = renderBatchReportMarkdown(partialReport);
  assert.ok(!singleMd.includes("| 文档来源 | 文档用例号 |"));

  // 5) Single scenario spanning two docs with structured step refs succeeds cleanly
  const structuredReport = buildBatchReport({
    plugin: "demo",
    startedAt: Date.now() - 20,
    cases: [
      {
        id: "AUTO-CROSS-OK",
        name: "cross-doc-structured",
        mode: "read",
        externalRefs: [
          { source: "doc:A", caseId: "Row-1", title: "A1", priority: "P0" },
          { source: "doc:B", caseId: "Row-1", title: "B1", priority: "P0" },
        ],
        passed: true,
        durationMs: 10,
        result: { outcome: "passed", cleanup: "clean", runId: "r-x1", attempt: 1 },
        steps: [
          {
            id: "s1",
            name: "verify A1",
            externalRefs: [{ source: "doc:A", caseId: "Row-1" }],
            status: "passed",
            durationMs: 4,
          },
          {
            id: "s2",
            name: "verify B1",
            externalRefs: [{ source: "doc:B", caseId: "Row-1" }],
            status: "passed",
            durationMs: 4,
          },
        ],
      },
    ],
  });
  assert.equal(structuredReport.ok, true);
  assert.equal(structuredReport.coverage?.total, 2);
  assert.equal(structuredReport.coverage?.passed, 2);
  assert.equal(structuredReport.coverage?.ambiguities, undefined);

  // 6) Single scenario spanning two docs with bare externalCaseIds=["Row-1"] -> reports ambiguity, NEVER credits both as PASSED
  const ambiguousReport = buildBatchReport({
    plugin: "demo",
    startedAt: Date.now() - 20,
    cases: [
      {
        id: "AUTO-CROSS-AMB",
        name: "cross-doc-ambiguous",
        mode: "read",
        externalRefs: [
          { source: "doc:A", caseId: "Row-1", title: "A1", priority: "P0" },
          { source: "doc:B", caseId: "Row-1", title: "B1", priority: "P0" },
        ],
        passed: true,
        durationMs: 10,
        result: { outcome: "passed", cleanup: "clean", runId: "r-x2", attempt: 1 },
        steps: [
          {
            id: "s1",
            name: "ambiguous assert",
            externalCaseIds: ["Row-1"],
            status: "passed",
            durationMs: 4,
          },
        ],
      },
    ],
  });
  assert.equal(ambiguousReport.ok, false);
  assert.equal(ambiguousReport.coverage?.passed, 0);
  assert.equal(ambiguousReport.coverage?.blocked, 2);
  assert.ok((ambiguousReport.coverage?.ambiguities?.length ?? 0) >= 1);
  const ambMd = renderBatchReportMarkdown(ambiguousReport);
  assert.ok(ambMd.includes("映射歧义"));
});
