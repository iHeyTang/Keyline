import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { clampMcpToolOutput, LocalMcpBridge, MAX_MCP_TEXT_CHARS } from "./mcp-bridge.ts";
import { resolveBridgeScript } from "./mcp/types.ts";
import { DEFAULT_CHANNEL_ID } from "./protocol.ts";
import { AgentStore } from "./store.ts";
import { collectOutputArtifacts } from "./workspace-isolation.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

async function mcpPost(url, token, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  if (res.status === 200) return { status: res.status, json: await res.json() };
  await res.text();
  return { status: res.status, json: null };
}

test("enforces Bearer auth, role/policy tool filtering, path containment, memory and extension approval via LocalMcpBridge", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-m3-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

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
  onCleanup(() => bridge.close());

  const allowedToolDir = join(dir, "allowed-json-tool");
  mkdirSync(allowedToolDir, { recursive: true });
  writeFileSync(join(allowedToolDir, "manifest.json"), JSON.stringify({
    slug: "json-minify-test",
    title: "JSON 压缩测试",
    description: "测试授权小工具",
    version: "1.0.0",
    entry: "tool.mjs",
    ui: "schema",
    permissions: [],
  }), "utf8");
  writeFileSync(join(allowedToolDir, "tool.mjs"), `
export default async function run(input) {
  return { output: { formatted: JSON.stringify(JSON.parse(String(input.text || "{}"))) } };
}
`, "utf8");
  const allowedTool = store.workspace.upsertTool({
    slug: "json-minify-test",
    title: "JSON 压缩测试",
    sourceKind: "community_package",
    packageDir: allowedToolDir,
  });

  const workerAgent = store.workspace.upsertAgent({
    id: "agent:limited-worker",
    slug: "limited-worker",
    name: "受限执行员",
    extensionIds: [allowedTool.id],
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

  // 2. Worker role does NOT receive team_submit_review; core tools & on-demand gateway are exposed
  const listRes = await mcpPost(issued.url, issued.token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  const toolNames = listRes.json.result.tools.map((tool) => tool.name);
  assert.ok(toolNames.includes("team_list_agents"));
  assert.ok(toolNames.includes("keyline_toolset_help"));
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
  assert.deepEqual(listedTools.map((t) => t.id), [allowedTool.id]);

  // 5. keyline_run_tool executes authorized sandbox tool; unauthorized tool is blocked!
  const jsonRes = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 6, method: "tools/call",
    params: {
      name: "keyline_run_tool",
      arguments: { toolId: allowedTool.id, input: { text: "{\"b\":2,\"a\":1}", operation: "minify" } },
    },
  });
  assert.equal(JSON.parse(jsonRes.json.result.content[0].text).output.formatted, "{\"b\":2,\"a\":1}");

  const deniedTool = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 7, method: "tools/call",
    params: {
      name: "keyline_run_tool",
      arguments: { toolId: "keyline.nonexistent-tool", input: {} },
    },
  });
  assert.match(deniedTool.json.error.message, /(?:找不到|未找到).*工具/);

  // 6. Test stdio bridge forwarding (runtime/mcp-stdio-bridge.mjs)
  const bridgeScript = fileURLToPath(new URL("../../runtime/mcp-stdio-bridge.mjs", import.meta.url));
  const child = spawn(process.execPath, [bridgeScript], {
    env: { ...process.env, KEYLINE_MCP_URL: issued.url, KEYLINE_MCP_TOKEN: issued.token },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const childClosed = new Promise(resolve => child.once("close", resolve));
  const rl = createInterface({ input: child.stdout });
  onCleanup(async () => {
    rl.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await childClosed;
  });
  const responsePromise = new Promise((res, rej) => {
    rl.once("line", (line) => res(JSON.parse(line)));
    child.once("error", rej);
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

test("artifact_publish, artifact_materialize, and collectOutputArtifacts stream files beyond 64 MiB without cap and dedupe outputs", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-m3-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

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
  onCleanup(() => bridge.close());
  const issued = await bridge.issueToken({
    runId: run.id,
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    role: "worker",
    agent,
    taskDir,
    cwd: taskDir,
  });

  // 72 MiB sparse file (exceeds legacy 16 MiB and 64 MiB caps) — proves disk-backed streaming with zero cap
  const largeSize = 72 * 1024 * 1024;
  const promoPath = join(outputsDir, "promo-4k.mp4");
  writeFileSync(promoPath, "ftypisom");
  truncateSync(promoPath, largeSize);

  // Empty file in outputs/ should still be skipped and reported
  const emptyPath = join(outputsDir, "empty.mp4");
  writeFileSync(emptyPath, "");

  // Second 68 MiB file left only in outputs/ (auto-collected at run end without artifact_publish)
  const autoSize = 68 * 1024 * 1024;
  const autoPath = join(outputsDir, "promo-9x16-4k.mp4");
  writeFileSync(autoPath, "ftypmp42");
  truncateSync(autoPath, autoSize);

  // Publish 72 MiB file via MCP first
  const pubRes = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "artifact_publish", arguments: { path: promoPath, mimeType: "video/mp4" } },
  });
  const pubPayload = JSON.parse(pubRes.json.result.content[0].text);
  assert.equal(pubPayload.artifact.name, "promo-4k.mp4");
  assert.equal(pubPayload.artifact.size, largeSize);

  // resolveArtifactBlobPath resolves directly to the stored blob inside dataDir
  const resolved = store.resolveArtifactBlobPath(pubPayload.artifact.id);
  assert.equal(resolved.artifact.size, largeSize);
  assert.ok(resolved.path.startsWith(resolved.rootPath));

  // artifact_materialize streams the 72 MiB blob directly to workspace without in-memory Buffer read
  const matRes = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "artifact_materialize", arguments: { artifactId: pubPayload.artifact.id, destPath: "verify/promo-4k.mp4" } },
  });
  const matPayload = JSON.parse(matRes.json.result.content[0].text);
  assert.equal(matPayload.size, largeSize);
  assert.equal(matPayload.relativePath, "verify/promo-4k.mp4");
  assert.match(matPayload.sha256, /^[a-f0-9]{64}$/);

  // Publishing empty file is rejected cleanly
  const emptyRes = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "artifact_publish", arguments: { path: emptyPath } },
  });
  assert.match(emptyRes.json.error.message, /为空/);

  const skips = [];
  const collected = collectOutputArtifacts(
    outputsDir,
    (file) => {
      if (store.findMatchingRunOutputArtifactByFile(run.id, file.name, file.filePath, file.size)) return null;
      return store.putArtifactFromFile(run.id, file.name, file.mimeType, file.filePath);
    },
    16,
    { onSkip: (skip) => skips.push(skip) },
  );

  // Already-published 72 MiB file is deduped; un-published 68 MiB file is auto-collected; empty file is skipped
  assert.equal(collected.length, 1);
  assert.equal(collected[0].name, "promo-9x16-4k.mp4");
  assert.equal(collected[0].size, autoSize);
  assert.equal(store.runArtifacts(run.id).length, 2);
  assert.deepEqual(
    skips.map((s) => `${s.name}:${s.reason}`).sort(),
    ["empty.mp4:empty", "promo-4k.mp4:duplicate"],
  );
});

