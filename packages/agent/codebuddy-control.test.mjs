import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import {
  codeBuddySessionFingerprint,
  inspectCodeBuddy,
  logoutCodeBuddy,
  readLocalCodeBuddyAuthStatus,
  readLocalCodeBuddySession,
  resolveCodeBuddyAuthFilePath,
  resolveCodeBuddyBillingEndpoint,
  signInCodeBuddy,
} from "./codebuddy-control.ts";
import { RuntimeLifecycleService } from "./runtime-lifecycle.ts";
import { trackChildProcesses } from "./test-child-processes.mjs";
import { writeMockRuntime } from "./test-runtime-fixture.mjs";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

const mockCli = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const mode = process.env.MOCK_BUDDY_MODE;
const send = frame => console.log(JSON.stringify(frame));
const callback = request => send({ type: "control_request", request_id: "callback", request });
const input = createInterface({ input: process.stdin });
input.on("line", line => {
  const { type, request_id, request } = JSON.parse(line);
  appendFileSync(process.env.MOCK_BUDDY_TRACE, JSON.stringify({type, ...request}) + "\\n");
  const reply = response => send({ type: "control_response", response: { request_id, subtype: "success", response } });
  console.error("diagnostic https://log.invalid/secret-do-not-forward");
  console.log("https://unrelated.invalid/secret-do-not-forward");
  if (request.subtype === "initialize") {
    if (mode === "junk") return process.stdin.destroy();
    if (mode === "invalid") return reply({ account: "secret-do-not-forward" });
    const account = (mode === "ready" || mode === "ready-reauth" || mode === "logout-fail")
      ? { email: "private@example.com", token: "secret-do-not-forward" }
      : null;
    return reply({
      account, currentModelId: "fast",
      models: [{ id: "fast", name: "Fast", key: "secret-do-not-forward" }, { id: "fast" }, { id: "" }],
    });
  }
  if (request.subtype === "logout") {
    if (mode === "logout-fail") {
      send({ type: "control_response", response: { request_id, subtype: "error", response: { success: false } } });
      input.close();
      process.stdin.destroy();
      return;
    }
    reply({ success: true });
    if (mode !== "ready-reauth") {
      input.close();
      process.stdin.destroy();
      process.exitCode = 0;
    }
    return;
  }
  if (request.subtype !== "authenticate") process.exit(2);
  if (mode === "rejected") reply({ success: false, error: "secret-do-not-forward" });
  else if (mode === "denied") callback({ subtype: "auth_result_callback", success: false, error: "secret-do-not-forward" });
  else if (mode === "pending" || mode === "links" || mode === "ready-reauth") {
    send({ type: "log", authUrl: "https://unrelated.invalid/" });
    callback({ subtype: "other", authState: { authUrl: "https://unrelated.invalid/" } });
    for (const authUrl of ["file:///tmp/other", "http://insecure.invalid/", "https://", "https://login.example.com/authorize"]) {
      callback({ subtype: "auth_url_callback", authState: { authUrl } });
    }
    if (mode === "pending") return;
    callback({ subtype: "auth_result_callback", success: true });
  } else if (mode === "success") reply({ success: true });
  input.close();
  process.stdin.destroy();
  process.exitCode = 0;
});
`;

function fixture(t, mode) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-codebuddy-");
  const children = trackChildProcesses(t, dir, onCleanup);
  const command = writeMockRuntime(dir, "codebuddy", mockCli);
  const env = { HOME: dir, MOCK_BUDDY_MODE: mode, MOCK_BUDDY_TRACE: join(dir, "requests.ndjson") };
  const provider = {
    id: "rt:codebuddy", preset: "codebuddy", name: "WorkBuddy CLI",
    kind: "cli_process", available: true, command, config: { env },
  };
  const service = new RuntimeLifecycleService({ dataDir: dir, onProviderUpsert: () => assert.fail("unexpected install") });
  onCleanup(() => service.shutdown());
  const requests = () => readFileSync(env.MOCK_BUDDY_TRACE, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const start = (site, options) => service.startLogin("codebuddy", provider, site, "mainland-cn", options);
  return { dir, service, provider, command, env: { ...process.env, ...env }, requests, start, children };
}

async function waitFor(read) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = read();
    if (result) return result;
    await wait(15);
  }
  assert.fail("Timed out waiting for CodeBuddy fixture");
}

function finished(service, job) {
  return waitFor(() => {
    const current = service.getLoginJob(job.jobId);
    return current.status !== "running" && current;
  });
}

test("WorkBuddy keeps account and model metadata private and reuses an existing login", async t => {
  const { command, env, service, provider, requests, start } = fixture(t, "ready");
  assert.deepEqual(await inspectCodeBuddy(command, env), {
    authenticated: true, currentModelId: "fast", models: [{ id: "fast", displayName: "Fast", isDefault: true }],
  });
  const status = await service.checkAuthStatus(provider, true);
  assert.equal(status.status, "authenticated");
  const job = await finished(service, start());
  assert.equal(job.status, "succeeded");
  assert.doesNotMatch(JSON.stringify({ status, job }), /secret-do-not-forward|private@example/);
  assert.deepEqual(requests().map(r => r.subtype), ["initialize", "initialize", "initialize"]);
});

for (const site of ["internal", "external"]) {
  test("WorkBuddy signs in via the browser at the " + site + " site", async t => {
    const { service, provider, requests, start } = fixture(t, site === "internal" ? "success" : "links");
    const initial = site === "internal" ? start() : start(site);
    assert.equal(initial.mode, "browser_oauth");
    assert.equal(initial.opensBrowser, true);
    const job = await finished(service, initial);
    assert.equal(job.status, "succeeded", job.error);
    assert.equal(job.authUrl, undefined);
    assert.deepEqual(job.logs, []);
    assert.equal((await service.checkAuthStatus(provider)).status, "authenticated");
    assert.deepEqual(requests(), [
      { type: "control_request", subtype: "initialize" },
      { type: "control_request", subtype: "authenticate", methodId: "external", environment: site },
    ]);
  });
}

test("WorkBuddy only offers the HTTPS authorization callback, ignoring all diagnostic links", async t => {
  const { command, env } = fixture(t, "links");
  const links = [];
  await signInCodeBuddy(command, env, {
    signal: new AbortController().signal, site: "external", onUrl: url => links.push(url),
  });
  assert.deepEqual(links, ["https://login.example.com/authorize"]);
});

for (const [mode, reason] of [["rejected", "a negative response"], ["denied", "a negative callback"], ["no-result", "no result"]]) {
  test("WorkBuddy fails login on " + reason + " even when the CLI exits cleanly", async t => {
    const { service, start } = fixture(t, mode);
    const job = await finished(service, start());
    assert.equal(job.status, "failed");
    assert.match(job.error, /授权未完成/);
    assert.doesNotMatch(JSON.stringify(job), /secret-do-not-forward|unrelated.invalid/);
  });
}

test("cancelling WorkBuddy login closes the process and clears the retry URL", async t => {
  const { service, start, children } = fixture(t, "pending");
  const { jobId } = start();
  assert.equal(await waitFor(() => service.getLoginJob(jobId).authUrl), "https://login.example.com/authorize");
  assert.equal(children().length, 1);
  assert.equal(service.cancelLoginJob(jobId).status, "cancelled");
  await waitFor(() => children().length === 0);
  const job = service.getLoginJob(jobId);
  assert.equal(job.status, "cancelled");
  assert.equal(job.authUrl, undefined);
  assert.deepEqual(job.logs, []);
});

for (const mode of ["junk", "invalid"]) {
  test("WorkBuddy reports unknown status for " + mode + " initialization data", async t => {
    const { service, provider, requests } = fixture(t, mode);
    const result = await service.checkAuthStatus(provider, true);
    assert.equal(result.status, "unknown");
    assert.doesNotMatch(JSON.stringify(result), /secret-do-not-forward/);
    assert.deepEqual(requests().map(r => r.subtype), ["initialize"]);
  });
}

test("WorkBuddy logout clears signed-in session and reauth forces logout before browser sign-in", async t => {
  const readyFix = fixture(t, "ready");
  await logoutCodeBuddy(readyFix.command, readyFix.env);
  assert.deepEqual(readyFix.requests().map(r => r.subtype), ["initialize", "logout"]);

  const serviceLogout = fixture(t, "ready");
  const out = await serviceLogout.service.logout("codebuddy", serviceLogout.provider);
  assert.equal(out.loggedOut, true);
  assert.equal((await serviceLogout.service.checkAuthStatus(serviceLogout.provider)).status, "unauthenticated");
  assert.deepEqual(serviceLogout.requests().map(r => r.subtype), ["initialize", "logout"]);

  const failFix = fixture(t, "logout-fail");
  await assert.rejects(() => logoutCodeBuddy(failFix.command, failFix.env), /退出登录失败/);

  const reauthFix = fixture(t, "ready-reauth");
  const job = await finished(reauthFix.service, reauthFix.start("external", { reauth: true }));
  assert.equal(job.status, "succeeded", job.error);
  assert.deepEqual(reauthFix.requests(), [
    { type: "control_request", subtype: "initialize" },
    { type: "control_request", subtype: "logout" },
    { type: "control_request", subtype: "authenticate", methodId: "external", environment: "external" },
  ]);
});

test("WorkBuddy resolves cross-platform auth paths and reads local credentials read-only without spawning the CLI", async t => {
  assert.equal(
    resolveCodeBuddyAuthFilePath({ HOME: "/Users/alice" }, "darwin"),
    join("/Users/alice", "Library", "Application Support", "CodeBuddyExtension", "Data", "Public", "auth", "Tencent-Cloud.coding-copilot.info"),
  );
  assert.equal(
    resolveCodeBuddyAuthFilePath({ HOME: "/c/Users/alice", USERPROFILE: "C:\\Users\\alice" }, "win32"),
    join("C:\\Users\\alice", "AppData", "Local", "CodeBuddyExtension", "Data", "Public", "auth", "Tencent-Cloud.coding-copilot.info"),
  );
  assert.equal(
    resolveCodeBuddyAuthFilePath({ HOME: "/home/alice" }, "linux"),
    join("/home/alice", ".local", "share", "CodeBuddyExtension", "Data", "Public", "auth", "Tencent-Cloud.coding-copilot.info"),
  );

  const fix = fixture(t, "ready");
  const now = 1_800_000_000_000;
  const authPath = resolveCodeBuddyAuthFilePath(fix.env);
  assert.equal(readLocalCodeBuddyAuthStatus(fix.env, { nowMs: now }), undefined);
  assert.equal(readLocalCodeBuddyAuthStatus({ ...fix.env, CODEBUDDY_API_KEY: "sk-test" }, { nowMs: now }), "authenticated");
  assert.equal(readLocalCodeBuddyAuthStatus({ ...fix.env, CODEBUDDY_AUTH_TOKEN: "tok-test" }, { nowMs: now }), "authenticated");

  // Plaintext active session -> authenticated without spawning codebuddy
  mkdirSync(dirname(authPath), { recursive: true });
  writeFileSync(authPath, JSON.stringify({
    account: { uid: "u-1" },
    auth: { accessToken: "jwt-access", refreshToken: "jwt-refresh", expiresAt: now + 60_000, refreshExpiresAt: now + 300_000 },
  }));
  assert.equal(readLocalCodeBuddyAuthStatus(fix.env, { nowMs: now }), "authenticated");
  assert.equal(readLocalCodeBuddyAuthStatus({ ...fix.env, CODEBUDDY_CREDENTIALS_IN_MEMORY: "1" }, { nowMs: now }), undefined);

  const authCheck = await fix.service.checkAuthStatus(fix.provider, true);
  assert.equal(authCheck.status, "authenticated");
  assert.equal(existsSync(fix.provider.config.env.MOCK_BUDDY_TRACE), false, "checkAuthStatus must not spawn codebuddy when local credentials exist");

  // Encrypted field wrappers ($wbEncrypted) are recognized as usable credentials
  writeFileSync(authPath, JSON.stringify({
    account: { uid: "u-1" },
    auth: {
      accessToken: { $wbEncrypted: 1, envelope: "enc-payload" },
      refreshToken: { $wbEncrypted: 1, scheme: "asym-v1", envelope: "enc-refresh" },
      expiresAt: now - 1000,
      refreshExpiresAt: now + 60_000,
    },
  }));
  assert.equal(readLocalCodeBuddyAuthStatus(fix.env, { nowMs: now }), "authenticated");

  // Both access and refresh tokens expired -> unauthenticated without spawning
  writeFileSync(authPath, JSON.stringify({
    account: { uid: "u-1" },
    auth: { accessToken: "jwt-access", refreshToken: "jwt-refresh", expiresAt: now - 2000, refreshExpiresAt: now - 1000 },
  }));
  assert.equal(readLocalCodeBuddyAuthStatus(fix.env, { nowMs: now }), "unauthenticated");

  // Logout marker overrides an existing session file -> unauthenticated without spawning
  writeFileSync(authPath, JSON.stringify({
    account: { uid: "u-1" },
    auth: { accessToken: "jwt-access", expiresAt: now + 60_000 },
  }));
  writeFileSync(`${authPath}.logged-out`, "logged-out");
  assert.equal(readLocalCodeBuddyAuthStatus(fix.env, { nowMs: now }), "unauthenticated");
  const loggedOutCheck = await fix.service.checkAuthStatus(fix.provider, true);
  assert.equal(loggedOutCheck.status, "unauthenticated");
  assert.equal(existsSync(fix.provider.config.env.MOCK_BUDDY_TRACE), false, "checkAuthStatus must not spawn codebuddy when logout marker exists");

  rmSync(`${authPath}.logged-out`, { force: true });
});

test("WorkBuddy readLocalCodeBuddySession and billing endpoint allowlist enforce safe hosts and encrypted detection", t => {
  const { dir } = createTemporaryDirectory(t, "keyline-codebuddy-session-");
  const env = { HOME: dir };
  const now = 1_800_000_000_000;
  const authPath = resolveCodeBuddyAuthFilePath(env);

  assert.deepEqual(readLocalCodeBuddySession(env, { nowMs: now }), { kind: "missing" });
  assert.deepEqual(readLocalCodeBuddySession({ ...env, CODEBUDDY_API_KEY: "sk-1" }, { nowMs: now }), {
    kind: "api_key",
    source: "api_key",
  });
  assert.deepEqual(readLocalCodeBuddySession({ ...env, CODEBUDDY_AUTH_TOKEN: "tok-1" }, { nowMs: now }), {
    kind: "api_key",
    source: "auth_token",
  });

  mkdirSync(dirname(authPath), { recursive: true });
  writeFileSync(authPath, JSON.stringify({
    account: {
      uid: "uid-1",
      nickname: "余闲",
      phoneNumber: "135****4779",
      type: "personal",
    },
    auth: {
      accessToken: "plain-jwt",
      refreshToken: "plain-refresh",
      domain: "www.codebuddy.cn",
      expiresAt: now + 60_000,
      refreshExpiresAt: now + 300_000,
    },
  }));
  const plain = readLocalCodeBuddySession(env, { nowMs: now });
  assert.equal(plain.kind, "session");
  if (plain.kind === "session") {
    assert.equal(plain.session.uid, "uid-1");
    assert.equal(plain.session.nickname, "余闲");
    assert.equal(plain.session.domain, "www.codebuddy.cn");
    assert.equal(plain.session.accessToken, "plain-jwt");
    assert.equal(plain.session.tokenEncrypted, false);
    assert.equal(plain.session.authenticated, true);
  }

  writeFileSync(authPath, JSON.stringify({
    account: { uid: "uid-2", enterpriseId: "ent-99", enterpriseName: "Acme Corp", type: "enterprise" },
    auth: {
      accessToken: { $wbEncrypted: 1, scheme: "asym-v1", envelope: "enc-payload" },
      domain: "www.codebuddy.ai",
      expiresAt: now + 60_000,
    },
  }));
  const encrypted = readLocalCodeBuddySession(env, { nowMs: now });
  assert.equal(encrypted.kind, "session");
  if (encrypted.kind === "session") {
    assert.equal(encrypted.session.tokenEncrypted, true);
    assert.equal(encrypted.session.accessToken, undefined);
    assert.equal(encrypted.session.enterpriseId, "ent-99");
    assert.equal(encrypted.session.enterpriseName, "Acme Corp");
    assert.equal(encrypted.session.authenticated, true);
  }

  assert.equal(resolveCodeBuddyBillingEndpoint("www.codebuddy.cn")?.apiOrigin, "https://www.codebuddy.cn");
  assert.equal(resolveCodeBuddyBillingEndpoint("www.codebuddy.cn")?.fallbackApiOrigin, "https://copilot.tencent.com");
  assert.equal(resolveCodeBuddyBillingEndpoint("www.codebuddy.cn")?.usagePageUrl, "https://www.codebuddy.cn/profile/plan");
  assert.equal(resolveCodeBuddyBillingEndpoint("www.codebuddy.ai")?.apiOrigin, "https://www.codebuddy.ai");
  assert.equal(resolveCodeBuddyBillingEndpoint("www.codebuddy.ai")?.isOversea, true);
  assert.equal(resolveCodeBuddyBillingEndpoint("www.codebuddy.ai")?.usagePageUrl, "https://www.codebuddy.ai/profile/plan");
  assert.equal(resolveCodeBuddyBillingEndpoint(undefined)?.apiOrigin, "https://copilot.tencent.com");
  // Non-official / self-hosted / malformed / prototype-key domains must be rejected to prevent token exfiltration
  assert.equal(resolveCodeBuddyBillingEndpoint("ai.private.internal"), null);
  assert.equal(resolveCodeBuddyBillingEndpoint("www.codebuddy.cn.evil.com"), null);
  assert.equal(resolveCodeBuddyBillingEndpoint("https://www.codebuddy.cn:8443/evil"), null);
  assert.equal(resolveCodeBuddyBillingEndpoint("constructor"), null);
  assert.equal(resolveCodeBuddyBillingEndpoint("toString"), null);
});

test("WorkBuddy runtime 401 invalidation overrides stale local session, forces reauth on login, and clears when session rotates", async t => {
  const fix = fixture(t, "ready-reauth");
  const authPath = resolveCodeBuddyAuthFilePath(fix.env);
  const futureExp = Date.now() + 3_600_000;
  mkdirSync(dirname(authPath), { recursive: true });
  writeFileSync(authPath, JSON.stringify({
    account: { uid: "uid-revoked" },
    auth: {
      accessToken: "revoked-access-token",
      refreshToken: "revoked-refresh-token",
      sessionState: "sid-revoked-1",
      lastRefreshTime: Date.now() - 10_000,
      domain: "www.codebuddy.cn",
      expiresAt: futureExp,
      refreshExpiresAt: futureExp + 3_600_000,
    },
  }));

  // Before 401: local file reports authenticated without spawning CLI
  const before = await fix.service.checkAuthStatus(fix.provider, true);
  assert.equal(before.status, "authenticated");
  assert.equal(existsSync(fix.provider.config.env.MOCK_BUDDY_TRACE), false);

  // Report live 401 revocation: status must become unauthenticated with detail even on forced re-check
  const initialSession = readLocalCodeBuddySession(fix.env);
  assert.ok(codeBuddySessionFingerprint(initialSession));
  fix.service.reportRuntimeAuthFailure(fix.provider, "登录已失效，请重新授权");
  assert.equal(fix.service.hasRuntimeAuthInvalidation(fix.provider.id), true);

  const after401 = await fix.service.checkAuthStatus(fix.provider, true);
  assert.equal(after401.status, "unauthenticated");
  assert.equal(after401.detail, "登录已失效，请重新授权");
  assert.equal(existsSync(fix.provider.config.env.MOCK_BUDDY_TRACE), false, "invalidated status check must not spawn codebuddy CLI");

  // Starting normal login (without explicit reauth: true) while invalidated must force logout -> authenticate
  const job = await finished(fix.service, fix.start("internal"));
  assert.equal(job.status, "succeeded", job.error);
  assert.equal(fix.service.hasRuntimeAuthInvalidation(fix.provider.id), false);
  assert.deepEqual(fix.requests(), [
    { type: "control_request", subtype: "initialize" },
    { type: "control_request", subtype: "logout" },
    { type: "control_request", subtype: "authenticate", methodId: "external", environment: "internal" },
  ]);

  // Report 401 again, then simulate external CLI re-login writing a fresh session fingerprint
  fix.service.reportRuntimeAuthFailure(fix.provider, "登录已失效，请重新授权");
  assert.equal((await fix.service.checkAuthStatus(fix.provider, true)).status, "unauthenticated");

  writeFileSync(authPath, JSON.stringify({
    account: { uid: "uid-revoked" },
    auth: {
      accessToken: "fresh-access-token",
      refreshToken: "fresh-refresh-token",
      sessionState: "sid-fresh-2",
      lastRefreshTime: Date.now(),
      domain: "www.codebuddy.cn",
      expiresAt: futureExp + 60_000,
      refreshExpiresAt: futureExp + 3_660_000,
    },
  }));
  const recovered = await fix.service.checkAuthStatus(fix.provider, true);
  assert.equal(recovered.status, "authenticated");
  assert.equal(fix.service.hasRuntimeAuthInvalidation(fix.provider.id), false);
});

test("WorkBuddy runtime auth invalidation persists across RuntimeLifecycleService restarts without storing secrets and clears on fresh login", async t => {
  const fix = fixture(t, "ready-reauth");
  const authPath = resolveCodeBuddyAuthFilePath(fix.env);
  const futureExp = Date.now() + 3_600_000;
  mkdirSync(dirname(authPath), { recursive: true });
  writeFileSync(authPath, JSON.stringify({
    account: { uid: "uid-persist" },
    auth: {
      accessToken: "super-secret-revoked-access-token",
      refreshToken: "super-secret-revoked-refresh-token",
      sessionState: "sid-persist-1",
      lastRefreshTime: Date.now() - 10_000,
      domain: "www.codebuddy.cn",
      expiresAt: futureExp,
      refreshExpiresAt: futureExp + 3_600_000,
    },
  }));

  let updates = 0;
  const serviceA = new RuntimeLifecycleService({
    dataDir: fix.dir,
    onProviderUpsert: () => assert.fail("unexpected install"),
    onProviderUpdated: () => { updates += 1; },
  });
  t.after(() => serviceA.shutdown());

  assert.equal(serviceA.reportRuntimeAuthFailure(fix.provider, "WorkBuddy 登录会话已过期，请重新登录"), true);
  assert.equal(updates, 1);
  // Reporting identical failure again for the same revoked fingerprint must be idempotent
  assert.equal(serviceA.reportRuntimeAuthFailure(fix.provider, "WorkBuddy 登录会话已过期，请重新登录"), false);
  assert.equal(updates, 1);

  const persistedPath = join(fix.dir, "runtime-auth-invalidations.json");
  assert.equal(existsSync(persistedPath), true);
  const persistedRaw = readFileSync(persistedPath, "utf8");
  assert.doesNotMatch(persistedRaw, /super-secret-revoked-access-token|super-secret-revoked-refresh-token/);

  // Simulate app restart: shutdown serviceA (must keep persisted file), boot fresh serviceB
  serviceA.shutdown();
  assert.equal(existsSync(persistedPath), true);

  const serviceB = new RuntimeLifecycleService({
    dataDir: fix.dir,
    onProviderUpsert: () => assert.fail("unexpected install"),
  });
  t.after(() => serviceB.shutdown());

  assert.equal(serviceB.hasRuntimeAuthInvalidation(fix.provider.id), true);
  const afterRestart = await serviceB.checkAuthStatus(fix.provider, true);
  assert.equal(afterRestart.status, "unauthenticated");
  assert.equal(afterRestart.detail, "WorkBuddy 登录会话已过期，请重新登录");
  assert.equal(existsSync(fix.provider.config.env.MOCK_BUDDY_TRACE), false, "restarted check must not spawn codebuddy CLI");

  // External re-login writes a new session fingerprint -> clears both memory & disk invalidation
  writeFileSync(authPath, JSON.stringify({
    account: { uid: "uid-persist" },
    auth: {
      accessToken: "fresh-access-token-after-restart",
      refreshToken: "fresh-refresh-token-after-restart",
      sessionState: "sid-persist-2",
      lastRefreshTime: Date.now(),
      domain: "www.codebuddy.cn",
      expiresAt: futureExp + 60_000,
      refreshExpiresAt: futureExp + 3_660_000,
    },
  }));
  const recovered = await serviceB.checkAuthStatus(fix.provider, true);
  assert.equal(recovered.status, "authenticated");
  assert.equal(serviceB.hasRuntimeAuthInvalidation(fix.provider.id), false);
  assert.equal(existsSync(persistedPath), false);
});
