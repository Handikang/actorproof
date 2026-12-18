import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { attachUiGuard, createUiActor, session } from "../drivers/browser.ts";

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
