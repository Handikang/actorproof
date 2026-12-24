import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Browser, BrowserContext, BrowserContextOptions, Page } from "playwright";
import { DiagnosticError } from "../core/runner.ts";
import { http } from "./http.ts";

export type AuthCookie = {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Strict" | "Lax" | "None";
};

export type AuthSnapshot = {
  version: 1;
  project: string;
  accountRef: string;
  origin: string;
  savedAt: number;
  expiresAt?: number;
  headers?: Record<string, string>;
  cookies: AuthCookie[];
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
};

export type AuthSnapshotSummary = {
  project: string;
  accountRef: string;
  origin: string;
  savedAt: number;
  expiresAt?: number;
  expired: boolean;
  filePath: string;
};

function assertSafeSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || !/^[a-zA-Z0-9._-]+$/.test(trimmed)) {
    throw new DiagnosticError(
      "AUTH_INVALID_KEY",
      `Invalid ${label}: "${value}" (use letters, digits, ., _, -)`,
    );
  }
  return trimmed;
}

export function authSnapshotPath(
  project: string,
  accountRef: string,
  authDir = ".auth",
): string {
  const safeProject = assertSafeSegment(project, "project");
  const safeAccount = assertSafeSegment(accountRef, "accountRef");
  return resolve(authDir, safeProject, `${safeAccount}.json`);
}

export function saveAuthSnapshot(
  snapshot: AuthSnapshot,
  authDir = ".auth",
): string {
  const file = authSnapshotPath(snapshot.project, snapshot.accountRef, authDir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(snapshot, null, 2), "utf8");
  return file;
}

export function isSnapshotExpired(
  snapshot: AuthSnapshot,
  maxAgeMs?: number,
  now = Date.now(),
): boolean {
  if (snapshot.expiresAt !== undefined && now >= snapshot.expiresAt) {
    return true;
  }
  if (maxAgeMs !== undefined && now - snapshot.savedAt >= maxAgeMs) {
    return true;
  }
  return false;
}

export function loadAuthSnapshot(
  project: string,
  accountRef: string,
  options?: { authDir?: string; maxAgeMs?: number },
): AuthSnapshot | null {
  const file = authSnapshotPath(project, accountRef, options?.authDir);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<AuthSnapshot>;
    if (
      parsed.version !== 1 ||
      typeof parsed.origin !== "string" ||
      typeof parsed.savedAt !== "number"
    ) {
      return null;
    }
    const snapshot: AuthSnapshot = {
      version: 1,
      project: parsed.project ?? project,
      accountRef: parsed.accountRef ?? accountRef,
      origin: parsed.origin,
      savedAt: parsed.savedAt,
      expiresAt: parsed.expiresAt,
      headers: parsed.headers,
      cookies: Array.isArray(parsed.cookies) ? parsed.cookies : [],
      localStorage:
        parsed.localStorage && typeof parsed.localStorage === "object"
          ? parsed.localStorage
          : {},
      sessionStorage:
        parsed.sessionStorage && typeof parsed.sessionStorage === "object"
          ? parsed.sessionStorage
          : {},
    };
    if (isSnapshotExpired(snapshot, options?.maxAgeMs)) {
      return null;
    }
    return snapshot;
  } catch {
    return null;
  }
}

export function clearAuthSnapshot(
  project: string,
  accountRef: string,
  authDir = ".auth",
): boolean {
  const file = authSnapshotPath(project, accountRef, authDir);
  if (!existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
}

export function listAuthSnapshots(
  project: string,
  authDir = ".auth",
): AuthSnapshotSummary[] {
  const safeProject = assertSafeSegment(project, "project");
  const dir = resolve(authDir, safeProject);
  if (!existsSync(dir)) return [];
  const now = Date.now();
  const out: AuthSnapshotSummary[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const filePath = join(dir, entry.name);
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as AuthSnapshot;
      if (parsed.version !== 1) continue;
      out.push({
        project: parsed.project,
        accountRef: parsed.accountRef,
        origin: parsed.origin,
        savedAt: parsed.savedAt,
        expiresAt: parsed.expiresAt,
        expired: isSnapshotExpired(parsed, undefined, now),
        filePath,
      });
    } catch {
      // ignore corrupted snapshot file
    }
  }
  return out.sort((a, b) => a.accountRef.localeCompare(b.accountRef));
}

