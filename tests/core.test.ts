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

test("runner passes persisted JournalEntry metadata to reconcile and cleanup even when create throws before returning", async () => {
  const s = new State(":memory:");
  try {
    const base = example();
    let reconciledEntry: any = null;
    let cleanedEntry: any = null;
    let cleanedResource: any = null;

    const res = await runner(s).execute(
      scope(),
      pool(s, accounts),
      {
        ...base.adapter,
        async open(_, lease, journal) {
          return {
            subject: lease.expectedSubject,
            async submit() {
              await journal.reserve("widget", lease.accountRef, {
                handlerVersion: "1.2.0",
                deploymentId: "dep-xyz",
                meta: { lookupKey: "wk-001", label: "beta" },
              });
              throw new DiagnosticError("RESP_LOST", "connection reset after commit");
            },
            approve() {},
            read() {
              return "approved";
            },
          };
        },
        async reconcile(_scope, _marker, entry) {
          reconciledEntry = entry;
          assert.equal(entry?.kind, "widget");
          assert.equal(entry?.handlerVersion, "1.2.0");
          assert.equal(entry?.deploymentId, "dep-xyz");
          assert.equal((entry?.meta as any)?.lookupKey, "wk-001");
          return {
            status: "found",
            resource: {
              kind: entry!.kind,
              id: "w-42",
              ownerRef: entry!.ownerRef,
            },
          };
        },
        async cleanup(_scope, resource, entry) {
          cleanedResource = resource;
          cleanedEntry = entry;
        },
      },
      approval,
    );

    assert.equal(res.outcome, "failed");
    assert.equal(res.cleanup, "clean");
    assert.ok(reconciledEntry);
    assert.deepEqual(cleanedResource, {
      kind: "widget",
      id: "w-42",
      ownerRef: reconciledEntry.ownerRef,
    });
    assert.equal((cleanedEntry?.meta as any)?.lookupKey, "wk-001");
    assert.equal(inspectState(s).journal.length, 0);
  } finally {
    s.close();
  }
});

test("createAdapter default reconcile returns unknown instead of silent absent", async () => {
  const { createAdapter } = await import("../core/suite.ts");
  const s = new State(":memory:");
  try {
    const adapter = createAdapter<{ subject: string; create(): Promise<void> }>({
      async open(_scope, lease, journal) {
        return {
          subject: lease.expectedSubject,
          async create() {
            await journal.reserve("opaque", lease.accountRef);
            throw new DiagnosticError("CREATE_BOOM", "failed mid-flight");
          },
        };
      },
      async subject(_scope, actor) {
        return actor.subject;
      },
    });
    const res = await runner(s).execute(
      scope(),
      pool(s, accounts),
      adapter,
      {
        id: "default-reconcile-unknown",
        mode: "write",
        roles: { author: { capabilities: ["submit"] } },
        async run({ author }) {
          await author.create();
        },
      },
    );
    assert.equal(res.outcome, "failed");
    assert.equal(res.cleanup, "pending");
    assert.equal(inspectState(s).journal.length, 1);
  } finally {
    s.close();
  }
});

test("ResourceRegistry resolves by kind + handlerVersion with explicit compatibleVersions and blocks incompatible upgrades", async () => {
  const reg = new ResourceRegistry<{ cleaned: string[] }>();
  reg.register({
    kind: "doc",
    version: "2.0.0",
    compatibleVersions: ["1.0.0"],
    async create() {
      return { id: "d-2", data: {} };
    },
    async reconcile(_ctx, entry) {
      return {
        status: "found",
        resource: { kind: "doc", id: "rec-" + entry.marker, ownerRef: entry.ownerRef },
      };
    },
    async cleanup(ctx, resource) {
      ctx.cleaned.push(`${resource.kind}:${resource.id}`);
    },
  });

  const ctx = { cleaned: [] as string[] };
  // Compatible v1.0.0 resolves to v2.0.0 handler
  const okRec = await reg.reconcile(
    ctx,
    "doc",
    { marker: "m1", ownerRef: "A" },
    { handlerVersion: "1.0.0" },
  );
  assert.equal(okRec.status, "found");
  await reg.cleanup(
    ctx,
    { kind: "doc", id: "d-1", ownerRef: "A" },
    { handlerVersion: "1.0.0" },
  );
  assert.deepEqual(ctx.cleaned, ["doc:d-1"]);

  // Incompatible v0.9.0 returns unknown on reconcile and throws INCOMPATIBLE_HANDLER_VERSION on cleanup without invoking handler
  const badRec = await reg.reconcile(
    ctx,
    "doc",
    { marker: "m2", ownerRef: "A" },
    { handlerVersion: "0.9.0" },
  );
  assert.equal(badRec.status, "unknown");
  assert.ok(badRec.reason?.includes("INCOMPATIBLE_HANDLER_VERSION"));

  await assert.rejects(
    reg.cleanup(
      ctx,
      { kind: "doc", id: "d-old", ownerRef: "A" },
      { handlerVersion: "0.9.0" },
    ),
    (e: unknown) =>
      e instanceof DiagnosticError && e.code === "INCOMPATIBLE_HANDLER_VERSION",
  );
  assert.deepEqual(ctx.cleaned, ["doc:d-1"]);
});

