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
export type PluginCaseSummary = Readonly<{
  id: string;
  name: string;
  mode: Target["mode"];
  roles?: readonly string[];
  needsUi?: boolean;
  description: string;
}>;
export type PluginRunOptions = Readonly<{
  cases: readonly string[];
  local?: boolean;
  direct?: boolean;
  keepOpen?: boolean;
  origin?: string;
  uiOrigin?: string;
  apiPrefix?: string;
}>;
export type TestPlugin = {
  readonly name: string;
  readonly description: string;
  list(): readonly PluginCaseSummary[];
  run(options: PluginRunOptions): Promise<boolean>;
};
