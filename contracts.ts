/** 设计契约 v2。通用运行时接口（向后兼容扩展）。 */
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
  beginCleanup?(scope: Scope, leases: readonly Lease[]): Promise<void>;
  release(
    scope: Scope,
    leases: readonly Lease[],
    disposition: "available" | "quarantine",
  ): Promise<void>;
};
export type Resource = Readonly<{ kind: string; id: string; ownerRef: string }>;
export type ReconcileOutcome =
  | Readonly<{ status: "found"; resource: Resource }>
  | Readonly<{ status: "absent" }>
  | Readonly<{ status: "unknown"; reason?: string }>;
export type JournalReserveOptions = Readonly<{
  handlerVersion?: string;
  deploymentId?: string;
  dependsOn?: readonly string[];
  meta?: Readonly<Record<string, unknown>>;
}>;
export type JournalEntry = Readonly<{
  marker: string;
  kind: string;
  ownerRef: string;
  resourceId?: string | null;
  handlerVersion?: string | null;
  deploymentId?: string | null;
  dependsOn?: readonly string[];
  meta?: Readonly<Record<string, unknown>> | null;
  createdAt?: number | null;
  legacy?: boolean;
}>;
export type Journal = {
  reserve(
    kind: string,
    ownerRef: string,
    options?: JournalReserveOptions,
  ): Promise<string>;
  bind(reservation: string, resource: Resource): Promise<void>;
  updateMeta?(
    reservation: string,
    patch: Readonly<Record<string, unknown>>,
  ): Promise<void>;
  updateMetaSync?(
    reservation: string,
    patch: Readonly<Record<string, unknown>>,
  ): void;
};
export type Adapter<A> = {
  verifyTarget(scope: Scope): Promise<void>;
  open(scope: Scope, lease: Lease, journal: Journal): Promise<A>;
  subject(scope: Scope, actor: A): Promise<string>;
  reconcile(
    scope: Scope,
    reservation: string,
    entry?: JournalEntry,
  ): Promise<Resource | ReconcileOutcome | null>;
  cleanup(
    scope: Scope,
    resource: Resource,
    entry?: JournalEntry,
  ): Promise<void>;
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
  sheet?: string;
  title?: string;
  priority?: string;
}>;
export type StepExternalRef = Readonly<{
  source: string;
  caseId: string;
  sheet?: string;
}>;
export type StepStatus = "passed" | "failed" | "skipped" | "not_run";
export type StepRecord = Readonly<{
  id: string;
  name: string;
  externalCaseIds?: readonly string[];
  externalRefs?: readonly StepExternalRef[];
  status: StepStatus;
  expected?: string;
  actual?: string;
  durationMs: number;
  errorCode?: string;
}>;
export type EvidenceLevel =
  | "live-e2e"
  | "api"
  | "ui-mock"
  | "ui-viewport-emulated"
  | "mixed";
export type CleanupAudit = "audited" | "unaudited";
export type CleanupVerification = "verified" | "unverified" | "pending";
export type DocSnapshotMeta = Readonly<{
  source: string;
  method?: "mcp" | "browser" | "xlsx" | "csv" | "local" | "unknown";
  totalRows?: number;
  lastRowId?: string;
  truncated: boolean | "unknown";
  note?: string;
  capturedAt?: string;
  sha256?: string;
}>;
export type ExternalCoverageStatus =
  | "PASSED"
  | "FAILED"
  | "BLOCKED"
  | "SKIPPED"
  | "NOT_RUN"
  | "PARTIAL";
