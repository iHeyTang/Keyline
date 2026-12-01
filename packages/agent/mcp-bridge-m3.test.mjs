import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { DEFAULT_CHANNEL_ID } from "./protocol.ts";
import { AgentStore } from "./store.ts";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-m3-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function mcpPost(url, token, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: res.status === 200 ? await res.json() : null };
}

test("enforces Bearer auth, role/policy tool filtering, path containment, memory and extension approval via LocalMcpBridge", async (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  t.after(() => store.close());

  const taskDir = join(dir, "task-dir");
  const cwd = join(dir, "cwd");
  mkdirSync(taskDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(taskDir, "report.md"), "# 交付报告\nOK");
  writeFileSync(join(dir, "outside.txt"), "SECRET");

  const approvals = [];
  const hostCalls = [];
  const bridge = new LocalMcpBridge(store, {
    hostCall: async (method, args) => {
      hostCalls.push({ method, args });
      if (method === "extension.list") {
        return { extensions: [{ id: "keyline.calculator", title: "计算" }, { id: "keyline.hosts", title: "Hosts" }] };
      }
      if (method === "tool.list") {
        return [
          { name: "calculate", description: "calc", parameters: { type: "object" }, sideEffect: "read" },
          { name: "apply_plan", description: "write", parameters: { type: "object" }, sideEffect: "write" },
        ];
      }
      if (method === "tool.call") {
        return { output: { answer: 42 }, artifacts: [{ name: "calc.txt", mimeType: "text/plain", text: "42" }] };
      }
      return {};
    },
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: (args) => ({ ok: true, ...args }),
    requestApproval: async (input) => {
      approvals.push(input);
      return input.detail.command === "apply_plan" ? "rejected" : "approved";
    },
    listRunningAgentCounts: () => ({}),
  });
  t.after(() => bridge.close());

  const workerAgent = store.workspace.upsertAgent({
    id: "agent:limited-worker",
    slug: "limited-worker",
    name: "受限执行员",
    extensionIds: ["keyline.calculator"],
  });

  const run = store.begin({
    requestId: "mcp-run-1",
    text: "MCP test",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: workerAgent.id,
    connection: { provider: "compatible", model: "x", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, "MCP test");

  const issued = await bridge.issueToken({
    runId: run.id,
    channelId: DEFAULT_CHANNEL_ID,
    agentId: workerAgent.id,
    role: "worker",
    agent: workerAgent,
    taskDir,
    cwd,
  });

  // 1. Missing/invalid Bearer token -> 401
  assert.equal((await mcpPost(issued.url, "", { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401);
  assert.equal((await mcpPost(issued.url, "deadbeef".repeat(6), { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401);

  // 2. Worker role does NOT receive team_submit_review
  const listRes = await mcpPost(issued.url, issued.token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  const toolNames = listRes.json.result.tools.map((tool) => tool.name);
  assert.ok(toolNames.includes("team_create_task"));
  assert.ok(toolNames.includes("keyline_run_extension"));
  assert.equal(toolNames.includes("team_submit_review"), false);

  // 3. artifact_publish inside taskDir works, traversal outside is rejected!
  const pubOk = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "artifact_publish", arguments: { path: join(taskDir, "report.md") } },
  });
  const published = JSON.parse(pubOk.json.result.content[0].text);
  assert.equal(published.artifact.name, "report.md");

  const pubBad = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 4, method: "tools/call",
    params: { name: "artifact_publish", arguments: { path: join(dir, "outside.txt") } },
  });
  assert.match(pubBad.json.error.message, /只能发布/);

  // 4. keyline_list_extensions respects agent extensionIds whitelist
  const extListRes = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 5, method: "tools/call",
    params: { name: "keyline_list_extensions", arguments: {} },
  });
  const exts = JSON.parse(extListRes.json.result.content[0].text).extensions;
  assert.deepEqual(exts.map((e) => e.id), ["keyline.calculator"]);

  // 5. keyline_run_extension read-only succeeds; unauthorized extension blocked; write action gated by approval!
  const calcRes = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 6, method: "tools/call",
    params: { name: "keyline_run_extension", arguments: { extensionId: "keyline.calculator", command: "calculate", arguments: { expression: "6*7" } } },
  });
  assert.equal(JSON.parse(calcRes.json.result.content[0].text).output.answer, 42);

  const deniedExt = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 7, method: "tools/call",
    params: { name: "keyline_run_extension", arguments: { extensionId: "keyline.hosts", command: "apply_plan" } },
  });
  assert.match(deniedExt.json.error.message, /未被授权/);

  const writeBlocked = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 8, method: "tools/call",
    params: { name: "keyline_run_extension", arguments: { extensionId: "keyline.calculator", command: "apply_plan" } },
  });
  assert.equal(approvals.length, 1);
  assert.match(writeBlocked.json.error.message, /拒绝/);

  // 6. Test stdio bridge forwarding (runtime/mcp-stdio-bridge.mjs)
  const bridgeScript = fileURLToPath(new URL("../../runtime/mcp-stdio-bridge.mjs", import.meta.url));
  const child = spawn(process.execPath, [bridgeScript], {
    env: { ...process.env, KEYLINE_MCP_URL: issued.url, KEYLINE_MCP_TOKEN: issued.token },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rl = createInterface({ input: child.stdout });
  const responsePromise = new Promise((res, rej) => {
    rl.once("line", (line) => res(JSON.parse(line)));
    child.once("exit", (code) => rej(new Error(`stdio bridge exited early with code ${code}`)));
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "initialize", params: {} }) + "\n");
  child.stdin.end();
  const stdioReply = await responsePromise;
  assert.equal(stdioReply.id, 99);
  assert.equal(stdioReply.result.serverInfo.name, "keyline-local-mcp");
  rl.close();

  // 7. Revoking token immediately returns 401
  bridge.revokeToken(issued.token);
  assert.equal((await mcpPost(issued.url, issued.token, { jsonrpc: "2.0", id: 10, method: "ping" })).status, 401);
});