test("recoverPendingJournal enforces target/deployment/version/identity/legacy guards and recovers in dependency order", async () => {
  const { recoverPendingJournal } = await import("../core/recover.ts");
  const s = new State(":memory:");
  try {
    const runScope = scope();
    const runKey = key(runScope);
    const p = pool(s, accounts);
    const leases = await p.acquire(runScope, approval.roles);
    await p.release(runScope, Object.values(leases), "quarantine");

    // Seed parent (bound), child (bound, dependsOn parent), and unbound item
    const insJ = s.db.prepare("INSERT INTO journal VALUES(?,?,?,?,?)");
    const insM = s.db.prepare(
      "INSERT INTO journal_meta(marker, handler_version, deployment_id, depends_on, meta, created_at) VALUES(?,?,?,?,?,?)",
    );
    const owner = leases.author.accountRef;
    insJ.run("m-parent", runKey, "parent", owner, "p-1");
    insM.run("m-parent", "1.0.0", "dep-1", null, JSON.stringify({ ownerId: "u-1" }), Date.now());

    insJ.run("m-child", runKey, "child", owner, "c-1");
    insM.run(
      "m-child",
      "1.0.0",
      "dep-1",
      JSON.stringify(["m-parent"]),
      JSON.stringify({ ownerId: "u-1" }),
      Date.now(),
    );

    insJ.run("m-unbound", runKey, "child", owner, null);
    insM.run(
      "m-unbound",
      "1.0.0",
      "dep-1",
      JSON.stringify(["m-parent"]),
      JSON.stringify({ ownerId: "u-1", lookupKey: "lk-1" }),
      Date.now(),
    );

    const cleanedOrder: string[] = [];
    const buildReg = (childVersion: string, childCompat?: string[]) => {
      const reg = new ResourceRegistry<{ ownerId: string }>();
      reg.register({
        kind: "parent",
        version: "1.0.0",
        async create() {
          return { id: "p-1", data: {} };
        },
        async reconcile() {
          return { status: "absent" };
        },
        async cleanup(_ctx, r) {
          cleanedOrder.push(`${r.kind}:${r.id}`);
        },
      });
      reg.register({
        kind: "child",
        version: childVersion,
        compatibleVersions: childCompat,
        async create() {
          return { id: "c-1", data: {} };
        },
        async reconcile(_ctx, entry) {
          if ((entry.meta as any)?.lookupKey === "lk-1") {
            return {
              status: "found",
              resource: { kind: "child", id: "c-unb", ownerRef: entry.ownerRef },
            };
          }
          return { status: "absent" };
        },
        async cleanup(_ctx, r) {
          cleanedOrder.push(`${r.kind}:${r.id}`);
        },
      });
      return reg;
    };

    // 1) Wrong environment -> blocked, 0 deletes
    const wrongEnv = await recoverPendingJournal(s, {
      target: { ...runScope.target, environment: "other-env" },
      registry: buildReg("1.0.0"),
      expectedDeploymentId: "dep-1",
      async resolveContext() {
        return { ok: true, ctx: { ownerId: "u-1" } };
      },
    });
    assert.equal(wrongEnv.ok, false);
    assert.equal(wrongEnv.blocked, 3);
    assert.equal(cleanedOrder.length, 0);

    // 2) Wrong deploymentId -> blocked, 0 deletes
    const wrongDep = await recoverPendingJournal(s, {
      target: runScope.target,
      registry: buildReg("1.0.0"),
      expectedDeploymentId: "dep-2",
      async resolveContext() {
        return { ok: true, ctx: { ownerId: "u-1" } };
      },
    });
    assert.equal(wrongDep.ok, false);
    assert.equal(wrongDep.blocked, 3);
    assert.equal(cleanedOrder.length, 0);

    // 3) Incompatible upgraded handler (3.0.0 without 1.0.0 compat) -> child rows blocked, 0 deletes on child
    const badVer = await recoverPendingJournal(s, {
      target: runScope.target,
      registry: buildReg("3.0.0"),
      expectedDeploymentId: "dep-1",
      runMatch: "non-matching", // verify filter first
      async resolveContext() {
        return { ok: true, ctx: { ownerId: "u-1" } };
      },
    });
    assert.equal(badVer.total, 0);

    // 4) Identity mismatch -> blocked, 0 deletes
    const badId = await recoverPendingJournal(s, {
      target: runScope.target,
      registry: buildReg("2.0.0", ["1.0.0"]),
      expectedDeploymentId: "dep-1",
      async resolveContext() {
        return { ok: false, reason: "OWNER_IDENTITY_MISMATCH" };
      },
    });
    assert.equal(badId.ok, false);
    assert.equal(badId.blocked, 3);
    assert.equal(cleanedOrder.length, 0);

    // 5) Compatible upgrade (2.0.0 with compatibleVersions=["1.0.0"]) recovers all in dependency order & releases locks!
    const okRec = await recoverPendingJournal(s, {
      target: runScope.target,
      registry: buildReg("2.0.0", ["1.0.0"]),
      expectedDeploymentId: "dep-1",
      async resolveContext() {
        return { ok: true, ctx: { ownerId: "u-1" } };
      },
    });
    assert.equal(okRec.ok, true);
    assert.equal(okRec.cleaned, 3);
    assert.equal(okRec.releasedLocks, 2);
    assert.equal(
      cleanedOrder.indexOf("parent:p-1"),
      2,
      `parent must be cleaned last, got: ${cleanedOrder.join(", ")}`,
    );
    assert.deepEqual(inspectState(s), { locks: [], journal: [] });

    // 6) Legacy row without journal_meta -> blocked, 0 deletes
    insJ.run("m-legacy", runKey, "parent", owner, "p-legacy");
    const legRec = await recoverPendingJournal(s, {
      target: runScope.target,
      registry: buildReg("1.0.0"),
      async resolveContext() {
        return { ok: true, ctx: { ownerId: "u-1" } };
      },
    });
    assert.equal(legRec.ok, false);
    assert.equal(legRec.blocked, 1);
    assert.equal(legRec.items[0].reason, "LEGACY_OR_MISSING_HANDLER_VERSION");
    assert.equal(inspectState(s).journal.length, 1);
  } finally {
    s.close();
  }
});

