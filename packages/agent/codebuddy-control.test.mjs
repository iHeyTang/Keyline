import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import {
  CodeBuddyColdStartGate,
  codeBuddySessionFingerprint,
  detectCodeBuddyCredentialEnvVar,
  getCodeBuddyApiKeyPortalUrl,
  inspectCodeBuddy,
  logoutCodeBuddy,
  parseCodeBuddyCredentialInput,
  readCodeBuddySiteFromEnv,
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

test("WorkBuddy keeps account and model metadata private during control inspection and sign-in", async t => {
  const { command, env, requests } = fixture(t, "ready");
  const info = await inspectCodeBuddy(command, env);
  assert.deepEqual(info, {
    authenticated: true, currentModelId: "fast", models: [{ id: "fast", displayName: "Fast", isDefault: true }],
  });
  await signInCodeBuddy(command, env, {
    signal: new AbortController().signal, site: "internal", onUrl: () => {},
  });
  assert.doesNotMatch(JSON.stringify(info), /secret-do-not-forward|private@example/);
  assert.deepEqual(requests().map(r => r.subtype), ["initialize", "initialize"]);
});

for (const site of ["internal", "external"]) {
  test("WorkBuddy low-level signInCodeBuddy supports the " + site + " site", async t => {
    const { command, env, requests } = fixture(t, site === "internal" ? "success" : "links");
    await signInCodeBuddy(command, env, {
      signal: new AbortController().signal, site, onUrl: () => {},
    });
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
  test("WorkBuddy signInCodeBuddy fails on " + reason + " even when the CLI exits cleanly", async t => {
    const { command, env } = fixture(t, mode);
    await assert.rejects(
      () => signInCodeBuddy(command, env, { signal: new AbortController().signal, site: "internal", onUrl: () => {} }),
      /授权未完成/,
    );
  });
}

test("cancelling WorkBuddy signInCodeBuddy closes the child process", async t => {
  const { command, env, children } = fixture(t, "pending");
  const controller = new AbortController();
  const seenUrls = [];
  const pending = signInCodeBuddy(command, env, {
    signal: controller.signal, site: "internal", onUrl: url => seenUrls.push(url),
  });
  assert.equal(await waitFor(() => seenUrls[0]), "https://login.example.com/authorize");
  assert.equal(children().length, 1);
  controller.abort();
  await assert.rejects(() => pending, /已取消登录/);
  await waitFor(() => children().length === 0);
});

for (const mode of ["junk", "invalid"]) {
  test("WorkBuddy inspectCodeBuddy rejects " + mode + " initialization data without leaking internals", async t => {
    const { command, env, requests } = fixture(t, mode);
    await assert.rejects(() => inspectCodeBuddy(command, env), /无法读取 WorkBuddy 登录状态/);
    assert.deepEqual(requests().map(r => r.subtype), ["initialize"]);
  });
}

test("WorkBuddy logoutCodeBuddy clears signed-in session and reauth forces logout before sign-in", async t => {
  const readyFix = fixture(t, "ready");
  await logoutCodeBuddy(readyFix.command, readyFix.env);
  assert.deepEqual(readyFix.requests().map(r => r.subtype), ["initialize", "logout"]);

  const failFix = fixture(t, "logout-fail");
  await assert.rejects(() => logoutCodeBuddy(failFix.command, failFix.env), /退出登录失败/);

  const reauthFix = fixture(t, "ready-reauth");
  await signInCodeBuddy(reauthFix.command, reauthFix.env, {
    signal: new AbortController().signal, site: "external", reauth: true, onUrl: () => {},
  });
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
  assert.equal(authCheck.status, "unauthenticated");
  assert.match(authCheck.detail ?? "", /API Key|Auth Token/);
  assert.equal(existsSync(fix.provider.config.env.MOCK_BUDDY_TRACE), false, "checkAuthStatus must not spawn codebuddy when checking local credentials");

  const apiKeyProvider = {
    ...fix.provider,
    config: { env: { ...fix.provider.config.env, CODEBUDDY_API_KEY: "ck_live_key_123" } },
  };
  const apiKeyAuthCheck = await fix.service.checkAuthStatus(apiKeyProvider, true);
  assert.equal(apiKeyAuthCheck.status, "authenticated");
  assert.equal(existsSync(fix.provider.config.env.MOCK_BUDDY_TRACE), false, "checkAuthStatus must not spawn codebuddy when API key is configured");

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
  const apiKeySession = readLocalCodeBuddySession({ ...env, CODEBUDDY_API_KEY: "sk-1" }, { nowMs: now });
  assert.equal(apiKeySession.kind, "api_key");
  if (apiKeySession.kind === "api_key") {
    assert.equal(apiKeySession.source, "api_key");
    assert.ok(apiKeySession.credentialDigest && apiKeySession.credentialDigest.length === 16);
  }
  const authTokenSession = readLocalCodeBuddySession({ ...env, CODEBUDDY_AUTH_TOKEN: "tok-1" }, { nowMs: now });
  assert.equal(authTokenSession.kind, "api_key");
  if (authTokenSession.kind === "api_key") {
    assert.equal(authTokenSession.source, "auth_token");
    assert.ok(authTokenSession.credentialDigest && authTokenSession.credentialDigest.length === 16);
  }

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

test("WorkBuddy runtime 401 invalidation overrides revoked API Key and clears when key rotates", async t => {
  const fix = fixture(t, "ready-reauth");
  const providerV1 = {
    ...fix.provider,
    config: { env: { ...fix.provider.config.env, CODEBUDDY_API_KEY: "ck_revoked_key_1", CODEBUDDY_INTERNET_ENVIRONMENT: "internal" } },
  };
  const providerV2 = {
    ...fix.provider,
    config: { env: { ...fix.provider.config.env, CODEBUDDY_API_KEY: "ck_fresh_key_2", CODEBUDDY_INTERNET_ENVIRONMENT: "internal" } },
  };

  // Before 401: configured API key reports authenticated without spawning CLI
  const before = await fix.service.checkAuthStatus(providerV1, true);
  assert.equal(before.status, "authenticated");
  assert.equal(existsSync(fix.provider.config.env.MOCK_BUDDY_TRACE), false);

  // Report live 401 revocation: status must become unauthenticated with detail even on forced re-check
  const initialSession = readLocalCodeBuddySession(providerV1.config.env);
  assert.ok(codeBuddySessionFingerprint(initialSession));
  fix.service.reportRuntimeAuthFailure(providerV1, "API Key 已失效，请重新配置");
  assert.equal(fix.service.hasRuntimeAuthInvalidation(providerV1.id), true);

  const after401 = await fix.service.checkAuthStatus(providerV1, true);
  assert.equal(after401.status, "unauthenticated");
  assert.equal(after401.detail, "API Key 已失效，请重新配置");
  assert.equal(existsSync(fix.provider.config.env.MOCK_BUDDY_TRACE), false, "invalidated status check must not spawn codebuddy CLI");

  // Replacing the API key changes the fingerprint -> clears invalidation automatically
  const recovered = await fix.service.checkAuthStatus(providerV2, true);
  assert.equal(recovered.status, "authenticated");
  assert.equal(fix.service.hasRuntimeAuthInvalidation(providerV2.id), false);
});

test("WorkBuddy runtime auth invalidation persists across RuntimeLifecycleService restarts without storing secrets and clears when API Key rotates", async t => {
  const fix = fixture(t, "ready-reauth");
  const providerV1 = {
    ...fix.provider,
    config: { env: { ...fix.provider.config.env, CODEBUDDY_API_KEY: "ck_super_secret_revoked_key" } },
  };
  const providerV2 = {
    ...fix.provider,
    config: { env: { ...fix.provider.config.env, CODEBUDDY_AUTH_TOKEN: "fresh-auth-token-after-restart" } },
  };

  let updates = 0;
  const serviceA = new RuntimeLifecycleService({
    dataDir: fix.dir,
    onProviderUpsert: () => assert.fail("unexpected install"),
    onProviderUpdated: () => { updates += 1; },
  });
  t.after(() => serviceA.shutdown());

  assert.equal(serviceA.reportRuntimeAuthFailure(providerV1, "WorkBuddy API Key 已失效，请更新"), true);
  assert.equal(updates, 1);
  // Reporting identical failure again for the same revoked fingerprint must be idempotent
  assert.equal(serviceA.reportRuntimeAuthFailure(providerV1, "WorkBuddy API Key 已失效，请更新"), false);
  assert.equal(updates, 1);

  const persistedPath = join(fix.dir, "runtime-auth-invalidations.json");
  assert.equal(existsSync(persistedPath), true);
  const persistedRaw = readFileSync(persistedPath, "utf8");
  assert.doesNotMatch(persistedRaw, /ck_super_secret_revoked_key/);

  // Simulate app restart: shutdown serviceA (must keep persisted file), boot fresh serviceB
  serviceA.shutdown();
  assert.equal(existsSync(persistedPath), true);

  const serviceB = new RuntimeLifecycleService({
    dataDir: fix.dir,
    onProviderUpsert: () => assert.fail("unexpected install"),
  });
  t.after(() => serviceB.shutdown());

  assert.equal(serviceB.hasRuntimeAuthInvalidation(providerV1.id), true);
  const afterRestart = await serviceB.checkAuthStatus(providerV1, true);
  assert.equal(afterRestart.status, "unauthenticated");
  assert.equal(afterRestart.detail, "WorkBuddy API Key 已失效，请更新");
  assert.equal(existsSync(fix.provider.config.env.MOCK_BUDDY_TRACE), false, "restarted check must not spawn codebuddy CLI");

  // Updating credential to a fresh key/token -> clears both memory & disk invalidation
  const recovered = await serviceB.checkAuthStatus(providerV2, true);
  assert.equal(recovered.status, "authenticated");
  assert.equal(serviceB.hasRuntimeAuthInvalidation(providerV2.id), false);
  assert.equal(existsSync(persistedPath), false);
});

test("WorkBuddy credential parser auto-detects API Key vs Auth Token, strips shell syntax, and maps official portal URLs", () => {
  assert.equal(getCodeBuddyApiKeyPortalUrl("internal"), "https://www.codebuddy.cn/profile/keys");
  assert.equal(getCodeBuddyApiKeyPortalUrl("external"), "https://www.codebuddy.ai/profile/keys");
  assert.equal(readCodeBuddySiteFromEnv({ CODEBUDDY_INTERNET_ENVIRONMENT: "external" }), "external");
  assert.equal(readCodeBuddySiteFromEnv({ CODEBUDDY_INTERNET_ENVIRONMENT: "internal" }), "internal");
  assert.equal(readCodeBuddySiteFromEnv({}, "external"), "external");

  assert.equal(detectCodeBuddyCredentialEnvVar("ck_abc123"), "CODEBUDDY_API_KEY");
  assert.equal(detectCodeBuddyCredentialEnvVar("pt_xyz789"), "CODEBUDDY_API_KEY");
  assert.equal(detectCodeBuddyCredentialEnvVar("eyJhbGciOiJIUzI1NiJ9.payload.sig"), "CODEBUDDY_AUTH_TOKEN");

  const apiKeyParsed = parseCodeBuddyCredentialInput('  export CODEBUDDY_API_KEY="ck_live_123"  ', "internal");
  assert.deepEqual(apiKeyParsed, {
    ok: true,
    envVar: "CODEBUDDY_API_KEY",
    token: "ck_live_123",
    site: "internal",
    envPatch: {
      CODEBUDDY_API_KEY: "ck_live_123",
      CODEBUDDY_AUTH_TOKEN: null,
      CODEBUDDY_INTERNET_ENVIRONMENT: "internal",
    },
  });

  const tokenParsed = parseCodeBuddyCredentialInput("Bearer my-auth-token-999", "external");
  assert.deepEqual(tokenParsed, {
    ok: true,
    envVar: "CODEBUDDY_AUTH_TOKEN",
    token: "my-auth-token-999",
    site: "external",
    envPatch: {
      CODEBUDDY_AUTH_TOKEN: "my-auth-token-999",
      CODEBUDDY_API_KEY: null,
      CODEBUDDY_INTERNET_ENVIRONMENT: "external",
    },
  });

  const psParsed = parseCodeBuddyCredentialInput("$env:CODEBUDDY_AUTH_TOKEN='ps-token-1'", "internal");
  assert.equal(psParsed.ok, true);
  if (psParsed.ok) {
    assert.equal(psParsed.envVar, "CODEBUDDY_AUTH_TOKEN");
    assert.equal(psParsed.token, "ps-token-1");
  }

  assert.equal(parseCodeBuddyCredentialInput("   ", "internal").ok, false);
  assert.equal(parseCodeBuddyCredentialInput("ck_bad\nline", "internal").ok, false);
  assert.equal(parseCodeBuddyCredentialInput("ck_bad with space", "internal").ok, false);
});

test("CodeBuddyColdStartGate fast-paths in-memory, API-key, missing, and fresh-cooldown sessions", async () => {
  let clock = 100_000;
  let sessionState = {
    kind: "session",
    session: {
      uid: "u1",
      lastRefreshTime: clock - 10_000,
      credentialDigest: "digest-1",
      tokenEncrypted: false,
      accessExpired: false,
      refreshUsable: true,
      authenticated: true,
    },
  };
  const gate = new CodeBuddyColdStartGate({
    now: () => clock,
    platform: "darwin",
    readSession: () => sessionState,
    statMtimeMs: () => clock - 10_000,
  });

  const baseEnv = { HOME: "/tmp/codebuddy-gate-fast" };
  // Within 25s cooldown -> immediate pass-through
  const fresh = await gate.acquire(baseEnv);
  assert.equal(fresh.expectedRefresh, false);

  // In-memory / API key -> immediate pass-through even when stale
  clock += 40_000;
  assert.equal((await gate.acquire({ ...baseEnv, CODEBUDDY_CREDENTIALS_IN_MEMORY: "1" })).expectedRefresh, false);
  assert.equal((await gate.acquire({ ...baseEnv, CODEBUDDY_API_KEY: "sk-test" })).expectedRefresh, false);

  // Missing session -> immediate pass-through
  sessionState = { kind: "missing" };
  assert.equal((await gate.acquire(baseEnv)).expectedRefresh, false);
});

test("CodeBuddyColdStartGate serializes concurrent cold starts until credential file rotates", async () => {
  let clock = 200_000;
  let mtime = 100_000;
  let lastRefresh = 100_000;
  let digest = "old-digest";

  const gate = new CodeBuddyColdStartGate({
    now: () => clock,
    platform: "darwin",
    readSession: () => ({
      kind: "session",
      session: {
        uid: "u1",
        lastRefreshTime: lastRefresh,
        credentialDigest: digest,
        tokenEncrypted: false,
        accessExpired: false,
        refreshUsable: true,
        authenticated: true,
      },
    }),
    statMtimeMs: () => mtime,
    sleep: async (ms) => {
      await wait(10);
      clock += ms;
    },
    cooldownGuardMs: 25_000,
    refreshWaitMs: 3_000,
    pollIntervalMs: 50,
  });

  const env = { HOME: "/tmp/codebuddy-gate-concurrent" };
  const order = [];

  const first = await gate.acquire(env);
  assert.equal(first.expectedRefresh, true);
  order.push("first-acquired");
  first.markSpawned();

  const secondPromise = gate.acquire(env).then((lease) => {
    order.push(`second-acquired:${lease.expectedRefresh}`);
    return lease;
  });

  // Before credentials rotate, second caller must stay queued.
  await wait(25);
  assert.deepEqual(order, ["first-acquired"]);

  // Simulate first process persisting rotated credentials.
  mtime = clock + 10;
  lastRefresh = clock;
  digest = "new-digest";

  const second = await secondPromise;
  assert.equal(second.expectedRefresh, false, "second caller should see fresh cooldown after rotation");
  assert.deepEqual(order, ["first-acquired", "second-acquired:false"]);
});

test("CodeBuddyColdStartGate wakes queued caller immediately when first process exits early or waiter aborts", async () => {
  let clock = 300_000;
  const gate = new CodeBuddyColdStartGate({
    now: () => clock,
    platform: "darwin",
    readSession: () => ({
      kind: "session",
      session: {
        uid: "u1",
        lastRefreshTime: 100_000,
        credentialDigest: "same-digest",
        tokenEncrypted: false,
        accessExpired: false,
        refreshUsable: true,
        authenticated: true,
      },
    }),
    statMtimeMs: () => 100_000,
    cooldownGuardMs: 25_000,
    refreshWaitMs: 3_500,
    pollIntervalMs: 100,
  });

  const env = { HOME: "/tmp/codebuddy-gate-early-exit" };
  const first = await gate.acquire(env);
  assert.equal(first.expectedRefresh, true);
  first.markSpawned();

  const ac = new AbortController();
  const abortedWaiter = gate.acquire(env, { signal: ac.signal });
  const thirdWaiter = gate.acquire(env);

  ac.abort();
  const abortedLease = await abortedWaiter;
  assert.equal(abortedLease.expectedRefresh, false);

  const startedAt = Date.now();
  first.release({ immediate: true });
  const thirdLease = await thirdWaiter;
  assert.equal(thirdLease.expectedRefresh, true);
  assert.ok(Date.now() - startedAt < 500, "queued waiter must wake immediately on early exit");
  thirdLease.release({ immediate: true });
});
