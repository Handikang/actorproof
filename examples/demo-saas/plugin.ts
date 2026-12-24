import assert from "node:assert/strict";
import { defineSuite } from "../../index.ts";
import { accounts, approval, example, privacy, scope } from "../approval.ts";

const suite = defineSuite({
  name: "demo-saas",
  description: "Built-in zero-dependency multi-actor approval & isolation demo",
  setup() {
    return {
      target: scope().target,
      accounts,
      adapter: example().adapter,
      dbPath: ":memory:",
    };
  },
})
  .multi(
    {
      id: approval.id,
      name: "approve",
      mode: "write",
      roles: approval.roles,
      description: "Two-actor approval workflow with non-greedy pool allocation",
    },
    async ({ author, reviewer }) => {
      const id = await author.submit();
      reviewer.approve(id);
      assert.equal(author.read(id), "approved");
    },
  )
  .multi(
    {
      id: privacy.id,
      name: "privacy",
      mode: "write",
      roles: privacy.roles,
      description: "Three-actor isolation check ensuring third-party cannot read",
    },
    async ({ author, reviewer, observer }) => {
      const id = await author.submit();
      reviewer.approve(id);
      assert.equal(author.read(id), "approved");
      assert.equal(observer.read(id), undefined);
    },
  );

export const plugin = suite.toPlugin();
