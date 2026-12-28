import type {
  Adapter,
  BatchCaseReport,
  BatchRunReport,
  ExternalCaseRef,
  Need,
  PluginCaseSummary,
  PluginRunOptions,
  Roles,
  Target,
  TestPlugin,
} from "../contracts.ts";
import { EvidenceCollector, type StepMeta } from "./evidence.ts";
import {
  runScenario,
  selectPluginCases,
  type RunScenarioResult,
} from "./kit.ts";
import { buildBatchReport } from "./reporter.ts";
import { passed } from "./runner.ts";
import type { Account } from "./state.ts";

export type RoleSpec = readonly string[] | Need;
export type RoleSpecs = Readonly<Record<string, RoleSpec>>;

export type SuiteActors<S extends RoleSpecs, A> = {
  readonly [K in keyof S]: A;
};

export type CaseContext = Readonly<{
  signal: AbortSignal;
  evidence: EvidenceCollector;
  options: PluginRunOptions;
  step<T>(name: string, fn: () => Promise<T>, meta?: StepMeta): Promise<T>;
}>;

export type PartialAdapter<A> = Pick<Adapter<A>, "open" | "subject"> &
  Partial<Omit<Adapter<A>, "open" | "subject">>;

/**
 * Creates a full Adapter with sensible defaults for optional lifecycle hooks,
 * so read-only or simple single-account suites only need `open` and `subject`.
 */
export function createAdapter<A>(partial: PartialAdapter<A>): Adapter<A> {
  return {
    verifyTarget: partial.verifyTarget ?? (async () => {}),
    open: partial.open,
    subject: partial.subject,
    reconcile:
      partial.reconcile ??
      (async () => ({
        status: "unknown",
        reason: "RECONCILE_NOT_IMPLEMENTED",
      })),
    cleanup: partial.cleanup ?? (async () => {}),
    close: partial.close ?? (async () => {}),
  };
}

export function normalizeRoleSpec(spec: RoleSpec): Need {
  if (Array.isArray(spec)) {
    return { capabilities: [...spec] };
  }
  const need = spec as Need;
  return {
    capabilities: [...need.capabilities],
    ...(need.group !== undefined ? { group: need.group } : {}),
  };
}

export function normalizeRoles<S extends RoleSpecs>(specs: S): Roles {
  const out: Record<string, Need> = Object.create(null);
  for (const [role, spec] of Object.entries(specs)) {
    out[role] = normalizeRoleSpec(spec);
  }
  return out;
}

export type SuiteRuntime<A> = {
  target: Target;
  accounts: Account[];
  adapter: Adapter<A>;
  dbPath?: string;
  failuresDir?: string;
  recordFailure?: boolean;
  timeoutMs?: number;
  cleanupMs?: number;
  captureScreenshots?: (
    dir: string,
    evidence: EvidenceCollector,
  ) => Promise<string[]>;
};

export type DefineSuiteConfig<A> = {
  name: string;
  description: string;
  setup(
    options: PluginRunOptions,
    evidence: EvidenceCollector,
  ): SuiteRuntime<A> | Promise<SuiteRuntime<A>>;
};

export type SingleCaseMeta = {
  id: string;
  name: string;
  description: string;
  mode?: Target["mode"];
  roleName?: string;
  capability?: string;
  capabilities?: readonly string[];
  group?: string;
  needsUi?: boolean;
  timeoutMs?: number;
  externalRefs?: readonly ExternalCaseRef[];
};

export type MultiCaseMeta<S extends RoleSpecs> = {
  id: string;
  name: string;
  description: string;
  mode?: Target["mode"];
  roles: S;
  needsUi?: boolean;
  timeoutMs?: number;
  externalRefs?: readonly ExternalCaseRef[];
};

export type SuiteCaseReport = {
  id: string;
  name: string;
  description?: string;
  mode?: Target["mode"];
  roles?: readonly string[];
  needsUi?: boolean;
  externalRefs?: readonly ExternalCaseRef[];
  passed: boolean;
  durationMs: number;
  result: RunScenarioResult;
};

export type SuiteRunReport = {
  plugin: string;
  ok: boolean;
  passed: number;
  failed: number;
  total: number;
  durationMs: number;
  results: SuiteCaseReport[];
};

type RegisteredCase = {
  summary: PluginCaseSummary;
  execute(options: PluginRunOptions): Promise<SuiteCaseReport>;
};

