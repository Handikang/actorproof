import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createDashboardServer } from "../dashboard/server.ts";
import { attachUiGuard, createUiActor, session } from "../drivers/browser.ts";

test("dashboard one-sentence UI generates a plan, executes assertions, displays analysis and restores history", async () => {
  const dir = mkdtempSync(join(tmpdir(), "actorproof-ai-browser-"));
  const dashboard = createDashboardServer({
    dbPath: join(dir, "runs.db"),
    failuresDir: join(dir, "failures"),
    pluginRoots: [],
  });
  await new Promise<void>((resolve) =>
    dashboard.server.listen(0, "127.0.0.1", resolve),
  );
  let browser;
  try {
    browser = await chromium.launch({
      channel: process.env.BROWSER_CHANNEL || "msedge",
    });
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(
      `http://127.0.0.1:${(dashboard.server.address() as AddressInfo).port}`,
    );
    await page.locator('[data-view="ai"]').click();
    await page
      .getByRole("button", { name: "审批与隐私隔离", exact: true })
      .click();
    await page
      .getByRole("button", { name: "生成计划并执行", exact: true })
      .click();
    await page
      .locator("#aiTaskDetail")
      .getByRole("heading", { name: "已完成 · 通过", exact: true })
      .waitFor();
    assert.equal(await page.locator("#aiTaskDetail tbody tr").count(), 4);
    assert.match(
      await page.locator("#aiTaskDetail").innerText(),
      /2 条断言通过/,
    );
    assert.match(await page.locator("#aiTaskDetail").innerText(), /剩余资源 0/);
    const links = page.locator('#aiTaskDetail a[href^="#"]');
    const evidenceId = (await links.first().getAttribute("href"))!.slice(1);
    assert.ok(
      await page.evaluate(
        (id) => Boolean(document.getElementById(id)),
        evidenceId,
      ),
    );
    await page.reload();
    await page.locator('[data-view="ai"]').click();
    await page.locator("[data-ai-task]").first().click();
    await page
      .locator("#aiTaskDetail")
      .getByRole("heading", { name: "已完成 · 通过", exact: true })
      .waitFor();
    if (process.env.ACTORPROOF_PREVIEW_PATH)
      await page.screenshot({
        path: process.env.ACTORPROOF_PREVIEW_PATH,
        fullPage: true,
      });
    await page
      .locator("#aiRequirement")
      .fill("<script>window.injection=true</script>");
    await page
      .getByRole("button", { name: "生成计划并执行", exact: true })
      .click();
    await page
      .locator("#aiTaskDetail")
      .getByRole("heading", { name: "已阻塞 · 阻塞", exact: true })
      .waitFor();
    assert.equal(await page.locator("#aiTaskDetail script").count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await dashboard.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("three real browser sessions isolate cookies and web storage", async () => {
  const browser = await chromium.launch({
    channel: process.env.BROWSER_CHANNEL || "msedge",
  });
  try {
    const pages = await Promise.all(
      ["a", "b", "c"].map(async (name) => {
        const ctx = await session(
          browser,
          "https://test.invalid",
          new AbortController().signal,
        );
        await ctx.route("**/*", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: "<main>test</main>",
          }),
        );
        const page = await ctx.newPage();
        await page.goto("/");
        await page.evaluate((n) => {
          localStorage.id = n;
          sessionStorage.id = n;
          document.cookie = "id=" + n;
        }, name);
        return page;
      }),
    );
    for (const [i, page] of pages.entries()) {
      const id = "abc"[i];
      assert.deepEqual(
        await page.evaluate(() => [
          localStorage.id,
          sessionStorage.id,
          document.cookie,
        ]),
        [id, id, "id=" + id],
      );
    }
  } finally {
    await browser.close();
  }
});
test("createUiActor and attachUiGuard catch real browser console errors and 500 responses", async () => {
  const browser = await chromium.launch({
    channel: process.env.BROWSER_CHANNEL || "msedge",
  });
  try {
    const ctx = await session(
      browser,
      "https://ui-guard.invalid",
      new AbortController().signal,
    );
    await ctx.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/fail") {
        return route.fulfill({ status: 500, body: "server error" });
      }
      return route.fulfill({
        contentType: "text/html",
        body: `<main><h1>Ready</h1></main><script>console.error("ui-boom");fetch("/api/fail");</script>`,
      });
    });
    const page = await ctx.newPage();
    const guard = attachUiGuard(page);
    const ui = createUiActor(page, "https://ui-guard.invalid", guard);
    await ui.goto("/", { waitUntil: "networkidle" });
    await ui.expectVisible("Ready");
    assert.ok(ui.issues().some((i) => i.kind === "console"));
    assert.ok(ui.issues().some((i) => i.kind === "http5xx"));
    assert.throws(() => ui.assertNoErrors());
    guard.dispose();
  } finally {
    await browser.close();
  }
});
