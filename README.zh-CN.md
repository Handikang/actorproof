# actorproof

[![Node.js](https://img.shields.io/badge/node-%3E%3D24.13.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![零运行时依赖](https://img.shields.io/badge/runtime%20deps-0-blue)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

[English](README.md) | **简体中文**

**面向 AI 编程智能体的多角色自动化验收基础设施。**

借助 actorproof，AI 编程智能体可以用独立账号跑通多角色业务流程，逐一验证各角色的查看和操作权限，清理已登记的测试资源，并生成可追溯的验收报告。

运行 `npm run ai:demo` 即可体验[审批示例](ai/README.md)。员工提交申请，审核员审批，智能体还会验证无关用户无法查看这条申请。

---

## 为什么做 actorproof？

无人值守的多角色端到端（E2E）测试常遇到四个问题：

- **账号争抢与会话串号**：并发执行时多个用例互相抢占账号，或浏览器 Cookie / Storage 污染。
- **超时或失败留下脏数据**：创建请求超时或断言失败后，测试库残留垃圾数据，影响下一轮回归。
- **前端静默报错被放过**：页面按钮点通了，但控制台悄悄报了 `console.error`、未捕获异常或后台接口 `5xx`。
- **敏感信息耦合进框架**：内网 IP、证书指纹、公司业务用例直接写在框架里，无法开源复用。

框架核心由 Node.js 24 原生执行 TypeScript，使用内置的 `node:sqlite` 和 `node:test`，无需额外运行时依赖。接入真实业务时，通过插件实现账号认证和业务场景，用项目自己的部署脚本或环境适配器准备测试环境。

---

## 架构总览

```mermaid
flowchart LR
  CLI["core/cli.ts<br/>list / run / status / failures"] --> Loader["core/plugin.ts<br/>插件自动发现"]
  Loader --> Demo["examples/demo-saas<br/>内置公开示范插件"]
  Loader --> Private["plugins/* 与外部目录<br/>(Git 忽略的私有插件)"]
  Demo --> Core["core/runner.ts + core/state.ts<br/>SQLite 事务锁 & 两阶段清理"]
  Private --> Core
  Core --> Drivers["drivers/http.ts + drivers/browser.ts<br/>同源校验 & UI 运行时守卫"]
  Core --> Forensics["core/evidence.ts<br/>脱敏请求轨迹 & 失败截图包"]
```

### 核心保障机制

1. **非贪心原子账号池（[core/state.ts](core/state.ts)）**：基于 SQLite `BEGIN IMMEDIATE` 事务与回溯角色匹配——整组角色要么全部拿到，要么立即阻塞（`outcome: "blocked"`）；身份异常或超时自动隔离（`quarantine`），绝不污染下一轮。
2. **两阶段 WAL 账本与逆序清理（[core/runner.ts](core/runner.ts)）**：写操作严格遵循 `reserve(marker) -> 创建资源 -> bind(resourceId)`；即使中途失败或超时，也会通过 `reconcile(marker)` 反查服务端真实状态并按创建逆序幂等删除。
3. **脱敏诊断与 AI 取证包（[core/evidence.ts](core/evidence.ts)）**：原始异常信息绝不直接暴露到 `Result.reason`；用例失败时自动在 `.state/failures/<runId>/report.json` 生成脱敏取证包（最近 20 条脱敏 HTTP 轨迹、`DiagnosticError` 错误码、UI 报错及失败瞬间全页截图）。
4. **UI 运行时守卫（[drivers/browser.ts](drivers/browser.ts)）**：`attachUiGuard` 自动捕获 `pageerror`、`console.error` 与 `HTTP >= 500` 响应，杜绝“页面能点通但后台报错”的漏测。

---

## 30 秒快速开始

### 一句话测试（新增第一版）

运行 `npm run ai:demo` 可直接体验「需求 → 结构化计划 → 内置审批执行 → 证据分析」。运行 `npm run dashboard` 后打开「一句话测试」页面可视化体验。

默认使用明确标注的规则演示模式，无需密钥；配置服务端模型后支持自然语言生成计划和 AI 证据解读。当前仅接入内存审批示例。配置、支持范围和接口见 [一句话测试说明](ai/README.md)。

需要 **Node.js 24.13+**。无需 Docker 或任何外部环境，克隆后即可直接跑通核心单测与示范场景：

```powershell
npm ci
npm run check         # TypeScript 类型检查
npm run test:unit     # 核心、HTTP 驱动、插件加载与取证单测
npm run demo          # 运行两人审批 + 三人隐私隔离本地示范
npm run list          # 扫描并列出当前所有可用插件
npm run run -- demo-saas
```

> 如需运行真实浏览器隔离测试（Playwright + Edge/Chrome）：
> ```powershell
> npm run test:browser
> ```

---

## 可插拔架构（私有信息永不入库）

`.gitignore` 已默认忽略 `plugins/*`（仅保留 [plugins/README.md](plugins/README.md)）。你也可以通过环境变量 `ACTORPROOF_PLUGIN_DIRS` 直接加载仓库外部目录（如公司私有业务仓库）中的插件：

```powershell
$env:ACTORPROOF_PLUGIN_DIRS = "D:\company-repo\e2e-plugins"
npm run list
npm run run -- my-app --local
```

### 最小插件示例

在 `plugins/<项目名>/plugin.ts` 中实现 [contracts.ts](contracts.ts) 定义的 `TestPlugin` 接口即可自动被 CLI 发现：

```ts
import type { TestPlugin } from "../../contracts.ts";
import { runScenario } from "../../core/kit.ts";
import { passed } from "../../core/runner.ts";

export const plugin: TestPlugin = {
  name: "my-app",
  description: "My App 多角色 E2E 测试套件",
  list: () => [
    { id: "APP-001", name: "rbac-check", mode: "write", roles: ["A", "B"], description: "角色权限隔离校验" },
  ],
  async run(options) {
    const result = await runScenario({ /* target, accounts, adapter, scenario */ });
    return passed(result);
  },
};
```

---

## AI 驱动的无人值守自测闭环

`actorproof` 非常适合嵌入 AI 开发工作流：

1. **需求文档 -> 用例代码**：AI 读取需求文档后，基于 `runScenario` 或项目插件生成简洁的测试用例。
2. **无人值守执行**：AI 在本机回环/隔离环境执行 `npm run run -- <plugin> --local`。
3. **取证定位 -> 修复复测**：若用例失败，AI 读取 `npm run state:failures` 指向的 `.state/failures/<runId>/report.json` 与截图，直接定位前后端 Bug 并修复复测，直到全部通过后再提测。

---

## 常用 CLI 命令

| 命令 | 说明 |
|---|---|
| `npm run list` | 自动发现所有内置示范与私有插件，列出用例清单 |
| `npm run run -- <plugin> [cases...]` | 运行指定插件的全部或筛选用例（支持 `--local`、`--direct`、`--keep-open`、`--origin <url>`、`--manifest <path>`、`--expect-commit <sha>`、`--doc-source <ref>`、`--report-json <path>`、`--report-md <path>`） |
| `npm run state:status` | 查看当前 SQLite 账号锁、心跳与未清理账本 |
| `npm run state:failures` | 列出最近失败用例的脱敏取证报告路径与截图 |
| `npm run state:purge -- --marker <id>` | 人工确认资源已删除后，清理对应账本记录 |
| `npm run state:unlock -- --run <runId>` | 解锁指定运行的账号锁（存在未清理账本时默认拒绝，除非加 `--force`） |

---

## 开源协议

[MIT](LICENSE)
