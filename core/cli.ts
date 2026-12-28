import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { DeployManifest, DocSnapshotMeta } from "../contracts.ts";
import { loadConfig, resolveProfile } from "./config.ts";
import { listFailures } from "./evidence.ts";
import { discoverPlugins, findPlugin } from "./plugin.ts";
import {
  buildBatchReport,
  loadDeployManifest,
  loadDocSnapshot,
  verifyDeployManifest,
  writeBatchReports,
} from "./reporter.ts";
import { State, inspectState, purgeJournal, unlockRun } from "./state.ts";

const usage = `Usage:
  node core/cli.ts list [--json]
  node core/cli.ts init <plugin-name> [--force]
  node core/cli.ts profiles [--json]
  node core/cli.ts run <plugin> [cases...] [--profile <name>] [--local] [--direct] [--keep-open] [--origin <url>] [--ui-origin <url>] [--api-prefix <prefix>] [--manifest <path>] [--expect-commit <sha>] [--doc-source <ref>] [--doc-snapshot <path>] [--doc-method <mcp|browser|xlsx|csv|local>] [--doc-total-rows <n>] [--doc-last-row <id>] [--doc-complete] [--doc-truncated] [--report-json <path>] [--report-md <path>]
  node core/cli.ts status [--db <path>] [--json]
  node core/cli.ts recover <plugin> [--db <path>] [--run <runId|runKey>] [--local] [--direct] [--origin <url>] [--manifest <path>] [--expected-deployment-id <id>] [--stale-heartbeat-ms <ms>] [--json]
  node core/cli.ts unlock --run <runId|runKey> [--force] [--db <path>]
  node core/cli.ts purge --marker <marker> [--db <path>]
  node core/cli.ts failures [--dir <path>] [--limit <n>] [--json]`;

function pluginTemplate(name: string): string {
  return `import assert from "node:assert/strict";
import {
  createAdapter,
  defineSuite,
  http,
  trackResource,
  type HttpClient,
} from "../../index.ts";

type AppActor = {
  accountRef: string;
  client: HttpClient;
  createItem(title: string): Promise<string>;
};

const suite = defineSuite<AppActor>({
  name: ${JSON.stringify(name)},
  description: "${name} single-actor & multi-actor E2E test suite",
  setup(options, evidence) {
    const origin = options.origin ?? "REPLACE_WITH_ORIGIN";
    return {
      target: { project: ${JSON.stringify(name)}, environment: "local", origin, mode: "write" },
      accounts: [
        { ref: "user-a", subject: "user-a", capabilities: ["read", "write"] },
        { ref: "user-b", subject: "user-b", capabilities: ["read", "approve"] },
      ],
      adapter: createAdapter<AppActor>({
        async open(scope, lease, journal) {
          const client = http(origin, { "x-user": lease.accountRef }, scope.signal, {
            evidence,
            role: lease.accountRef,
          });
          return {
            accountRef: lease.accountRef,
            client,
            async createItem(title: string) {
              const res = await trackResource(journal, "item", lease.accountRef, async (marker) => {
                const created = await client.json<{ id: string }>("/api/items", {
                  method: "POST",
                  body: { title, marker },
                });
                return created.id;
              });
              return res.id;
            },
          };
        },
        async subject(_scope, actor) {
          return actor.accountRef;
        },
        async cleanup(scope, resource) {
          const client = http(origin, { "x-user": resource.ownerRef }, scope.signal);
          await client.delete(\`/api/items/\${resource.id}\`);
        },
      }),
    };
  },
})
  // 单账号日常冒烟测试：直接拿到 actor
  .single(
    {
      id: "SMOKE-001",
      name: "health",
      capability: "read",
      description: "Single-actor read check",
    },
    async (actor, ctx) => {
      await ctx.step("check health endpoint", async () => {
        const res = await actor.client.get("/api/health");
        assert.equal(res.status, 200);
      });
    },
  )
  // 多账号协作测试：按角色声明能力，自动加锁与两阶段清理
  .multi(
    {
      id: "COLLAB-001",
      name: "create-and-review",
      mode: "write",
      roles: {
        author: ["write"],
        reviewer: ["approve"],
      },
      description: "Two-actor create & review workflow",
    },
    async ({ author, reviewer }, ctx) => {
      const id = await ctx.step("author creates item", () => author.createItem("demo"));
      await ctx.step("reviewer reads item", async () => {
        const detail = await reviewer.client.json<{ id: string }>(\`/api/items/\${id}\`);
        assert.equal(detail.id, id);
      });
    },
  );

export const plugin = suite.toPlugin();
`;
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

function formatTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)),
  );
  const line = (cols: readonly string[]) =>
    cols.map((c, i) => pad(c ?? "", widths[i])).join("  ");
  return [
    line(headers),
    widths.map((w) => "-".repeat(w)).join("  "),
    ...rows.map((r) => line(r)),
  ].join("\n");
}