export type ExternalCoverageRow = Readonly<{
  caseId: string;
  source: string;
  title: string;
  priority: string;
  autoCaseIds: readonly string[];
  status: ExternalCoverageStatus;
  cleanup: Result["cleanup"];
  evidenceLevel?: EvidenceLevel;
  evidence?: string;
  note?: string;
}>;
export type ExternalCoverageSummary = Readonly<{
  total: number;
  passed: number;
  failed: number;
  blocked: number;
  skipped: number;
  notRun: number;
  partial: number;
  passRate: number | null;
  executedRate: number | null;
  ambiguities?: readonly string[];
  rows: readonly ExternalCoverageRow[];
}>;
export type DeployMigrationDrift = Readonly<{
  drifted: boolean;
  modified?: readonly string[];
  missing?: readonly string[];
}>;
export type DeployManifest = Readonly<{
  version?: number;
  deploymentId?: string;
  status?: "deploying" | "ready" | "failed";
  verificationLevel?: "artifact-only" | "live-verified" | "unverified";
  branch?: string;
  sourceMode?: string;
  commitSha?: string;
  backendDirty?: boolean;
  jarAction?: string;
  jarSha256?: string;
  jarCommitSha?: string;
  jarSourceVerified?: boolean;
  incrementalMigrationCount?: number;
  latestMigration?: string | null;
  migrationDrift?: DeployMigrationDrift;
  features?: Readonly<Record<string, boolean>>;
  entryOrigin?: string;
  ui?: Readonly<{
    mode?: string;
    pcOrigin?: string | null;
    pcTreeSha?: string | null;
    pcAction?: string | null;
    mobileOrigin?: string | null;
    mobileTreeSha?: string | null;
    mobileAction?: string | null;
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
  docSnapshot?: DocSnapshotMeta;
}>;
export type BatchCaseReport = Readonly<{
  id: string;
  name: string;
  description?: string;
  mode?: Target["mode"];
  roles?: readonly string[];
  needsUi?: boolean;
  evidenceLevel?: EvidenceLevel;
  externalRefs?: readonly ExternalCaseRef[];
  passed: boolean;
  durationMs: number;
  result: Result;
  evidencePath?: string;
  steps?: readonly StepRecord[];
  screenshots?: readonly string[];
  uiIssueCount?: number;
  traceCount?: number;
  unmanagedWrites?: readonly string[];
  cleanupAudit?: CleanupAudit;
}>;
export type BatchRunReport = Readonly<{
  schemaVersion?: number;
  batchId: string;
  plugin: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  ok: boolean;
  docSource?: string;
  docSnapshot?: DocSnapshotMeta;
  coverageIncomplete?: boolean;
  cleanupVerification?: CleanupVerification;
  evidenceLevels?: readonly EvidenceLevel[];
  unmanagedWriteCases?: number;
  unauditedWriteCases?: number;
  expectCommit?: string;
  manifest?: DeployManifest;
  coverage?: ExternalCoverageSummary;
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
export type JournalRecoveryItemStatus = "cleaned" | "blocked" | "failed";
export type JournalRecoveryItem = Readonly<{
  marker: string;
  kind: string;
  ownerRef: string;
  resourceId: string | null;
  handlerVersion?: string | null;
  deploymentId?: string | null;
  status: JournalRecoveryItemStatus;
  action?: "absent" | "deleted" | "skipped" | "unknown";
  reason?: string;
}>;
export type JournalRecoveryReport = Readonly<{
  ok: boolean;
  total: number;
  cleaned: number;
  blocked: number;
  failed: number;
  releasedLocks: number;
  items: readonly JournalRecoveryItem[];
}>;
export type PluginRecoverOptions = Readonly<{
  dbPath?: string;
  runMatch?: string;
  local?: boolean;
  direct?: boolean;
  origin?: string;
  manifestPath?: string;
  expectedDeploymentId?: string;
  allowDeploymentMismatch?: boolean;
  staleHeartbeatMs?: number;
  claimLeaseMs?: number;
  signal?: AbortSignal;
}>;
export type TestPlugin = {
  readonly name: string;
  readonly description: string;
  list(): readonly PluginCaseSummary[];
  run(options: PluginRunOptions): Promise<boolean>;
  runDetailed?(options: PluginRunOptions): Promise<BatchRunReport>;
  recover?(options: PluginRecoverOptions): Promise<JournalRecoveryReport>;
};
