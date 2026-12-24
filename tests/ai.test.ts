import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { demoPlan, demoRequirements, validatePlan } from "../ai/plan.ts";
import {
  analyzeExecution,
  newTask,
  runTask,
  TaskService,
  terminal,
  type AiTask,
} from "../ai/workflow.ts";
import { generatePlan, type ModelConfig } from "../ai/provider.ts";
import { example } from "../examples/approval.ts";
import { inspectState, State } from "../core/state.ts";
import { createDashboardServer } from "../dashboard/server.ts";

function workspace(t: { after(fn: () => void): void }, cleanup = true) {
  const dir = mkdtempSync(join(tmpdir(), "actorproof-ai-"));
  if (cleanup) t.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    dir,
    dbPath: join(dir, "runs.db"),
    failuresDir: join(dir, "failures"),
  };
}
async function modelServer(
  t: { after(fn: () => Promise<void>): void },
  reply: (request: any) => unknown,
) {
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const request = JSON.parse(text);
    requests.push(request);
    assert.equal(req.url, "/v1/responses");
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(reply(request)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  return {
    requests,
    config: {
      apiKey: "test-key",
      model: "test-model",
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    } satisfies ModelConfig,
  };
}
const modelOutput = (value: unknown) => ({
  status: "completed",
  output: [
    {
      type: "message",
      content: [{ type: "output_text", text: JSON.stringify(value) }],
    },
  ],
});

test("validator rejects generated code, unauthorized roles, invalid ordering, duplicates and vacuous plans", () => {
  const plan = demoPlan(demoRequirements[1]);
  assert.equal(validatePlan(plan).steps.length, 4);
  assert.throws(() => validatePlan({ ...plan, code: "process.exit()" }));
  assert.throws(() =>
    validatePlan({
      ...plan,
      steps: [plan.steps[1], plan.steps[0], plan.steps[2]],
    }),
  );
  assert.throws(() =>
    validatePlan({
      ...plan,
      steps: [{ ...plan.steps[0], role: "observer" }, ...plan.steps.slice(1)],
    }),
  );
  assert.throws(() => validatePlan({ ...plan, steps: [plan.steps[0]] }));
  assert.throws(() =>
    validatePlan({ ...plan, steps: [...plan.steps, plan.steps[2]] }),
  );
  assert.throws(() => validatePlan({ ...plan, blockers: ["missing context"] }));
  assert.throws(() => validatePlan({ ...plan, contextVersion: "other" }));
});

test("all offline requirements execute genuine actor workflows and leave accounts/resources clean", async (t) => {
  const w = workspace(t);
  const service = new TaskService(join(w.dir, "tasks"), w);
  t.after(() => service.close());
  for (const requirement of demoRequirements) {
    const started = service.start(requirement, "demo");
    const task = (await service.wait(started.id))!;
    assert.equal(task.status, "completed");
    assert.equal(task.analysis?.verdict, "passed");
    assert.equal(task.execution?.remainingResources, 0);
    assert.equal(task.execution?.result.cleanup, "clean");
    assert.ok(task.execution?.steps.every((s) => s.status === "passed"));
    assert.deepEqual(
      task.events.map((e) => e.status),
      [
        "queued",
        "planning",
        "validating",
        "executing",
        "analyzing",
        "completed",
      ],
    );
    assert.equal(
      JSON.parse(readFileSync(join(w.dir, "tasks", `${task.id}.json`), "utf8"))
        .analysis.verdict,
      "passed",
    );
  }
  const state = new State(w.dbPath);
  try {
    assert.deepEqual(inspectState(state), { locks: [], journal: [] });
  } finally {
    state.close();
  }
  const reloaded = new TaskService(join(w.dir, "tasks"), w);
  assert.equal(reloaded.list().length, 3);
  await reloaded.close();
});

test("unsupported requirements block without creating resources; invalid input is rejected", async (t) => {
  const w = workspace(t);
  const service = new TaskService(join(w.dir, "tasks"), w);
  t.after(() => service.close());
  assert.throws(() => service.start("", "demo"));
  assert.throws(() => service.start("a".repeat(2001), "demo"));
  assert.throws(() => service.start("test", "unknown"));
  assert.throws(() => service.get("../../secrets"));
  const task = (await service.wait(service.start("测试支付退款", "demo").id))!;
  assert.equal(task.status, "blocked");
  assert.equal(task.execution, undefined);
  assert.equal(task.analysis?.verdict, "blocked");
});

test("model planning uses strict schema; model analysis is evidence-linked and cannot override verdict", async (t) => {
  const w = workspace(t);
  const mock = await modelServer(t, (request) => {
    const input = JSON.parse(request.input);
    return modelOutput(
      input.context
        ? demoPlan(demoRequirements[1])
        : {
            summary: "状态和隐私断言均符合预期，资源已回收。",
            evidenceIds: [input.evidence.cleanupEvidenceId],
          },
    );
  });
  const task = newTask("请检查申请完成审批后只有申请人能查看", "model");
  await runTask(task, {
    ...w,
    signal: new AbortController().signal,
    save() {},
    model: mock.config,
  });
  assert.equal(task.status, "completed");
  assert.equal(task.analysis?.verdict, "passed");
  assert.ok(task.analysis?.modelCommentary);
  assert.equal(mock.requests.length, 2);
  assert.equal(mock.requests[0].text.format.strict, true);
  assert.equal(mock.requests[0].store, false);
  assert.ok(!JSON.stringify(task).includes("test-key"));
});

test("invalid model plans are blocked before execution; incomplete and refused outputs fail clearly", async (t) => {
  const w = workspace(t);
  const mock = await modelServer(t, () =>
    modelOutput({ ...demoPlan(demoRequirements[0]), steps: [] }),
  );
  const task = newTask("审批测试", "model");
  await runTask(task, {
    ...w,
    signal: new AbortController().signal,
    save() {},
    model: mock.config,
  });
  assert.equal(task.status, "blocked");
  assert.equal(task.execution, undefined);
  assert.match(task.error!, /计划校验失败/);
  const refused = await modelServer(t, () => ({
    status: "completed",
    output: [{ type: "message", content: [{ type: "refusal" }] }],
  }));
  await assert.rejects(
    generatePlan("审批", "model", new AbortController().signal, refused.config),
    /结构化结果/,
  );
});

test("assertion failure is recorded with expected/actual and cleanup still runs", async (t) => {
  const w = workspace(t);
  const task = newTask(demoRequirements[1], "demo");
  await runTask(task, {
    ...w,
    signal: new AbortController().signal,
    save() {},
    createExample() {
      const app = example();
      const open = app.adapter.open;
      app.adapter.open = async (...args) => {
        const actor = await open(...args);
        actor.approve = () => {}; // Simulate a broken implementation, not a weakened assertion.
        return actor;
      };
      return app;
    },
  });
  assert.equal(task.status, "completed");
  assert.equal(task.analysis?.verdict, "failed");
  assert.equal(task.execution?.steps[2].actual, "new");
  assert.equal(task.execution?.steps[2].expected, "approved");
  assert.equal(task.execution?.steps[2].status, "failed");
  assert.equal(task.execution?.steps[3].status, "skipped");
  assert.equal(task.execution?.remainingResources, 0);
  assert.equal(task.execution?.result.cleanup, "clean");
  assert.ok(task.execution?.result.evidencePath);
  const dirty = structuredClone(task.execution!);
  dirty.result.outcome = "passed";
  dirty.result.cleanup = "pending";
  assert.equal(analyzeExecution(dirty).verdict, "failed");
  assert.equal(analyzeExecution(dirty).category, "cleanup_pending");
});

test("unverifiable model commentary falls back to deterministic analysis", async (t) => {
  const w = workspace(t);
  const mock = await modelServer(t, (request) =>
    modelOutput(
      JSON.parse(request.input).context
        ? demoPlan(demoRequirements[0])
        : { summary: "通过", evidenceIds: ["invented-evidence"] },
    ),
  );
  const task = newTask("审批", "model");
  await runTask(task, {
    ...w,
    model: mock.config,
    signal: new AbortController().signal,
    save() {},
  });
  assert.equal(task.analysis?.verdict, "passed");
  assert.equal(task.analysis?.modelCommentary, undefined);
  assert.ok(task.analysis?.modelWarning);
});

test("blocked setup and real cleanup failures cannot be reported as a pass", async (t) => {
  const w = workspace(t);
  const blocked = newTask(demoRequirements[0], "demo");
  await runTask(blocked, {
    ...w,
    signal: new AbortController().signal,
    save() {},
    createExample() {
      const app = example();
      app.adapter.verifyTarget = async () => {
        throw new Error("wrong target");
      };
      return app;
    },
  });
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.analysis?.verdict, "blocked");
  assert.ok(blocked.execution?.steps.every((s) => s.status === "skipped"));
  const dirty = newTask(demoRequirements[0], "demo");
  await runTask(dirty, {
    ...w,
    signal: new AbortController().signal,
    save() {},
    createExample() {
      const app = example();
      app.adapter.cleanup = async () => {
        throw new Error("cleanup unavailable");
      };
      return app;
    },
  });
  assert.equal(dirty.execution?.result.outcome, "passed");
  assert.equal(dirty.execution?.result.cleanup, "pending");
  assert.equal(dirty.execution?.remainingResources, 1);
  assert.equal(dirty.analysis?.verdict, "failed");
  assert.equal(dirty.analysis?.category, "cleanup_pending");
});

