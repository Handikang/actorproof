import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export type RunProfile = {
  description?: string;
  local?: boolean;
  direct?: boolean;
  keepOpen?: boolean;
  origin?: string;
  uiOrigin?: string;
  apiPrefix?: string;
};

export type ActorproofConfig = {
  defaultProfile?: string;
  profiles: Record<string, RunProfile>;
};

const CONFIG_FILES = ["actorproof.config.json", "actorproof.local.json"] as const;

export function loadConfig(cwd = process.cwd()): ActorproofConfig {
  const merged: ActorproofConfig = { profiles: {} };
  for (const name of CONFIG_FILES) {
    const file = resolve(cwd, name);
    if (!existsSync(file)) continue;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<ActorproofConfig>;
      if (typeof raw.defaultProfile === "string" && raw.defaultProfile.trim()) {
        merged.defaultProfile = raw.defaultProfile.trim();
      }
      if (raw.profiles && typeof raw.profiles === "object") {
        for (const [key, val] of Object.entries(raw.profiles)) {
          if (val && typeof val === "object") {
            merged.profiles[key] = { ...merged.profiles[key], ...val };
          }
        }
      }
    } catch {
      // ignore malformed optional config file
    }
  }
  return merged;
}

export function resolveProfile(
  config: ActorproofConfig,
  profileName?: string,
): { name?: string; profile: RunProfile } {
  const target = profileName?.trim() || config.defaultProfile;
  if (!target) return { profile: {} };
  const found = config.profiles[target];
  if (!found) {
    if (profileName) {
      throw new Error(
        `Profile "${profileName}" not found. Available: ${Object.keys(config.profiles).join(", ") || "(none)"}`,
      );
    }
    return { profile: {} };
  }
  return { name: target, profile: found };
}
