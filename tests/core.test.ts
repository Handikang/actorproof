import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  State,
  inspectState,
  key,
  pool,
  purgeJournal,
  unlockRun,
} from "../core/state.ts";
import {
  DiagnosticError,
  passed,
  runner,
  sortJournalForCleanup,
} from "../core/runner.ts";
import { ResourceRegistry } from "../core/resources.ts";
import { discoverCases } from "../core/cases.ts";
import { runScenario } from "../core/kit.ts";
import {
  EvidenceCollector,
  listFailures,
  redactText,
  sanitizePath,
} from "../core/evidence.ts";
import { attachUiGuard } from "../drivers/browser.ts";
import {
  accounts,
  example,
  approval,
  privacy,
  scope,
} from "../examples/approval.ts";
function setup(t: import("node:test").TestContext) {
  const state = new State(":memory:");
  t.after(() => state.close());
  const p = pool(state, accounts),
    s = scope(),
    { adapter, data } = example();
  const run = () => runner(state).execute(s, p, adapter, approval);
  return { state, s, p, adapter, data, run };
}
test("two actors: non-greedy assignment and cleanup", async (t) => {
  const { run, data } = setup(t);
  assert.ok(passed(await run()));
  assert.equal(data.size, 0);
});
test("three actors: third party cannot read", async (t) => {
  const { state, s, p, adapter } = setup(t);
  assert.ok(passed(await runner(state).execute(s, p, adapter, privacy)));
});
test("whole group or nothing, busy pool blocks", async (t) => {
  const { s, p, run } = setup(t);
  const leases = await p.acquire(s, approval.roles);
  assert.equal((await run()).reason, "pool");
  await p.release(s, Object.values(leases), "available");
  assert.ok(passed(await run()));
});
test("wrong identity is blocked and quarantined", async (t) => {
  const { adapter, run } = setup(t);
  adapter.subject = async () => "wrong";
  assert.equal((await run()).reason, "identity");
  assert.equal((await run()).reason, "pool");
});
test("read-only environment blocks writes", async (t) => {
  const { state, p, s, adapter } = setup(t);
  const result = await runner(state).execute(
    { ...s, target: { ...s.target, mode: "read" } },
    p,
    adapter,
    approval,
  );
  assert.equal(result.reason, "target");
});
test("assertion failure cleans resources without reporting secrets", async (t) => {
  const { state, p, s, adapter, data } = setup(t);
  const result = await runner(state).execute(s, p, adapter, {
    ...approval,
    async run({ author }) {
      await author.submit();
      throw Error("sensitive");
    },
  });
  assert.equal(result.outcome, "failed");
  assert.equal(data.size, 0);
  assert.ok(!JSON.stringify(result).includes("sensitive"));
});
test("pending cleanup fails gate and keeps journal", async (t) => {
  const { adapter, run, state } = setup(t);
  adapter.cleanup = async () => {
    throw Error();
  };
  const r = await run();
  assert.equal(r.cleanup, "pending");
  assert.ok(!passed(r));
  assert.equal(state.db.prepare("SELECT * FROM journal").all().length, 1);
});
test("timeout quarantines until reconciliation", async (t) => {
  const { state, p, s, adapter } = setup(t);
  const r = await runner(state, 25).execute(s, p, adapter, {
    ...approval,
    async run() {
      await new Promise((r) => setTimeout(r, 60));
    },
  });
  assert.equal(r.cleanup, "pending");
  assert.equal(r.reason, "cancelled");
});
test("blocked repeat cannot delete previous unresolved resources", async (t) => {
  const { run, adapter, data } = setup(t);
  const cleanup = adapter.cleanup;
  adapter.cleanup = async () => {
    throw Error();
  };
  await run();
  adapter.cleanup = cleanup;
  const r = await run();
  assert.equal(r.outcome, "blocked");
  assert.equal(r.cleanup, "pending");
  assert.equal(data.size, 1);
});
test("reconcile returning null cleans journal and returns accounts", async (t) => {
  const { state, p, s, adapter, data } = setup(t);
  let reconciled = 0;
  adapter.reconcile = async () => {
    reconciled++;
    return null;
  };
  const r = await runner(state).execute(s, p, adapter, {
    ...approval,
    async run({ author }) {
      const openOrig = author.submit;
      assert.ok(openOrig);
      throw Error("fail before bind");
    },
  });
  assert.equal(r.outcome, "failed");
  assert.equal(r.cleanup, "clean");
  assert.equal(reconciled, 0);
  // Now test reserve without bind
  const s2 = scope();
  const res2 = await runner(state).execute(s2, p, adapter, {
    id: "reserve-only",
    mode: "write",
    roles: { author: { capabilities: ["submit"] } },
    async run() {
      // Trigger reserve via adapter.open journal? Use custom adapter below.
    },
  });
  assert.ok(passed(res2));
  // Explicit reserve without bind via adapter
  let reservedMarker = "";
  const r3 = await runner(state).execute(
    scope(),
    p,
    {
      ...adapter,
      async open(sc, l, j) {
        const base = await adapter.open(sc, l, j);
        return {
          ...base,
          async submit() {
            reservedMarker = await j.reserve("form", l.accountRef);
            throw Error("abort before bind");
          },
        };
      },
    },
    {
      ...approval,
      async run({ author }) {
        await author.submit();
      },
    },
  );
  assert.equal(r3.outcome, "failed");
  assert.equal(r3.cleanup, "clean");
  assert.equal(reconciled, 1);
  assert.ok(reservedMarker);
  assert.equal(data.size, 0);
  assert.equal(inspectState(state).journal.length, 0);
  assert.equal(inspectState(state).locks.length, 0);
});
test("reconcile returning resource deletes leaked item and clears journal", async (t) => {
  const { state, p, adapter, data } = setup(t);
  let marker = "";
  const r = await runner(state).execute(
    scope(),
    p,
    {
      ...adapter,
      async open(sc, l, j) {
        const base = await adapter.open(sc, l, j);
        return {
          ...base,
          async submit() {
            marker = await j.reserve("form", l.accountRef);
            data.set(marker, { owner: l.accountRef, status: "new" });
            throw Error("crash before bind");
          },
        };
      },
    },
    {
      ...approval,
      async run({ author }) {
        await author.submit();
      },
    },
  );
  assert.equal(r.outcome, "failed");
  assert.equal(r.cleanup, "clean");
  assert.equal(data.size, 0);
  assert.equal(inspectState(state).journal.length, 0);
});
test("cleanup failure on one resource continues cleaning remaining resources", async (t) => {
  const { state, p, s, adapter, data } = setup(t);
  const origCleanup = adapter.cleanup;
  const ids: string[] = [];
  adapter.cleanup = async (sc, res) => {
    if (res.id === ids[1]) throw Error("first reverse cleanup fails");
    return origCleanup(sc, res);
  };
  const r = await runner(state).execute(s, p, adapter, {
    ...approval,
    async run({ author }) {
      ids.push(await author.submit());
      ids.push(await author.submit());
    },
  });
  assert.equal(r.outcome, "passed");
  assert.equal(r.cleanup, "pending");
  assert.equal(data.has(ids[0]), false);
  assert.equal(data.has(ids[1]), true);
  assert.equal(inspectState(state).journal.length, 1);
});
test("timeout still attempts best-effort cleanup of bound resources", async (t) => {
  const { state, p, s, adapter, data } = setup(t);
  const r = await runner(state, 40, 2000).execute(s, p, adapter, {
    ...approval,
    async run({ author }) {
      await author.submit();
      await new Promise((resolve) => setTimeout(resolve, 120));
    },
  });
  assert.equal(r.reason, "cancelled");
  assert.equal(r.cleanup, "pending");
  assert.equal(data.size, 0);
  assert.equal(inspectState(state).journal.length, 0);
});
test("pool release rolls back atomically if any lease is missing", async (t) => {
  const { state, s, p } = setup(t);
  const leases = await p.acquire(s, approval.roles);
  const list = Object.values(leases);
  state.db.prepare("DELETE FROM locks WHERE lease=?").run(list[1].leaseId);
  await assert.rejects(p.release(s, list, "available"), /release lost/);
  assert.equal(inspectState(state).locks.length, 1);
});
test("State creates nested parent directories automatically", () => {
  const dir = mkdtempSync(join(tmpdir(), "matp-state-"));
  try {
    const dbFile = join(dir, "nested", "runs.db");
    const state = new State(dbFile);
    try {
      assert.deepEqual(inspectState(state), { locks: [], journal: [] });
    } finally {
      state.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("DiagnosticError exposes safe code while normal Error stays hidden", async (t) => {
  const { state, p, s, adapter } = setup(t);
  const captured: Array<{ stage: string; error: unknown }> = [];
  const r1 = await runner(state, 60000, 10000, (stage, error) =>
    captured.push({ stage, error }),
  ).execute(s, p, adapter, {
    ...approval,
    async run() {
      throw new DiagnosticError("ASSERT_STATUS", "secret token leaked");
    },
  });
  assert.equal(r1.outcome, "failed");
  assert.equal(r1.reason, "scenario:ASSERT_STATUS");
  assert.ok(!JSON.stringify(r1).includes("secret token leaked"));
  assert.equal(captured.length, 1);
  assert.equal(captured[0].stage, "scenario");
});
test("unlockRun blocks on unresolved journal until purged", async (t) => {
  const { state, p, s } = setup(t);
  const leases = await p.acquire(s, approval.roles);
  const list = Object.values(leases);
  await p.release(s, list, "quarantine");
  state.db
    .prepare("INSERT INTO journal VALUES(?,?,?,?,NULL)")
    .run("m-1", key(s), "form", list[0].accountRef);
  assert.throws(
    () => unlockRun(state, s.runId),
    /unresolved journal exists/,
  );
  assert.deepEqual(purgeJournal(state, "m-1"), { deleted: 1 });
  assert.deepEqual(unlockRun(state, s.runId), { released: 2 });
  assert.deepEqual(inspectState(state), { locks: [], journal: [] });
});
test("runScenario helper executes scenario with minimal boilerplate", async () => {
  const { adapter, data } = example();
  const result = await runScenario({
    target: scope().target,
    accounts,
    adapter,
    scenario: approval,
    dbPath: ":memory:",
  });
  assert.ok(passed(result));
  assert.equal(data.size, 0);
});
test("attachUiGuard captures pageerror, console.error, and 5xx while stripping query params", () => {
  const page = new EventEmitter();
  const guard = attachUiGuard(page, {
    ignoreConsole: [/ignored-warning/],
    ignoreUrls: [/\/health/],
  });
  guard.assertClean();

  page.emit("console", { type: () => "log", text: () => "normal log" });
  page.emit("console", { type: () => "error", text: () => "ignored-warning" });
  page.emit("response", {
    status: () => 200,
    url: () => "http://127.0.0.1/api/ok",
    request: () => ({ method: () => "GET" }),
  });
  page.emit("response", {
    status: () => 503,
    url: () => "http://127.0.0.1/health",
    request: () => ({ method: () => "GET" }),
  });
  assert.equal(guard.issues().length, 0);

  page.emit("pageerror", new TypeError("Cannot read properties of undefined"));
  page.emit("console", { type: () => "error", text: () => "Unhandled store error" });
  page.emit("response", {
    status: () => 500,
    url: () => "http://127.0.0.1/api/v1/projects?token=secret",
    request: () => ({ method: () => "POST" }),
  });

  const issues = guard.issues();
  assert.equal(issues.length, 3);
  assert.equal(issues[0].kind, "pageerror");
  assert.equal(issues[1].kind, "console");
  assert.equal(issues[2].kind, "http5xx");
  assert.equal(issues[2].detail, "POST /api/v1/projects -> 500");
  assert.ok(!issues[2].detail.includes("secret"));

  assert.throws(
    () => guard.assertClean(),
    (e: unknown) =>
      e instanceof DiagnosticError && e.code === "UI_RUNTIME_ERROR",
  );

  guard.clear();
  assert.equal(guard.issues().length, 0);
  guard.dispose();
  page.emit("pageerror", new Error("after dispose"));
  assert.equal(guard.issues().length, 0);
});
test("EvidenceCollector redacts secrets, limits traces, and writes failure report", async () => {
  assert.equal(
    redactText("Authorization: Bearer abc.def.ghi password=123"),
    "Authorization: Bearer [REDACTED] password=[REDACTED]",
  );
  assert.equal(
    sanitizePath("/api/v1/projects?token=secret123&page=1"),
    "/api/v1/projects?token=%5BREDACTED%5D&page=1",
  );

  const dir = mkdtempSync(join(tmpdir(), "matp-ev-"));
  try {
    const collector = new EvidenceCollector(2);
    for (const i of [1, 2, 3]) {
      collector.recordTrace({
        timestamp: `2026-01-01T00:00:0${i}Z`,
        role: "A",
        method: "GET",
        path: `/api/v1/items/${i}?token=secret`,
        httpStatus: 200,
        durationMs: 5,
      });
    }
    collector.recordError(
      "scenario",
      new DiagnosticError("ASSERT_FAIL", "Bearer xyz failed"),
    );
    collector.setUiIssues("A", [{ kind: "console", detail: "boom" }]);
    const shot = await collector.captureScreenshot(join(dir, "r-1"), "A", {
      async screenshot() {
        // simulate screenshot call
      },
    });
    assert.ok(shot?.endsWith("ui-A.png"));

    const reportPath = await collector.flush({
      runId: "r-1",
      caseId: "CASE-1",
      caseName: "sample",
      result: {
        outcome: "failed",
        cleanup: "clean",
        runId: "r-1",
        attempt: 1,
        reason: "scenario:ASSERT_FAIL",
      },
      baseDir: dir,
      screenshots: shot ? [shot] : [],
    });

    const parsed = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.equal(parsed.traces.length, 2);
    assert.ok(parsed.traces[0].path.includes("items/2"));
    assert.ok(!parsed.traces[0].path.includes("secret"));
    assert.equal(parsed.errors[0].code, "ASSERT_FAIL");
    assert.ok(!parsed.errors[0].message.includes("xyz"));
    assert.equal(parsed.uiIssues.A.length, 1);

    const listed = listFailures(dir, 5);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].caseId, "CASE-1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("trackResource, runScenario auto-evidence, definePlugin, and profile config work together", async () => {
  const { definePlugin, trackResource } = await import("../core/kit.ts");
  const { loadConfig, resolveProfile } = await import("../core/config.ts");

  const dir = mkdtempSync(join(tmpdir(), "matp-dx-"));
  try {
    // 1. trackResource reserves and binds in one helper
    const reserved: string[] = [];
    const bound: Array<{ marker: string; id: string }> = [];
    const res = await trackResource(
      {
        async reserve(kind, owner) {
          reserved.push(`${kind}:${owner}`);
          return "m-100";
        },
        async bind(marker, resource) {
          bound.push({ marker, id: resource.id });
        },
      },
      "project",
      "user-a",
      async (marker) => `proj-${marker}`,
    );
    assert.equal(res.id, "proj-m-100");
    assert.deepEqual(reserved, ["project:user-a"]);
    assert.deepEqual(bound, [{ marker: "m-100", id: "proj-m-100" }]);

    // 2. runScenario automatically writes failure report when failuresDir is set
    const failDir = join(dir, "failures");
    const { adapter } = example();
    const failResult = await runScenario({
      target: scope().target,
      accounts,
      adapter,
      scenario: {
        ...approval,
        async run() {
          throw new DiagnosticError("BOOM", "failed on purpose");
        },
      },
      caseName: "auto-ev",
      dbPath: ":memory:",
      failuresDir: failDir,
    });
    assert.equal(failResult.outcome, "failed");
    assert.ok(failResult.evidencePath);
    assert.equal(listFailures(failDir, 5).length, 1);

    // 3. definePlugin factory handles list & case filtering
    const p = definePlugin({
      name: "mini",
      description: "mini plugin",
      cases: [
        {
          id: "M-1",
          name: "alpha",
          mode: "read",
          description: "alpha check",
          run: async () => true,
        },
        {
          id: "M-2",
          name: "beta",
          mode: "write",
          description: "beta check",
          run: async () => false,
        },
      ],
    });
    assert.equal(p.list().length, 2);
    assert.equal(await p.run({ cases: ["alpha"] }), true);
    assert.equal(await p.run({ cases: ["beta"] }), false);

    // 4. loadConfig & resolveProfile merge base and local profiles
    const { writeFileSync } = await import("node:fs");
    writeFileSync(
      join(dir, "actorproof.config.json"),
      JSON.stringify({
        defaultProfile: "dev",
        profiles: {
          dev: { local: true, apiPrefix: "/api/v1" },
        },
      }),
    );
    writeFileSync(
      join(dir, "actorproof.local.json"),
      JSON.stringify({
        profiles: {
          dev: { direct: true },
        },
      }),
    );
    const cfg = loadConfig(dir);
    const resolved = resolveProfile(cfg);
    assert.equal(resolved.name, "dev");
    assert.equal(resolved.profile.local, true);
    assert.equal(resolved.profile.direct, true);
    assert.equal(resolved.profile.apiPrefix, "/api/v1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pool isolates locks across different target scopes and migrates legacy 5-column locks table", async () => {
  const dir = mkdtempSync(join(tmpdir(), "matp-lock-iso-"));
  const dbPath = join(dir, "runs.db");
  try {
    // 1. Seed a legacy 5-column locks table (without target column)
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(dbPath);
    raw.exec(
      "CREATE TABLE locks(subject TEXT PRIMARY KEY, lease TEXT UNIQUE, run TEXT, status TEXT, heartbeat INTEGER)",
    );
    raw
      .prepare("INSERT INTO locks VALUES(?,?,?,?,?)")
      .run("s1", "legacy-lease", '["legacy","local","http://127.0.0.1:3000","r-old",1,"w1"]', "active", Date.now());
    raw.close();

    // 2. Open with State() -> smooth migration preserves row with derived target
    const state = new State(dbPath);
    try {
      const before = inspectState(state);
      assert.equal(before.locks.length, 1);
      assert.equal(before.locks[0].target, '["legacy","local","http://127.0.0.1:3000"]');

      // 3. Different target with the exact same subject s1 can acquire without blocking
      const p = pool(state, accounts);
      const sA = scope();
      const sB = {
        ...scope(),
        target: { ...scope().target, environment: "staging" },
      };
      const leasesA = await p.acquire(sA, approval.roles);
      const leasesB = await p.acquire(sB, approval.roles);
      assert.equal(leasesA.author.expectedSubject, leasesB.author.expectedSubject);
      assert.equal(inspectState(state).locks.length, 5);

      await p.release(sA, Object.values(leasesA), "available");
      await p.release(sB, Object.values(leasesB), "available");
      assert.equal(inspectState(state).locks.length, 1);
    } finally {
      state.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runScenario invokes captureScreenshots on failure and records paths in report.json", async () => {
  const dir = mkdtempSync(join(tmpdir(), "matp-shot-"));
  try {
    const { adapter } = example();
    const res = await runScenario({
      target: scope().target,
      accounts,
      adapter,
      dbPath: ":memory:",
      failuresDir: dir,
      captureScreenshots: async (shotDir) => [join(shotDir, "ui-author.png")],
      scenario: {
        ...approval,
        async run() {
          throw new DiagnosticError("UI_FAIL", "button missing");
        },
      },
    });
    assert.equal(res.outcome, "failed");
    assert.ok(res.evidencePath);
    const parsed = JSON.parse(readFileSync(res.evidencePath!, "utf8"));
    assert.equal(parsed.screenshots.length, 1);
    assert.ok(parsed.screenshots[0].endsWith("ui-author.png"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("three-state reconcile unknown keeps journal pending and quarantines leases", async () => {
  const s = new State(":memory:");
  try {
    const base = example();
    const res = await runner(s).execute(
      scope(),
      pool(s, accounts),
      {
        ...base.adapter,
        async open(_, lease, journal) {
          return {
            subject: lease.expectedSubject,
            async submit() {
              await journal.reserve("item", lease.accountRef, {
                handlerVersion: "2.0.0",
                deploymentId: "dep-1",
                meta: { label: "mystery" },
              });
              throw new DiagnosticError("NET_LOST", "response dropped");
            },
            approve() {},
            read() {
              return "approved";
            },
          };
        },
        async reconcile() {
          return { status: "unknown", reason: "BACKEND_UNREACHABLE" };
        },
      },
      approval,
    );
    assert.equal(res.outcome, "failed");
    assert.equal(res.cleanup, "pending");
    assert.equal(passed(res), false);

    const st = inspectState(s);
    assert.equal(st.journal.length, 1);
    assert.equal(st.journal[0].handlerVersion, "2.0.0");
    assert.equal(st.journal[0].deploymentId, "dep-1");
    assert.equal(st.journal[0].legacy, false);
    assert.equal((st.journal[0].meta as any)?.label, "mystery");
    assert.ok(st.locks.every((l) => l.status === "quarantine"));
  } finally {
    s.close();
  }
});

test("journal cleanup respects reverse dependency order and rejects sensitive meta keys", async () => {
  const order = sortJournalForCleanup([
    { rowid: 1, marker: "parent", depends_on: null },
    { rowid: 2, marker: "independent", depends_on: null },
    { rowid: 3, marker: "child", depends_on: JSON.stringify(["parent"]) },
  ]);
  assert.ok(
    order.findIndex((x) => x.marker === "child") <
      order.findIndex((x) => x.marker === "parent"),
  );

  const s = new State(":memory:");
  try {
    const cleaned: string[] = [];
    const base = example();
    const res = await runner(s).execute(
      scope(),
      pool(s, accounts),
      {
        ...base.adapter,
        async open(_, lease, journal) {
          return {
            subject: lease.expectedSubject,
            async submit() {
              await assert.rejects(
                journal.reserve("item", lease.accountRef, {
                  meta: { accessToken: "secret" },
                }),
                (e: unknown) =>
                  e instanceof DiagnosticError &&
                  e.code === "SENSITIVE_JOURNAL_META",
              );
              const parentM = await journal.reserve("parent", lease.accountRef);
              await journal.bind(parentM, {
                kind: "parent",
                id: "p1",
                ownerRef: lease.accountRef,
              });
              const childM = await journal.reserve("child", lease.accountRef, {
                dependsOn: [parentM],
              });
              await journal.bind(childM, {
                kind: "child",
                id: "c1",
                ownerRef: lease.accountRef,
              });
              return "c1";
            },
            approve() {},
            read() {
              return "approved";
            },
          };
        },
        async cleanup(_, r) {
          cleaned.push(`${r.kind}:${r.id}`);
        },
      },
      approval,
    );
    assert.equal(passed(res), true);
    assert.deepEqual(cleaned, ["child:c1", "parent:p1"]);
  } finally {
    s.close();
  }
});

test("ResourceRegistry polls verifyAbsent for async delete and fails when resource persists", async () => {
  const reg = new ResourceRegistry<null>();
  let polls = 0;
  let present = true;
  reg.register({
    kind: "async-item",
    version: "1.0.0",
    async create() {
      return { id: "a1", data: { ok: true } };
    },
    async reconcile() {
      return { status: "absent" };
    },
    async cleanup() {
      present = true;
    },
    async verifyAbsent() {
      polls += 1;
      if (polls >= 2) present = false;
      return !present;
    },
  });

  await reg.cleanup(null, { kind: "async-item", id: "a1", ownerRef: "A" }, {
    verifyTimeoutMs: 1500,
  });
  assert.ok(polls >= 2);

  reg.register({
    kind: "stuck-item",
    version: "1.0.0",
    async create() {
      return { id: "s1", data: {} };
    },
    async reconcile() {
      return { status: "absent" };
    },
    async cleanup() {},
    async verifyAbsent() {
      return false;
    },
  });
  await assert.rejects(
    reg.cleanup(null, { kind: "stuck-item", id: "s1", ownerRef: "A" }, {
      verifyTimeoutMs: 120,
    }),
    (e: unknown) =>
      e instanceof DiagnosticError && e.code === "RESOURCE_STILL_PRESENT",
  );
});

test("discoverCases sorts deterministically and rejects duplicate IDs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "matp-discover-"));
  try {
    writeFileSync(
      join(dir, "b.ts"),
      `export const cases = [{ id: "C-2", name: "two" }];`,
    );
    writeFileSync(
      join(dir, "a.ts"),
      `export const cases = [{ id: "C-1", name: "one" }];`,
    );
    const isC = (v: unknown): v is { id: string; name: string } =>
      Boolean(v && typeof v === "object" && typeof (v as any).id === "string");
    const found = await discoverCases(dir, isC);
    assert.deepEqual(
      found.map((c) => c.id),
      ["C-1", "C-2"],
    );

    writeFileSync(
      join(dir, "c.ts"),
      `export const cases = [{ id: "C-1", name: "dup" }];`,
    );
    await assert.rejects(
      discoverCases(dir, isC, { strictDuplicates: true }),
      (e: unknown) =>
        e instanceof DiagnosticError && e.code === "DUPLICATE_CASE_ID",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
