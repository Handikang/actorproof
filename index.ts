/**
 * actorproof public entrypoint.
 * Import everything needed to write single-account or multi-account E2E suites from here.
 */
export type {
  Actors,
  Adapter,
  BatchCaseReport,
  BatchRunReport,
  DeployManifest,
  ExternalCaseRef,
  Journal,
  Lease,
  Need,
  PluginCaseSummary,
  PluginRunOptions,
  Pool,
  Resource,
  Result,
  Roles,
  Runner,
  Scenario,
  Scope,
  StepRecord,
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
  passed,
  runner,
  type ErrorHandler,
} from "./core/runner.ts";

export {
  State,
  inspectState,
  key,
  pool,
  purgeJournal,
  targetKey,
  unlockRun,
  type Account,
  type JournalRow,
  type LockRow,
} from "./core/state.ts";

export {
  EvidenceCollector,
  listFailures,
  redactText,
  sanitizePath,
  type FailureErrorEntry,
  type FailureReport,
  type ScreenshotTarget,
  type StepMeta,
  type TraceEntry,
} from "./core/evidence.ts";

export {
  buildBatchReport,
  loadDeployManifest,
  renderBatchReportMarkdown,
  verifyDeployManifest,
  writeBatchReports,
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
