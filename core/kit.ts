import { randomUUID } from "node:crypto";
import type {
  Adapter,
  Result,
  Roles,
  Scenario,
  Scope,
  Target,
} from "../contracts.ts";
import { runner, type ErrorHandler } from "./runner.ts";
import { pool, State, type Account } from "./state.ts";

export type RunScenarioOptions<R extends Roles, A> = {
  target: Target;
  accounts: Account[];
  adapter: Adapter<A>;
  scenario: Scenario<R, A>;
  dbPath?: string;
  workerId?: string;
  attempt?: number;
  timeoutMs?: number;
  cleanupMs?: number;
  onError?: ErrorHandler;
};

export async function runScenario<R extends Roles, A>(
  opts: RunScenarioOptions<R, A>,
): Promise<Result> {
  const state = new State(opts.dbPath);
  const scope: Scope = {
    runId: randomUUID(),
    attempt: opts.attempt ?? 1,
    workerId: opts.workerId ?? "local",
    signal: new AbortController().signal,
    target: opts.target,
  };
  try {
    return await runner(
      state,
      opts.timeoutMs,
      opts.cleanupMs,
      opts.onError,
    ).execute(scope, pool(state, opts.accounts), opts.adapter, opts.scenario);
  } finally {
    state.close();
  }
}