test("stagedPath user attachments ingest > 64 MiB files via O(1) move without base64 and block path traversal", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-m3-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const stagedDir = join(dir, "staged-uploads");
  mkdirSync(stagedDir, { recursive: true });
  const bigSize = 72 * 1024 * 1024;
  const stagedVideo = join(stagedDir, "upload-demo-video");
  writeFileSync(stagedVideo, "ftypisom");
  truncateSync(stagedVideo, bigSize);

  // Outside staged-uploads must be rejected
  const outsideFile = join(dir, "secret.txt");
  writeFileSync(outsideFile, "TOP_SECRET");
  assert.throws(
    () => store.saveInputAttachments([{ name: "secret.txt", mimeType: "text/plain", stagedPath: outsideFile }], null, null),
    /越界/,
  );

  // Valid staged file > 64 MiB is ingested via rename without base64 or 16 MB cap
  const run = store.begin({
    requestId: "staged-upload-run-1",
    text: "帮我剪辑这个原片",
    channelId: DEFAULT_CHANNEL_ID,
    attachments: [{ name: "raw-shoot.mp4", mimeType: "video/mp4", stagedPath: stagedVideo }],
    connection: { provider: "compatible", model: "x", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, "帮我剪辑这个原片");

  assert.equal(run.artifacts.length, 1);
  assert.equal(run.artifacts[0].name, "raw-shoot.mp4");
  assert.equal(run.artifacts[0].mimeType, "video/mp4");
  assert.equal(run.artifacts[0].size, bigSize);

  const resolved = store.resolveArtifactBlobPath(run.artifacts[0].id);
  assert.equal(resolved.artifact.size, bigSize);
  assert.ok(resolved.path.startsWith(resolved.rootPath));
});

test("resolveBridgeScript resolves beside bundled agent-runner.mjs and LocalMcpBridge returns -32601 for unknown methods", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-m3-");
  const bundledDir = join(dir, "Contents", "Resources", "raycast-runtime");
  mkdirSync(bundledDir, { recursive: true });
  const runnerPath = join(bundledDir, "agent-runner.mjs");
  const bridgePath = join(bundledDir, "mcp-stdio-bridge.mjs");
  writeFileSync(runnerPath, "// bundled runner\n");
  writeFileSync(bridgePath, "// bundled bridge\n");

  const resolved = resolveBridgeScript(pathToFileURL(runnerPath));
  assert.equal(resolved, bridgePath);

  const store = new AgentStore(join(dir, "db"));
  onCleanup(() => store.close());
  const agent = store.workspace.upsertAgent({
    id: "agent:mcp-discover-test",
    slug: "mcp-discover-test",
    name: "Discover Test",
    mcpPolicy: { team: false },
  });
  const run = store.begin({
    requestId: "mcp-discover-1",
    text: "ping",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    connection: { provider: "compatible", model: "x", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, "ping");
  const bridge = new LocalMcpBridge(store, {
    hostCall: async () => ({}),
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: (args) => ({ ok: true, ...args }),
    requestApproval: async () => "approved",
    listRunningAgentCounts: () => ({}),
  });
  onCleanup(() => bridge.close());

  const issued = await bridge.issueToken({
    runId: run.id,
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    role: "leader",
    agent,
    taskDir: dir,
  });
  const res = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0",
    id: 42,
    method: "server/discover",
    params: {},
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.error.code, -32601);
});

test("LocalMcpBridge clamps oversized text responses to head+tail, spills full output to disk, and spares media/image/A2UI frames", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-m3-spill-");
  const store = new AgentStore(join(dir, "db"));
  onCleanup(() => store.close());

  const taskDir = join(dir, "task-spill");
  mkdirSync(taskDir, { recursive: true });

  const agent = store.workspace.upsertAgent({
    id: "agent:spill-worker",
    slug: "spill-worker",
    name: "Spill Worker",
    mcpPolicy: { extensions: true },
    extensionIds: ["*"],
  });
  const run = store.begin({
    requestId: "mcp-spill-1",
    text: "spill test",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    connection: { provider: "compatible", model: "x", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, "spill test");

  const hugePluginPayload = {
    head: "MCP_HEAD_MARKER_ALPHA",
    records: Array.from({ length: 600 }, (_, i) => ({ index: i, body: "payload-data-".repeat(8) })),
    tail: "MCP_TAIL_MARKER_OMEGA",
  };
  const bridge = new LocalMcpBridge(store, {
    listPluginAgentTools: () => [{
      pluginSlug: "demo-plugin",
      pluginName: "Demo Plugin",
      capability: true,
      tool: {
        name: "demo_huge_report",
        description: "Returns a large JSON report",
        riskLevel: "read",
        inputSchema: { type: "object", properties: {} },
      },
    }],
    callPluginAgentTool: async () => hugePluginPayload,
    requestApproval: async () => "approved",
  });
  onCleanup(() => bridge.close());

  const issued = await bridge.issueToken({
    runId: run.id,
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    role: "worker",
    agent,
    taskDir,
    cwd: taskDir,
    externalTrustScope: "owner",
  });

  // 1. Live HTTP MCP call returning > MAX_MCP_TEXT_CHARS is clamped with head+tail and spilled to taskDir/mcp-outputs/
  const res = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0",
    id: 101,
    method: "tools/call",
    params: { name: "demo_huge_report", arguments: {} },
  });
  assert.equal(res.status, 200);
  const text = res.json.result.content[0].text;
  const fullSerialized = JSON.stringify(hugePluginPayload);
  assert.ok(fullSerialized.length > MAX_MCP_TEXT_CHARS);
  assert.ok(text.length <= MAX_MCP_TEXT_CHARS, `Clamped text length ${text.length} must be <= ${MAX_MCP_TEXT_CHARS}`);
  assert.match(text, /MCP_HEAD_MARKER_ALPHA/);
  assert.match(text, /MCP_TAIL_MARKER_OMEGA/);
  const match = /\[Output truncated: (\d+) chars total\. Full output saved to ([^;]+); read slices if needed\.\]/.exec(text);
  assert.ok(match, `Missing truncation spill notice in: ${text.slice(-300)}`);
  assert.equal(Number(match[1]), fullSerialized.length);
  const spillPath = match[2];
  assert.ok(spillPath.startsWith(join(taskDir, "mcp-outputs")));
  assert.ok(existsSync(spillPath));
  assert.equal(readFileSync(spillPath, "utf8"), fullSerialized);

  // 2. Fallback to os.tmpdir()/keyline-mcp-outputs when taskDir is absent, with grant token redaction
  const secretToken = "tok-secret-never-spill";
  const tmpClamped = clampMcpToolOutput(
    "external_plugin_dump",
    { head: "TMP_HEAD", leaked: secretToken, blob: "Z".repeat(25_000), tail: "TMP_TAIL" },
    { redactToken: secretToken },
  );
  const tmpText = tmpClamped.content[0].text;
  assert.ok(tmpText.length <= MAX_MCP_TEXT_CHARS);
  assert.doesNotMatch(tmpText, new RegExp(secretToken));
  const tmpMatch = /Full output saved to ([^;]+);/.exec(tmpText);
  assert.ok(tmpMatch?.[1]);
  assert.ok(existsSync(tmpMatch[1]));
  const tmpSpilled = readFileSync(tmpMatch[1], "utf8");
  assert.doesNotMatch(tmpSpilled, new RegExp(secretToken));
  assert.match(tmpSpilled, /TMP_HEAD/);
  assert.match(tmpSpilled, /TMP_TAIL/);

  // 3. Explicit binary/image, A2UI frames, and media tools are NEVER truncated/corrupted
  const bigImage = { mimeType: "image/png", base64: "B".repeat(30_000) };
  assert.equal(clampMcpToolOutput("browser_screenshot", bigImage, { taskDir }).content[0].text, JSON.stringify(bigImage));
  assert.equal(clampMcpToolOutput("custom_image_tool", bigImage, { taskDir }).content[0].text, JSON.stringify(bigImage));
  const bigA2ui = { surfaceId: "surf-1", a2ui: { components: [{ id: "root", text: "C".repeat(25_000) }] } };
  assert.equal(clampMcpToolOutput("keyline_run_tool", bigA2ui, { taskDir }).content[0].text, JSON.stringify(bigA2ui));
  const bigMedia = { status: "completed", prompt: "D".repeat(25_000) };
  assert.equal(clampMcpToolOutput("keyline_generate_image", bigMedia, { taskDir }).content[0].text, JSON.stringify(bigMedia));

  // 4. Structured receipt tools preserve valid JSON envelopes + redact Bearer/sk-/ghp_ secrets + prefer dataDir over tmpdir
  const receiptDataDir = join(dir, "private-data");
  mkdirSync(receiptDataDir, { recursive: true });
  const docReceipt = clampMcpToolOutput(
    "create_document",
    {
      ok: true,
      savedAndChecked: true,
      artifact: { id: "art-1", name: "report.docx" },
      content: `Bearer supersecrettoken12345 sk-abcdefghijklmno123 ghp_1234567890abcdef123456 ${"X".repeat(24_000)}`,
    },
    { dataDir: receiptDataDir },
  );
  const parsedReceipt = JSON.parse(docReceipt.content[0].text);
  assert.equal(parsedReceipt.ok, true);
  assert.equal(parsedReceipt.savedAndChecked, true);
  assert.deepEqual(parsedReceipt.artifact, { id: "art-1", name: "report.docx" });
  assert.equal(parsedReceipt._truncated, true);
  assert.ok(parsedReceipt._spillPath.startsWith(join(receiptDataDir, "mcp-outputs")));
  const spilledDoc = readFileSync(parsedReceipt._spillPath, "utf8");
  assert.doesNotMatch(spilledDoc, /supersecrettoken12345|sk-abcdefghijklmno123|ghp_1234567890abcdef123456/);
});

