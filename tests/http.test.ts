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
