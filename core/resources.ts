import { setTimeout as sleep } from "node:timers/promises";
import type {
  Journal,
  JournalReserveOptions,
  ReconcileOutcome,
  Resource,
} from "../contracts.ts";
import { DiagnosticError } from "./runner.ts";

export type ResourceReconcileInput = Readonly<{
  marker: string;
  ownerRef: string;
  meta?: Readonly<Record<string, unknown>> | null;
}>;

export type ResourceHandler<Ctx = unknown, Input = unknown, Out = unknown> = {
  readonly kind: string;
  readonly version: string;
  /** Older persisted handler versions that this handler explicitly supports recovering/cleaning. */
  readonly compatibleVersions?: readonly string[];
  /** Mark true for legacy recovery-only handlers so they do not become the active creator for new resources. */
  readonly deprecated?: boolean;
  create(
    ctx: Ctx,
    marker: string,
    input: Input,
  ): Promise<{ id: string; data: Out }>;
  reconcile(ctx: Ctx, entry: ResourceReconcileInput): Promise<ReconcileOutcome>;
  cleanup(
    ctx: Ctx,
    resource: Resource,
    meta?: Readonly<Record<string, unknown>> | null,
  ): Promise<void>;
  verifyAbsent?(
    ctx: Ctx,
    resource: Resource,
    meta?: Readonly<Record<string, unknown>> | null,
  ): Promise<boolean>;
};

export async function waitUntilAbsent(
  checkAbsent: () => Promise<boolean>,
  options?: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal },
): Promise<boolean> {
  const timeoutMs = options?.timeoutMs ?? 5000;
  const intervalMs = options?.intervalMs ?? 200;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    options?.signal?.throwIfAborted();
    if (await checkAbsent()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(Math.min(intervalMs, Math.max(10, deadline - Date.now())), undefined, {
      signal: options?.signal,
    });
  }
}

export class ResourceRegistry<Ctx = unknown> {
  private readonly activeHandlers = new Map<
    string,
    ResourceHandler<Ctx, any, any>
  >();
  private readonly handlersByKind = new Map<
    string,
    Map<string, ResourceHandler<Ctx, any, any>>
  >();

  register<Input, Out>(handler: ResourceHandler<Ctx, Input, Out>): this {
    if (!handler.kind?.trim()) {
      throw new DiagnosticError(
        "INVALID_RESOURCE_KIND",
        "Resource kind is required",
      );
    }
    if (!handler.version?.trim()) {
      throw new DiagnosticError(
        "INVALID_HANDLER_VERSION",
        `Resource handler version is required for kind "${handler.kind}"`,
      );
    }
    let versions = this.handlersByKind.get(handler.kind);
    if (!versions) {
      versions = new Map();
      this.handlersByKind.set(handler.kind, versions);
    }
    if (versions.has(handler.version)) {
      throw new DiagnosticError(
        "DUPLICATE_RESOURCE_HANDLER",
        `Resource handler already registered for ${handler.kind}@${handler.version}`,
      );
    }
    if (!handler.deprecated) {
      if (this.activeHandlers.has(handler.kind)) {
        throw new DiagnosticError(
          "DUPLICATE_RESOURCE_HANDLER",
          `Active resource handler already registered for kind "${handler.kind}"`,
        );
      }
      this.activeHandlers.set(handler.kind, handler);
    }
    versions.set(handler.version, handler);
    return this;
  }

  has(kind: string): boolean {
    return this.handlersByKind.has(kind);
  }

  get<Input = unknown, Out = unknown>(
    kind: string,
  ): ResourceHandler<Ctx, Input, Out> | undefined {
    return this.activeHandlers.get(kind) as
      | ResourceHandler<Ctx, Input, Out>
      | undefined;
  }

