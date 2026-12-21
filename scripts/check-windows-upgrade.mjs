// Run only inside the disposable Windows installer job. Exercise the desktop's
// own child, including startup RPCs and the native credential backend on login.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runKeylineCli } from "./keyline-cli.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
const dir = process.argv[2];
const data = join(process.env.APPDATA, "dev.keyline.launcher", "agent");
const bridge = join(data, "cli-bridge.json");
assert(process.env.FIXTURE_DEVICE && existsSync(join(data, "agent.sqlite")), "Requires a seeded profile");
const email = "windows-smoke@example.invalid";
const code = "246810";
const calls = [];
let session;
const server = createServer(async (req, res) => {
  res.setHeader("Content-Type", "application/json");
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
try {
  for (let i = 0; i < 120 && app.exitCode === null && !existsSync(bridge); i++) await delay(500);
  assert.equal(app.exitCode, null, "Desktop exited during startup");
  assert(existsSync(bridge) && existsSync(join(data, "agent.sqlite")), "Desktop Agent did not start");
  const worker = await cli("status");
  assert(worker.pid > 0);
  assert(Array.isArray((await rpc("channel_workspace_bundle")).snapshot.messages));
  const initial = await rpc("cloud_status_get");
  assert.equal(initial.signedIn, false);
  assert.equal(initial.deviceId, process.env.FIXTURE_DEVICE);
  console.log("Existing device identity preserved");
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
} finally {
  if (app.exitCode === null) {
    const closed = once(app, "exit");
    app.kill();
    await closed;
  }
  server.close();
  server.closeAllConnections();
}
