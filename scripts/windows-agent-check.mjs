import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, toNamespacedPath } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";

const dir = process.argv[2];
const root = mkdtempSync(join(tmpdir(), "Keyline 检查 "));
const node = join(dir, "keyline-node.exe");
const runner = join(dir, "raycast-runtime", "agent-runner.mjs");
let requests = 0;
const server = createServer((req, res) => {
  if (req.url === "/v1/auth/email/code" && req.method === "POST") requests++;
  res.writeHead(200, {"Content-Type":"application/json"});
  res.end(JSON.stringify({ ok: true, sent: true, expiresInSeconds: 300 }));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = "http://127.0.0.1:" + server.address().port;

async function check(namespacedRunner, namespacedData) {
  const label = "runner=" + namespacedRunner + ", data=" + namespacedData;
  console.log("Namespaced paths: " + label);
  const data = join(root, randomUUID(), "agent");
  mkdirSync(data, { recursive: true });
  const env = { ...process.env, KEYLINE_INSTANCE_ID: "dev.keyline.launcher", KEYLINE_CLOUD_SERVER_URL: url };
  delete env.KEYLINE_DISABLE_CLI_BRIDGE;
  const child = spawn(node, [
    "--max-old-space-size=512", namespacedRunner ? toNamespacedPath(runner) : runner,
    "--data-dir", namespacedData ? toNamespacedPath(data) : data, "--launch-session-id", randomUUID(),
  ], { env, cwd: dir, stdio: "pipe", windowsHide: true });
  let stderr = "";
  child.stderr.on("data", b => { stderr = (stderr + b).slice(-2500); });
  const lines = createInterface({input: child.stdout, crlfDelay: Infinity});
  const packets = new Map();
  const events = new Set();
  let invalid = false;
  lines.on("line", line => {
    let frame;
    try { frame = JSON.parse(line); } catch { invalid = true; return; }
    if (frame.event) events.add(frame.event);
    if (frame.hostCall) child.stdin.write(JSON.stringify({hostReply: frame.hostCall, ok: true, result: null}) + "\n");
    if (frame.id !== undefined) packets.set(frame.id, frame);
  });
  child.stdin.on("error", () => {});
  async function call(id, method, args = {}) {
    child.stdin.write(JSON.stringify({id, method, args}) + "\n");
    for (let i=0; i<200 && child.exitCode === null && !packets.has(id); i++) await delay(50);
    const frame = packets.get(id);
    if (!frame?.ok) throw new Error(method + " failed, exit=" + child.exitCode + ", " + (frame?.error || "no reply"));
    return frame.result;
  }
  try {
    assert(Array.isArray((await call(0,"snapshot")).messages));
    await delay(1200);
    await call(1, "cloud_status_get");
    const before = requests;
    assert.equal((await call(2, "cloud_auth_send_code", {email:"test@example.invalid",serverUrl:url})).sent, true);
    assert.equal(requests, before+1);
    assert(Array.isArray((await call(3,"snapshot")).messages));
    assert(!invalid);
    console.log("Passed " + label + ", events=" + [...events].join(","));
    return true;
  } catch (e) {
    console.log("Failed " + label + ": " + e.message + "\n" + stderr.slice(-1500));
    return false;
  } finally {
    lines.close();
    child.stdin.end();
    if (child.exitCode === null) child.kill();
  }
}
try {
  const normal = await check(false, false);
  if (process.argv.includes("--matrix")) {
    await check(true, false);
    await check(false, true);
    await check(true, true);
  }
  assert(normal, "Ordinary startup must succeed");
} finally {
  server.close();
}
