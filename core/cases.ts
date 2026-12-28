import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DiagnosticError } from "./runner.ts";

export type DiscoverCasesOptions = {
  /** Reject duplicate case IDs across discovered files (default: true). */
  strictDuplicates?: boolean;
};

/**
 * Dynamically discovers exported test cases from `*.ts` files in a directory.
 * Skips `.d.ts` and `.test.ts` files and loads files in deterministic filename order.
 */
export async function discoverCases<T extends { id: string }>(
  dir: string,
  isCase: (val: unknown) => val is T,
  options?: DiscoverCasesOptions,
): Promise<T[]> {
  if (!existsSync(dir)) return [];
  const strictDuplicates = options?.strictDuplicates ?? true;
  const files = readdirSync(dir, { withFileTypes: true })
    .filter(
      (e) =>
        e.isFile() &&
        e.name.endsWith(".ts") &&
        !e.name.endsWith(".d.ts") &&
        !e.name.endsWith(".test.ts"),
    )
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  const out: T[] = [];
  const seen = new Map<string, string>();

  for (const name of files) {
    const mod = (await import(pathToFileURL(join(dir, name)).href)) as Record<
      string,
      unknown
    >;
    const candidates: unknown[] = [];
    if (Array.isArray(mod.cases)) candidates.push(...mod.cases);
    if (Array.isArray(mod.default)) candidates.push(...mod.default);
    else if (mod.default) candidates.push(mod.default);
    for (const [k, v] of Object.entries(mod)) {
      if (k === "cases" || k === "default") continue;
      if (Array.isArray(v)) candidates.push(...v);
      else candidates.push(v);
    }

    const seenInFile = new Set<string>();
    for (const item of candidates) {
      if (!isCase(item)) continue;
      if (seenInFile.has(item.id)) continue;
      seenInFile.add(item.id);
      const prevFile = seen.get(item.id);
      if (prevFile) {
        if (strictDuplicates) {
          throw new DiagnosticError(
            "DUPLICATE_CASE_ID",
            `Duplicate case ID "${item.id}" exported in both "${prevFile}" and "${name}"`,
          );
        }
        continue;
      }
      seen.set(item.id, name);
      out.push(item);
    }
  }
  return out;
}
