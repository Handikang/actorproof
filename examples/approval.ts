import { randomUUID } from "node:crypto";
import type { Adapter, Scenario, Scope } from "../contracts.ts";
export const scope = (): Scope => ({
  runId: randomUUID(),
  attempt: 1,
  workerId: "local",
  signal: new AbortController().signal,
  target: {
    project: "example",
    environment: "sandbox",
    origin: "https://example.invalid",
    mode: "write",
  },
});
export const accounts = [
  { ref: "one", subject: "s1", capabilities: ["submit", "review"] },
  { ref: "two", subject: "s2", capabilities: ["submit"] },
  { ref: "three", subject: "s3", capabilities: ["view"] },
];
type Actions = {
  subject: string;
  submit(): Promise<string>;
  approve(id: string): void;
  read(id: string): string | undefined;
};
export function example() {
  const data = new Map<string, { owner: string; status: string }>();
  const adapter: Adapter<Actions> = {
    async verifyTarget(s) {
      if (
        s.target.origin !== "https://example.invalid" ||
        s.target.project !== "example"
      )
        throw Error();
    },
    async open(s, l, j) {
      const a = accounts.find((x) => x.ref === l.accountRef)!;
      return {
        subject: a.subject,
        async submit() {
          if (!a.capabilities.includes("submit")) throw Error();
          const id = await j.reserve("form", a.ref);
          s.signal.throwIfAborted();
          data.set(id, { owner: a.ref, status: "new" });
          await j.bind(id, { kind: "form", ownerRef: a.ref, id });
          return id;
        },
        approve(id) {
          s.signal.throwIfAborted();
          if (
            !a.capabilities.includes("review") ||
            data.get(id)?.owner === a.ref
          )
            throw Error();
          data.get(id)!.status = "approved";
        },
        read(id) {
          return data.get(id)?.owner === a.ref
            ? data.get(id)?.status
            : undefined;
        },
      };
    },
    async subject(_, a) {
      return a.subject;
    },
    async reconcile(_, id) {
      const item = data.get(id);
      return item ? { kind: "form", id, ownerRef: item.owner } : null;
    },
    async cleanup(_, r) {
      if (data.has(r.id) && data.get(r.id)?.owner !== r.ownerRef) throw Error();
      data.delete(r.id);
    },
    async close() {},
  };
  return { adapter, data };
}
const roles = {
  author: { capabilities: ["submit"] },
  reviewer: { capabilities: ["review"] },
};
export const approval: Scenario<typeof roles, Actions> = {
  id: "approve",
  mode: "write",
  roles,
  async run({ author, reviewer }) {
    const id = await author.submit();
    reviewer.approve(id);
    if (author.read(id) !== "approved") throw Error();
  },
};
const trio = { ...roles, observer: { capabilities: ["view"] } };
export const privacy: Scenario<typeof trio, Actions> = {
  id: "privacy",
  mode: "write",
  roles: trio,
  async run({ author, reviewer, observer }) {
    const id = await author.submit();
    reviewer.approve(id);
    if (author.read(id) !== "approved" || observer.read(id) !== undefined)
      throw Error();
  },
};