test("lazyExternalMcpProxy exposes and executes external_mcp_list/call without piHostMode while blocking shell and enforcing readonly/automation gates", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-lazy-proxy-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const taskDir = join(dir, "task-dir");
  const cwd = join(dir, "cwd");
  mkdirSync(taskDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const mockTools = [
    { name: "read_status", description: "Read status", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
    { name: "mutate_item", description: "Mutate item", inputSchema: { type: "object", required: ["id"] }, annotations: { readOnlyHint: false } },
  ];
  const script = join(dir, "mock-ext-mcp.cjs");
  writeFileSync(script, [
    `const tools = ${JSON.stringify(mockTools)};`,
    "const rl = require('node:readline').createInterface({ input: process.stdin });",
    "rl.on('line', (line) => {",
    "  const { method, id, params } = JSON.parse(line); if (!id) return;",
    "  const result = method === 'initialize' ? { protocolVersion: '2025-03-26' }",
    "    : method === 'tools/list' ? { tools }",
    "    : { content: [{ type: 'text', text: JSON.stringify({ called: params.name, args: params.arguments }) }] };",
    "  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));",
    "});",
  ].join("\n"), "utf8");

  const serverConfig = {
    id: "ext-demo",
    name: "External Demo MCP",
    transport: "stdio",
    command: process.execPath,
    args: [script],
    enabled: true,
  };
  store.workspace.upsertMcpServer(serverConfig);

  const agent = store.workspace.upsertAgent({
    id: "agent:lazy-cli",
    slug: "lazy-cli",
    name: "外部 CLI 伙伴",
    mcpPolicy: { serverIds: [serverConfig.id] },
  });

  const approvals = [];
  const bridge = new LocalMcpBridge(store, {
    hostCall: async () => ({}),
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: () => ({}),
    listRunningAgentCounts: () => ({}),
    resolvePiMcpServer: async (_ag, id) => (id === serverConfig.id ? serverConfig : undefined),
    requestApproval: async (input) => {
      approvals.push(input);
      return "approved";
    },
  });
  onCleanup(() => bridge.close());

  const run1 = store.begin({
    requestId: "lazy-proxy-run-1",
    text: "你好",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    connection: { provider: "compatible", model: "x", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, "你好");

  // 1. Standalone greeting (onDemandToolsets includes chat_tools) + lazyExternalMcpProxy + piHostMode: undefined
  const issued = await bridge.issueToken({
    runId: run1.id,
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    role: "worker",
    agent,
    taskDir,
    cwd,
    lazyExternalMcpProxy: true,
    hotContext: { standaloneGreeting: true },
  });

  const listed = await mcpPost(issued.url, issued.token, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  const names = listed.json.result.tools.map((tool) => tool.name);
  assert.ok(names.includes("external_mcp_list"), "tools/list must expose external_mcp_list even on greeting catalog");
  assert.ok(names.includes("external_mcp_call"), "tools/list must expose external_mcp_call even on greeting catalog");
  assert.ok(!names.includes("shell"), "shell must NOT be exposed without piHostMode");

  // shell & edit_file remain strictly blocked
  const shellRes = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "shell", arguments: { command: "pwd" } },
  });
  assert.ok(shellRes.json.result.isError, "shell call must be rejected when piHostMode is undefined");

  // external_mcp_list -> server catalog -> tool catalog -> read-only external_mcp_call -> mutating external_mcp_call (approved)
  const listServers = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "external_mcp_list", arguments: {} },
  });
  assert.ok(!listServers.json.error, listServers.json.error?.message);
  assert.deepEqual(JSON.parse(listServers.json.result.content[0].text).servers, [{ id: "ext-demo", name: "External Demo MCP" }]);

  const listTools = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "external_mcp_list", arguments: { server: "ext-demo" } },
  });
  assert.equal(JSON.parse(listTools.json.result.content[0].text).tools.length, 2);

  const readCall = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 5, method: "tools/call",
    params: { name: "external_mcp_call", arguments: { server: "ext-demo", tool: "read_status", input: {} } },
  });
  assert.ok(!readCall.json.error, readCall.json.error?.message);
  assert.equal(JSON.parse(readCall.json.result.content[0].text).ok, true);
  assert.equal(approvals.length, 0, "interactive read-only external tool call should not require approval");

  const mutateCall = await mcpPost(issued.url, issued.token, {
    jsonrpc: "2.0", id: 6, method: "tools/call",
    params: { name: "external_mcp_call", arguments: { server: "ext-demo", tool: "mutate_item", input: { id: "42" } } },
  });
  assert.ok(!mutateCall.json.error, mutateCall.json.error?.message);
  assert.equal(JSON.parse(mutateCall.json.result.content[0].text).ok, true);
  assert.equal(approvals.length, 1, "mutating external tool call must request approval and succeed after approval");

  // 2. Readonly safety mode: read_status succeeds, mutate_item is clearly rejected
  const runRo = store.begin({
    requestId: "lazy-proxy-run-ro",
    text: "只读核查",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    connection: { provider: "compatible", model: "x", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, "只读核查");
  const roIssued = await bridge.issueToken({
    runId: runRo.id,
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    role: "reviewer",
    agent: { ...agent, executionSafetyMode: "readonly" },
    executionSafetyMode: "readonly",
    taskDir,
    cwd,
    lazyExternalMcpProxy: true,
  });
  const roList = await mcpPost(roIssued.url, roIssued.token, {
    jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "external_mcp_list", arguments: { server: "ext-demo" } },
  });
  assert.equal(JSON.parse(roList.json.result.content[0].text).tools.length, 2);
  const roRead = await mcpPost(roIssued.url, roIssued.token, {
    jsonrpc: "2.0", id: 8, method: "tools/call",
    params: { name: "external_mcp_call", arguments: { server: "ext-demo", tool: "read_status", input: {} } },
  });
  assert.ok(!roRead.json.error, roRead.json.error?.message);
  assert.equal(JSON.parse(roRead.json.result.content[0].text).ok, true);
  const roMutate = await mcpPost(roIssued.url, roIssued.token, {
    jsonrpc: "2.0", id: 9, method: "tools/call",
    params: { name: "external_mcp_call", arguments: { server: "ext-demo", tool: "mutate_item", input: { id: "99" } } },
  });
  assert.ok(roMutate.json.error, "mutating external tool call must be rejected in readonly safety mode");
  assert.match(roMutate.json.error.message, /只读安全模式/);

  // 3. Automated lazy proxy requires approval even for connecting/read-only calls
  approvals.length = 0;
  const runAuto = store.begin({
    requestId: "lazy-proxy-run-auto",
    text: "定时任务",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    connection: { provider: "compatible", model: "x", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, "定时任务");
  const autoIssued = await bridge.issueToken({
    runId: runAuto.id,
    channelId: DEFAULT_CHANNEL_ID,
    agentId: agent.id,
    role: "worker",
    agent,
    taskDir,
    cwd,
    lazyExternalMcpProxy: true,
    automated: true,
  });
  const autoList = await mcpPost(autoIssued.url, autoIssued.token, {
    jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "external_mcp_list", arguments: { server: "ext-demo" } },
  });
  assert.ok(!autoList.json.error, autoList.json.error?.message);
  assert.equal(approvals.length, 1, "automated lazy proxy must require approval when connecting to external MCP");
  assert.equal(approvals[0].detail.machineInitiated, true);
});

