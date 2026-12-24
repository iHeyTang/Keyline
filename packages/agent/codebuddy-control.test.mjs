import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { inspectCodeBuddy, logoutCodeBuddy, signInCodeBuddy } from "./codebuddy-control.ts";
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
  return { service, provider, command, env: { ...process.env, ...env }, requests, start, children };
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