test("cancellation after resource creation still invokes cleanup and retains execution evidence", async (t) => {
  const w = workspace(t);
  const controller = new AbortController();
  const task = newTask(demoRequirements[1], "demo");
  await runTask(task, {
    ...w,
    signal: controller.signal,
    save() {},
    createExample() {
      const app = example();
      const open = app.adapter.open;
      app.adapter.open = async (...args) => {
        const actor = await open(...args);
        const submit = actor.submit;
        actor.submit = async () => {
          const id = await submit();
          controller.abort();
          return id;
        };
        return actor;
      };
      return app;
    },
  });
  assert.equal(task.status, "cancelled");
  assert.equal(task.analysis?.verdict, undefined);
  assert.equal(task.execution?.remainingResources, 0);
  assert.ok(task.execution?.result.evidencePath);
});

test("cancellation and interrupted persisted tasks never become a pass", async (t) => {
  const w = workspace(t);
  const dir = join(w.dir, "tasks");
  const service = new TaskService(dir, w);
  const task = service.start(demoRequirements[1], "demo");
  assert.equal(service.cancel(task.id), true);
  assert.equal((await service.wait(task.id))?.status, "cancelled");
  const interrupted = newTask(demoRequirements[0], "demo");
  interrupted.status = "executing";
  service.save(interrupted);
  await service.close();
  const restored = new TaskService(dir, w);
  assert.equal(restored.get(interrupted.id)?.status, "failed");
  assert.match(restored.get(interrupted.id)?.error ?? "", /服务重启/);
  await restored.close();
});

