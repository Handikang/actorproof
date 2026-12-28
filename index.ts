/**
 * actorproof public entrypoint.
 * Import everything needed to write single-account or multi-account E2E suites from here.
 */
export type {
  Actors,
  Adapter,
  BatchCaseReport,
  BatchRunReport,
  CleanupAudit,
  CleanupVerification,
  DeployManifest,
  DeployMigrationDrift,
  DocSnapshotMeta,
  EvidenceLevel,
  ExternalCaseRef,
  ExternalCoverageRow,
  ExternalCoverageStatus,
  ExternalCoverageSummary,
  Journal,
  JournalEntry,
  JournalRecoveryItem,
  JournalRecoveryItemStatus,
  JournalRecoveryReport,
  JournalReserveOptions,
  Lease,
  Need,
  PluginCaseSummary,
  PluginRecoverOptions,
  PluginRunOptions,
  Pool,
  ReconcileOutcome,
  Resource,
  Result,
  Roles,
  Runner,
  Scenario,
  Scope,
  StepExternalRef,
  StepRecord,
  StepStatus,
  Target,
  TestPlugin,
} from "./contracts.ts";

export {
  createAdapter,
  defineSuite,
  normalizeRoles,
  normalizeRoleSpec,
  type CaseContext,
  type DefineSuiteConfig,
  type MultiCaseMeta,
  type PartialAdapter,
  type RoleSpec,
  type RoleSpecs,
  type SingleCaseMeta,
  type SuiteActors,
  type SuiteCaseReport,
  type SuiteRunReport,
  type SuiteRuntime,
  type TestSuite,
} from "./core/suite.ts";

export {
  definePlugin,
  runScenario,
  selectPluginCases,
  trackResource,
  type DefinedPluginCase,
  type DefinePluginInput,
  type RunScenarioOptions,
  type RunScenarioResult,
} from "./core/kit.ts";

export {
  DiagnosticError,
  normalizeReconcileOutcome,
  passed,
  runner,
  sortJournalForCleanup,
  type ErrorHandler,
} from "./core/runner.ts";

export {
  ResourceRegistry,
  waitUntilAbsent,
  type ResourceHandler,
  type ResourceReconcileInput,
} from "./core/resources.ts";

export {
  recoverPendingJournal,
  type RecoverJournalOptions,
  type RecoveryDeploymentPolicy,
} from "./core/recover.ts";

export {
  discoverCases,
  type DiscoverCasesOptions,
} from "./core/cases.ts";

export {
  DEFAULT_MAX_CLOCK_SKEW_MS,
  DEFAULT_RECOVERY_CLAIM_LEASE_MS,
  DEFAULT_STALE_HEARTBEAT_MS,
  State,
  claimRunForRecovery,
  inspectRecoveryClaims,
  inspectState,
  isRecoveryClaimActive,
  key,
  pool,
  purgeJournal,
  purgeJournalIfClaimed,
  releaseRecoveryClaim,
  renewRecoveryClaim,
  targetKey,
  unlockRun,
  unlockRunIfClaimed,
  type Account,
  type JournalRow,
  type LockRow,
  type RecoveryClaimOptions,
  type RecoveryClaimResult,
  type RecoveryClaimRow,
} from "./core/state.ts";

export {
  EvidenceCollector,
  listFailures,
  redactText,
  sanitizePath,
  type FailureErrorEntry,
  type FailureReport,
  type PlannedStepSpec,
  type ScreenshotTarget,
  type StepMeta,
  type TraceEntry,
} from "./core/evidence.ts";

export {
  buildBatchReport,
  computeExternalCoverage,
  coverageKey,
  loadDeployManifest,
  loadDocSnapshot,
  normalizeCoverageSource,
  renderBatchReportMarkdown,
  verifyDeployManifest,
  writeBatchReports,
  type VerifyManifestOptions,
} from "./core/reporter.ts";

export {
  loadConfig,
  resolveProfile,
  type ActorproofConfig,
  type RunProfile,
} from "./core/config.ts";

export {
  discoverPlugins,
  findPlugin,
} from "./core/plugin.ts";

export {
  http,
  type HttpClient,
  type HttpClientOptions,
  type HttpRequestOptions,
} from "./drivers/http.ts";

export {
  attachUiGuard,
  createUiActor,
  session,
  type UiActor,
  type UiEventSource,
  type UiGuard,
  type UiGuardOptions,
  type UiIssue,
} from "./drivers/browser.ts";

export {
  apiLogin,
  authSnapshotPath,
  captureBrowserAuth,
  clearAuthSnapshot,
  ensureApiAuth,
  formLogin,
  isSnapshotExpired,
  listAuthSnapshots,
  loadAuthSnapshot,
  readAccountCredentials,
  restoreBrowserAuth,
  saveAuthSnapshot,
  waitForManualLogin,
  type ApiLoginOptions,
  type AuthCookie,
  type AuthSnapshot,
  type AuthSnapshotSummary,
  type FormLoginOptions,
} from "./drivers/auth.ts";
