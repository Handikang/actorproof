import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { TaskService } from "../ai/workflow.ts";
import { PlanError } from "../ai/plan.ts";
import type { ModelConfig } from "../ai/provider.ts";
import { loadConfig, type ActorproofConfig, type RunProfile } from "../core/config.ts";
import type { FailureReport } from "../core/evidence.ts";
import { listFailures } from "../core/evidence.ts";
import { discoverPlugins, findPlugin } from "../core/plugin.ts";
import { State, inspectState, purgeJournal, unlockRun } from "../core/state.ts";
import {
  RunHistoryStore,
  type DashboardRunOptions,
  type DashboardRunRecord,
  type RunStatus,
} from "./history.ts";

export type DashboardServerOptions = {
  host?: string;
  port?: number;
  dbPath?: string;
  failuresDir?: string;
  pluginRoots?: readonly string[];
  cwd?: string;
  aiModel?: ModelConfig;
};

type ActiveRun = {
  id: string;
  plugin: string;
  cases: string[];
  options: DashboardRunOptions;
  startedAt: number;
  child: ChildProcessWithoutNullStreams;
  log: string;
  stopRequested: boolean;
  subscribers: Set<ServerResponse>;
};

const DASHBOARD_DIR = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = resolve(DASHBOARD_DIR, "public");
const MAX_BODY_BYTES = 256 * 1024;
const MAX_ACTIVE_LOG_CHARS = 250_000;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const normalizedBase = resolve(baseDir);
  const normalizedTarget = resolve(targetPath);
  return (
    normalizedTarget === normalizedBase ||
    normalizedTarget.startsWith(normalizedBase + sep)
  );
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendSse(res: ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function parseRequestUrl(rawUrl: string | undefined): {
  pathname: string;
  searchParams: URLSearchParams;
} {
  const target = rawUrl ?? "/";
  const qIdx = target.indexOf("?");
  const rawPath = qIdx === -1 ? target : target.slice(0, qIdx);
  const rawQuery = qIdx === -1 ? "" : target.slice(qIdx + 1);
  let pathname = rawPath;
  try {
    pathname = decodeURIComponent(rawPath);
  } catch {
    pathname = rawPath;
  }
  return {
    pathname,
    searchParams: new URLSearchParams(rawQuery),
  };
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected JSON object");
  }
  return parsed as Record<string, unknown>;
}

function sanitizeString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function buildCliArgs(
  cliPath: string,
  plugin: string,
  cases: readonly string[],
  options: DashboardRunOptions,
): string[] {
  const args = [cliPath, "run", plugin, ...cases];
  if (options.profile) args.push("--profile", options.profile);
  if (options.local) args.push("--local");
  if (options.direct) args.push("--direct");
  if (options.keepOpen) args.push("--keep-open");
  if (options.origin) args.push("--origin", options.origin);
  if (options.uiOrigin) args.push("--ui-origin", options.uiOrigin);
  if (options.apiPrefix) args.push("--api-prefix", options.apiPrefix);
  return args;
}

function readLocalConfigFile(filePath: string): ActorproofConfig {
  if (!existsSync(filePath)) return { profiles: {} };
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<ActorproofConfig>;
    return {
      defaultProfile: raw.defaultProfile,
      profiles: raw.profiles && typeof raw.profiles === "object" ? { ...raw.profiles } : {},
    };
  } catch {
    return { profiles: {} };
  }
}

export type DashboardHandle = {
  server: Server;
  close(): Promise<void>;
  getActiveRunCount(): number;
};

