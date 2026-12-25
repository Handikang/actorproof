/** 设计契约 v2。通用运行时接口。 */
export type Target = Readonly<{
  project: string;
  environment: string;
  origin: string;
  mode: "read" | "write";
}>;
export type Scope = Readonly<{
  runId: string;
  attempt: number;
  workerId: string;
  target: Target;
  signal: AbortSignal;
}>;
export type Need = Readonly<{
  capabilities: readonly string[];
  group?: string;
}>;
export type Roles = Readonly<Record<string, Need>>;
export type Lease = Readonly<{
  leaseId: string;
  accountRef: string;
  expectedSubject: string;
}>;
export type Actors<R extends Roles, A> = { readonly [K in keyof R]: A };
export type Pool = {
  acquire<R extends Roles>(scope: Scope, roles: R): Promise<Actors<R, Lease>>;
  renew(scope: Scope, leases: readonly Lease[]): Promise<void>;
  release(
    scope: Scope,
    leases: readonly Lease[],
    disposition: "available" | "quarantine",
  ): Promise<void>;
};
export type Resource = Readonly<{ kind: string; id: string; ownerRef: string }>;
export type Journal = {
  reserve(kind: string, ownerRef: string): Promise<string>;
  bind(reservation: string, resource: Resource): Promise<void>;
};
export type Adapter<A> = {
  verifyTarget(scope: Scope): Promise<void>;
  open(scope: Scope, lease: Lease, journal: Journal): Promise<A>;
  subject(scope: Scope, actor: A): Promise<string>;
  reconcile(scope: Scope, reservation: string): Promise<Resource | null>;
  cleanup(scope: Scope, resource: Resource): Promise<void>;
  close(scope: Scope, actor: A): Promise<void>;
};
export type Scenario<R extends Roles, A> = {
  id: string;
  mode: Target["mode"];
  roles: R;
  run(actors: Actors<R, A>, signal: AbortSignal): Promise<void>;
};
export type Result = {
  outcome: "passed" | "failed" | "blocked";
  cleanup: "clean" | "pending";
  runId: string;
  attempt: number;
  reason?: string;
};
export type Runner = {
  execute<R extends Roles, A>(
    scope: Scope,
    pool: Pool,
    adapter: Adapter<A>,
    scenario: Scenario<R, A>,
  ): Promise<Result>;
};
export type ExternalCaseRef = Readonly<{
  source: string;
  caseId: string;
  title?: string;
  priority?: string;
}>;
export type StepRecord = Readonly<{
  id: string;
  name: string;
  externalCaseIds?: readonly string[];
  status: "passed" | "failed" | "skipped";
  expected?: string;
  actual?: string;
  durationMs: number;
  errorCode?: string;
}>;
export type DeployManifest = Readonly<{
  version?: number;
  branch?: string;
  sourceMode?: string;
  commitSha?: string;
  backendDirty?: boolean;
  jarAction?: string;
  jarSha256?: string;
  jarCommitSha?: string;
  incrementalMigrationCount?: number;
  latestMigration?: string | null;
  features?: Readonly<Record<string, boolean>>;
  entryOrigin?: string;
  ui?: Readonly<{
    pcOrigin?: string | null;
    mobileOrigin?: string | null;
    commitSha?: string;
  }>;
  deployedAt?: string;
}>;
export type PluginCaseSummary = Readonly<{
  id: string;
  name: string;
  mode: Target["mode"];
  roles?: readonly string[];
  needsUi?: boolean;
  description: string;
  externalRefs?: readonly ExternalCaseRef[];
}>;
export type PluginRunOptions = Readonly<{
  cases: readonly string[];
  local?: boolean;
  direct?: boolean;
  keepOpen?: boolean;
  origin?: string;
  uiOrigin?: string;
  apiPrefix?: string;
  signal?: AbortSignal;
  expectCommit?: string;
  manifestPath?: string;
  reportJsonPath?: string;
  reportMdPath?: string;
  docSource?: string;
}>;
export type BatchCaseReport = Readonly<{
  id: string;
  name: string;
  description?: string;
  mode?: Target["mode"];
  roles?: readonly string[];
  needsUi?: boolean;
  externalRefs?: readonly ExternalCaseRef[];
  passed: boolean;
  durationMs: number;
  result: Result;
  evidencePath?: string;
  steps?: readonly StepRecord[];
  screenshots?: readonly string[];
  uiIssueCount?: number;
  traceCount?: number;
}>;
export type BatchRunReport = Readonly<{
  batchId: string;
  plugin: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  ok: boolean;
  docSource?: string;
  expectCommit?: string;
  manifest?: DeployManifest;
  summary: Readonly<{
    total: number;
    passed: number;
    failed: number;
    blocked: number;
    cleanupPending: number;
    passRate: number | null;
  }>;
  cases: readonly BatchCaseReport[];
}>;
export type TestPlugin = {
  readonly name: string;
  readonly description: string;
  list(): readonly PluginCaseSummary[];
  run(options: PluginRunOptions): Promise<boolean>;
  runDetailed?(options: PluginRunOptions): Promise<BatchRunReport>;
};