export type TestSuite<A> = {
  readonly name: string;
  readonly description: string;
  single(
    meta: SingleCaseMeta,
    run: (actor: A, ctx: CaseContext) => Promise<void>,
  ): TestSuite<A>;
  multi<S extends RoleSpecs>(
    meta: MultiCaseMeta<S>,
    run: (actors: SuiteActors<S, A>, ctx: CaseContext) => Promise<void>,
  ): TestSuite<A>;
  list(): readonly PluginCaseSummary[];
  run(
    options?: Partial<PluginRunOptions>,
    hooks?: { onCaseComplete?: (report: SuiteCaseReport) => void },
  ): Promise<SuiteRunReport>;
  toPlugin(): TestPlugin;
};

/**
 * Defines a cohesive test suite supporting both ergonomic single-account
 * tests (`suite.single`) and multi-account collaboration tests (`suite.multi`).
 */
export function defineSuite<A>(config: DefineSuiteConfig<A>): TestSuite<A> {
  const registered: RegisteredCase[] = [];

  const suite: TestSuite<A> = {
    name: config.name,
    description: config.description,

    single(meta, runFn) {
      const roleName = meta.roleName ?? "actor";
      const mode = meta.mode ?? "read";
      const caps = meta.capabilities
        ? [...meta.capabilities]
        : meta.capability
          ? [meta.capability]
          : [];
      const need: Need = {
        capabilities: caps,
        ...(meta.group !== undefined ? { group: meta.group } : {}),
      };

      const summary: PluginCaseSummary = {
        id: meta.id,
        name: meta.name,
        mode,
        roles: [roleName],
        needsUi: Boolean(meta.needsUi),
        description: meta.description,
        ...(meta.externalRefs?.length ? { externalRefs: meta.externalRefs } : {}),
      };

      registered.push({
        summary,
        async execute(options) {
          const started = Date.now();
          const evidence = new EvidenceCollector();
          const runtime = await config.setup(options, evidence);
          const result = await runScenario({
            target: runtime.target,
            accounts: runtime.accounts,
            adapter: runtime.adapter,
            caseName: meta.name,
            dbPath: runtime.dbPath,
            failuresDir: runtime.failuresDir,
            recordFailure: runtime.recordFailure,
            evidence,
            signal: options.signal,
            timeoutMs: meta.timeoutMs ?? runtime.timeoutMs,
            cleanupMs: runtime.cleanupMs,
            captureScreenshots: runtime.captureScreenshots,
            scenario: {
              id: meta.id,
              mode,
              roles: { [roleName]: need },
              async run(actors, signal) {
                const actor = (actors as Record<string, A>)[roleName];
                await runFn(actor, {
                  signal,
                  evidence,
                  options,
                  step: (name, fn, stepMeta) =>
                    evidence.step(name, fn, stepMeta),
                });
              },
            },
          });
          return {
            id: meta.id,
            name: meta.name,
            description: meta.description,
            mode,
            roles: [roleName],
            needsUi: Boolean(meta.needsUi),
            externalRefs: meta.externalRefs,
            passed: passed(result),
            durationMs: Math.max(0, Date.now() - started),
            result,
          };
        },
      });
      return suite;
    },

    multi<S extends RoleSpecs>(
      meta: MultiCaseMeta<S>,
      runFn: (actors: SuiteActors<S, A>, ctx: CaseContext) => Promise<void>,
    ) {
      const mode = meta.mode ?? "write";
      const roles = normalizeRoles(meta.roles);
      const roleNames = Object.keys(meta.roles);
      const summary: PluginCaseSummary = {
        id: meta.id,
        name: meta.name,
        mode,
        roles: roleNames,
        needsUi: Boolean(meta.needsUi),
        description: meta.description,
        ...(meta.externalRefs?.length ? { externalRefs: meta.externalRefs } : {}),
      };

      registered.push({
        summary,
        async execute(options) {
          const started = Date.now();
          const evidence = new EvidenceCollector();
          const runtime = await config.setup(options, evidence);
          const result = await runScenario({
            target: runtime.target,
            accounts: runtime.accounts,
            adapter: runtime.adapter,
            caseName: meta.name,
            dbPath: runtime.dbPath,
            failuresDir: runtime.failuresDir,
            recordFailure: runtime.recordFailure,
            evidence,
            signal: options.signal,
            timeoutMs: meta.timeoutMs ?? runtime.timeoutMs,
            cleanupMs: runtime.cleanupMs,
            captureScreenshots: runtime.captureScreenshots,
            scenario: {
              id: meta.id,
              mode,
              roles,
              async run(actors, signal) {
                await runFn(actors as SuiteActors<S, A>, {
                  signal,
                  evidence,
                  options,
                  step: (name, fn, stepMeta) =>
                    evidence.step(name, fn, stepMeta),
                });
              },
            },
          });
          return {
            id: meta.id,
            name: meta.name,
            description: meta.description,
            mode,
            roles: roleNames,
            needsUi: Boolean(meta.needsUi),
            externalRefs: meta.externalRefs,
            passed: passed(result),
            durationMs: Math.max(0, Date.now() - started),
            result,
          };
        },
      });
      return suite;
    },

    list() {
      return registered.map((r) => r.summary);
    },

    async run(partialOptions = {}, hooks) {
      const options: PluginRunOptions = {
        cases: partialOptions.cases ?? [],
        local: partialOptions.local,
        direct: partialOptions.direct,
        keepOpen: partialOptions.keepOpen,
        origin: partialOptions.origin,
        uiOrigin: partialOptions.uiOrigin,
        apiPrefix: partialOptions.apiPrefix,
        signal: partialOptions.signal,
        expectCommit: partialOptions.expectCommit,
        manifestPath: partialOptions.manifestPath,
        reportJsonPath: partialOptions.reportJsonPath,
        reportMdPath: partialOptions.reportMdPath,
        docSource: partialOptions.docSource,
        docSnapshot: partialOptions.docSnapshot,
      };
      const selected = selectPluginCases(
        registered.map((r) => ({ id: r.summary.id, name: r.summary.name, entry: r })),
        options.cases,
      );

      const batchStarted = Date.now();
      const results: SuiteCaseReport[] = [];
      for (const item of selected) {
        if (options.signal?.aborted) break;
        const report = await item.entry.execute(options);
        results.push(report);
        hooks?.onCaseComplete?.(report);
      }
      const passedCount = results.filter((r) => r.passed).length;
      return {
        plugin: config.name,
        ok: selected.length > 0 && passedCount === selected.length,
        passed: passedCount,
        failed: results.length - passedCount,
        total: results.length,
        durationMs: Math.max(0, Date.now() - batchStarted),
        results,
      };
    },

    toPlugin(): TestPlugin {
      const runBatchDetailed = async (
        options: PluginRunOptions,
      ): Promise<BatchRunReport> => {
        const startedAt = Date.now();
        const report = await suite.run(options, {
          onCaseComplete(item) {
            console.log(
              JSON.stringify({
                scenario: item.id,
                name: item.name,
                durationMs: item.durationMs,
                ...(item.result.evidencePath
                  ? { evidence: item.result.evidencePath }
                  : {}),
                outcome: item.result.outcome,
                cleanup: item.result.cleanup,
                runId: item.result.runId,
                attempt: item.result.attempt,
                ...(item.result.reason ? { reason: item.result.reason } : {}),
              }),
            );
          },
        });
        if (report.total === 0) {
          console.error(
            `No matching ${config.name} cases for [${options.cases.join(", ")}]`,
          );
        } else {
          console.log(`Summary: ${report.passed}/${report.total} passed`);
        }
        const cases: BatchCaseReport[] = report.results.map((item) => ({
          id: item.id,
          name: item.name,
          description: item.description,
          mode: item.mode,
          roles: item.roles,
          needsUi: item.needsUi,
          externalRefs: item.externalRefs,
          passed: item.passed,
          durationMs: item.durationMs,
          result: {
            outcome: item.result.outcome,
            cleanup: item.result.cleanup,
            runId: item.result.runId,
            attempt: item.result.attempt,
            ...(item.result.reason ? { reason: item.result.reason } : {}),
          },
          evidencePath: item.result.evidencePath,
          steps: item.result.steps,
          screenshots: item.result.screenshots,
          uiIssueCount: item.result.uiIssueCount,
          traceCount: item.result.traces?.length,
          ...(item.result.unmanagedWrites?.length
            ? { unmanagedWrites: item.result.unmanagedWrites }
            : {}),
        }));
        return buildBatchReport({
          plugin: config.name,
          startedAt,
          cases,
          docSource: options.docSource,
          docSnapshot: options.docSnapshot,
          expectCommit: options.expectCommit,
        });
      };

      return {
        name: config.name,
        description: config.description,
        list: () => suite.list(),
        async run(options: PluginRunOptions): Promise<boolean> {
          const batch = await runBatchDetailed(options);
          return batch.ok;
        },
        runDetailed: runBatchDetailed,
      };
    },
  };

  return suite;
}