const [command, ...rest] = process.argv.slice(2);
if (
  !command ||
  !["list", "init", "profiles", "run", "recover", "status", "unlock", "purge", "failures"].includes(
    command,
  )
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
      profile: { type: "string" },
      json: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      local: { type: "boolean", default: false },
      headless: { type: "boolean", default: false },
      direct: { type: "boolean", default: false },
      "keep-open": { type: "boolean", default: false },
      origin: { type: "string" },
      "ui-origin": { type: "string" },
      "api-prefix": { type: "string" },
      manifest: { type: "string" },
      "expect-commit": { type: "string" },
      "expected-deployment-id": { type: "string" },
      "stale-heartbeat-ms": { type: "string" },
      "doc-source": { type: "string" },
      "doc-snapshot": { type: "string" },
      "doc-method": { type: "string" },
      "doc-total-rows": { type: "string" },
      "doc-last-row": { type: "string" },
      "doc-complete": { type: "boolean", default: false },
      "doc-truncated": { type: "boolean", default: false },
      "report-json": { type: "string" },
      "report-md": { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });

  if (command === "list") {
    const plugins = await discoverPlugins();
    const payload = plugins.map((p) => ({
      name: p.name,
      description: p.description,
      cases: p.list(),
    }));
    if (values.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else if (!payload.length) {
      console.log("No plugins discovered.");
    } else {
      for (const p of payload) {
        console.log(`\n[${p.name}] ${p.description} (${p.cases.length} cases)`);
        if (p.cases.length) {
          console.log(
            formatTable(
              ["ID", "NAME", "MODE", "UI", "ROLES", "DESCRIPTION"],
              p.cases.map((c) => [
                c.id,
                c.name,
                c.mode,
                c.needsUi ? "yes" : "no",
                (c.roles ?? []).join(",") || "-",
                c.description,
              ]),
            ),
          );
        }
      }
    }
  } else if (command === "init") {
    const [rawName] = positionals;
    const name = rawName?.trim();
    if (!name || !/^[a-zA-Z0-9._-]+$/.test(name)) {
      console.error("Usage: node core/cli.ts init <plugin-name> [--force]");
      process.exitCode = 2;
    } else {
      const dir = resolve("plugins", name);
      const file = resolve(dir, "plugin.ts");
      if (existsSync(file) && !values.force) {
        console.error(`Plugin already exists at ${file}. Pass --force to overwrite.`);
        process.exitCode = 2;
      } else {
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, pluginTemplate(name), "utf8");
        console.log(`Created plugin starter at ${file}`);
      }
    }
  } else if (command === "profiles") {
    const config = loadConfig();
    if (values.json) {
      console.log(JSON.stringify(config, null, 2));
    } else {
      const entries = Object.entries(config.profiles);
      if (!entries.length) {
        console.log(
          "No profiles configured. Create actorproof.config.json or actorproof.local.json to define environment profiles.",
        );
      } else {
        console.log(
          formatTable(
            ["PROFILE", "DEFAULT", "LOCAL", "DIRECT", "ORIGIN", "DESCRIPTION"],
            entries.map(([name, p]) => [
              name,
              config.defaultProfile === name ? "*" : "",
              p.local ? "yes" : "no",
              p.direct ? "yes" : "no",
              p.origin ?? "-",
              p.description ?? "",
            ]),
          ),
        );
      }
    }
  } else if (command === "run") {
    const [pluginName, ...cases] = positionals;
    if (!pluginName) {
      console.error("Missing <plugin> name. Run `npm run list` to inspect plugins.");
      process.exitCode = 2;
    } else {
      const controller = new AbortController();
      const onSignal = (sig: NodeJS.Signals) => {
        if (!controller.signal.aborted) {
          console.error(`\n[actorproof] Received ${sig}, aborting gracefully for cleanup...`);
          controller.abort(new Error(`terminated by ${sig}`));
        }
      };
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
      try {
        const plugins = await discoverPlugins();
        const target = findPlugin(plugins, pluginName);
        if (!target) {
          console.error(
            `Plugin "${pluginName}" not found. Available: ${plugins.map((p) => p.name).join(", ") || "(none)"}`,
          );
          process.exitCode = 2;
        } else {
          let manifest: DeployManifest | undefined;
          if (values.manifest) {
            manifest = loadDeployManifest(values.manifest);
          }
          verifyDeployManifest(manifest, values["expect-commit"]);

          let docSnapshot: DocSnapshotMeta | undefined;
          if (values["doc-snapshot"]) {
            docSnapshot = loadDocSnapshot(values["doc-snapshot"]);
          } else if (
            values["doc-truncated"] ||
            values["doc-complete"] ||
            values["doc-method"] ||
            values["doc-total-rows"] ||
            values["doc-last-row"]
          ) {
            const parsedTotal = values["doc-total-rows"]
              ? Number.parseInt(values["doc-total-rows"], 10)
              : undefined;
            const method =
              (values["doc-method"] as DocSnapshotMeta["method"]) ?? "unknown";
            const trustedNonTruncatingMethod =
              method === "browser" ||
              method === "xlsx" ||
              method === "csv" ||
              method === "local";
            const hasBounds =
              parsedTotal !== undefined &&
              Number.isFinite(parsedTotal) &&
              Boolean(values["doc-last-row"]);
            const truncated: DocSnapshotMeta["truncated"] = values["doc-truncated"]
              ? true
              : values["doc-complete"] || (trustedNonTruncatingMethod && hasBounds)
                ? false
                : "unknown";
            docSnapshot = {
              source: values["doc-source"] ?? "inline",
              method,
              ...(parsedTotal !== undefined && Number.isFinite(parsedTotal)
                ? { totalRows: parsedTotal }
                : {}),
              ...(values["doc-last-row"] ? { lastRowId: values["doc-last-row"] } : {}),
              truncated,
              capturedAt: new Date().toISOString(),
            };
          }

          const config = loadConfig();
          const { profile } = resolveProfile(config, values.profile);
          const runOptions = {
            cases,
            local: values.local || values.headless || Boolean(profile.local),
            direct: values.direct || Boolean(profile.direct),
            keepOpen: values["keep-open"] || Boolean(profile.keepOpen),
            origin: values.origin ?? profile.origin,
            uiOrigin: values["ui-origin"] ?? profile.uiOrigin ?? manifest?.ui?.pcOrigin ?? undefined,
            apiPrefix: values["api-prefix"] ?? profile.apiPrefix,
            signal: controller.signal,
            expectCommit: values["expect-commit"],
            manifestPath: values.manifest,
            reportJsonPath: values["report-json"],
            reportMdPath: values["report-md"],
            docSource: values["doc-source"] ?? docSnapshot?.source,
            docSnapshot,
          };

          const wantReport = Boolean(values["report-json"] || values["report-md"]);
          let ok: boolean;
          if (wantReport && target.runDetailed) {
            const detailed = await target.runDetailed(runOptions);
            const enriched = {
              ...detailed,
              ...(manifest && !detailed.manifest ? { manifest } : {}),
              ...(values["doc-source"] && !detailed.docSource
                ? { docSource: values["doc-source"] }
                : {}),
              ...(docSnapshot && !detailed.docSnapshot ? { docSnapshot } : {}),
              ...(docSnapshot && docSnapshot.truncated !== false
                ? { coverageIncomplete: true, ok: false }
                : {}),
              ...(values["expect-commit"] && !detailed.expectCommit
                ? { expectCommit: values["expect-commit"] }
                : {}),
            };
            const written = writeBatchReports(enriched, {
              jsonPath: values["report-json"],
              mdPath: values["report-md"],
            });
            if (written.jsonPath) console.log(`Report JSON: ${written.jsonPath}`);
            if (written.mdPath) console.log(`Report MD:   ${written.mdPath}`);
            ok = enriched.ok;
          } else {
            const startedAt = Date.now();
            ok = await target.run(runOptions);
            if (docSnapshot && docSnapshot.truncated !== false) {
              ok = false;
            }
            if (wantReport) {
              const fallback = buildBatchReport({
                plugin: target.name,
                startedAt,
                cases: [],
                docSource: values["doc-source"],
                docSnapshot,
                expectCommit: values["expect-commit"],
                manifest,
              });
              const finalOk = ok && !fallback.coverageIncomplete;
              const written = writeBatchReports(
                { ...fallback, ok: finalOk },
                {
                  jsonPath: values["report-json"],
                  mdPath: values["report-md"],
                },
              );
              if (written.jsonPath) console.log(`Report JSON: ${written.jsonPath}`);
              if (written.mdPath) console.log(`Report MD:   ${written.mdPath}`);
              ok = finalOk;
            }
          }
          if (!ok) process.exitCode = 1;
        }
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 2;
      } finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
    }
  } else if (command === "recover") {
    const [pluginName] = positionals;
    if (!pluginName) {
      console.error("Usage: node core/cli.ts recover <plugin> [--db <path>] [--run <runId|runKey>] [--local] [--direct] [--origin <url>] [--manifest <path>] [--json]");
      process.exitCode = 2;
    } else {
      try {
        const plugins = await discoverPlugins();
        const target = findPlugin(plugins, pluginName);
        if (!target) {
          console.error(
            `Plugin "${pluginName}" not found. Available: ${plugins.map((p) => p.name).join(", ") || "(none)"}`,
          );
          process.exitCode = 2;
        } else if (!target.recover) {
          console.error(`Plugin "${pluginName}" does not implement cross-process recovery.`);
          process.exitCode = 2;
        } else {
          const config = loadConfig();
          const { profile } = resolveProfile(config, values.profile);
          const parsedStale = values["stale-heartbeat-ms"]
            ? Number.parseInt(values["stale-heartbeat-ms"], 10)
            : undefined;
          const report = await target.recover({
            dbPath: values.db,
            runMatch: values.run,
            local: values.local || values.headless || Boolean(profile.local),
            direct: values.direct || Boolean(profile.direct),
            origin: values.origin ?? profile.origin,
            manifestPath: values.manifest,
            expectedDeploymentId: values["expected-deployment-id"],
            ...(parsedStale !== undefined && Number.isFinite(parsedStale)
              ? { staleHeartbeatMs: parsedStale }
              : {}),
          });
          if (values.json) {
            console.log(JSON.stringify(report, null, 2));
          } else {
            console.log(
              `Recovery (${target.name}): total=${report.total} cleaned=${report.cleaned} blocked=${report.blocked} failed=${report.failed} releasedLocks=${report.releasedLocks}`,
            );
            if (report.items.length) {
              console.log(
                formatTable(
                  ["MARKER", "KIND", "VERSION", "STATUS", "ACTION", "REASON"],
                  report.items.map((it) => [
                    it.marker,
                    it.kind,
                    it.handlerVersion ?? "-",
                    it.status,
                    it.action ?? "-",
                    it.reason ?? "-",
                  ]),
                ),
              );
            }
          }
          if (!report.ok) process.exitCode = 1;
        }
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 2;
      }
    }
  } else if (command === "failures") {
    const limit = Math.max(1, Number.parseInt(values.limit ?? "10", 10) || 10);
    const items = listFailures(values.dir ?? ".state/failures", limit);
    if (values.json) {
      console.log(JSON.stringify(items, null, 2));
    } else if (!items.length) {
      console.log("No failure reports found.");
    } else {
      console.log(
        formatTable(
          ["TIMESTAMP", "CASE", "OUTCOME", "CLEANUP", "REASON", "REPORT"],
          items.map((f) => [
            f.timestamp,
            f.caseName ? `${f.caseId} (${f.caseName})` : f.caseId,
            f.outcome,
            f.cleanup,
            f.reason ?? "-",
            f.reportPath,
          ]),
        ),
      );
    }
  } else {
    const dbPath = values.db ?? ".state/runs.db";
    const state = new State(dbPath);
    try {
      if (command === "status") {
        const { locks, journal } = inspectState(state);
        const now = Date.now();
        const enrichedLocks = locks.map((l) => ({
          ...l,
          idleMs: Math.max(0, now - l.heartbeat),
        }));
        if (values.json) {
          console.log(
            JSON.stringify({ db: dbPath, locks: enrichedLocks, journal }, null, 2),
          );
        } else {
          console.log(`DB: ${dbPath}`);
          console.log(`\nLocks (${enrichedLocks.length}):`);
          if (enrichedLocks.length) {
            console.log(
              formatTable(
                ["STATUS", "SUBJECT", "TARGET", "IDLE_MS", "LEASE", "RUN"],
                enrichedLocks.map((l) => [
                  l.status,
                  l.subject,
                  l.target ?? "-",
                  String(l.idleMs),
                  l.lease,
                  l.run,
                ]),
              ),
            );
          } else {
            console.log("  (none)");
          }
          console.log(`\nPending Journal (${journal.length}):`);
          if (journal.length) {
            console.log(
              formatTable(
                ["MARKER", "KIND", "OWNER", "RESOURCE", "HANDLER", "STATE", "RUN"],
                journal.map((j) => [
                  j.marker,
                  j.kind,
                  j.owner,
                  j.resource ?? "(unbound)",
                  j.handlerVersion ?? "-",
                  j.legacy ? "legacy-pending" : "pending",
                  j.run,
                ]),
              ),
            );
          } else {
            console.log("  (none)");
          }
        }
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