export function readAccountCredentials(
  usernameEnv: string,
  passwordEnv: string,
  env: NodeJS.ProcessEnv = process.env,
): { username: string; password: string } {
  const username = env[usernameEnv]?.trim();
  const password = env[passwordEnv]?.trim();
  if (!username || !password) {
    throw new DiagnosticError(
      "AUTH_MISSING_CREDENTIALS",
      `Missing credentials in environment variables: ${usernameEnv} / ${passwordEnv}`,
    );
  }
  return { username, password };
}

export type ApiLoginOptions = {
  project: string;
  accountRef: string;
  origin: string;
  loginPath: string;
  body: Record<string, unknown>;
  headers?: HeadersInit;
  signal: AbortSignal;
  ttlMs?: number;
  authDir?: string;
  persist?: boolean;
  extractHeaders?: (
    res: Response,
    payload: unknown,
  ) => Record<string, string> | Promise<Record<string, string>>;
};

function defaultExtractHeaders(
  _res: Response,
  payload: unknown,
): Record<string, string> {
  if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    const nested =
      obj.data && typeof obj.data === "object"
        ? (obj.data as Record<string, unknown>)
        : undefined;
    const token =
      obj.token ??
      obj.access_token ??
      obj.accessToken ??
      nested?.token ??
      nested?.access_token ??
      nested?.accessToken;
    if (typeof token === "string" && token.trim()) {
      return { Authorization: `Bearer ${token.trim()}` };
    }
  }
  throw new DiagnosticError(
    "AUTH_TOKEN_MISSING",
    "Could not extract token from login response; provide custom extractHeaders",
  );
}

/**
 * Strategy 1: API / Token login with optional `.auth/` snapshot caching.
 */
export async function apiLogin(options: ApiLoginOptions): Promise<AuthSnapshot> {
  const client = http(options.origin, options.headers ?? {}, options.signal);
  const res = await client.post(options.loginPath, options.body);
  if (!res.ok) {
    throw new DiagnosticError(
      `AUTH_HTTP_${res.status}`,
      `Login endpoint ${options.loginPath} returned HTTP ${res.status}`,
    );
  }
  const text = await res.text();
  let payload: unknown = text;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    // keep raw text
  }
  const headers = await (options.extractHeaders ?? defaultExtractHeaders)(
    res,
    payload,
  );
  const now = Date.now();
  const snapshot: AuthSnapshot = {
    version: 1,
    project: options.project,
    accountRef: options.accountRef,
    origin: new URL(options.origin).origin,
    savedAt: now,
    ...(options.ttlMs ? { expiresAt: now + options.ttlMs } : {}),
    headers,
    cookies: [],
    localStorage: {},
    sessionStorage: {},
  };
  if (options.persist !== false) {
    saveAuthSnapshot(snapshot, options.authDir);
  }
  return snapshot;
}

/**
 * Loads cached API auth headers from `.auth/` if still valid,
 * otherwise invokes `login()` and caches the new snapshot.
 */
export async function ensureApiAuth(options: {
  project: string;
  accountRef: string;
  authDir?: string;
  maxAgeMs?: number;
  login: () => Promise<AuthSnapshot>;
}): Promise<AuthSnapshot> {
  const cached = loadAuthSnapshot(options.project, options.accountRef, {
    authDir: options.authDir,
    maxAgeMs: options.maxAgeMs,
  });
  if (cached?.headers && Object.keys(cached.headers).length > 0) {
    return cached;
  }
  const fresh = await options.login();
  saveAuthSnapshot(fresh, options.authDir);
  return fresh;
}

export type FormLoginOptions = {
  loginUrl: string;
  username: string;
  password: string;
  usernameSelector: string;
  passwordSelector: string;
  submitSelector: string;
  waitForReady: (page: Page) => Promise<boolean>;
  timeoutMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
};

/**
 * Strategy 2: Automated Playwright form login.
 */
export async function formLogin(
  page: Page,
  options: FormLoginOptions,
): Promise<void> {
  options.signal?.throwIfAborted();
  await page.goto(options.loginUrl, {
    waitUntil: "domcontentloaded",
    timeout: options.timeoutMs ?? 30_000,
  });
  await page.locator(options.usernameSelector).first().fill(options.username);
  await page.locator(options.passwordSelector).first().fill(options.password);
  await page.locator(options.submitSelector).first().click();
  await waitForManualLogin(page, {
    isReady: options.waitForReady,
    timeoutMs: options.timeoutMs ?? 30_000,
    pollMs: options.pollMs ?? 500,
    signal: options.signal,
  });
}

