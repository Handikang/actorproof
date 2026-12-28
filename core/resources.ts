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
  private readonly handlers = new Map<string, ResourceHandler<Ctx, any, any>>();

  register<Input, Out>(handler: ResourceHandler<Ctx, Input, Out>): this {
    if (!handler.kind?.trim()) {
      throw new DiagnosticError("INVALID_RESOURCE_KIND", "Resource kind is required");
    }
    if (this.handlers.has(handler.kind)) {
      throw new DiagnosticError(
        "DUPLICATE_RESOURCE_HANDLER",
        `Resource handler already registered for kind "${handler.kind}"`,
      );
    }
    this.handlers.set(handler.kind, handler);
    return this;
  }

  has(kind: string): boolean {
    return this.handlers.has(kind);
  }

  get<Input = unknown, Out = unknown>(
    kind: string,
  ): ResourceHandler<Ctx, Input, Out> | undefined {
    return this.handlers.get(kind) as
      | ResourceHandler<Ctx, Input, Out>
      | undefined;
  }

  kinds(): string[] {
    return [...this.handlers.keys()];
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
  ): Promise<ReconcileOutcome> {
    const handler = this.get(kind);
    if (!handler) {
      return {
        status: "unknown",
        reason: `NO_RESOURCE_HANDLER:${kind}`,
      };
    }
    return handler.reconcile(ctx, entry);
  }

  async cleanup(
    ctx: Ctx,
    resource: Resource,
    options?: {
      meta?: Readonly<Record<string, unknown>> | null;
      verifyTimeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<void> {
    const handler = this.get(resource.kind);
    if (!handler) {
      throw new DiagnosticError(
        "NO_RESOURCE_HANDLER",
        `No cleanup handler registered for kind "${resource.kind}"`,
      );
    }
    await handler.cleanup(ctx, resource, options?.meta);
    if (handler.verifyAbsent) {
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