export function createDashboardServer(
  opts: DashboardServerOptions = {},
): DashboardHandle {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const dbPath = resolve(cwd, opts.dbPath ?? ".state/runs.db");
  const failuresDir = resolve(cwd, opts.failuresDir ?? ".state/failures");
  const cliPath = resolve(DASHBOARD_DIR, "..", "core", "cli.ts");

  const history = new RunHistoryStore(dbPath);
  history.markOrphanedRunningAsStopped();
  const ai = new TaskService(resolve(dirname(dbPath), "ai"), {
    dbPath, failuresDir, model: opts.aiModel,
  });

  const activeRuns = new Map<string, ActiveRun>();

  function readLiveState() {
    const state = new State(dbPath);
    try {
      const { locks, journal } = inspectState(state);
      const now = Date.now();
      return {
        db: dbPath,
        locks: locks.map((l) => ({
          ...l,
          idleMs: Math.max(0, now - l.heartbeat),
        })),
        journal,
      };
    } finally {
      state.close();
    }
  }

  function startRun(
    pluginName: string,
    cases: string[],
    options: DashboardRunOptions,
  ): DashboardRunRecord {
    const id = randomUUID();
    const record = history.createRun({
      id,
      plugin: pluginName,
      cases,
      options,
    });

    const cliArgs = buildCliArgs(cliPath, pluginName, cases, options);
    const child = spawn(process.execPath, cliArgs, {
      cwd,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.end();

    const active: ActiveRun = {
      id,
      plugin: pluginName,
      cases,
      options,
      startedAt: record.startedAt,
      child,
      log: "",
      stopRequested: false,
      subscribers: new Set(),
    };
    activeRuns.set(id, active);

    const appendChunk = (stream: "stdout" | "stderr", chunk: Buffer) => {
      const text = chunk.toString("utf8");
      active.log += text;
      if (active.log.length > MAX_ACTIVE_LOG_CHARS) {
        active.log = active.log.slice(active.log.length - MAX_ACTIVE_LOG_CHARS);
      }
      for (const sub of active.subscribers) {
        sendSse(sub, "log", { stream, text });
      }
    };

    child.stdout.on("data", (chunk: Buffer) => appendChunk("stdout", chunk));
    child.stderr.on("data", (chunk: Buffer) => appendChunk("stderr", chunk));

    const finalize = (exitCode: number | null, errorMessage?: string) => {
      if (!activeRuns.has(id)) return;
      if (errorMessage) {
        appendChunk("stderr", Buffer.from(`\n[dashboard] ${errorMessage}\n`));
      }
      const status: Exclude<RunStatus, "running"> = active.stopRequested
        ? "stopped"
        : exitCode === 0
          ? "passed"
          : "failed";
      const finishedAt = Date.now();
      history.finishRun({
        id,
        status,
        exitCode,
        log: active.log,
        finishedAt,
      });
      activeRuns.delete(id);
      for (const sub of active.subscribers) {
        sendSse(sub, "done", {
          id,
          status,
          exitCode,
          finishedAt,
          durationMs: Math.max(0, finishedAt - active.startedAt),
        });
        sub.end();
      }
      active.subscribers.clear();
    };

    child.on("error", (err) => {
      finalize(null, err.message);
    });
    child.on("close", (code) => {
      finalize(code);
    });

    return record;
  }

  function serveStatic(res: ServerResponse, pathname: string): void {
    const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const target = resolve(PUBLIC_DIR, relative);
    if (!isInsideDir(PUBLIC_DIR, target) || !existsSync(target)) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    const stat = statSync(target);
    if (!stat.isFile()) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    const contentType =
      MIME_TYPES[extname(target).toLowerCase()] ?? "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": "no-cache",
    });
    res.end(readFileSync(target));
  }

  const server = createServer(async (req, res) => {
    try {
      const method = req.method ?? "GET";
      const { pathname, searchParams } = parseRequestUrl(req.url);

      if (method === "GET" && pathname === "/api/ai/context") {
        sendJson(res, 200, ai.capabilities());
        return;
      }
      if (pathname === "/api/ai/tasks") {
        if (method === "GET") {
          sendJson(res, 200, { tasks: ai.list().slice(0, 30) });
          return;
        }
        if (method === "POST") {
          const body = await readJsonBody(req);
          sendJson(res, 202, { task: ai.start(body.requirement, body.mode ?? "demo") });
          return;
        }
      }
      const aiTaskMatch = pathname.match(/^\/api\/ai\/tasks\/([^/]+)(\/cancel)?$/);
      if (aiTaskMatch) {
        const task = ai.get(aiTaskMatch[1]);
        if (!task) { sendJson(res, 404, { error: "Task not found" }); return; }
        if (method === "GET" && !aiTaskMatch[2]) {
          sendJson(res, 200, { task }); return;
        }
        if (method === "POST" && aiTaskMatch[2]) {
          sendJson(res, 200, { cancelRequested: ai.cancel(task.id) }); return;
        }
      }

      // --- API: Overview ---
      if (method === "GET" && pathname === "/api/overview") {
        const plugins = await discoverPlugins(opts.pluginRoots);
        const pluginSummaries = plugins.map((p) => {
          const cases = p.list();
          return {
            name: p.name,
            description: p.description,
            caseCount: cases.length,
          };
        });
        const totalCases = pluginSummaries.reduce((acc, p) => acc + p.caseCount, 0);
        const liveState = readLiveState();
        const failures = listFailures(failuresDir, 50);
        const stats = history.getStats();
        const recentRuns = history.listRuns(8);
        const activeLocks = liveState.locks.filter(
          (l) => l.status === "active" || l.status === "cleaning",
        ).length;
        const quarantinedLocks = liveState.locks.filter(
          (l) => l.status === "quarantine",
        ).length;

        sendJson(res, 200, {
          plugins: pluginSummaries,
          counts: {
            plugins: pluginSummaries.length,
            cases: totalCases,
            activeLocks,
            quarantinedLocks,
            pendingJournal: liveState.journal.length,
            failures: failures.length,
            activeRuns: activeRuns.size,
          },
          stats,
          recentRuns,
          recentFailures: failures.slice(0, 5),
        });
        return;
      }

      // --- API: Profiles ---
      if (method === "GET" && pathname === "/api/profiles") {
        sendJson(res, 200, loadConfig(cwd));
        return;
      }

      if (method === "POST" && pathname === "/api/profiles") {
        const body = await readJsonBody(req);
        const name = sanitizeString(body.name);
        if (!name || !/^[a-zA-Z0-9._-]+$/.test(name)) {
          sendJson(res, 400, {
            error: "Invalid profile name (use letters, digits, ., _, -)",
          });
          return;
        }
        const rawProfile =
          body.profile && typeof body.profile === "object" && !Array.isArray(body.profile)
            ? (body.profile as Record<string, unknown>)
            : {};
        const profile: RunProfile = {
          description: sanitizeString(rawProfile.description),
          local: rawProfile.local === true,
          direct: rawProfile.direct === true,
          keepOpen: rawProfile.keepOpen === true,
          origin: sanitizeString(rawProfile.origin),
          uiOrigin: sanitizeString(rawProfile.uiOrigin),
          apiPrefix: sanitizeString(rawProfile.apiPrefix),
        };
        const localFile = resolve(cwd, "actorproof.local.json");
        const localCfg = readLocalConfigFile(localFile);
        localCfg.profiles[name] = profile;
        if (body.setDefault === true) localCfg.defaultProfile = name;
        writeFileSync(localFile, JSON.stringify(localCfg, null, 2) + "\n", "utf8");
        sendJson(res, 200, loadConfig(cwd));
        return;
      }

      const deleteProfileMatch = pathname.match(/^\/api\/profiles\/([^/]+)$/);
      if (method === "DELETE" && deleteProfileMatch) {
        const [, name] = deleteProfileMatch;
        const localFile = resolve(cwd, "actorproof.local.json");
        const localCfg = readLocalConfigFile(localFile);
        delete localCfg.profiles[name];
        if (localCfg.defaultProfile === name) delete localCfg.defaultProfile;
        writeFileSync(localFile, JSON.stringify(localCfg, null, 2) + "\n", "utf8");
        sendJson(res, 200, loadConfig(cwd));
        return;
      }

      // --- API: Plugins ---
      if (method === "GET" && pathname === "/api/plugins") {
        const plugins = await discoverPlugins(opts.pluginRoots);
        sendJson(res, 200, {
          plugins: plugins.map((p) => ({
            name: p.name,
            description: p.description,
            cases: p.list(),
          })),
        });
        return;
      }

      // --- API: Live SQLite state (locks + journal) ---
      if (method === "GET" && pathname === "/api/state") {
        sendJson(res, 200, readLiveState());
        return;
      }

      if (method === "POST" && pathname === "/api/state/unlock") {
        const body = await readJsonBody(req);
        const run = sanitizeString(body.run);
        if (!run) {
          sendJson(res, 400, { error: "Missing required field: run" });
          return;
        }
        const force = body.force === true;
        const state = new State(dbPath);
        try {
          const result = unlockRun(state, run, force);
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 409, {
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          state.close();
        }
        return;
      }

      if (method === "POST" && pathname === "/api/state/purge") {
        const body = await readJsonBody(req);
        const marker = sanitizeString(body.marker);
        if (!marker) {
          sendJson(res, 400, { error: "Missing required field: marker" });
          return;
        }
        const state = new State(dbPath);
        try {
          const result = purgeJournal(state, marker);
          sendJson(res, 200, result);
        } finally {
          state.close();
        }
        return;
      }

      // --- API: Failure Forensics ---
      if (method === "GET" && pathname === "/api/failures") {
        const limit = Math.min(
          100,
          Math.max(1, Number.parseInt(searchParams.get("limit") ?? "30", 10) || 30),
        );
        sendJson(res, 200, {
          dir: failuresDir,
          failures: listFailures(failuresDir, limit),
        });
        return;
      }

      const screenshotMatch = pathname.match(
        /^\/api\/failures\/([^/]+)\/screenshots\/([^/]+)$/,
      );
      if (method === "GET" && screenshotMatch) {
        const [, runId, fileName] = screenshotMatch;
        const target = resolve(failuresDir, runId, fileName);
        if (!isInsideDir(failuresDir, target) || !existsSync(target)) {
          sendJson(res, 404, { error: "Screenshot not found" });
          return;
        }
        const contentType =
          MIME_TYPES[extname(target).toLowerCase()] ?? "application/octet-stream";
        res.writeHead(200, {
          "Content-Type": contentType,
          "Cache-Control": "private, max-age=60",
        });
        res.end(readFileSync(target));
        return;
      }

      const failureDetailMatch = pathname.match(/^\/api\/failures\/([^/]+)$/);
      if (method === "GET" && failureDetailMatch) {
        const [, runId] = failureDetailMatch;
        const reportPath = resolve(failuresDir, runId, "report.json");
        if (!isInsideDir(failuresDir, reportPath) || !existsSync(reportPath)) {
          sendJson(res, 404, { error: "Failure report not found" });
          return;
        }
        const report = JSON.parse(readFileSync(reportPath, "utf8")) as FailureReport;
        const screenshotUrls = (report.screenshots ?? []).map((p) => {
          const base = p.split(/[\\/]/).pop() ?? p;
          return {
            name: base,
            url: `/api/failures/${encodeURIComponent(runId)}/screenshots/${encodeURIComponent(base)}`,
          };
        });
        sendJson(res, 200, { report, screenshotUrls });
        return;
      }

      // --- API: Runs & Live SSE ---
      if (method === "GET" && pathname === "/api/runs") {
        const limit = Math.min(
          100,
          Math.max(1, Number.parseInt(searchParams.get("limit") ?? "30", 10) || 30),
        );
        sendJson(res, 200, {
          runs: history.listRuns(limit),
          stats: history.getStats(),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/runs") {
        const body = await readJsonBody(req);
        const pluginName = sanitizeString(body.plugin);
        if (!pluginName) {
          sendJson(res, 400, { error: "Missing required field: plugin" });
          return;
        }
        const plugins = await discoverPlugins(opts.pluginRoots);
        const target = findPlugin(plugins, pluginName);
        if (!target) {
          sendJson(res, 404, { error: `Plugin "${pluginName}" not found` });
          return;
        }
        const cases = Array.isArray(body.cases)
          ? body.cases
              .map((c) => sanitizeString(c))
              .filter((c): c is string => Boolean(c))
          : [];
        const rawOptions =
          body.options && typeof body.options === "object" && !Array.isArray(body.options)
            ? (body.options as Record<string, unknown>)
            : {};
        const options: DashboardRunOptions = {
          profile: sanitizeString(rawOptions.profile),
          local: rawOptions.local === true,
          direct: rawOptions.direct === true,
          keepOpen: rawOptions.keepOpen === true,
          origin: sanitizeString(rawOptions.origin),
          uiOrigin: sanitizeString(rawOptions.uiOrigin),
          apiPrefix: sanitizeString(rawOptions.apiPrefix),
        };
        const record = startRun(target.name, cases, options);
        sendJson(res, 202, { run: record });
        return;
      }

      const runStreamMatch = pathname.match(/^\/api\/runs\/([^/]+)\/stream$/);
      if (method === "GET" && runStreamMatch) {
        const [, id] = runStreamMatch;
        const active = activeRuns.get(id);
        const stored = active ? null : history.getRun(id);
        if (!active && !stored) {
          sendJson(res, 404, { error: "Run not found" });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        if (active) {
          if (active.log) {
            sendSse(res, "log", { stream: "stdout", text: active.log });
          }
          active.subscribers.add(res);
          req.on("close", () => {
            active.subscribers.delete(res);
          });
        } else if (stored) {
          if (stored.log) {
            sendSse(res, "log", { stream: "stdout", text: stored.log });
          }
          sendSse(res, "done", {
            id: stored.id,
            status: stored.status,
            exitCode: stored.exitCode,
            finishedAt: stored.finishedAt,
            durationMs: stored.durationMs,
          });
          res.end();
        }
        return;
      }

      const runStopMatch = pathname.match(/^\/api\/runs\/([^/]+)\/stop$/);
      if (method === "POST" && runStopMatch) {
        const [, id] = runStopMatch;
        const active = activeRuns.get(id);
        if (!active) {
          sendJson(res, 404, { error: "Active run not found" });
          return;
        }
        active.stopRequested = true;
        active.child.kill();
        sendJson(res, 200, { stopping: true, id });
        return;
      }

      const runDetailMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
      if (method === "GET" && runDetailMatch) {
        const [, id] = runDetailMatch;
        const active = activeRuns.get(id);
        const stored = history.getRun(id);
        if (!stored) {
          sendJson(res, 404, { error: "Run not found" });
          return;
        }
        if (active) {
          stored.log = active.log;
        }
        sendJson(res, 200, { run: stored });
        return;
      }

      if (pathname.startsWith("/api/")) {
        sendJson(res, 404, { error: "API route not found" });
        return;
      }

      serveStatic(res, pathname);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, err instanceof PlanError ? 400 : 500, {
          error: err instanceof Error ? err.message : String(err),
        });
      } else {
        res.end();
      }
    }
  });

  return {
    server,
    getActiveRunCount: () => activeRuns.size,
    async close() {
      await ai.close();
      for (const active of activeRuns.values()) {
        active.stopRequested = true;
        active.child.kill();
        for (const sub of active.subscribers) {
          sub.end();
        }
        active.subscribers.clear();
      }
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      });
      history.close();
    },
  };
}

const isDirectEntry =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectEntry) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      port: { type: "string", default: process.env.PORT ?? "4173" },
      host: { type: "string", default: "127.0.0.1" },
      db: { type: "string", default: ".state/runs.db" },
      failures: { type: "string", default: ".state/failures" },
    },
    strict: true,
  });

  const port = Number.parseInt(values.port ?? "4173", 10) || 4173;
  const host = values.host ?? "127.0.0.1";
  const handle = createDashboardServer({
    host,
    port,
    dbPath: values.db,
    failuresDir: values.failures,
  });

  handle.server.listen(port, host, () => {
    const scheme = "http";
    console.log(`actorproof dashboard running at ${scheme}://${host}:${port}`);
  });

  const shutdown = () => {
    void handle.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