  /**
   * Resolves a handler by kind and optional persisted handlerVersion.
   * When handlerVersion is provided, only an exact version match OR a handler
   * explicitly declaring that version in `compatibleVersions` will match.
   */
  resolve<Input = unknown, Out = unknown>(
    kind: string,
    handlerVersion?: string | null,
  ): ResourceHandler<Ctx, Input, Out> | undefined {
    const versions = this.handlersByKind.get(kind);
    if (!versions) return undefined;
    if (!handlerVersion) {
      return this.activeHandlers.get(kind) as
        | ResourceHandler<Ctx, Input, Out>
        | undefined;
    }
    const exact = versions.get(handlerVersion);
    if (exact) return exact as ResourceHandler<Ctx, Input, Out>;
    const active = this.activeHandlers.get(kind);
    if (active?.compatibleVersions?.includes(handlerVersion)) {
      return active as ResourceHandler<Ctx, Input, Out>;
    }
    for (const candidate of versions.values()) {
      if (candidate.compatibleVersions?.includes(handlerVersion)) {
        return candidate as ResourceHandler<Ctx, Input, Out>;
      }
    }
    return undefined;
  }

  kinds(): string[] {
    return [...this.handlersByKind.keys()];
  }

  async createTracked<Input, Out>(
    journal: Journal,
    ctx: Ctx,
    kind: string,
    ownerRef: string,
    input: Input,
    options?: Omit<JournalReserveOptions, "handlerVersion">,
  ): Promise<{ id: string; marker: string; data: Out; resource: Resource }> {
    const handler = this.get<Input, Out>(kind);
    if (!handler) {
      throw new DiagnosticError(
        "UNKNOWN_RESOURCE_KIND",
        `No resource handler registered for kind "${kind}"`,
      );
    }
    const marker = await journal.reserve(kind, ownerRef, {
      ...options,
      handlerVersion: handler.version,
    });
    const created = await handler.create(ctx, marker, input);
    const resource: Resource = { kind, id: created.id, ownerRef };
    await journal.bind(marker, resource);
    return { id: created.id, marker, data: created.data, resource };
  }

  async reconcile(
    ctx: Ctx,
    kind: string,
    entry: ResourceReconcileInput,
    options?: { handlerVersion?: string | null; signal?: AbortSignal },
  ): Promise<ReconcileOutcome> {
    options?.signal?.throwIfAborted();
    if (!this.has(kind)) {
      return {
        status: "unknown",
        reason: `NO_RESOURCE_HANDLER:${kind}`,
      };
    }
    const handler = this.resolve(kind, options?.handlerVersion);
    if (!handler) {
      return {
        status: "unknown",
        reason: `INCOMPATIBLE_HANDLER_VERSION:${kind}@${options?.handlerVersion ?? "unknown"}`,
      };
    }
    return handler.reconcile(ctx, entry);
  }

  async cleanup(
    ctx: Ctx,
    resource: Resource,
    options?: {
      handlerVersion?: string | null;
      meta?: Readonly<Record<string, unknown>> | null;
      verifyTimeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<void> {
    options?.signal?.throwIfAborted();
    if (!this.has(resource.kind)) {
      throw new DiagnosticError(
        "NO_RESOURCE_HANDLER",
        `No cleanup handler registered for kind "${resource.kind}"`,
      );
    }
    const handler = this.resolve(resource.kind, options?.handlerVersion);
    if (!handler) {
      throw new DiagnosticError(
        "INCOMPATIBLE_HANDLER_VERSION",
        `No compatible handler for ${resource.kind}@${options?.handlerVersion ?? "unknown"}`,
      );
    }
    await handler.cleanup(ctx, resource, options?.meta);
    if (handler.verifyAbsent) {
      options?.signal?.throwIfAborted();
      const absent = await waitUntilAbsent(
        () => handler.verifyAbsent!(ctx, resource, options?.meta),
        {
          timeoutMs: options?.verifyTimeoutMs ?? 5000,
          signal: options?.signal,
        },
      );
      if (!absent) {
        throw new DiagnosticError(
          "RESOURCE_STILL_PRESENT",
          `Resource ${resource.kind}:${resource.id} still exists after cleanup`,
        );
      }
    }
  }
}
