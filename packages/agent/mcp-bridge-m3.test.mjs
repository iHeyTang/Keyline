import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { DEFAULT_CHANNEL_ID, MAX_ARTIFACT_BYTES } from "./protocol.ts";
import { AgentStore } from "./store.ts";
import { collectOutputArtifacts } from "./workspace-isolation.ts";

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
    extensionIds: ["keyline.json-viewer"],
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
  assert.ok(toolNames.includes("keyline_list_tools"));
  assert.ok(toolNames.includes("keyline_run_tool"));
  assert.equal(toolNames.includes("keyline_run_extension"), false);
  assert.equal(toolNames.includes("team_submit_review"), false);

  // 3. artifact_publish inside taskDir works, deduplicates repeat calls, and rejects traversal outside!
  const pubOk = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "artifact_publish", arguments: { path: join(taskDir, "report.md") } },
  });
  const published = JSON.parse(pubOk.json.result.content[0].text);
  assert.equal(published.artifact.name, "report.md");
  assert.equal(published.autoRenderedAsCard, true);
  assert.match(published.displayHint, /无需再单独罗列/);

  const pubRepeat = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 31, method: "tools/call",
    params: { name: "artifact_publish", arguments: { path: join(taskDir, "report.md") } },
  });
  const publishedAgain = JSON.parse(pubRepeat.json.result.content[0].text);
  assert.equal(publishedAgain.artifact.id, published.artifact.id);
  assert.equal(publishedAgain.reusedExisting, true);
  assert.equal(store.runArtifacts(run.id).length, 1);

  const pubBad = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 4, method: "tools/call",
    params: { name: "artifact_publish", arguments: { path: join(dir, "outside.txt") } },
  });
  assert.match(pubBad.json.error.message, /只能发布/);

  // 4. keyline_list_tools respects agent extensionIds whitelist
  const toolListRes = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 5, method: "tools/call",
    params: { name: "keyline_list_tools", arguments: {} },
  });
  const listedTools = JSON.parse(toolListRes.json.result.content[0].text).tools;
  assert.deepEqual(listedTools.map((t) => t.id), ["keyline.json-viewer"]);

  // 5. keyline_run_tool executes 0-token builtin JSON tool; unauthorized builtin tool is blocked!
  const jsonRes = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 6, method: "tools/call",
    params: {
      name: "keyline_run_tool",
      arguments: { toolId: "keyline.json-viewer", input: { text: "{\"b\":2,\"a\":1}", operation: "minify" } },
    },
  });
  assert.equal(JSON.parse(jsonRes.json.result.content[0].text).output.formatted, "{\"b\":2,\"a\":1}");

  const deniedTool = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 7, method: "tools/call",
    params: {
      name: "keyline_run_tool",
      arguments: { toolId: "keyline.diff", input: { before: "a", after: "b" } },
    },
  });
  assert.match(deniedTool.json.error.message, /未被授权/);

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

test("artifact_publish and collectOutputArtifacts support files up to 64 MiB, dedupe outputs, and report skipped files", async (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  t.after(() => store.close());

  const taskDir = join(dir, "task-dir");
  const outputsDir = join(taskDir, "outputs");
  mkdirSync(outputsDir, { recursive: true });

  const agent = store.workspace.upsertAgent({
    id: "agent:video-worker",
    slug: "video-worker",
    name: "视频工位",
    roleTitle: "工程师",
    workspacePolicy: "isolated_dir",
    mcpPolicy: { artifacts: true },
  });
  const run = store.begin({
    requestId: "mcp-run-video-1",
    text: "导出宣传片",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    connection: { provider: "compatible", model: "x", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, "导出宣传片");

  const bridge = new LocalMcpBridge(store, {
    hostCall: async () => ({}),
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: (args) => ({ ok: true, ...args }),
    requestApproval: async () => "approved",
    listRunningAgentCounts: () => ({}),
  });
  t.after(() => bridge.close());
  const issued = await bridge.issueToken({
    runId: run.id,
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    role: "worker",
    agent,
    taskDir,
    cwd: taskDir,
  });

  // 18 MiB file (larger than legacy 16 MiB cap, within 64 MiB artifact limit)
  const promoPath = join(outputsDir, "promo-1080p.mp4");
  const promoBytes = Buffer.alloc(18 * 1024 * 1024, 0x2a);
  writeFileSync(promoPath, promoBytes);

  // Empty file and oversized (> 64 MiB) sparse file in outputs/
  const emptyPath = join(outputsDir, "empty.mp4");
  writeFileSync(emptyPath, "");
  const hugePath = join(outputsDir, "huge-raw.mov");
  writeFileSync(hugePath, "x");
  truncateSync(hugePath, MAX_ARTIFACT_BYTES + 1024);

  // Publish via MCP first, then run collectOutputArtifacts on the same outputsDir
  const pubRes = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "artifact_publish", arguments: { path: promoPath, mimeType: "video/mp4" } },
  });
  const pubPayload = JSON.parse(pubRes.json.result.content[0].text);
  assert.equal(pubPayload.artifact.name, "promo-1080p.mp4");
  assert.equal(pubPayload.artifact.size, promoBytes.length);

  // Oversized publish returns an actionable 64 MB error
  const hugeRes = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "artifact_publish", arguments: { path: hugePath } },
  });
  assert.match(hugeRes.json.error.message, /64 MB/);

  const skips = [];
  const collected = collectOutputArtifacts(
    outputsDir,
    (name, mimeType, bytes) => {
      if (store.findMatchingRunOutputArtifact(run.id, name, bytes)) return null;
      return store.putArtifact(run.id, name, mimeType, bytes);
    },
    16,
    { onSkip: (skip) => skips.push(skip) },
  );

  // Already-published outputs/ file must NOT be inserted a second time
  assert.equal(collected.length, 0);
  assert.equal(store.runArtifacts(run.id).length, 1);
  assert.deepEqual(
    skips.map((s) => `${s.name}:${s.reason}`).sort(),
    ["empty.mp4:empty", "huge-raw.mov:too_large", "promo-1080p.mp4:duplicate"],
  );
});
