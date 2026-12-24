# 一句话审批测试（第一版）

将需求转换为结构化 `TestPlan`，校验后通过可信动作调用内置审批适配器，再生成带证据的分析。不会生成或执行模型提供的 JavaScript / TypeScript。

## 立即体验

```powershell
npm run ai:demo
npm run dashboard
```

打开控制台输出的地址（默认 `http://127.0.0.1:4173`），选择「一句话测试」，点击示例后「生成计划并执行」。

默认需求：

> 验证审批流程及权限隔离：员工提交申请，审核员审批，提交人看到审批通过，无关用户无法查看

另外两条演示需求：

- 验证员工提交申请后，审核员可以审批，提交人能看到审批通过
- 验证员工提交申请后，申请状态为待审批

CLI 也可以指定需求：

```powershell
npm run ai:demo -- "验证员工提交申请后，申请状态为待审批"
```

**规则演示模式没有调用 AI**，只接受上述三条需求（可有空格和结尾句号），其他内容会阻塞，不会套用无关用例并报告成功。它用于无密钥验证闭环。自由文本需要模型模式。

## 启用模型模式

服务端使用支持 Structured Outputs 的 Responses API；不增加运行时依赖。通过启动终端的环境变量配置，不把密钥写进前端或报告：

```powershell
$env:ACTORPROOF_AI_API_KEY = "<你的 API 密钥>"
$env:ACTORPROOF_AI_MODEL = "<支持 Responses API 和 Structured Outputs 的模型名>"
# 可选，默认为 https://api.openai.com/v1；填写 API 根地址，不含 /responses
# $env:ACTORPROOF_AI_BASE_URL = "https://your-service.example/v1"
npm run dashboard
# 或直接运行模型模式
npm run ai:demo -- --mode model "检查申请完成审批后提交人可见、无关员工不可见"
```

仅支持 Chat Completions 的代理不能直接接入本实现。模型配置不完整、拒绝、超时、输出截断或计划校验失败都会明确报告，不会静默切换为规则模式。

每个模型任务至多调用两次：生成计划、解读执行证据。每次请求 30 秒超时、最多 4000 输出 token；任务总时限 75 秒，无自动重试。规划会发送需求和示例业务上下文，解读会发送计划和内存执行证据；不发送账号凭据或整个仓库。`store: false` 随请求传递，供应商的数据处理仍取决于所配置服务。

API 格式参考：[OpenAI Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs)。

## 业务范围与可信边界

`plan.ts` 的 `demoContext` 是业务说明，版本为 `demo-approval-v1`：

- author 提交一条申请，初始状态 `new`。
- 独立的 reviewer 审批，状态变为 `approved`。
- 只有 author 能读取申请；reviewer 和 observer 读取不到。
- 可用动作仅有 `submit`、`approve`、`assertStatus`、`assertHidden`。

校验器拒绝未知字段、动作、角色、错误顺序、重复 ID、无断言计划、未解决的阻塞计划等；最多 20 个步骤，每条需求最多 2000 字符。第一版每个计划只操作一条申请，不支持任意代码、分支、循环、真实接口或真实浏览器测试。模型理解是否完整仍需要审阅计划；模型可能遗漏自然语言中的验收条件，结构校验不能证明语义覆盖完整。

执行复用 `runScenario`、SQLite 账号池、身份核验、超时和两阶段清理。每一步记录 action、role、expected、actual、status、durationMs 和稳定 evidenceId；失败后后续步骤标为 skipped。断言失败仍尝试清理。运行结果与内存剩余资源共同决定清理是否通过。

分析中的 `verdict` 由确定性规则计算，AI 只能补充 `modelCommentary`，不能改变判定。引用不存在的证据或解读失败会保留规则分析并显示警告。有效引用也不能保证模型文字完全准确，因此解读与实际断言分别展示。

## 持久化、取消与接口

控制台报告默认保存在 `.state/ai/<taskId>.json`，账号池使用控制台的 `.state/runs.db`；CLI 使用 `.state/ai/runs.db`。每个 JSON 包含原始需求、上下文版本、阶段事件、计划、执行证据及分析，通过临时文件和 rename 保存快照。

任务最多并发两个，超出时拒绝创建。取消会向模型请求和运行器传递 AbortSignal，并保留已产生的执行/清理结果。重启后未结束任务标为中断失败，不自动重放写操作；账号锁和待清理账本继续使用原有管理页面检查。第一版不支持跨进程共享同一任务目录运行多个控制台实例。

| 接口                            | 用途                                                                 |
| ------------------------------- | -------------------------------------------------------------------- |
| `GET /api/ai/context`           | 支持动作、示例需求、模型是否配置                                     |
| `POST /api/ai/tasks`            | `{ "requirement": "...", "mode": "demo"或"model" }`，返回 202 和任务 |
| `GET /api/ai/tasks`             | 最近 30 条完整任务                                                   |
| `GET /api/ai/tasks/:id`         | 查询单个任务、计划和报告                                             |
| `POST /api/ai/tasks/:id/cancel` | 请求取消                                                             |

任务 `completed` 表示执行和分析流程完成，**不等同测试通过**；业务结果看 `analysis.verdict`。`blocked` 表示计划或前置条件不满足；`failed` 表示编排异常；`cancelled` 表示取消或总时限到期。

控制台沿用本地工具定位，默认仅监听回环地址。本版没有增加远程多用户认证或团队权限系统。

## 验证

```powershell
npm run check
npm run test:unit
npm run test:browser
```

`tests/ai.test.ts` 覆盖真实内存审批执行、资源清理、错误计划、模拟模型协议、错误断言、证据引用、取消、重启和控制台 HTTP 接口。模拟模型服务不会验证真实供应商的可用性或模型语义质量。