test("clampMcpToolOutput redacts secrets even <= 16KB and in unclamped outputs, restricts data/mimeType bypass to images, and caps oversized A2UI payloads", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-clamp-sec-");
  const taskDir = join(dir, "task");
  mkdirSync(taskDir, { recursive: true });
  onCleanup(() => {});

  // 1. Short output (<= 16KB) MUST still redact Bearer, sk-, ghp_, api_key, and explicit redactToken!
  const grantTok = "grant-token-must-never-leak-999";
  const smallPayload = {
    ok: true,
    note: `Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload, key=sk-proj-secret1234567890, gh=ghp_abcdef12345678901234, tok=${grantTok}`,
    api_key: "super-secret-api-key-value",
  };
  const smallOut = clampMcpToolOutput("custom_small_tool", smallPayload, { taskDir, redactToken: grantTok });
  const smallText = smallOut.content[0].text;
  assert.doesNotMatch(smallText, /eyJhbGciOiJIUzI1NiJ9|sk-proj-secret1234567890|ghp_abcdef12345678901234|super-secret-api-key-value|grant-token-must-never-leak-999/);
  assert.match(smallText, /\[redacted\]/);

  // 2. Unclamped tool outputs (e.g. keyline_generate_image & small A2UI) MUST also be redacted
  const unclampedOut = clampMcpToolOutput(
    "keyline_generate_image",
    { status: "completed", debug: `Bearer leakedtoken1234567890 ${grantTok}` },
    { taskDir, redactToken: grantTok },
  );
  assert.doesNotMatch(unclampedOut.content[0].text, /leakedtoken1234567890|grant-token-must-never-leak-999/);

  // 3. { data, mimeType } bypass is restricted strictly to image/*
  const bigPlainData = { mimeType: "text/plain", data: "T".repeat(25_000) };
  const clampedPlain = clampMcpToolOutput("generic_fetch", bigPlainData, { taskDir });
  assert.ok(clampedPlain.content[0].text.length <= MAX_MCP_TEXT_CHARS, "non-image { data, mimeType } must be clamped");
  assert.match(clampedPlain.content[0].text, /\[Output truncated:/);

  const bigImageData = { mimeType: "image/png", data: "I".repeat(25_000) };
  const unclampedImage = clampMcpToolOutput("generic_fetch", bigImageData, { taskDir });
  assert.equal(unclampedImage.content[0].text, JSON.stringify(bigImageData), "image/* { data, mimeType } still bypasses clamping");

  // 4. Oversized A2UI / surfaceId / embedSnippet payload (> 65,536 chars) MUST be clamped & spilled to disk
  const hugeA2ui = {
    surfaceId: "surf-huge",
    a2ui: { components: [{ id: "root", text: "A".repeat(75_000) }] },
  };
  const clampedA2ui = clampMcpToolOutput("keyline_run_tool", hugeA2ui, { taskDir });
  assert.ok(clampedA2ui.content[0].text.length <= MAX_MCP_TEXT_CHARS, "oversized A2UI payload (> 64KB) must be clamped");
  assert.match(clampedA2ui.content[0].text, /\[Output truncated:/);
});
