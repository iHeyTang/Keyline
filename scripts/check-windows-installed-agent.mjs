// Run only inside the disposable Windows installer job. Exercise the desktop's
// own child, including startup RPCs and the native credential backend on login.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runKeylineCli } from "./keyline-cli.mjs";
import { writeMockRuntime } from "../packages/agent/test-runtime-fixture.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
const dir = process.argv[2];
const data = join(process.env.APPDATA, "dev.keyline.launcher", "agent");
const bridge = join(data, "cli-bridge.json");
assert(!existsSync(data), "Requires a fresh Windows user profile");
const email = "windows-smoke@example.invalid";
const code = "246810";
const calls = [];
let session;
const server = createServer(async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  if (req.url === "/v1/ai/status") {
    res.end(JSON.stringify({ enabled: true, model: "deepseek-flash", remainingTokens: 85000,
      limitTokens: 100000, resetsAt: Date.now() + 3600000 }));
    return;
  }
  if (req.method === "POST" && req.url === "/v1/ai/chat/completions") {
    req.resume();
    res.setHeader("Content-Type", "text/event-stream");
    const deltas = [{ role: "assistant" }, { content: "WINDOWS_AI_OK" }, {}];
    for (const [i, delta] of deltas.entries()) {
      res.write("data: " + JSON.stringify({
        id: "chatcmpl-test", object: "chat.completion.chunk", model: "deepseek-flash", created: 1,
        choices: [{ index: 0, delta, finish_reason: i === 2 ? "stop" : null }],
      }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
    return;
  }
  if (req.method === "POST" && req.url === "/v1/auth/refresh") {
    // The fixture declines WebSocket upgrades. Repeated connection attempts
    // legitimately refresh the session and require a full authentication reply.
    assert(session, "Unexpected session refresh before login");
    req.resume();
    res.end(JSON.stringify(session));
    console.log("Served local test session refresh");
    return;
  }
  if (req.method === "POST" && ["/v1/auth/email/code", "/v1/auth/email/verify"].includes(req.url)) {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    assert.equal(body.email, email);
    calls.push(req.url);
    if (req.url.endsWith("/code")) {
      res.end(JSON.stringify({ ok: true, sent: true, expiresInSeconds: 60 }));
      return;
    }
    assert.equal(body.code, code);
    session = {
      ok: true, user: { id: "fixture-user", email, displayName: "Smoke", plan: "free", region: "test" },
      device: { deviceId: body.device.deviceId, name: "Test PC" },
      tokens: { accessToken: "test-access", refreshToken: "test-refresh", expiresAt: Date.now() + 3_600_000 },
      regionRouting: { region: "test" },
    };
    res.end(JSON.stringify(session));
    return;
  }
  res.end(JSON.stringify({ ok: true, devices: [], items: [] }));
});
server.on("upgrade", (_req, socket) => socket.destroy());
server.listen(0, "127.0.0.1");
await once(server, "listening");
const serverUrl = "http://127.0.0.1:" + server.address().port;
const env = { ...process.env, KEYLINE_CLOUD_SERVER_URL: serverUrl };
delete env.KEYLINE_DISABLE_CLI_BRIDGE;
const app = spawn(join(dir, "keyline.exe"), ["--show"], { cwd: dir, env, stdio: "ignore" });
const cli = async (...args) => (await runKeylineCli([...args, "--bridge", bridge, "--json"])).data;
const rpc = (method, args = {}) => cli("rpc", method, "--args", JSON.stringify(args));

// Sign-in alone does not exercise the real desktop's task and output directories.
async function verifyTurn(slug, runtimeProviderId, reply, artifact) {
  const agent = await rpc("agent_upsert", {
    id: "agent:" + slug, slug, name: slug, runtimeProviderId, workspacePolicy: "isolated_dir",
  });
  const channel = await rpc("channel_create", { kind: "team", title: slug, primaryAgentId: agent.id });
  const { runId } = await rpc("send", { channelId: channel.id, requestId: slug + "-turn", text: "中文测试 & spaces" });
  for (let i = 0; i < 120; i++) {
    await delay(250);
    const snapshot = await rpc("snapshot", { channelId: channel.id });
    const run = snapshot.runs.find(r => r.id === runId);
    if (!run || run.status === "running" || run.status === "queued") continue;
    assert.equal(run.status, "completed", run.error);
    assert.equal(run.runtimeProviderId, runtimeProviderId);
    assert(snapshot.messages.some(m => m.text?.includes(reply)), "Missing engine reply");
    if (artifact) assert(run.artifacts.some(a => a.name === artifact), "Missing output file");
    return;
  }
  assert.fail("No completed Windows turn for " + slug);
}

try {
  for (let i = 0; i < 120 && app.exitCode === null && !existsSync(bridge); i++) await delay(500);
  assert.equal(app.exitCode, null, "Desktop exited during startup");
  assert(existsSync(bridge) && existsSync(join(data, "agent.sqlite")), "Desktop Agent did not start");
  const worker = await cli("status");
  assert(worker.pid > 0);
  assert(Array.isArray((await rpc("channel_workspace_bundle")).snapshot.messages));
  const initial = await rpc("cloud_status_get");
  assert.equal(initial.signedIn, false);
  assert.equal(initial.serverUrl, serverUrl);
  console.log("Installed desktop opened workspace and loaded signed-out status");
  assert.equal((await rpc("cloud_auth_send_code", { email, serverUrl })).sent, true);
  console.log("Local email code request passed");
  const signedIn = await rpc("cloud_auth_verify_code", { email, code, serverUrl });
  assert.equal(signedIn.signedIn, true);
  assert.equal(signedIn.user.email, email);
  assert.deepEqual(calls, ["/v1/auth/email/code", "/v1/auth/email/verify"]);
  await delay(6000);
  assert.equal((await cli("status")).pid, worker.pid, "Desktop replaced the Agent during sign-in");
  assert.equal((await rpc("cloud_status_get")).signedIn, true);
  assert(Array.isArray((await rpc("snapshot")).messages));
  assert.equal(app.exitCode, null);
  console.log("Verified mock sign-in and post-login snapshot on one continuous desktop Agent");
  await verifyTurn("builtin", "rt:keyline", "WINDOWS_AI_OK");
  const bin = join(data, "cli-tools", "npm", "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  const command = writeMockRuntime(bin, "test-engine", `
    import { readFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    if (process.argv.includes("--version")) { console.log("test 1.2.3"); process.exit(0); }
    if (!readFileSync(0, "utf8").includes("中文测试")) process.exit(1);
    writeFileSync(join(process.env.KEYLINE_OUTPUT_DIR, "结果.md"), "OK");
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "WINDOWS_CLI_OK" } }));
  `);
  const provider = await rpc("runtime_provider_upsert", {
    id: "rt:installed-test", name: "Windows CLI", kind: "cli_process", preset: "custom", command,
    config: { argsTemplate: [], promptMode: "stdin", outputMode: "jsonl", mcpInjectMode: "env_only" }, available: true,
  });
  await verifyTurn("external", provider.id, "WINDOWS_CLI_OK", "结果.md");
  assert.equal((await cli("status")).pid, worker.pid, "Agent restarted during an engine turn");
  console.log("Verified built-in AI reply, external CLI and Unicode output on the installed desktop");
} finally {
  if (app.exitCode === null) {
    const closed = once(app, "exit");
    app.kill();
    await closed;
  }
  server.close();
  server.closeAllConnections();
}
