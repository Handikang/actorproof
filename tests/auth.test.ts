import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import {
  DiagnosticError,
  apiLogin,
  clearAuthSnapshot,
  ensureApiAuth,
  listAuthSnapshots,
  loadAuthSnapshot,
  readAccountCredentials,
  saveAuthSnapshot,
  type AuthSnapshot,
} from "../index.ts";

function localOrigin(port: number): string {
  return ["http", "://", "127.0.0.1:", String(port)].join("");
}

test("auth snapshot store saves, loads, lists, expires, and clears per-account snapshots", () => {
  const dir = mkdtempSync(join(tmpdir(), "actorproof-auth-"));
  try {
    const now = Date.now();
    const snap: AuthSnapshot = {
      version: 1,
      project: "dip",
      accountRef: "user-a",
      origin: "https://dip.invalid",
      savedAt: now,
      expiresAt: now + 60_000,
      cookies: [],
      localStorage: { theme: "dark" },
      sessionStorage: { "IDATA-token": "tok-123" },
    };
    saveAuthSnapshot(snap, dir);

    const loaded = loadAuthSnapshot("dip", "user-a", { authDir: dir });
    assert.ok(loaded);
    assert.equal(loaded.sessionStorage["IDATA-token"], "tok-123");

    const listed = listAuthSnapshots("dip", dir);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].expired, false);

    // Expired snapshot returns null
    saveAuthSnapshot({ ...snap, accountRef: "expired-u", expiresAt: now - 1000 }, dir);
    assert.equal(loadAuthSnapshot("dip", "expired-u", { authDir: dir }), null);

    // Invalid path segment rejected
    assert.throws(
      () => loadAuthSnapshot("../escape", "user-a", { authDir: dir }),
      (e: unknown) => e instanceof DiagnosticError && e.code === "AUTH_INVALID_KEY",
    );

    assert.equal(clearAuthSnapshot("dip", "user-a", dir), true);
    assert.equal(loadAuthSnapshot("dip", "user-a", { authDir: dir }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("apiLogin and ensureApiAuth authenticate once and reuse cached token snapshot", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "actorproof-api-auth-"));
  let loginCalls = 0;
  const server = createServer(async (req, res) => {
    if (req.url === "/api/login" && req.method === "POST") {
      loginCalls++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { token: `jwt-${loginCalls}` } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const { port } = server.address() as AddressInfo;
  const origin = localOrigin(port);
  const signal = new AbortController().signal;

  const first = await ensureApiAuth({
    project: "demo",
    accountRef: "alice",
    authDir: dir,
    login: () =>
      apiLogin({
        project: "demo",
        accountRef: "alice",
        origin,
        loginPath: "/api/login",
        body: { user: "alice" },
        signal,
        ttlMs: 60_000,
        authDir: dir,
      }),
  });
  assert.equal(first.headers?.Authorization, "Bearer jwt-1");
  assert.equal(loginCalls, 1);

  // Second call hits cache, zero network login calls
  const second = await ensureApiAuth({
    project: "demo",
    accountRef: "alice",
    authDir: dir,
    login: () =>
      apiLogin({
        project: "demo",
        accountRef: "alice",
        origin,
        loginPath: "/api/login",
        body: { user: "alice" },
        signal,
        authDir: dir,
      }),
  });
  assert.equal(second.headers?.Authorization, "Bearer jwt-1");
  assert.equal(loginCalls, 1);
});

test("readAccountCredentials reads env vars and throws DiagnosticError when missing", () => {
  const creds = readAccountCredentials("TEST_U", "TEST_P", {
    TEST_U: "alice",
    TEST_P: "secret",
  });
  assert.deepEqual(creds, { username: "alice", password: "secret" });

  assert.throws(
    () => readAccountCredentials("MISSING_U", "MISSING_P", {}),
    (e: unknown) =>
      e instanceof DiagnosticError && e.code === "AUTH_MISSING_CREDENTIALS",
  );
});
