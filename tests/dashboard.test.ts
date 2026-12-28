import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { State } from "../core/state.ts";
import { RunHistoryStore } from "../dashboard/history.ts";
import { createDashboardServer } from "../dashboard/server.ts";

function localOrigin(port: number): string {
  return ["http", "://", "127.0.0.1:", String(port)].join("");
}

test("RunHistoryStore creates, finishes, lists, and summarizes runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "actorproof-dash-hist-"));
  const dbPath = join(dir, "runs.db");
  const store = new RunHistoryStore(dbPath);
  try {
    const rec = store.createRun({
      id: "run-1",
      plugin: "demo-saas",
      cases: ["DEMO-001"],
      options: { local: true },
      startedAt: 1000,
    });
    assert.equal(rec.status, "running");

    store.finishRun({
      id: "run-1",
      status: "passed",
      exitCode: 0,
      log: "all green",
      finishedAt: 2500,
    });

    store.createRun({
      id: "run-2",
      plugin: "demo-saas",
      cases: [],
      options: {},
      startedAt: 3000,
    });
    const orphaned = store.markOrphanedRunningAsStopped();
    assert.equal(orphaned, 1);

    const loaded = store.getRun("run-1");
    assert.equal(loaded?.durationMs, 1500);
    assert.equal(loaded?.log, "all green");

    const stats = store.getStats();
    assert.equal(stats.total, 2);
    assert.equal(stats.passed, 1);
    assert.equal(stats.stopped, 1);
    assert.equal(stats.passRate, 100);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Dashboard HTTP API serves overview, state unlock/purge, and failure forensics", async () => {
  const dir = mkdtempSync(join(tmpdir(), "actorproof-dash-api-"));
  const dbPath = join(dir, "runs.db");
  const failuresDir = join(dir, "failures");

  // Seed SQLite lock and journal rows
  const state = new State(dbPath);
  state.db
    .prepare(
      "INSERT INTO locks(subject, lease, run, status, heartbeat, target) VALUES(?,?,?,?,?,?)",
    )
    .run(
      "user-a",
      "lease-1",
      '["p","e","o","run-lock-1",1,"w1"]',
      "active",
      Date.now(),
      '["p","e","o"]',
    );
  state.db
    .prepare("INSERT INTO journal VALUES(?,?,?,?,?)")
    .run("marker-1", '["p","e","o","run-lock-1",1,"w1"]', "project", "user-a", "res-9");
  state.close();

  // Seed a failure report + dummy PNG
  const failDir = join(failuresDir, "fail-1");
  mkdirSync(failDir, { recursive: true });
  writeFileSync(
    join(failDir, "report.json"),
    JSON.stringify({
      runId: "fail-1",
      caseId: "DEMO-001",
      caseName: "approval",
      timestamp: new Date().toISOString(),
      result: {
        outcome: "failed",
        cleanup: "clean",
        runId: "fail-1",
        attempt: 1,
        reason: "boom",
      },
      errors: [{ stage: "run", name: "Error", message: "boom" }],
      traces: [],
      uiIssues: {},
      screenshots: [join(failDir, "ui-A.png")],
    }),
  );
  writeFileSync(join(failDir, "ui-A.png"), Buffer.from([137, 80, 78, 71]));

  const handle = createDashboardServer({
    cwd: dir,
    dbPath,
    failuresDir,
    pluginRoots: [resolve("examples")],
  });

  await new Promise<void>((r) => handle.server.listen(0, "127.0.0.1", () => r()));
  const { port } = handle.server.address() as AddressInfo;
  const base = localOrigin(port);

  try {
    // 1. Static HTML
    const homeRes = await fetch(`${base}/`);
    assert.equal(homeRes.status, 200);
    assert.match(await homeRes.text(), /actorproof/);

    // 2. Overview
    const overviewRes = await fetch(`${base}/api/overview`);
    assert.equal(overviewRes.status, 200);
    const overview = (await overviewRes.json()) as {
      counts: { activeLocks: number; pendingJournal: number; failures: number };
    };
    assert.equal(overview.counts.activeLocks, 1);
    assert.equal(overview.counts.pendingJournal, 1);
    assert.equal(overview.counts.failures, 1);

    // 3. Safe unlock rejected while journal exists
    const unlockBlocked = await fetch(`${base}/api/state/unlock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run: "run-lock-1", force: false }),
    });
    assert.equal(unlockBlocked.status, 409);

    // 4. Purge journal: safe unlock still rejects fresh active lock, succeeds once stale
    const purgeRes = await fetch(`${base}/api/state/purge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ marker: "marker-1" }),
    });
    assert.equal(purgeRes.status, 200);
    assert.deepEqual(await purgeRes.json(), { deleted: 1 });

    const unlockStillActive = await fetch(`${base}/api/state/unlock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run: "run-lock-1", force: false }),
    });
    assert.equal(unlockStillActive.status, 409);

    const stAge = new State(dbPath);
    stAge.db
      .prepare("UPDATE locks SET heartbeat=? WHERE lease=?")
      .run(Date.now() - 60_000, "lease-1");
    stAge.close();

    const unlockOk = await fetch(`${base}/api/state/unlock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run: "run-lock-1", force: false }),
    });
    assert.equal(unlockOk.status, 200);
    assert.deepEqual(await unlockOk.json(), { released: 1 });

    // 5. Failure report & screenshot
    const failDetail = await fetch(`${base}/api/failures/fail-1`);
    assert.equal(failDetail.status, 200);
    const detailJson = (await failDetail.json()) as {
      report: { caseId: string };
      screenshotUrls: Array<{ url: string }>;
    };
    assert.equal(detailJson.report.caseId, "DEMO-001");
    assert.equal(detailJson.screenshotUrls.length, 1);

    const shotRes = await fetch(`${base}${detailJson.screenshotUrls[0].url}`);
    assert.equal(shotRes.status, 200);
    assert.equal(shotRes.headers.get("content-type"), "image/png");

    // 6. Profiles CRUD stored in isolated temp cwd
    const saveProfRes = await fetch(`${base}/api/profiles`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "staging",
        setDefault: true,
        profile: { local: true, apiPrefix: "/api/v2" },
      }),
    });
    assert.equal(saveProfRes.status, 200);
    const savedCfg = (await saveProfRes.json()) as {
      defaultProfile?: string;
      profiles: Record<string, { local?: boolean; apiPrefix?: string }>;
    };
    assert.equal(savedCfg.defaultProfile, "staging");
    assert.equal(savedCfg.profiles.staging?.apiPrefix, "/api/v2");

    const delProfRes = await fetch(`${base}/api/profiles/staging`, {
      method: "DELETE",
    });
    assert.equal(delProfRes.status, 200);
    const afterDel = (await delProfRes.json()) as {
      profiles: Record<string, unknown>;
    };
    assert.equal(afterDel.profiles.staging, undefined);
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