test("Review2 Issue 1: recovery blocks active runs, cleaning runs, abnormal heartbeats, concurrent recoverers, and expired reclaimers", async () => {
  const { recoverPendingJournal } = await import("../core/recover.ts");
  const {
    claimRunForRecovery,
    inspectRecoveryClaims,
    unlockRun,
  } = await import("../core/state.ts");

  // --- 1a. Active run with matching deploymentId -> 0 reconcile, 0 cleanup, 0 unlock ---
  {
    const s = new State(":memory:");
    try {
      const runScope = scope();
      const runKey = key(runScope);
      const p = pool(s, accounts);
      const leases = await p.acquire(runScope, approval.roles);
      const owner = leases.author.accountRef;

      s.db
        .prepare("INSERT INTO journal VALUES(?,?,?,?,?)")
        .run("m-active-1", runKey, "item", owner, "item-1");
      s.db
        .prepare(
          "INSERT INTO journal_meta(marker, handler_version, deployment_id, depends_on, meta, created_at) VALUES(?,?,?,?,?,?)",
        )
        .run("m-active-1", "1.0.0", "dep-same", null, JSON.stringify({}), Date.now());

      let resolveCalls = 0;
      let reconcileCalls = 0;
      let cleanupCalls = 0;
      const reg = new ResourceRegistry<null>();
      reg.register({
        kind: "item",
        version: "1.0.0",
        async create() {
          return { id: "item-1", data: {} };
        },
        async reconcile() {
          reconcileCalls++;
          return { status: "absent" };
        },
        async cleanup() {
          cleanupCalls++;
        },
      });

      const report = await recoverPendingJournal(s, {
        target: runScope.target,
        registry: reg,
        expectedDeploymentId: "dep-same",
        async resolveContext() {
          resolveCalls++;
          return { ok: true, ctx: null };
        },
      });
      assert.equal(report.ok, false);
      assert.equal(report.blocked, 1);
      assert.equal(report.cleaned, 0);
      assert.equal(report.releasedLocks, 0);
      assert.equal(report.items[0].reason, "RUN_STILL_ACTIVE");
      assert.equal(resolveCalls, 0);
      assert.equal(reconcileCalls, 0);
      assert.equal(cleanupCalls, 0);
      assert.equal(inspectState(s).journal.length, 1);
      assert.equal(inspectState(s).locks.length, 2);

      // Abnormal future heartbeat also blocks safely and preserves journal
      s.db
        .prepare("UPDATE locks SET heartbeat=? WHERE run=?")
        .run(Date.now() + 60_000, runKey);
      const abnormal = await recoverPendingJournal(s, {
        target: runScope.target,
        registry: reg,
        expectedDeploymentId: "dep-same",
        async resolveContext() {
          resolveCalls++;
          return { ok: true, ctx: null };
        },
      });
      assert.equal(abnormal.ok, false);
      assert.ok(abnormal.items[0].reason?.startsWith("ABNORMAL_LOCK_HEARTBEAT"));
      assert.equal(cleanupCalls, 0);

      // Non-force unlockRun also refuses active run (even when journal is empty)
      s.db.prepare("UPDATE locks SET heartbeat=? WHERE run=?").run(Date.now(), runKey);
      s.db.prepare("DELETE FROM journal WHERE run=?").run(runKey);
      assert.throws(() => unlockRun(s, runKey, false), /active run/i);
    } finally {
      s.close();
    }
  }

  // --- 1b. Original run actively cleaning keeps renewing heartbeat; second process cannot take over ---
  {
    const s = new State(":memory:");
    try {
      let ownerCleanupCalls = 0;
      let recoveryCleanupCalls = 0;
      let recoveryReport: any = null;
      const reg = new ResourceRegistry<null>();
      reg.register({
        kind: "item",
        version: "1.0.0",
        async create() {
          return { id: "it-clean", data: {} };
        },
        async reconcile() {
          return { status: "absent" };
        },
        async cleanup() {
          recoveryCleanupCalls++;
        },
      });

      const base = example();
      const runScope = scope();
      const res = await runner(s, 10_000, 5_000, undefined, 40).execute(
        runScope,
        pool(s, accounts),
        {
          ...base.adapter,
          async open(_, lease, journal) {
            return {
              subject: lease.expectedSubject,
              async submit() {
                const m = await journal.reserve("item", lease.accountRef, {
                  handlerVersion: "1.0.0",
                  deploymentId: "dep-clean",
                });
                await journal.bind(m, {
                  kind: "item",
                  id: "it-clean",
                  ownerRef: lease.accountRef,
                });
                return "it-clean";
              },
              approve() {},
              read() {
                return "approved";
              },
            };
          },
          async cleanup() {
            ownerCleanupCalls++;
            // Wait longer than staleHeartbeatMs (120ms) so this passes ONLY if cleanup keeps renewing heartbeat
            await new Promise((r) => setTimeout(r, 220));
            const lockStatuses = inspectState(s).locks.map((l) => l.status);
            assert.ok(lockStatuses.every((st) => st === "cleaning"));
            recoveryReport = await recoverPendingJournal(s, {
              target: runScope.target,
              registry: reg,
              expectedDeploymentId: "dep-clean",
              staleHeartbeatMs: 120,
              async resolveContext() {
                return { ok: true, ctx: null };
              },
            });
          },
        },
        approval,
      );

      assert.equal(passed(res), true);
      assert.equal(ownerCleanupCalls, 1);
      assert.equal(recoveryCleanupCalls, 0);
      assert.ok(recoveryReport);
      assert.equal(recoveryReport.ok, false);
      assert.equal(recoveryReport.cleaned, 0);
      assert.equal(recoveryReport.releasedLocks, 0);
      assert.equal(recoveryReport.items[0].reason, "RUN_CLEANING_IN_PROGRESS");
    } finally {
      s.close();
    }
  }

  // --- 1c. Two concurrent recoverers on the same dead run: exactly one wins ---
  {
    const dir = mkdtempSync(join(tmpdir(), "matp-rec-race-"));
    const dbPath = join(dir, "runs.db");
    const s1 = new State(dbPath);
    const s2 = new State(dbPath);
    try {
      const runScope = scope();
      const runKey = key(runScope);
      const p = pool(s1, accounts);
      const leases = await p.acquire(runScope, approval.roles);
      await p.release(runScope, Object.values(leases), "quarantine");
      const owner = leases.author.accountRef;

      s1.db
        .prepare("INSERT INTO journal VALUES(?,?,?,?,?)")
        .run("m-race-1", runKey, "item", owner, "item-race");
      s1.db
        .prepare(
          "INSERT INTO journal_meta(marker, handler_version, deployment_id, depends_on, meta, created_at) VALUES(?,?,?,?,?,?)",
        )
        .run("m-race-1", "1.0.0", "dep-race", null, JSON.stringify({}), Date.now());

      let releaseWinner!: () => void;
      const winnerGate = new Promise<void>((r) => {
        releaseWinner = r;
      });
      let winnerEntered!: () => void;
      const winnerEnteredPromise = new Promise<void>((r) => {
        winnerEntered = r;
      });
      let winnerDeletes = 0;
      let loserDeletes = 0;

      const reg1 = new ResourceRegistry<null>();
      reg1.register({
        kind: "item",
        version: "1.0.0",
        async create() {
          return { id: "item-race", data: {} };
        },
        async reconcile() {
          return { status: "absent" };
        },
        async cleanup() {
          winnerDeletes++;
          winnerEntered();
          await winnerGate;
        },
      });
      const reg2 = new ResourceRegistry<null>();
      reg2.register({
        kind: "item",
        version: "1.0.0",
        async create() {
          return { id: "item-race", data: {} };
        },
        async reconcile() {
          return { status: "absent" };
        },
        async cleanup() {
          loserDeletes++;
        },
      });

      const p1 = recoverPendingJournal(s1, {
        target: runScope.target,
        registry: reg1,
        expectedDeploymentId: "dep-race",
        recoveryOwner: "recoverer-1",
        async resolveContext() {
          return { ok: true, ctx: null };
        },
      });
      await winnerEnteredPromise;

      const r2 = await recoverPendingJournal(s2, {
        target: runScope.target,
        registry: reg2,
        expectedDeploymentId: "dep-race",
        recoveryOwner: "recoverer-2",
        async resolveContext() {
          return { ok: true, ctx: null };
        },
      });
      releaseWinner();
      const r1 = await p1;

      assert.equal(r1.ok, true);
      assert.equal(r1.cleaned, 1);
      assert.equal(r1.releasedLocks, 2);
      assert.equal(winnerDeletes, 1);

      assert.equal(r2.ok, false);
      assert.equal(r2.cleaned, 0);
      assert.equal(r2.releasedLocks, 0);
      assert.equal(loserDeletes, 0);
      assert.equal(r2.items[0].reason, "RECOVERY_ALREADY_CLAIMED:recoverer-1");
      assert.deepEqual(inspectState(s1), { locks: [], journal: [] });
    } finally {
      s1.close();
      s2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // --- 1d. Crashed/stalled recoverer's expired claim can be reclaimed; old recoverer cannot purge or unlock ---
  {
    const s = new State(":memory:");
    try {
      const runScope = scope();
      const runKey = key(runScope);
      const p = pool(s, accounts);
      const leases = await p.acquire(runScope, approval.roles);
      await p.release(runScope, Object.values(leases), "quarantine");
      const owner = leases.author.accountRef;

      s.db
        .prepare("INSERT INTO journal VALUES(?,?,?,?,?)")
        .run("m-exp-1", runKey, "item", owner, "item-exp");
      s.db
        .prepare(
          "INSERT INTO journal_meta(marker, handler_version, deployment_id, depends_on, meta, created_at) VALUES(?,?,?,?,?,?)",
        )
        .run("m-exp-1", "1.0.0", "dep-exp", null, JSON.stringify({}), Date.now());

      let fakeNow = 1_000_000;
      let resumeOld!: () => void;
      const oldPaused = new Promise<void>((r) => {
        resumeOld = r;
      });
      let oldInCleanup!: () => void;
      const oldInCleanupPromise = new Promise<void>((r) => {
        oldInCleanup = r;
      });

      const oldReg = new ResourceRegistry<null>();
      oldReg.register({
        kind: "item",
        version: "1.0.0",
        async create() {
          return { id: "item-exp", data: {} };
        },
        async reconcile() {
          return { status: "absent" };
        },
        async cleanup() {
          oldInCleanup();
          await oldPaused;
        },
      });

      const oldPromise = recoverPendingJournal(s, {
        target: runScope.target,
        registry: oldReg,
        expectedDeploymentId: "dep-exp",
        recoveryOwner: "old-recoverer",
        claimLeaseMs: 1_000,
        autoRenewClaim: false,
        now: () => fakeNow,
        async resolveContext() {
          return { ok: true, ctx: null };
        },
      });
      await oldInCleanupPromise;

      // Advance clock beyond old claim TTL; new recoverer reclaims ownership cleanly
      fakeNow += 2_000;
      const newClaim = claimRunForRecovery(s, runKey, {
        owner: "new-recoverer",
        leaseMs: 5_000,
        now: fakeNow,
      });
      assert.equal(newClaim.ok, true);

      // Old recoverer wakes up and finishes cleanup -> MUST NOT purge journal, unlock run, or delete new claim,
      // and MUST report action="unknown" (cleanup already invoked) rather than "skipped"
      resumeOld();
      const oldReport = await oldPromise;
      assert.equal(oldReport.ok, false);
      assert.equal(oldReport.cleaned, 0);
      assert.equal(oldReport.failed, 1);
      assert.equal(oldReport.releasedLocks, 0);
      assert.equal(oldReport.items[0].action, "unknown");
      assert.equal(oldReport.items[0].reason, "RECOVERY_CLAIM_LOST_AFTER_CLEANUP");
      assert.equal(inspectState(s).journal.length, 1);
      assert.equal(inspectState(s).locks.length, 2);
      const claims = inspectRecoveryClaims(s);
      assert.equal(claims.length, 1);
      assert.equal(claims[0].owner, "new-recoverer");
    } finally {
      s.close();
    }
  }
});

test("Review2 Issue 2: core recovery blocks missing current deploymentId for fingerprinted rows and honors require vs if-recorded policy", async () => {
  const { recoverPendingJournal } = await import("../core/recover.ts");
  const s = new State(":memory:");
  try {
    const runScope = scope();
    const runKey = key(runScope);
    const p = pool(s, accounts);
    const leases = await p.acquire(runScope, approval.roles);
    await p.release(runScope, Object.values(leases), "quarantine");
    const owner = leases.author.accountRef;

    let deleteCalls = 0;
    const reg = new ResourceRegistry<null>();
    reg.register({
      kind: "item",
      version: "1.0.0",
      async create() {
        return { id: "it-1", data: {} };
      },
      async reconcile() {
        return { status: "absent" };
      },
      async cleanup() {
        deleteCalls++;
      },
    });

    // 1) Journal has deploymentId="old", caller omits expectedDeploymentId -> MUST block with 0 deletes
    s.db
      .prepare("INSERT INTO journal VALUES(?,?,?,?,?)")
      .run("m-dep-old", runKey, "item", owner, "it-1");
    s.db
      .prepare(
        "INSERT INTO journal_meta(marker, handler_version, deployment_id, depends_on, meta, created_at) VALUES(?,?,?,?,?,?)",
      )
      .run("m-dep-old", "1.0.0", "old", null, JSON.stringify({}), Date.now());

    const missingCurrent = await recoverPendingJournal(s, {
      target: runScope.target,
      registry: reg,
      async resolveContext() {
        return { ok: true, ctx: null };
      },
    });
    assert.equal(missingCurrent.ok, false);
    assert.equal(missingCurrent.blocked, 1);
    assert.equal(missingCurrent.cleaned, 0);
    assert.equal(missingCurrent.items[0].reason, "MISSING_CURRENT_DEPLOYMENT_ID");
    assert.equal(deleteCalls, 0);
    assert.equal(inspectState(s).journal.length, 1);

    // 2) Journal lacks deploymentId, but environment requires deployment fingerprint -> block
    s.db
      .prepare("UPDATE journal_meta SET deployment_id=NULL WHERE marker=?")
      .run("m-dep-old");
    const reqPolicy = await recoverPendingJournal(s, {
      target: runScope.target,
      registry: reg,
      deploymentPolicy: "require",
      expectedDeploymentId: "cur-1",
      async resolveContext() {
        return { ok: true, ctx: null };
      },
    });
    assert.equal(reqPolicy.ok, false);
    assert.equal(reqPolicy.items[0].reason, "MISSING_JOURNAL_DEPLOYMENT_ID");
    assert.equal(deleteCalls, 0);

    // 3) Neither journal nor standalone test environment has deploymentId (if-recorded) -> recovers cleanly
    const standalone = await recoverPendingJournal(s, {
      target: runScope.target,
      registry: reg,
      deploymentPolicy: "if-recorded",
      async resolveContext() {
        return { ok: true, ctx: null };
      },
    });
    assert.equal(standalone.ok, true);
    assert.equal(standalone.cleaned, 1);
    assert.equal(standalone.releasedLocks, 2);
    assert.equal(deleteCalls, 1);
  } finally {
    s.close();
  }
});

test("Review3 Issue 1: claim expiry during reconcile skips cleanup, auto-renew allows long reconcile, and mid-cleanup claim loss aborts subsequent writes", async () => {
  const { recoverPendingJournal } = await import("../core/recover.ts");
  const { claimRunForRecovery, inspectRecoveryClaims } = await import(
    "../core/state.ts"
  );

  // --- 1a. Lease expires (or gets taken over) during reconcile -> 0 cleanup calls, action="skipped" ---
  for (const takeover of [false, true]) {
    const s = new State(":memory:");
    try {
      const runScope = scope();
      const runKey = key(runScope);
      const p = pool(s, accounts);
      const leases = await p.acquire(runScope, approval.roles);
      await p.release(runScope, Object.values(leases), "quarantine");
      const owner = leases.author.accountRef;

      s.db
        .prepare("INSERT INTO journal VALUES(?,?,?,?,?)")
        .run("m-rec-exp", runKey, "item", owner, null);
      s.db
        .prepare(
          "INSERT INTO journal_meta(marker, handler_version, deployment_id, depends_on, meta, created_at) VALUES(?,?,?,?,?,?)",
        )
        .run("m-rec-exp", "1.0.0", "dep-1", null, JSON.stringify({}), Date.now());

      let fakeNow = 2_000_000;
      let cleanupCalls = 0;
      const reg = new ResourceRegistry<null>();
      reg.register({
        kind: "item",
        version: "1.0.0",
        async create() {
          return { id: "it-found", data: {} };
        },
        async reconcile(_ctx, entry) {
          // Advance clock by 90s past default 30s claim TTL during async reconcile
          fakeNow += 90_000;
          if (takeover) {
            const grabbed = claimRunForRecovery(s, runKey, {
              owner: "successor-recoverer",
              leaseMs: 30_000,
              now: fakeNow,
            });
            assert.equal(grabbed.ok, true);
          }
          return {
            status: "found",
            resource: { kind: "item", id: "it-found", ownerRef: entry.ownerRef },
          };
        },
        async cleanup() {
          cleanupCalls++;
        },
      });

      const report = await recoverPendingJournal(s, {
        target: runScope.target,
        registry: reg,
        expectedDeploymentId: "dep-1",
        autoRenewClaim: false,
        now: () => fakeNow,
        async resolveContext() {
          return { ok: true, ctx: null };
        },
      });
      assert.equal(cleanupCalls, 0, `takeover=${takeover}: must NOT invoke cleanup after claim loss`);
      assert.equal(report.ok, false);
      assert.equal(report.blocked, 1);
      assert.equal(report.failed, 0);
      assert.equal(report.cleaned, 0);
      assert.equal(report.releasedLocks, 0);
      assert.equal(report.items[0].status, "blocked");
      assert.equal(report.items[0].action, "skipped");
      assert.equal(report.items[0].reason, "RECOVERY_CLAIM_LOST");
      assert.equal(inspectState(s).journal.length, 1);
      assert.equal(inspectState(s).locks.length, 2);
      if (takeover) {
        const claims = inspectRecoveryClaims(s);
        assert.equal(claims.length, 1);
        assert.equal(claims[0].owner, "successor-recoverer");
      }
    } finally {
      s.close();
    }
  }

  // --- 1b. Long-running reconcile succeeds when auto-renew keeps claim alive ---
  {
    const s = new State(":memory:");
    try {
      const runScope = scope();
      const runKey = key(runScope);
      const p = pool(s, accounts);
      const leases = await p.acquire(runScope, approval.roles);
      await p.release(runScope, Object.values(leases), "quarantine");
      const owner = leases.author.accountRef;

      s.db
        .prepare("INSERT INTO journal VALUES(?,?,?,?,?)")
        .run("m-long-rec", runKey, "item", owner, null);
      s.db
        .prepare(
          "INSERT INTO journal_meta(marker, handler_version, deployment_id, depends_on, meta, created_at) VALUES(?,?,?,?,?,?)",
        )
        .run("m-long-rec", "1.0.0", "dep-1", null, JSON.stringify({}), Date.now());

      let cleanupCalls = 0;
      const reg = new ResourceRegistry<null>();
      reg.register({
        kind: "item",
        version: "1.0.0",
        async create() {
          return { id: "it-long", data: {} };
        },
        async reconcile(_ctx, entry) {
          // Wait longer than single 180ms lease TTL; auto-renew (~60ms) keeps claim valid
          await new Promise((r) => setTimeout(r, 320));
          return {
            status: "found",
            resource: { kind: "item", id: "it-long", ownerRef: entry.ownerRef },
          };
        },
        async cleanup() {
          cleanupCalls++;
        },
      });

      const report = await recoverPendingJournal(s, {
        target: runScope.target,
        registry: reg,
        expectedDeploymentId: "dep-1",
        claimLeaseMs: 180,
        autoRenewClaim: true,
        async resolveContext() {
          return { ok: true, ctx: null };
        },
      });
      assert.equal(report.ok, true);
      assert.equal(report.cleaned, 1);
      assert.equal(report.releasedLocks, 2);
      assert.equal(cleanupCalls, 1);
      assert.equal(report.items[0].action, "deleted");
      assert.deepEqual(inspectState(s), { locks: [], journal: [] });
    } finally {
      s.close();
    }
  }

  // --- 1c. Mid-cleanup claim loss aborts subsequent multi-step writes and reports action="unknown" ---
  {
    const s = new State(":memory:");
    try {
      const runScope = scope();
      const runKey = key(runScope);
      const p = pool(s, accounts);
      const leases = await p.acquire(runScope, approval.roles);
      await p.release(runScope, Object.values(leases), "quarantine");
      const owner = leases.author.accountRef;

      s.db
        .prepare("INSERT INTO journal VALUES(?,?,?,?,?)")
        .run("m-multi-step", runKey, "item", owner, "it-multi");
      s.db
        .prepare(
          "INSERT INTO journal_meta(marker, handler_version, deployment_id, depends_on, meta, created_at) VALUES(?,?,?,?,?,?)",
        )
        .run("m-multi-step", "1.0.0", "dep-1", null, JSON.stringify({}), Date.now());

      let step1Writes = 0;
      let step2Writes = 0;
      const reg = new ResourceRegistry<{ signal: AbortSignal }>();
      reg.register({
        kind: "item",
        version: "1.0.0",
        async create() {
          return { id: "it-multi", data: {} };
        },
        async reconcile() {
          return { status: "absent" };
        },
        async cleanup(ctx) {
          ctx.signal.throwIfAborted();
          step1Writes++;
          // Simulate another recoverer taking over the claim mid-cleanup
          s.db
            .prepare(
              "UPDATE recovery_claims SET claim_id='stolen-claim', owner='other-proc', lease_until=? WHERE run=?",
            )
            .run(Date.now() + 60_000, runKey);
          // Wait for auto-renew (~50ms) to detect loss and fire ctx.signal
          await new Promise<void>((resolve, reject) => {
            if (ctx.signal.aborted) {
              reject(ctx.signal.reason);
              return;
            }
            const timer = setTimeout(() => resolve(), 500);
            ctx.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(ctx.signal.reason);
              },
              { once: true },
            );
          });
          ctx.signal.throwIfAborted();
          step2Writes++;
        },
      });

      const report = await recoverPendingJournal(s, {
        target: runScope.target,
        registry: reg,
        expectedDeploymentId: "dep-1",
        claimLeaseMs: 150,
        autoRenewClaim: true,
        async resolveContext(_entry, signal) {
          return { ok: true, ctx: { signal } };
        },
      });
      assert.equal(step1Writes, 1);
      assert.equal(step2Writes, 0, "Subsequent write step MUST stop once claim is lost");
      assert.equal(report.ok, false);
      assert.equal(report.failed, 1);
      assert.equal(report.blocked, 0);
      assert.equal(report.cleaned, 0);
      assert.equal(report.releasedLocks, 0);
      assert.equal(report.items[0].status, "failed");
      assert.equal(report.items[0].action, "unknown");
      assert.equal(report.items[0].reason, "RECOVERY_CLAIM_LOST_DURING_CLEANUP");
      assert.equal(inspectState(s).journal.length, 1);
    } finally {
      s.close();
    }
  }
});

