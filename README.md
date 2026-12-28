# actorproof

[![Node.js](https://img.shields.io/badge/node-%3E%3D24.13.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Runtime Deps](https://img.shields.io/badge/runtime%20deps-0-blue)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

**English** | [简体中文](README.zh-CN.md)

**Multi-actor automated acceptance testing infrastructure for AI coding agents.**

With actorproof, an AI coding agent can run a workflow under separate accounts, check who can see or change data, clean up tracked resources, and produce a traceable acceptance report.

Try the [approval demo](ai/README.md) with `npm run ai:demo`. An employee submits a request, a reviewer approves it, and an unrelated user must not be able to read it.

---

## Why actorproof?

The first requirement-to-test workflow is available via `npm run ai:demo` or the dashboard's “一句话测试” page. It validates a structured plan, executes trusted in-memory approval actions, and reports assertion evidence and cleanup. Offline mode uses three explicitly labeled rule-based fixtures; model mode uses a configured Responses API for planning and evidence commentary. See [setup and scope](ai/README.md).

Unattended end-to-end tests across multiple roles need to handle four common problems:

- **Account Contention & Session Bleed**: Concurrent runs steal each other's test accounts or leak cookies/storage across roles.
- **Dirty Test Data on Failure/Timeout**: A failed `POST` or mid-test timeout leaves orphaned resources behind.
- **Silent Frontend Errors**: UI tests pass button clicks while `console.error`, uncaught `pageerror`, or background `5xx` responses go unnoticed.
- **Credential Exposure in Open-Source Repos**: Internal hosts, certificates, and business cases get tangled into the framework core.

The core runs TypeScript on Node.js 24 using `node:sqlite` and `node:test`, with no runtime dependencies. Connect your application through a plugin for authentication and business scenarios. Use your own deployment scripts or environment adapter to prepare the test environment.

---

## Architecture

```mermaid
flowchart LR
  CLI["core/cli.ts<br/>list / run / status / failures"] --> Loader["core/plugin.ts<br/>Auto-discover Plugins"]
  Loader --> Demo["examples/demo-saas<br/>Built-in Public Demo"]
  Loader --> Private["plugins/* & External Dirs<br/>(Git-ignored Private Plugins)"]
  Demo --> Core["core/runner.ts + core/state.ts<br/>SQLite Locks & 2-Phase Cleanup"]
  Private --> Core
  Core --> Drivers["drivers/http.ts + drivers/browser.ts<br/>Origin Guard & UI Error Guard"]
  Core --> Forensics["core/evidence.ts<br/>Redacted Trace & Screenshot Bundle"]
```

### Core Guarantees

1. **Non-Greedy Atomic Account Pooling ([core/state.ts](core/state.ts))**: Uses SQLite `BEGIN IMMEDIATE` transactions and backtracking role matching—either the full role group is acquired, or the run blocks immediately (`outcome: "blocked"`). Compromised runs quarantine accounts fail-closed.
2. **Two-Phase WAL Journal Cleanup ([core/runner.ts](core/runner.ts))**: Every write operation follows `reserve(marker) -> create -> bind(resourceId)`. Even if a run times out or fails before binding, `reconcile(marker)` verifies server state and cleans up in reverse creation order.
3. **Zero-Leakage Diagnostics & Forensics ([core/evidence.ts](core/evidence.ts))**: Raw exceptions never leak into `Result.reason`. On failure, `EvidenceCollector` writes a redacted report (`.state/failures/<runId>/report.json`) with the last 20 sanitized HTTP traces, `DiagnosticError` codes, UI errors, and full-page screenshots.
4. **UI Runtime Guard ([drivers/browser.ts](drivers/browser.ts))**: `attachUiGuard` intercepts `pageerror`, `console.error`, and `HTTP >= 500` responses automatically—turning silent frontend/backend integration bugs into hard test failures.

---

## 30-Second Quick Start

Requires **Node.js 24.13+** (uses native TypeScript execution and `node:sqlite`). No Docker or external services needed to run the built-in tests and demo:

```powershell
npm ci
npm run check         # TypeScript type-check
npm run test:unit     # Core, HTTP, plugin, and forensics unit tests
npm run demo          # Run 2-actor approval & 3-actor isolation demo
npm run list          # Discover available plugins
npm run run -- demo-saas
```

> To run real browser isolation tests (Playwright + Edge/Chrome):
> ```powershell
> npm run test:browser
> ```

---

## Pluggable Architecture (Keep Secrets Out of Git)

All subdirectories under `plugins/*` are ignored by `.gitignore` (only [plugins/README.md](plugins/README.md) is tracked). You can also load plugins from any external directory via `ACTORPROOF_PLUGIN_DIRS`:

```powershell
$env:ACTORPROOF_PLUGIN_DIRS = "D:\company-repo\e2e-plugins"
npm run list
npm run run -- my-app --local
```

### Minimal Plugin Example

Implement `TestPlugin` from [contracts.ts](contracts.ts) in `plugins/<name>/plugin.ts`:

```ts
import type { TestPlugin } from "../../contracts.ts";
import { runScenario } from "../../core/kit.ts";
import { passed } from "../../core/runner.ts";

export const plugin: TestPlugin = {
  name: "my-app",
  description: "Multi-actor E2E suite for my-app",
  list: () => [
    { id: "APP-001", name: "rbac-check", mode: "write", roles: ["A", "B"], description: "Verify role isolation" },
  ],
  async run(options) {
    const result = await runScenario({ /* target, accounts, adapter, scenario */ });
    return passed(result);
  },
};
```

---

## AI-Driven Self-Verification Loop

`actorproof` is designed to sit inside an AI coding loop:

1. **Requirement -> Case**: An AI reads your spec/PRD and generates a concise scenario using `runScenario` or your project plugin.
2. **Unattended Execution**: The AI runs `npm run run -- <plugin> --local` against a loopback/isolated environment.
3. **Investigate and retest**: The agent runs `npm run state:failures`, inspects `.state/failures/<runId>/report.json` and any screenshots, then reruns the original checks after a fix.

---

## CLI Reference

| Command | Description |
|---|---|
| `npm run list` | Discover all built-in and private plugins and list their cases |
| `npm run run -- <plugin> [cases...]` | Run all or filtered cases (`--local`, `--direct`, `--keep-open`, `--origin <url>`, `--manifest <path>`, `--expect-commit <sha>`, `--doc-source <ref>`, `--report-json <path>`, `--report-md <path>`) |
| `npm run state:status` | Inspect active SQLite locks, heartbeats, and pending cleanup journals |
| `npm run state:failures` | List recent failure forensic reports (`.state/failures/<runId>/report.json`) |
| `npm run state:purge -- --marker <id>` | Remove a verified journal entry after manual reconciliation |
| `npm run state:unlock -- --run <runId>` | Release locks for a resolved run (refuses if unresolved journals remain unless `--force`) |

---

## License

[MIT](LICENSE)
