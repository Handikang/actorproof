import type { Browser, BrowserContext, Page } from "playwright";
import { DiagnosticError } from "../core/runner.ts";

export type UiIssue = Readonly<{
  kind: "pageerror" | "console" | "http5xx";
  detail: string;
}>;

export type UiGuardOptions = {
  ignoreConsole?: readonly RegExp[];
  ignoreUrls?: readonly RegExp[];
};

export type UiGuard = {
  issues(): readonly UiIssue[];
  clear(): void;
  assertClean(): void;
  dispose(): void;
};

export type UiEventSource = {
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
};

export type UiActor = {
  readonly page: Page;
  goto(
    path?: string,
    options?: {
      waitUntil?: "load" | "domcontentloaded" | "networkidle";
      timeoutMs?: number;
    },
  ): Promise<void>;
  clickText(text: string, timeoutMs?: number): Promise<void>;
  fillLabel(label: string, value: string, timeoutMs?: number): Promise<void>;
  expectVisible(text: string, timeoutMs?: number): Promise<void>;
  issues(): readonly UiIssue[];
  assertNoErrors(): void;
};

// One isolated browser storage partition per lease. Never share a persistent profile.
export async function session(
  browser: Browser,
  origin: string,
  signal: AbortSignal,
): Promise<BrowserContext> {
  signal.throwIfAborted();
  const ctx = await browser.newContext({ baseURL: origin });
  if (signal.aborted) {
    await ctx.close();
    signal.throwIfAborted();
  }
  return ctx;
}

export function attachUiGuard(
  page: UiEventSource,
  options?: UiGuardOptions,
): UiGuard {
  const list: UiIssue[] = [];

  const onPageError = (err: Error) => {
    list.push({
      kind: "pageerror",
      detail: `${err.name}: ${err.message}`.slice(0, 240),
    });
  };

  const onConsole = (msg: { type(): string; text(): string }) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    if (options?.ignoreConsole?.some((re) => re.test(text))) return;
    list.push({ kind: "console", detail: text.slice(0, 200) });
  };

  const onResponse = (res: {
    status(): number;
    url(): string;
    request(): { method(): string };
  }) => {
    const status = res.status();
    if (status < 500) return;
    const rawUrl = res.url();
    if (options?.ignoreUrls?.some((re) => re.test(rawUrl))) return;
    let pathname = rawUrl;
    try {
      pathname = new URL(rawUrl).pathname;
    } catch {
      // keep rawUrl fallback
    }
    list.push({
      kind: "http5xx",
      detail: `${res.request().method()} ${pathname} -> ${status}`,
    });
  };

  page.on("pageerror", onPageError);
  page.on("console", onConsole);
  page.on("response", onResponse);

  return {
    issues: () => [...list],
    clear: () => {
      list.length = 0;
    },
    assertClean: () => {
      if (!list.length) return;
      const summary = list
        .slice(0, 5)
        .map((i) => `[${i.kind}] ${i.detail}`)
        .join("; ");
      throw new DiagnosticError("UI_RUNTIME_ERROR", summary);
    },
    dispose: () => {
      page.off("pageerror", onPageError);
      page.off("console", onConsole);
      page.off("response", onResponse);
    },
  };
}

export function createUiActor(
  page: Page,
  origin: string,
  guard: UiGuard,
): UiActor {
  const base = new URL(origin);
  return {
    page,
    async goto(path = "/", options) {
      const target = new URL(path, base);
      if (target.origin !== base.origin) {
        throw new DiagnosticError(
          "UI_CROSS_ORIGIN",
          `Blocked cross-origin navigation to ${target.origin}`,
        );
      }
      await page.goto(target.href, {
        waitUntil: options?.waitUntil ?? "domcontentloaded",
        timeout: options?.timeoutMs ?? 30000,
      });
    },
    async clickText(text, timeoutMs = 15000) {
      await page
        .getByText(text, { exact: false })
        .first()
        .click({ timeout: timeoutMs });
    },
    async fillLabel(label, value, timeoutMs = 15000) {
      await page.getByLabel(label).first().fill(value, { timeout: timeoutMs });
    },
    async expectVisible(text, timeoutMs = 15000) {
      await page
        .getByText(text, { exact: false })
        .first()
        .waitFor({ state: "visible", timeout: timeoutMs });
    },
    issues: () => guard.issues(),
    assertNoErrors: () => guard.assertClean(),
  };
}