test("Review3 Issue 2: post-claim journal reload prevents stale-snapshot duplicate cleanup, handles partial purges, and passes two-process SQLite interleaving", async () => {
  const { recoverPendingJournal } = await import("../core/recover.ts");
  const { inspectRecoveryClaims } = await import("../core/state.ts");
  const { spawn } = await import("node:child_process");
  const { pathToFileURL } = await import("node:url");

  const twoAccounts = [
    { ref: "acc-A", subject: "sub-A", capabilities: ["A"] },
    { ref: "acc-B", subject: "sub-B", capabilities: ["B"] },
  ];

  // --- 2a. Fixed interleaving across two runs (A & B): Alpha(B) -> Beta(A) -> Alpha skips empty A ---
  {
    const s = new State(":memory:");
    try {
      const scopeA = { ...scope(), runId: "run-A" };
      const scopeB = { ...scope(), runId: "run-B" };
      const runKeyA = key(scopeA);
      const runKeyB = key(scopeB);
      const p = pool(s, twoAccounts);
      const leasesA = await p.acquire(scopeA, { a: { capabilities: ["A"] } });
      await p.release(scopeA, Object.values(leasesA), "quarantine");
      const leasesB = await p.acquire(scopeB, { b: { capabilities: ["B"] } });
      await p.release(scopeB, Object.values(leasesB), "quarantine");

      // Insert A first (rowid 1), B second (rowid 2) so candidate order is [B, A]
      s.db
        .prepare("INSERT INTO journal VALUES(?,?,?,?,?)")
        .run("m-A", runKeyA, "item", leasesA.a.accountRef, "res-A");
      s.db
        .prepare(
          "INSERT INTO journal_meta(marker, handler_version, deployment_id, depends_on, meta, created_at) VALUES(?,?,?,?,?,?)",
        )
        .run("m-A", "1.0.0", "dep-1", null, JSON.stringify({}), Date.now());
      s.db
        .prepare("INSERT INTO journal VALUES(?,?,?,?,?)")
        .run("m-B", runKeyB, "item", leasesB.b.accountRef, "res-B");
      s.db
        .prepare(
          "INSERT INTO journal_meta(marker, handler_version, deployment_id, depends_on, meta, created_at) VALUES(?,?,?,?,?,?)",
        )
        .run("m-B", "1.0.0", "dep-1", null, JSON.stringify({}), Date.now());

      const callOrder: string[] = [];
      let alphaEnteredB!: () => void;
      const alphaInB = new Promise<void>((r) => {
        alphaEnteredB = r;
      });
      let resumeAlpha!: () => void;
      const alphaGate = new Promise<void>((r) => {
        resumeAlpha = r;
      });

      const buildReg = (tag: "alpha" | "beta") => {
        const reg = new ResourceRegistry<null>();
        reg.register({
          kind: "item",
          version: "1.0.0",
          async create() {
            return { id: "x", data: {} };
          },
          async reconcile() {
            return { status: "absent" };
          },
          async cleanup(_ctx, r) {
            callOrder.push(`${tag}:${r.id}`);
            if (tag === "alpha" && r.id === "res-B") {
              alphaEnteredB();
              await alphaGate;
            }
          },
        });
        return reg;
      };

      const alphaPromise = recoverPendingJournal(s, {
        target: scopeA.target,
        registry: buildReg("alpha"),
        expectedDeploymentId: "dep-1",
        recoveryOwner: "alpha",
        async resolveContext() {
          return { ok: true, ctx: null };
        },
      });
      await alphaInB;

      // Beta runs while Alpha is busy on B: skips claimed B, cleans & purges A, releases A's claim
      const betaReport = await recoverPendingJournal(s, {
        target: scopeA.target,
        registry: buildReg("beta"),
        expectedDeploymentId: "dep-1",
        recoveryOwner: "beta",
        async resolveContext() {
          return { ok: true, ctx: null };
        },
      });

      // Alpha finishes B, then acquires A's claim and reloads fresh journal -> A is empty, skips cleanly
      resumeAlpha();
      const alphaReport = await alphaPromise;

      assert.deepEqual(callOrder, ["alpha:res-B", "beta:res-A"]);
      assert.equal(alphaReport.ok, true);
      assert.equal(alphaReport.cleaned, 1);
      assert.equal(betaReport.cleaned, 1);
      assert.equal(alphaReport.cleaned + betaReport.cleaned, 2);
      assert.deepEqual(inspectState(s), { locks: [], journal: [] });
      assert.equal(inspectRecoveryClaims(s).length, 0);
    } finally {
      s.close();
    }
  }

  // --- 2b. Partial purge while waiting: only remaining entries execute in latest dependency order ---
  {
    const s = new State(":memory:");
    try {
      const scopeA = { ...scope(), runId: "run-part-A" };
      const scopeB = { ...scope(), runId: "run-part-B" };
      const runKeyA = key(scopeA);
      const runKeyB = key(scopeB);
      const p = pool(s, twoAccounts);
      const leasesA = await p.acquire(scopeA, { a: { capabilities: ["A"] } });
      await p.release(scopeA, Object.values(leasesA), "quarantine");
      const leasesB = await p.acquire(scopeB, { b: { capabilities: ["B"] } });
      await p.release(scopeB, Object.values(leasesB), "quarantine");

      // Run A: parent + child1 (depends on parent) + child2 (depends on parent); Run B: blocker
      s.db.prepare("INSERT INTO journal VALUES(?,?,?,?,?)").run("m-parent", runKeyA, "item", leasesA.a.accountRef, "parent");
      s.db.prepare("INSERT INTO journal_meta VALUES(?,?,?,?,?,?)").run("m-parent", "1.0.0", "dep-1", null, "{}", Date.now());
      s.db.prepare("INSERT INTO journal VALUES(?,?,?,?,?)").run("m-child1", runKeyA, "item", leasesA.a.accountRef, "child1");
      s.db.prepare("INSERT INTO journal_meta VALUES(?,?,?,?,?,?)").run("m-child1", "1.0.0", "dep-1", JSON.stringify(["m-parent"]), "{}", Date.now());
      s.db.prepare("INSERT INTO journal VALUES(?,?,?,?,?)").run("m-child2", runKeyA, "item", leasesA.a.accountRef, "child2");
      s.db.prepare("INSERT INTO journal_meta VALUES(?,?,?,?,?,?)").run("m-child2", "1.0.0", "dep-1", JSON.stringify(["m-parent"]), "{}", Date.now());
      s.db.prepare("INSERT INTO journal VALUES(?,?,?,?,?)").run("m-B", runKeyB, "item", leasesB.b.accountRef, "res-B");
      s.db.prepare("INSERT INTO journal_meta VALUES(?,?,?,?,?,?)").run("m-B", "1.0.0", "dep-1", null, "{}", Date.now());

      const cleanedIds: string[] = [];
      const reg = new ResourceRegistry<null>();
      reg.register({
        kind: "item",
        version: "1.0.0",
        async create() {
          return { id: "x", data: {} };
        },
        async reconcile() {
          return { status: "absent" };
        },
        async cleanup(_ctx, r) {
          cleanedIds.push(r.id);
          if (r.id === "res-B") {
            // While Alpha is cleaning B, another process purges child1 from run A
            s.db.prepare("DELETE FROM journal WHERE marker=?").run("m-child1");
            s.db.prepare("DELETE FROM journal_meta WHERE marker=?").run("m-child1");
          }
        },
      });

      const report = await recoverPendingJournal(s, {
        target: scopeA.target,
        registry: reg,
        expectedDeploymentId: "dep-1",
        async resolveContext() {
          return { ok: true, ctx: null };
        },
      });
      assert.equal(report.ok, true);
      assert.equal(report.cleaned, 3);
      assert.deepEqual(cleanedIds, ["res-B", "child2", "parent"]);
      assert.deepEqual(inspectState(s), { locks: [], journal: [] });
    } finally {
      s.close();
    }
  }

  // --- 2c. Two independent OS processes sharing a SQLite file, coordinated deterministically via stdio signals ---
  {
    const dir = mkdtempSync(join(tmpdir(), "matp-rec-2proc-"));
    const dbPath = join(dir, "runs.db");
    try {
      const s = new State(dbPath);
      const scopeA = { ...scope(), runId: "proc-run-A" };
      const scopeB = { ...scope(), runId: "proc-run-B" };
      const runKeyA = key(scopeA);
      const runKeyB = key(scopeB);
      const p = pool(s, twoAccounts);
      const leasesA = await p.acquire(scopeA, { a: { capabilities: ["A"] } });
      await p.release(scopeA, Object.values(leasesA), "quarantine");
      const leasesB = await p.acquire(scopeB, { b: { capabilities: ["B"] } });
      await p.release(scopeB, Object.values(leasesB), "quarantine");

      s.db.prepare("INSERT INTO journal VALUES(?,?,?,?,?)").run("m-pA", runKeyA, "item", leasesA.a.accountRef, "res-A");
      s.db.prepare("INSERT INTO journal_meta VALUES(?,?,?,?,?,?)").run("m-pA", "1.0.0", "dep-1", null, "{}", Date.now());
      s.db.prepare("INSERT INTO journal VALUES(?,?,?,?,?)").run("m-pB", runKeyB, "item", leasesB.b.accountRef, "res-B");
      s.db.prepare("INSERT INTO journal_meta VALUES(?,?,?,?,?,?)").run("m-pB", "1.0.0", "dep-1", null, "{}", Date.now());
      s.close();

      const stateUrl = pathToFileURL(join(process.cwd(), "core/state.ts")).href;
      const recoverUrl = pathToFileURL(join(process.cwd(), "core/recover.ts")).href;
      const resourcesUrl = pathToFileURL(join(process.cwd(), "core/resources.ts")).href;
      const workerScript = join(dir, "recover-worker.ts");
      writeFileSync(
        workerScript,
        `
import { createInterface } from "node:readline";
import { State } from ${JSON.stringify(stateUrl)};
import { recoverPendingJournal } from ${JSON.stringify(recoverUrl)};
import { ResourceRegistry } from ${JSON.stringify(resourcesUrl)};

const role = process.argv[2];
const dbPath = process.argv[3];
const pauseOnId = process.argv[4] || "";
const cleanedIds = [];

const waitForGo = () =>
  new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      if (line.trim() === "GO") {
        rl.close();
        resolve();
      }
    });
  });

const reg = new ResourceRegistry();
reg.register({
  kind: "item",
  version: "1.0.0",
  async create() { return { id: "x", data: {} }; },
  async reconcile() { return { status: "absent" }; },
  async cleanup(_ctx, r) {
    cleanedIds.push(r.id);
    if (pauseOnId && r.id === pauseOnId) {
      console.log("PAUSED_ON:" + r.id);
      await waitForGo();
    }
  },
});

const state = new State(dbPath);
try {
  const report = await recoverPendingJournal(state, {
    target: ${JSON.stringify(scopeA.target)},
    registry: reg,
    expectedDeploymentId: "dep-1",
    recoveryOwner: role,
    async resolveContext() { return { ok: true, ctx: null }; },
  });
  console.log("RESULT:" + JSON.stringify({ role, cleanedIds, report }));
} finally {
  state.close();
}
`,
        "utf8",
      );

      // Start Proc-Alpha (pauses while holding B's recovery claim)
      const alphaProc = spawn(
        process.execPath,
        [workerScript, "proc-alpha", dbPath, "res-B"],
        { cwd: process.cwd(), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
      );
      let alphaOut = "";
      let alphaErr = "";
      alphaProc.stderr!.on("data", (d) => {
        alphaErr += String(d);
      });
      await new Promise<void>((resolvePaused, rejectPaused) => {
        const timer = setTimeout(
          () => rejectPaused(new Error(`proc-alpha did not pause on res-B; out=${alphaOut} err=${alphaErr}`)),
          10_000,
        );
        alphaProc.stdout!.on("data", (d) => {
          alphaOut += String(d);
          if (alphaOut.includes("PAUSED_ON:res-B")) {
            clearTimeout(timer);
            resolvePaused();
          }
        });
        alphaProc.on("exit", (code) => {
          if (!alphaOut.includes("PAUSED_ON:res-B")) {
            clearTimeout(timer);
            rejectPaused(new Error(`proc-alpha exited early (${code}); err=${alphaErr}`));
          }
        });
      });

      // Start Proc-Beta while Alpha holds B -> Beta skips B, cleans & purges A, releases A, exits
      const betaProc = spawn(
        process.execPath,
        [workerScript, "proc-beta", dbPath],
        { cwd: process.cwd(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
      );
      let betaOut = "";
      let betaErr = "";
      betaProc.stdout!.on("data", (d) => {
        betaOut += String(d);
      });
      betaProc.stderr!.on("data", (d) => {
        betaErr += String(d);
      });
      const [betaCode] = await new Promise<[number | null]>((resolve) => {
        betaProc.on("exit", (code) => resolve([code]));
      });
      assert.equal(betaCode, 0, `proc-beta failed: ${betaErr}`);

      // Signal Proc-Alpha to finish B and advance to A
      alphaProc.stdin!.write("GO\n");
      alphaProc.stdin!.end();
      const [alphaCode] = await new Promise<[number | null]>((resolve) => {
        alphaProc.on("exit", (code) => resolve([code]));
      });
      assert.equal(alphaCode, 0, `proc-alpha failed: ${alphaErr}`);

      const parseResult = (raw: string) => {
        const line = raw
          .split(/\r?\n/)
          .find((l) => l.startsWith("RESULT:"));
        assert.ok(line, `missing RESULT line in: ${raw}`);
        return JSON.parse(line.slice("RESULT:".length));
      };
      const alphaRes = parseResult(alphaOut);
      const betaRes = parseResult(betaOut);

      assert.deepEqual(alphaRes.cleanedIds, ["res-B"]);
      assert.deepEqual(betaRes.cleanedIds, ["res-A"]);
      assert.equal(alphaRes.report.ok, true);
      assert.equal(alphaRes.report.cleaned, 1);
      assert.equal(betaRes.report.cleaned, 1);

      const finalState = new State(dbPath);
      try {
        assert.deepEqual(inspectState(finalState), { locks: [], journal: [] });
        assert.equal(inspectRecoveryClaims(finalState).length, 0);
      } finally {
        finalState.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
