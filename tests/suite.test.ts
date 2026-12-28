import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DiagnosticError,
  createAdapter,
  defineSuite,
  listFailures,
  trackResource,
} from "../index.ts";

type DemoActor = {
  ref: string;
  read(id: string): Promise<string | undefined>;
  create(value: string): Promise<string>;
};

test("defineSuite supports both single-actor and multi-actor cases with minimal boilerplate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "actorproof-suite-"));
  const failuresDir = join(dir, "failures");
  const store = new Map<string, { owner: string; value: string }>();

  try {
    const suite = defineSuite<DemoActor>({
      name: "sample-suite",
      description: "Unified single & multi actor suite test",
      setup() {
        return {
          target: {
            project: "sample",
            environment: "test",
            origin: "https://sample.invalid",
            mode: "write",
          },
          accounts: [
            { ref: "u1", subject: "u1", capabilities: ["read", "write"] },
            { ref: "u2", subject: "u2", capabilities: ["read"] },
          ],
          dbPath: ":memory:",
          failuresDir,
          adapter: createAdapter<DemoActor>({
            async open(_scope, lease, journal) {
              return {
                ref: lease.accountRef,
                async read(id) {
                  return store.get(id)?.value;
                },
                async create(value) {
                  const res = await trackResource(
                    journal,
                    "doc",
                    lease.accountRef,
                    async (marker) => {
                      store.set(marker, { owner: lease.accountRef, value });
                      return marker;
                    },
                  );
                  return res.id;
                },
              };
            },
            async subject(_scope, actor) {
              return actor.ref;
            },
            async cleanup(_scope, resource) {
              store.delete(resource.id);
            },
          }),
        };
      },
    })
      .single(
        {
          id: "S-1",
          name: "single-read",
          capability: "read",
          description: "Single actor read test",
        },
        async (actor) => {
          assert.equal(await actor.read("missing"), undefined);
        },
      )
      .multi(
        {
          id: "M-1",
          name: "multi-collab",
          mode: "write",
          roles: {
            writer: ["write"],
            reader: ["read"],
          },
          description: "Writer creates and reader observes, then auto-cleaned",
        },
        async ({ writer, reader }) => {
          const id = await writer.create("hello");
          assert.equal(await reader.read(id), "hello");
        },
      )
      .single(
        {
          id: "S-2",
          name: "failing-single",
          capability: "read",
          description: "Failing single actor writes evidence report",
        },
        async () => {
          throw new DiagnosticError("EXPECTED_FAIL", "deliberate failure");
        },
      );

    // List metadata
    assert.equal(suite.list().length, 3);
    assert.deepEqual(suite.list()[0].roles, ["actor"]);
    assert.deepEqual(suite.list()[1].roles, ["writer", "reader"]);

    // Run passing cases
    const passReport = await suite.run({ cases: ["S-1", "M-1"] });
    assert.equal(passReport.ok, true);
    assert.equal(passReport.passed, 2);
    assert.equal(store.size, 0);

    // Run failing case and verify auto-evidence
    const failReport = await suite.run({ cases: ["S-2"] });
    assert.equal(failReport.ok, false);
    assert.equal(failReport.failed, 1);
    assert.ok(failReport.results[0].result.evidencePath);
    assert.equal(listFailures(failuresDir, 5).length, 1);

    // Convert to TestPlugin
    const plugin = suite.toPlugin();
    assert.equal(plugin.name, "sample-suite");
    assert.equal(await plugin.run({ cases: ["single-read"] }), true);

    // docSnapshot truncation is enforced on defineSuite().toPlugin()
    assert.equal(
      await plugin.run({
        cases: ["single-read"],
        docSnapshot: { source: "doc:1", method: "mcp", truncated: true },
      }),
      false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("defineSuite propagates recordUnmanagedWrite into BatchRunReport as unverified", async () => {
  const suite = defineSuite<{ ref: string }>({
    name: "unmanaged-suite",
    description: "Verifies unmanaged write propagation",
    setup() {
      return {
        target: {
          project: "unmanaged",
          environment: "test",
          origin: "https://unmanaged.invalid",
          mode: "write",
        },
        accounts: [{ ref: "u1", subject: "u1", capabilities: ["write"] }],
        dbPath: ":memory:",
        adapter: createAdapter({
          async open(_s, lease) {
            return { ref: lease.accountRef };
          },
          async subject(_s, actor) {
            return actor.ref;
          },
        }),
      };
    },
  }).single(
    {
      id: "U-1",
      name: "write-unmanaged",
      mode: "write",
      capability: "write",
      description: "declares an unmanaged write",
    },
    async (_actor, ctx) => {
      ctx.evidence.recordUnmanagedWrite("POST /tickets (no cleanup API)");
    },
  );

  const plugin = suite.toPlugin();
  const detailed = await plugin.runDetailed!({ cases: ["U-1"] });
  assert.equal(detailed.cleanupVerification, "unverified");
  assert.equal(detailed.ok, false);
  assert.deepEqual(detailed.cases[0].unmanagedWrites, [
    "POST /tickets (no cleanup API)",
  ]);
});
