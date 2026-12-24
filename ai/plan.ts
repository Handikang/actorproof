/** Trusted vocabulary for the in-memory approval example. No generated code is evaluated. */
export const demoContext = {
  version: "demo-approval-v1",
  project: "demo-saas",
  environment: "in-memory sandbox (not a real web application)",
  roles: { author: ["submit"], reviewer: ["review"], observer: ["view"] },
  rules: [
    "author submits exactly one application, initially new",
    "a different reviewer approves it; status becomes approved",
    "only its author can read it; reviewer and observer read undefined",
    "cleanup deletes the application after every run, including assertion failures",
  ],
  actions: {
    submit: "author creates application; expected must be null",
    approve: "reviewer approves existing application; expected must be null",
    assertStatus: "author reads application; expected is new or approved",
    assertHidden: "observer or reviewer reads application; expected is hidden",
  },
};

export type PlanStep = {
  id: string;
  action: "submit" | "approve" | "assertStatus" | "assertHidden";
  role: "author" | "reviewer" | "observer";
  expected: "new" | "approved" | "hidden" | null;
};
export type TestPlan = {
  version: 1;
  contextVersion: "demo-approval-v1";
  title: string;
  assumptions: string[];
  blockers: string[];
  steps: PlanStep[];
};

const strings = { type: "array", items: { type: "string" } };
export const planSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "version",
    "contextVersion",
    "title",
    "assumptions",
    "blockers",
    "steps",
  ],
  properties: {
    version: { type: "integer", enum: [1] },
    contextVersion: { type: "string", enum: [demoContext.version] },
    title: { type: "string" },
    assumptions: strings,
    blockers: strings,
    steps: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "action", "role", "expected"],
        properties: {
          id: { type: "string" },
          action: {
            type: "string",
            enum: ["submit", "approve", "assertStatus", "assertHidden"],
          },
          role: { type: "string", enum: ["author", "reviewer", "observer"] },
          expected: {
            type: ["string", "null"],
            enum: ["new", "approved", "hidden", null],
          },
        },
      },
    },
  },
};

export class PlanError extends Error {}
function fail(message: string): never {
  throw new PlanError(message);
}
function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail("必须是对象");
  const obj = value as Record<string, unknown>;
  if (
    Object.keys(obj).length !== keys.length ||
    keys.some((k) => !Object.hasOwn(obj, k))
  )
    fail("字段缺失或含未知字段");
  return obj;
}
function stringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 20 &&
    value.every((v) => typeof v === "string" && v.length <= 1000)
  );
}

/** Validate both shape and operation ordering; assertions may intentionally test a wrong expectation. */
export function validatePlan(value: unknown): TestPlan {
  const p = object(value, [
    "version",
    "contextVersion",
    "title",
    "assumptions",
    "blockers",
    "steps",
  ]);
  if (p.version !== 1 || p.contextVersion !== demoContext.version)
    fail("不支持的计划或上下文版本");
  if (typeof p.title !== "string" || !p.title.trim() || p.title.length > 200)
    fail("计划标题无效");
  if (!stringList(p.assumptions) || !stringList(p.blockers))
    fail("假设或阻塞信息无效");
  if (!Array.isArray(p.steps) || p.steps.length > 20)
    fail("最多允许 20 个步骤");
  const ids = new Set<string>();
  let submitted = false,
    approved = false,
    assertions = 0;
  for (const raw of p.steps) {
    const s = object(raw, ["id", "action", "role", "expected"]);
    if (
      typeof s.id !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(s.id) ||
      ids.has(s.id)
    )
      fail("步骤 ID 无效或重复");
    ids.add(s.id);
    if (s.action === "submit") {
      if (submitted || s.role !== "author" || s.expected !== null)
        fail("submit 必须由 author 执行且只能执行一次");
      submitted = true;
    } else if (s.action === "approve") {
      if (
        !submitted ||
        approved ||
        s.role !== "reviewer" ||
        s.expected !== null
      )
        fail("approve 必须在提交后由 reviewer 执行一次");
      approved = true;
    } else if (s.action === "assertStatus") {
      if (
        !submitted ||
        s.role !== "author" ||
        !["new", "approved"].includes(String(s.expected))
      )
        fail("状态断言无效");
      assertions++;
    } else if (s.action === "assertHidden") {
      if (
        !submitted ||
        !["reviewer", "observer"].includes(String(s.role)) ||
        s.expected !== "hidden"
      )
        fail("隔离断言无效");
      assertions++;
    } else fail("未知业务动作");
  }
  if ((p.blockers as string[]).length) {
    if (p.steps.length) fail("被阻塞的计划不能包含可执行步骤");
  } else if (!submitted || !assertions)
    fail("计划必须创建申请并包含至少一个断言");
  return structuredClone(p) as TestPlan;
}

export const demoRequirements = [
  "验证员工提交申请后，审核员可以审批，提交人能看到审批通过",
  "验证审批流程及权限隔离：员工提交申请，审核员审批，提交人看到审批通过，无关用户无法查看",
  "验证员工提交申请后，申请状态为待审批",
] as const;

/** Deliberately bounded offline fixtures, never presented as model inference. */
export function demoPlan(requirement: string): TestPlan {
  const normalized = requirement.trim().replace(/[。.!！\s]/g, "");
  const index = demoRequirements.findIndex(
    (r) => r.replace(/[。.!！\s]/g, "") === normalized,
  );
  const steps: PlanStep[] = [
    { id: "submit", action: "submit", role: "author", expected: null },
  ];
  if (index !== 2)
    steps.push({
      id: "approve",
      action: "approve",
      role: "reviewer",
      expected: null,
    });
  steps.push({
    id: "status",
    action: "assertStatus",
    role: "author",
    expected: index === 2 ? "new" : "approved",
  });
  if (index === 1)
    steps.push({
      id: "privacy",
      action: "assertHidden",
      role: "observer",
      expected: "hidden",
    });
  return validatePlan({
    version: 1,
    contextVersion: demoContext.version,
    title: "内置审批测试",
    assumptions: ["仅验证内存审批示例，不覆盖真实页面或接口"],
    blockers:
      index < 0
        ? ["规则演示仅支持界面列出的三条示例需求；自由文本请使用模型模式。"]
        : [],
    steps: index < 0 ? [] : steps,
  });
}
