import { parseArgs } from "node:util";
import { listFailures } from "./evidence.ts";
import { discoverPlugins, findPlugin } from "./plugin.ts";
import { State, inspectState, purgeJournal, unlockRun } from "./state.ts";

const usage = `Usage:
  node core/cli.ts list
  node core/cli.ts run <plugin> [cases...] [--local] [--direct] [--keep-open] [--origin <url>] [--ui-origin <url>] [--api-prefix <prefix>]
  node core/cli.ts status [--db <path>]
  node core/cli.ts unlock --run <runId|runKey> [--force] [--db <path>]
  node core/cli.ts purge --marker <marker> [--db <path>]
  node core/cli.ts failures [--dir <path>] [--limit <n>]`;

const [command, ...rest] = process.argv.slice(2);
if (
  !command ||
  !["list", "run", "status", "unlock", "purge", "failures"].includes(command)
) {
  console.error(usage);
  process.exitCode = 2;
} else {
  const { values, positionals } = parseArgs({
    args: rest,
    options: {
      db: { type: "string", default: ".state/runs.db" },
      dir: { type: "string", default: ".state/failures" },
      limit: { type: "string", default: "10" },
      run: { type: "string" },
      marker: { type: "string" },
      force: { type: "boolean", default: false },
      local: { type: "boolean", default: false },
      headless: { type: "boolean", default: false },
      direct: { type: "boolean", default: false },
      "keep-open": { type: "boolean", default: false },
      origin: { type: "string" },
      "ui-origin": { type: "string" },
      "api-prefix": { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });

  if (command === "list") {
    const plugins = await discoverPlugins();
    console.log(
      JSON.stringify(
        plugins.map((p) => ({
          name: p.name,
          description: p.description,
          cases: p.list(),
        })),
        null,
        2,
      ),
    );
  } else if (command === "run") {
    const [pluginName, ...cases] = positionals;
    if (!pluginName) {
      console.error("Missing <plugin> name. Run `npm run list` to inspect plugins.");
      process.exitCode = 2;
    } else {
      const plugins = await discoverPlugins();
      const target = findPlugin(plugins, pluginName);
      if (!target) {
        console.error(
          `Plugin "${pluginName}" not found. Available: ${plugins.map((p) => p.name).join(", ") || "(none)"}`,
        );
        process.exitCode = 2;
      } else {
        const ok = await target.run({
          cases,
          local: values.local || values.headless,
          direct: values.direct,
          keepOpen: values["keep-open"],
          origin: values.origin,
          uiOrigin: values["ui-origin"],
          apiPrefix: values["api-prefix"],
        });
        if (!ok) process.exitCode = 1;
      }
    }
  } else if (command === "failures") {
    const limit = Math.max(1, Number.parseInt(values.limit ?? "10", 10) || 10);
    console.log(
      JSON.stringify(
        listFailures(values.dir ?? ".state/failures", limit),
        null,
        2,
      ),
    );
  } else {
    const dbPath = values.db ?? ".state/runs.db";
    const state = new State(dbPath);
    try {
      if (command === "status") {
        const { locks, journal } = inspectState(state);
        const now = Date.now();
        console.log(
          JSON.stringify(
            {
              db: dbPath,
              locks: locks.map((l) => ({ ...l, idleMs: now - l.heartbeat })),
              journal,
            },
            null,
            2,
          ),
        );
      } else if (command === "unlock") {
        if (!values.run) {
          console.error("Missing --run <runId|runKey>");
          process.exitCode = 2;
        } else {
          console.log(JSON.stringify(unlockRun(state, values.run, values.force)));
        }
      } else if (command === "purge") {
        if (!values.marker) {
          console.error("Missing --marker <marker>");
          process.exitCode = 2;
        } else {
          console.log(JSON.stringify(purgeJournal(state, values.marker)));
        }
      }
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    } finally {
      state.close();
    }
  }
}