test("dashboard exposes one-sentence workflow, persisted results and input validation", async (t) => {
  const w = workspace(t, false);
  const dashboard = createDashboardServer({
    dbPath: w.dbPath,
    failuresDir: w.failuresDir,
    pluginRoots: [],
  });
  await new Promise<void>((resolve) =>
    dashboard.server.listen(0, "127.0.0.1", resolve),
  );
  t.after(async () => {
    await dashboard.close();
    rmSync(w.dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(dashboard.server.address() as AddressInfo).port}`;
  const context = (await (await fetch(`${base}/api/ai/context`)).json()) as {
    demoRequirements: string[];
  };
  assert.equal(context.demoRequirements.length, 3);
  const response = await fetch(`${base}/api/ai/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requirement: demoRequirements[1], mode: "demo" }),
  });
  assert.equal(response.status, 202);
  let { task } = (await response.json()) as { task: AiTask };
  for (let i = 0; i < 100 && !terminal(task.status); i++) {
    ({ task } = (await (
      await fetch(`${base}/api/ai/tasks/${task.id}`)
    ).json()) as { task: AiTask });
    if (!terminal(task.status))
      await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(task.analysis?.verdict, "passed");
  const listed = (await (await fetch(`${base}/api/ai/tasks`)).json()) as {
    tasks: AiTask[];
  };
  assert.equal(listed.tasks.length, 1);
  assert.equal(
    (
      await fetch(`${base}/api/ai/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: '{"requirement":""}',
      })
    ).status,
    400,
  );
  assert.equal((await fetch(`${base}/ai.js`)).status, 200);
  assert.match(await (await fetch(base)).text(), /aiTaskForm/);
});
