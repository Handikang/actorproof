import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { TaskService } from "./workflow.ts";
import { demoRequirements } from "./plan.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    mode: { type: "string", default: "demo" },
    dir: { type: "string", default: ".state/ai" },
  },
});
const dir = resolve(values.dir!);
const service = new TaskService(dir, {
  dbPath: resolve(dir, "runs.db"),
  failuresDir: resolve(dir, "failures"),
});
try {
  const task = service.start(
    positionals.join(" ") || demoRequirements[1],
    values.mode,
  );
  const report = await service.wait(task.id);
  console.log(JSON.stringify(report, null, 2));
  console.log(`\n报告: ${resolve(dir, `${task.id}.json`)}`);
  process.exitCode =
    report?.status === "completed" && report.analysis?.verdict === "passed"
      ? 0
      : 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : "任务失败");
  process.exitCode = 1;
} finally {
  await service.close();
}
