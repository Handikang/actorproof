import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { discoverPlugins, findPlugin } from "../core/plugin.ts";

test("discoverPlugins loads built-in demo-saas plugin and executes cases", async () => {
  const plugins = await discoverPlugins([resolve("examples")]);
  const demo = findPlugin(plugins, "demo-saas");
  assert.ok(demo);
  assert.equal(demo.list().length, 2);
  const ok = await demo.run({ cases: ["approve"] });
  assert.equal(ok, true);
});

test("discoverPlugins loads external plugins and supports case-insensitive lookup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "actorproof-plugin-"));
  try {
    const sub = join(dir, "sample-app");
    mkdirSync(sub, { recursive: true });
    writeFileSync(
      join(sub, "plugin.ts"),
      `export const plugin = {
        name: "SampleApp",
        description: "temp plugin",
        list: () => [{ id: "S-1", name: "smoke", mode: "read", description: "smoke" }],
        run: async () => true,
      };`,
      "utf8",
    );
    const plugins = await discoverPlugins([dir]);
    const found = findPlugin(plugins, "sampleapp");
    assert.ok(found);
    assert.equal(found.list()[0].id, "S-1");
    assert.equal(await found.run({ cases: [] }), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
