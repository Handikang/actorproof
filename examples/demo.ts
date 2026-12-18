import { State, pool } from "../core/state.ts";
import { runner, passed } from "../core/runner.ts";
import { accounts, example, approval, privacy, scope } from "./approval.ts";
const state = new State();
try {
  for (const scenario of [approval, privacy] as const) {
    const { adapter } = example();
    const run = runner(state),
      s = scope(),
      p = pool(state, accounts);
    const r =
      scenario === approval
        ? await run.execute(s, p, adapter, approval)
        : await run.execute(s, p, adapter, privacy);
    console.log(JSON.stringify({ scenario: scenario.id, ...r }));
    if (!passed(r)) process.exitCode = 1;
  }
} finally {
  state.close();
}
