import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { TestPlugin } from "../contracts.ts";

function isPlugin(val: unknown): val is TestPlugin {
  if (!val || typeof val !== "object") return false;
  const p = val as Partial<TestPlugin>;
  return (
    typeof p.name === "string" &&
    typeof p.description === "string" &&
    typeof p.list === "function" &&
    typeof p.run === "function"
  );
}

export async function discoverPlugins(
  roots?: readonly string[],
): Promise<TestPlugin[]> {
  const envRoots = (process.env.ACTORPROOF_PLUGIN_DIRS ?? "")
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => resolve(s));
  const scanRoots = roots
    ? roots.map((r) => resolve(r))
    : [resolve("examples"), resolve("plugins"), ...envRoots];

  const byName = new Map<string, TestPlugin>();
  for (const root of scanRoots) {
    if (!existsSync(root)) continue;
    const candidates: string[] = [];
    const direct = join(root, "plugin.ts");
    if (existsSync(direct)) candidates.push(direct);
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const sub = join(root, entry.name, "plugin.ts");
      if (existsSync(sub)) candidates.push(sub);
    }
    for (const file of candidates) {
      const mod = (await import(pathToFileURL(file).href)) as {
        plugin?: unknown;
      };
      if (isPlugin(mod.plugin)) {
        byName.set(mod.plugin.name.toLowerCase(), mod.plugin);
      }
    }
  }
  return [...byName.values()];
}

export function findPlugin(
  plugins: readonly TestPlugin[],
  name: string,
): TestPlugin | undefined {
  const needle = name.trim().toLowerCase();
  return plugins.find((p) => p.name.toLowerCase() === needle);
}
