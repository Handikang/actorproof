import { randomUUID } from "node:crypto";
import type {
  Adapter,
  Journal,
  PluginCaseSummary,
  PluginRunOptions,
  Resource,
  Result,
  Roles,
  Scenario,
  Scope,
  Target,
  TestPlugin,
} from "../contracts.ts";
import { EvidenceCollector } from "./evidence.ts";
import { passed, runner, type ErrorHandler } from "./runner.ts";
import { pool, State, type Account } from "./state.ts";

export type RunScenarioOptions<R extends Roles, A> = {
  target: Target;
  accounts: Account[];
  adapter: Adapter<A>;
  scenario: Scenario<R, A>;
  caseName?: string;
  dbPath?: string;
  failuresDir?: string;
  recordFailure?: boolean;
  evidence?: EvidenceCollector;
  workerId?: string;
  attempt?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  cleanupMs?: number;
  onError?: ErrorHandler;
};

export type RunScenarioResult = Result & {
  evidencePath?: string;
};

/**
 * Two-phase WAL helper: reserves a marker, invokes `create(marker)`,
 * and binds the created resource ID back to the journal.
 */
export async function trackResource(
  journal: Journal,
  kind: string,
  ownerRef: string,
  create: (marker: string) => Promise<string>,
): Promise<Resource> {
  const marker = await journal.reserve(kind, ownerRef);
  const id = await create(marker);
  const resource: Resource = { kind, id, ownerRef };
  await journal.bind(marker, resource);
  return resource;
}

export async function runScenario<R extends Roles, A>(
  opts: RunScenarioOptions<R, A>,
): Promise<RunScenarioResult> {
  const state = new State(opts.dbPath);
  const evidence = opts.evidence ?? new EvidenceCollector();
  const shouldRecordFailure =
    opts.recordFailure ?? (opts.dbPath !== ":memory:" || Boolean(opts.failuresDir));

  const scope: Scope = {
    runId: randomUUID(),
    attempt: opts.attempt ?? 1,
    workerId: opts.workerId ?? "local",
    signal: opts.signal ?? new AbortController().signal,
    target: opts.target,
  };

  try {
    const result = await runner(
      state,
      opts.timeoutMs,
      opts.cleanupMs,
      (stage, err) => {
        evidence.recordError(stage, err);
        opts.onError?.(stage, err);
      },
    ).execute(scope, pool(state, opts.accounts), opts.adapter, opts.scenario);

    if (!passed(result) && shouldRecordFailure) {
      const evidencePath = await evidence.flush({
        runId: result.runId,
        caseId: opts.scenario.id,
        caseName: opts.caseName,
        result,
        baseDir: opts.failuresDir,
      });
      return { ...result, evidencePath };
    }
    return result;
  } finally {
    state.close();
  }
}

export type DefinedPluginCase = PluginCaseSummary & {
  run(options: PluginRunOptions): Promise<RunScenarioResult | boolean>;
};

export type DefinePluginInput = {
  name: string;
  description: string;
  cases: readonly DefinedPluginCase[];
};

export function selectPluginCases<T extends Pick<PluginCaseSummary, "id" | "name">>(
  allCases: readonly T[],
  patterns: readonly string[],
): T[] {
  const needles = patterns.map((p) => p.trim().toLowerCase()).filter(Boolean);
  if (!needles.length) return [...allCases];
  return allCases.filter((item) =>
    needles.some(
      (n) =>
        item.id.toLowerCase().includes(n) ||
        item.name.toLowerCase().includes(n),
    ),
  );
}

/**
 * Factory helper to reduce boilerplate when authoring TestPlugin modules.
 */
export function definePlugin(def: DefinePluginInput): TestPlugin {
  return {
    name: def.name,
    description: def.description,
    list(): readonly PluginCaseSummary[] {
      return def.cases.map((c) => ({
        id: c.id,
        name: c.name,
        mode: c.mode,
        roles: c.roles,
        needsUi: c.needsUi,
        description: c.description,
      }));
    },
    async run(options: PluginRunOptions): Promise<boolean> {
      const selected = selectPluginCases(def.cases, options.cases);
      if (!selected.length) {
        console.error(
          `No matching ${def.name} cases for [${options.cases.join(", ")}]`,
        );
        return false;
      }

      let passedCount = 0;
      for (const item of selected) {
        const started = Date.now();
        const out = await item.run(options);
        const durationMs = Math.max(0, Date.now() - started);
        if (typeof out === "boolean") {
          console.log(
            JSON.stringify({
              scenario: item.id,
              name: item.name,
              outcome: out ? "passed" : "failed",
              durationMs,
            }),
          );
          if (out) passedCount++;
        } else {
          console.log(
            JSON.stringify({
              scenario: item.id,
              name: item.name,
              durationMs,
              ...(out.evidencePath ? { evidence: out.evidencePath } : {}),
              outcome: out.outcome,
              cleanup: out.cleanup,
              runId: out.runId,
              attempt: out.attempt,
              ...(out.reason ? { reason: out.reason } : {}),
            }),
          );
          if (passed(out)) passedCount++;
        }
      }
      console.log(`Summary: ${passedCount}/${selected.length} passed`);
      return passedCount === selected.length;
    },
  };
}
