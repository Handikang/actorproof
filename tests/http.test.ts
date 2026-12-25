import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { http } from "../drivers/http.ts";
import { State, pool } from "../core/state.ts";
import { passed, runner } from "../core/runner.ts";
import { scope } from "../examples/approval.ts";
import type { Adapter } from "../contracts.ts";

test("single actor: HTTP read through core with origin guard", async (t) => {
  const server = createServer((req, res) =>
    res.end(req.headers["x-demo"] === "reader" ? "reader" : "unknown"),
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const state = new State(":memory:");
  t.after(() => {
    server.close();
    state.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  const adapter: Adapter<ReturnType<typeof http>> = {
    async verifyTarget(s) {
      assert.equal(s.target.origin, origin);
    },
    async open(s) {
      return http(origin, { "x-demo": "reader" }, s.signal);
    },
    async subject(_, get) {
      return (await get("/me")).text();
    },
    async reconcile() {
      throw Error();
    },
    async cleanup() {
      throw Error();
    },
    async close() {},
  };
  const r = await runner(state).execute(
    {
      ...scope(),
      target: { origin, mode: "read", environment: "test", project: "catalog" },
    },
    pool(state, [{ ref: "r", subject: "reader", capabilities: ["read"] }]),
    adapter,
    {
      id: "catalog",
      mode: "read",
      roles: { viewer: { capabilities: ["read"] } },
      async run({ viewer }) {
        assert.equal(await (await viewer("/")).text(), "reader");
        await assert.rejects(viewer("https://other.invalid"));
      },
    },
  );
  assert.ok(passed(r));
});

test("http client supports post/json helpers and automatic EvidenceCollector tracing", async (t) => {
  const { EvidenceCollector } = await import("../core/evidence.ts");
  const { DiagnosticError } = await import("../core/runner.ts");

  const server = createServer(async (req, res) => {
    if (req.url === "/echo" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          contentType: req.headers["content-type"],
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        }),
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = ["http", "://", "127.0.0.1:", String(address.port)].join("");

  const evidence = new EvidenceCollector(10);
  const client = http(origin, { "x-actor": "A" }, new AbortController().signal, {
    evidence,
    role: "author",
  });

  const payload = await client.json<{ contentType: string; body: { name: string } }>(
    "/echo",
    { method: "POST", body: { name: "actorproof" } },
  );
  assert.equal(payload.contentType, "application/json");
  assert.equal(payload.body.name, "actorproof");

  await assert.rejects(
    client.json("/missing"),
    (err: unknown) => err instanceof DiagnosticError && err.code === "HTTP_404",
  );

  // Network/abort failure should also be recorded in EvidenceCollector traces
  const aborted = new AbortController();
  aborted.abort(new Error("aborted-by-test"));
  await assert.rejects(
    client.get("/aborted-check?token=secret", { signal: aborted.signal }),
  );
  const traces = evidence.getTraces();
  assert.equal(traces.length, 3);
  assert.equal(traces[2].httpStatus, undefined);
  assert.ok(!traces[2].path.includes("secret"));
  assert.ok(traces[2].bizMsg);
});