/**
 * Strategy 3a: Polls until a manual / SSO / QR login completes.
 */
export async function waitForManualLogin(
  page: Page,
  options: {
    isReady: (page: Page) => Promise<boolean>;
    timeoutMs?: number;
    pollMs?: number;
    signal?: AbortSignal;
  },
): Promise<void> {
  const deadline = Date.now() + (options.timeoutMs ?? 300_000);
  const pollMs = Math.max(100, options.pollMs ?? 1000);
  while (Date.now() < deadline) {
    options.signal?.throwIfAborted();
    if (page.isClosed()) {
      throw new DiagnosticError("AUTH_PAGE_CLOSED", "Browser page closed during login");
    }
    try {
      if (await options.isReady(page)) return;
    } catch {
      // page may be navigating during SSO redirect
    }
    await sleep(pollMs);
  }
  throw new DiagnosticError("AUTH_TIMEOUT", "Timed out waiting for login completion");
}

/**
 * Strategy 3b: Captures cookies + localStorage + sessionStorage from a logged-in page
 * and persists the snapshot to `.auth/<project>/<accountRef>.json`.
 */
export async function captureBrowserAuth(
  page: Page,
  options: {
    project: string;
    accountRef: string;
    origin: string;
    ttlMs?: number;
    authDir?: string;
    persist?: boolean;
  },
): Promise<AuthSnapshot> {
  const targetOrigin = new URL(options.origin).origin;
  const cookies = (await page.context().cookies([targetOrigin])).map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    expires: c.expires,
    httpOnly: c.httpOnly,
    secure: c.secure,
    sameSite: c.sameSite,
  }));

  const storages = await page.evaluate(() => {
    const readAll = (store: Storage): Record<string, string> => {
      const out: Record<string, string> = {};
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        if (key !== null) {
          const val = store.getItem(key);
          if (val !== null) out[key] = val;
        }
      }
      return out;
    };
    return {
      localStorage: readAll(window.localStorage),
      sessionStorage: readAll(window.sessionStorage),
    };
  });

  const now = Date.now();
  const snapshot: AuthSnapshot = {
    version: 1,
    project: options.project,
    accountRef: options.accountRef,
    origin: targetOrigin,
    savedAt: now,
    ...(options.ttlMs ? { expiresAt: now + options.ttlMs } : {}),
    cookies,
    localStorage: storages.localStorage,
    sessionStorage: storages.sessionStorage,
  };
  if (options.persist !== false) {
    saveAuthSnapshot(snapshot, options.authDir);
  }
  return snapshot;
}

/**
 * Strategy 3c: Opens a brand-new isolated BrowserContext and restores
 * cookies + localStorage + sessionStorage strictly for `snapshot.origin`.
 */
export async function restoreBrowserAuth(
  browser: Browser,
  snapshot: AuthSnapshot,
  signal: AbortSignal,
  contextOptions?: BrowserContextOptions,
): Promise<BrowserContext> {
  signal.throwIfAborted();
  const ctx = await browser.newContext({
    ...contextOptions,
    baseURL: snapshot.origin,
  });
  try {
    if (snapshot.cookies.length) {
      await ctx.addCookies(snapshot.cookies);
    }
    const hasLocal = Object.keys(snapshot.localStorage).length > 0;
    const hasSession = Object.keys(snapshot.sessionStorage).length > 0;
    if (hasLocal || hasSession) {
      await ctx.addInitScript(
        (payload: {
          origin: string;
          localStorage: Record<string, string>;
          sessionStorage: Record<string, string>;
        }) => {
          if (window.location.origin !== payload.origin) return;
          for (const [k, v] of Object.entries(payload.localStorage)) {
            window.localStorage.setItem(k, v);
          }
          for (const [k, v] of Object.entries(payload.sessionStorage)) {
            window.sessionStorage.setItem(k, v);
          }
        },
        {
          origin: snapshot.origin,
          localStorage: snapshot.localStorage,
          sessionStorage: snapshot.sessionStorage,
        },
      );
    }
    if (signal.aborted) {
      await ctx.close();
      signal.throwIfAborted();
    }
    return ctx;
  } catch (err) {
    await ctx.close().catch(() => {});
    throw err;
  }
}
