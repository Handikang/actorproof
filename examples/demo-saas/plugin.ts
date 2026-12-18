import type { PluginCaseSummary, TestPlugin } from "../../contracts.ts";
import { runScenario } from "../../core/kit.ts";
import { passed } from "../../core/runner.ts";
import { accounts, approval, example, privacy, scope } from "../approval.ts";

const scenarios = [
  {
    id: approval.id,
    name: "approve",
    description: "Two-actor approval workflow with non-greedy pool allocation",
    scenario: approval,
  },
  {
    id: privacy.id,
    name: "privacy",
    description: "Three-actor isolation check ensuring third-party cannot read",
    scenario: privacy,
  },
] as const;

export const plugin: TestPlugin = {
  name: "demo-saas",
  description: "Built-in zero-dependency multi-actor approval & isolation demo",
  list(): readonly PluginCaseSummary[] {
    return scenarios.map((s) => ({
      id: s.id,
      name: s.name,
      mode: s.scenario.mode,
      roles: Object.keys(s.scenario.roles),
      needsUi: false,
      description: s.description,
    }));
  },
  async run(options) {
    const needles = options.cases.map((c) => c.trim().toLowerCase()).filter(Boolean);
    const selected = needles.length
      ? scenarios.filter((s) =>
          needles.some(
            (n) => s.id.toLowerCase().includes(n) || s.name.toLowerCase().includes(n),
          ),
        )
      : [...scenarios];

    if (!selected.length) {
      console.error(`No matching demo-saas cases for [${options.cases.join(", ")}]`);
      return false;
    }

    let passedCount = 0;
    for (const item of selected) {
      const { adapter } = example();
      const base = scope();
      const result =
        item.scenario === approval
          ? await runScenario({
              target: base.target,
              accounts,
              adapter,
              scenario: approval,
            })
          : await runScenario({
              target: base.target,
              accounts,
              adapter,
              scenario: privacy,
            });
      console.log(JSON.stringify({ scenario: item.id, ...result }));
      if (passed(result)) passedCount++;
    }
    console.log(`Summary: ${passedCount}/${selected.length} passed`);
    return passedCount === selected.length;
  },
};
