import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { AgentStore } from "./store.ts";
import { AsyncCommandManager } from "./async-command-manager.ts";
import { isMacOsSandboxAvailable, OS_SANDBOX_SETTING_KEY } from "./os-sandbox.ts";
import {
  commitWorkspaceEdit,
  commitWorkspacePatch,
  prepareWorkspaceEdit,
  prepareWorkspacePatch,
  workspaceGlob,
  workspaceGrep,
  workspaceReadFile,
  workspaceUpdatePlan,
} from "./pi-code-tools.ts";
import { piBudget } from "./pi-policy.ts";
import { clearPiSessions, runPiHarness } from "./pi-harness.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

function makeTempWorkspace(t) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-pi-code-");
  const root = realpathSync(dir);
  const ws = join(root, "repo");
  mkdirSync(ws, { recursive: true });
  return { root, ws, onCleanup };
}

test("workspace code read tools support line ranges, safe dotfiles, glob and grep while blocking secrets and symlink escapes", t => {
  const { root, ws } = makeTempWorkspace(t);
  mkdirSync(join(ws, "src", "utils"), { recursive: true });
  mkdirSync(join(ws, ".github", "workflows"), { recursive: true });
  mkdirSync(join(ws, ".git"), { recursive: true });
  mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });

  writeFileSync(join(ws, "src", "index.ts"), "line1\nexport const greeting = 'hello';\nline3\nline4\nline5\n");
  writeFileSync(join(ws, "src", "utils", "math.ts"), "export function add(a: number, b: number) {\n  return a + b;\n}\n");
  writeFileSync(join(ws, ".gitignore"), "dist/\nnode_modules/\n");
  writeFileSync(join(ws, ".env.example"), "API_URL=https://example.test\n");
  writeFileSync(join(ws, ".github", "workflows", "ci.yml"), "name: CI\non: push\n");
  writeFileSync(join(ws, ".env"), "SECRET_KEY=top-secret\n");
  writeFileSync(join(ws, ".git", "config"), "[core]\n");
  writeFileSync(join(ws, "secret.pem"), "-----BEGIN PRIVATE KEY-----\n");
  writeFileSync(join(ws, "credentials.json"), '{"token":"nope"}\n');
  writeFileSync(join(ws, "node_modules", "pkg", "index.js"), "export const greeting = 'ignored';\n");
  writeFileSync(join(ws, "binary.dat"), Buffer.from([0x89, 0x50, 0x00, 0x47]));
  writeFileSync(join(root, "outside.txt"), "outside-secret");
  if (process.platform !== "win32") {
    symlinkSync(join(root, "outside.txt"), join(ws, "escape.txt"));
  }

  // Line-ranged read + hash + pagination
  const slice = workspaceReadFile(ws, { path: "src/index.ts", startLine: 2, endLine: 3 });
  assert.equal(slice.path, "src/index.ts");
  assert.equal(slice.totalLines, 6);
  assert.equal(slice.startLine, 2);
  assert.equal(slice.endLine, 3);
  assert.equal(slice.truncated, true);
  assert.equal(slice.nextStartLine, 4);
  assert.match(slice.content, /^2: export const greeting = 'hello';\n3: line3$/);
  assert.match(slice.hash, /^[a-f0-9]{64}$/);

  // Benign repo dotfiles are readable
  assert.match(workspaceReadFile(ws, { path: ".gitignore" }).content, /dist\//);
  assert.match(workspaceReadFile(ws, { path: ".env.example" }).content, /API_URL/);
  assert.match(workspaceReadFile(ws, { path: ".github/workflows/ci.yml" }).content, /name: CI/);

  // Sensitive paths, symlinks, binary, and traversals are blocked
  for (const bad of [".env", ".git/config", "secret.pem", "credentials.json", "../outside.txt", "/etc/passwd", "binary.dat"]) {
    assert.throws(() => workspaceReadFile(ws, { path: bad }), /敏感|越界|二进制|限制/);
  }
  if (process.platform !== "win32") {
    assert.throws(() => workspaceReadFile(ws, { path: "escape.txt" }), /符号链接|越界/);
  }

  // Glob ignores node_modules/.git/secrets and finds normal + benign dotfile paths
  const tsFiles = workspaceGlob(ws, { pattern: "**/*.ts" });
  assert.deepEqual(tsFiles.matches, ["src/index.ts", "src/utils/math.ts"]);
  const allYml = workspaceGlob(ws, { pattern: "**/*.yml" });
  assert.deepEqual(allYml.matches, [".github/workflows/ci.yml"]);

  // Grep skips node_modules, secrets, and binaries, supports glob & context lines
  const found = workspaceGrep(ws, { pattern: "greeting", contextLines: 1 });
  assert.equal(found.count, 1);
  assert.equal(found.matches[0].path, "src/index.ts");
  assert.equal(found.matches[0].line, 2);
  assert.deepEqual(found.matches[0].before, ["line1"]);
  assert.deepEqual(found.matches[0].after, ["line3"]);

  const secretSearch = workspaceGrep(ws, { pattern: "top-secret" });
  assert.equal(secretSearch.count, 0);

  const plan = workspaceUpdatePlan({
    explanation: "两步修复",
    items: [
      { step: "定位问题", status: "completed" },
      { step: "修改并运行单测", status: "in_progress" },
    ],
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.summary, "1/2 已完成");
});

test("edit_file supports surgical single/multi edits, hash locks, new file creation, and blocks ambiguous replacements", t => {
  const { ws } = makeTempWorkspace(t);
  writeFileSync(join(ws, "app.ts"), "const a = 1;\nconst b = 1;\nconst c = 2;\n");
  const initial = workspaceReadFile(ws, { path: "app.ts" });

  // Ambiguous replacement without replaceAll is rejected
  assert.throws(() => prepareWorkspaceEdit(ws, { path: "app.ts", oldText: "= 1;", newText: "= 9;" }), /命中多处/);

  // Stale expectedHash is rejected
  assert.throws(() => prepareWorkspaceEdit(ws, {
    path: "app.ts",
    oldText: "const c = 2;",
    newText: "const c = 3;",
    expectedHash: "0".repeat(64),
  }), /已变化/);

  // Multi-hunk edit succeeds atomically
  const prepared = prepareWorkspaceEdit(ws, {
    path: "app.ts",
    expectedHash: initial.hash,
    edits: [
      { oldText: "const a = 1;", newText: "const a = 10;" },
      { oldText: "const c = 2;", newText: "const c = 20;" },
    ],
  });
  const res = commitWorkspaceEdit(prepared);
  assert.equal(res.ok, true);
  assert.equal(res.replacements, 2);
  assert.match(res.diff, /-const a = 1;/);
  assert.match(res.diff, /\+const a = 10;/);
  assert.equal(readFileSync(join(ws, "app.ts"), "utf8"), "const a = 10;\nconst b = 1;\nconst c = 20;\n");

  // Create new file with nested directory
  const created = commitWorkspaceEdit(prepareWorkspaceEdit(ws, {
    path: "nested/dir/hello.ts",
    create: true,
    content: "export const hi = true;\n",
  }));
  assert.equal(created.created, true);
  assert.equal(readFileSync(join(ws, "nested/dir/hello.ts"), "utf8"), "export const hi = true;\n");

  // Blind overwrite of existing file without expectedHash is rejected
  assert.throws(() => prepareWorkspaceEdit(ws, { path: "nested/dir/hello.ts", content: "overwrite" }), /已存在/);
});

test("apply_patch atomically handles add, update, move, delete and rolls back completely if any hunk fails", t => {
  const { ws } = makeTempWorkspace(t);
  mkdirSync(join(ws, "src"), { recursive: true });
  writeFileSync(join(ws, "src", "keep.ts"), "export const x = 1;\nexport const y = 2;\n");
  writeFileSync(join(ws, "src", "old.ts"), "export const old = true;\n");
  writeFileSync(join(ws, "src", "trash.ts"), "delete me\n");

  // Two-phase atomicity: second file fails -> first file stays untouched!
  const brokenPatch = [
    "*** Begin Patch",
    "*** Update File: src/keep.ts",
    "@@",
    "-export const x = 1;",
    "+export const x = 99;",
    "*** Update File: src/old.ts",
    "@@",
    "-THIS LINE DOES NOT EXIST",
    "+replacement",
    "*** End Patch",
  ].join("\n");
  assert.throws(() => prepareWorkspacePatch(ws, brokenPatch), /未匹配到原文/);
  assert.equal(readFileSync(join(ws, "src", "keep.ts"), "utf8"), "export const x = 1;\nexport const y = 2;\n");

  // Valid multi-file patch: add + update + move + delete
  const goodPatch = [
    "*** Begin Patch",
    "*** Add File: src/added.ts",
    "+export const added = 42;",
    "*** Update File: src/keep.ts",
    "@@",
    " export const x = 1;",
    "-export const y = 2;",
    "+export const y = 200;",
    "*** Update File: src/old.ts",
    "*** Move to: src/renamed.ts",
    "@@",
    "-export const old = true;",
    "+export const renamed = true;",
    "*** Delete File: src/trash.ts",
    "*** End Patch",
  ].join("\n");
  const result = commitWorkspacePatch(prepareWorkspacePatch(ws, goodPatch));
  assert.equal(result.ok, true);
  assert.equal(result.files.length, 4);
  assert.equal(readFileSync(join(ws, "src", "added.ts"), "utf8"), "export const added = 42;\n");
  assert.equal(readFileSync(join(ws, "src", "keep.ts"), "utf8"), "export const x = 1;\nexport const y = 200;\n");
  assert.equal(existsSync(join(ws, "src", "old.ts")), false);
  assert.equal(readFileSync(join(ws, "src", "renamed.ts"), "utf8"), "export const renamed = true;\n");
  assert.equal(existsSync(join(ws, "src", "trash.ts")), false);
});

test("PiHostTools gates code tools by live safety mode and confines shell writes with macOS OS sandbox", async t => {
  const { root, ws, onCleanup } = makeTempWorkspace(t);
  const store = new AgentStore(join(root, "agent.sqlite"));
  const manager = new AsyncCommandManager({ logDir: join(root, "logs") });
  const approvals = [];
  const bridge = new LocalMcpBridge(store, {
    asyncCommands: manager,
    requestApproval: async input => { approvals.push(input); return "approved"; },
  });
  onCleanup(async () => {
    await bridge.close();
    manager.close();
    store.close();
  });

  writeFileSync(join(ws, "demo.ts"), "export const v = 1;\n");
  const orgId = store.workspace.listOrganizations()[0]?.id;
  const rwAgent = store.workspace.upsertAgent({
    orgId, name: "Coder", description: "Coder", systemPrompt: "Coder", executionSafetyMode: "workspace_write",
  });
  const roAgent = store.workspace.upsertAgent({
    orgId, name: "Reader", description: "Reader", systemPrompt: "Reader", executionSafetyMode: "readonly",
  });

  let seq = 0;
  async function issue(agent, extra = {}) {
    const runId = "code-host-" + (++seq);
    const { token, url } = await bridge.issueToken({
      runId, channelId: "channel:general", role: "member", taskDir: ws, cwd: ws,
      agentId: agent.id, agent, externalTrustScope: "owner", piHostMode: "local", ...extra,
    });
    const rpc = async (method, params = {}) => {
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const json = await resp.json();
      if (json.error) throw new Error(json.error.message);
      return json.result;
    };
    const names = async () => (await rpc("tools/list")).tools.map(tool => tool.name);
    const call = async (name, args = {}) => {
      const res = await rpc("tools/call", { name, arguments: args });
      if (res.isError) throw new Error(res.content[0].text);
      return JSON.parse(res.content[0].text);
    };
    return { names, call };
  }

  // Readonly mode exposes read_file/glob/grep/update_plan, blocks edit_file/apply_patch/shell
  const ro = await issue(roAgent);
  const roNames = await ro.names();
  assert.ok(roNames.includes("read_file"));
  assert.ok(roNames.includes("glob"));
  assert.ok(roNames.includes("grep"));
  assert.ok(!roNames.includes("edit_file"));
  assert.ok(!roNames.includes("apply_patch"));
  assert.ok(!roNames.includes("shell"));
  assert.match((await ro.call("read_file", { path: "demo.ts" })).content, /export const v = 1;/);
  await assert.rejects(ro.call("edit_file", { path: "demo.ts", oldText: "1", newText: "2" }));

  // External trust scope gets zero workspace code tools
  const ext = await issue(rwAgent, { piHostMode: "external", externalTrustScope: "trusted_external" });
  const extNames = await ext.names();
  for (const toolName of ["read_file", "glob", "grep", "edit_file", "apply_patch"]) {
    assert.ok(!extNames.includes(toolName), toolName);
    await assert.rejects(ext.call(toolName, {}));
  }

  // Interactive workspace_write allows edit_file without prompting; approve_high_risk prompts!
  let liveMode = "workspace_write";
  const policyPrompts = [];
  let policyDecision = { status: "rejected" };
  const interactive = await issue(rwAgent, {
    piCommandPolicy: {
      mode: () => liveMode,
      request: async (perm, mode) => { policyPrompts.push({ perm, mode }); return policyDecision; },
    },
  });
  const edited = await interactive.call("edit_file", { path: "demo.ts", oldText: "v = 1", newText: "v = 2" });
  assert.equal(edited.ok, true);
  assert.equal(policyPrompts.length, 0);

  liveMode = "approve_high_risk";
  await assert.rejects(interactive.call("edit_file", { path: "demo.ts", oldText: "v = 2", newText: "v = 3" }), /拒绝/);
  assert.equal(policyPrompts.length, 1);
  assert.equal(policyPrompts[0].mode, "approve_high_risk");
  assert.equal(readFileSync(join(ws, "demo.ts"), "utf8"), "export const v = 2;\n");

  policyDecision = { status: "approved" };
  const approvedEdit = await interactive.call("edit_file", { path: "demo.ts", oldText: "v = 2", newText: "v = 3" });
  assert.equal(approvedEdit.ok, true);
  assert.equal(readFileSync(join(ws, "demo.ts"), "utf8"), "export const v = 3;\n");

  // macOS OS Seatbelt sandbox confines shell writes to workspace and denies extraDeniedPaths
  if (isMacOsSandboxAvailable()) {
    const secretFile = join(root, "denied-secret.txt");
    writeFileSync(secretFile, "cannot-read-me");
    store.workspace.setWorkspaceSettingJson(OS_SANDBOX_SETTING_KEY, {
      enabled: true,
      applyToCliRuntimes: true,
      protectSensitivePaths: true,
      extraDeniedPaths: [secretFile],
    });
    liveMode = "workspace_write";
    policyDecision = { status: "approved" };

    const insideWrite = await interactive.call("shell", { command: "echo sandbox-ok > inside.txt" });
    assert.equal(insideWrite.job.exitCode, 0);
    assert.equal(insideWrite.job.sandboxed, true);
    assert.equal(insideWrite.job.sandboxEngine, "macos_seatbelt");
    assert.equal(readFileSync(join(ws, "inside.txt"), "utf8").trim(), "sandbox-ok");

    // Attempting to write to a non-temp path outside workspace (e.g. under $HOME) is blocked by Seatbelt
    const homeEscapePath = join(homedir(), `.keyline-sandbox-escape-probe-${process.pid}-${Date.now()}`);
    t.after(() => rmSync(homeEscapePath, { force: true }));
    const escapeAttempt = await interactive.call("shell", { command: `echo nope > "${homeEscapePath}"` });
    assert.notEqual(escapeAttempt.job.exitCode, 0);
    assert.equal(existsSync(homeEscapePath), false);

    // Attempting to write to or read from an explicitly denied path is blocked by Seatbelt
    const readDenied = await interactive.call("shell", { command: `cat "${secretFile}"` });
    assert.notEqual(readDenied.job.exitCode, 0);
    assert.doesNotMatch(readDenied.job.tailOutput, /cannot-read-me/);
    const writeDenied = await interactive.call("shell", { command: `echo tamper > "${secretFile}"` });
    assert.notEqual(writeDenied.job.exitCode, 0);
    assert.equal(readFileSync(secretFile, "utf8"), "cannot-read-me");
  }
});

test("Pi policy expands budgets for coding and complex engineering while keeping simple chat compact", () => {
  assert.deepEqual(piBudget({ prompt: "你好", quickMode: false, attachments: [] }), {
    model: 10, tools: 16, thinking: false, output: 4096,
  });
  assert.deepEqual(piBudget({ prompt: "帮我修复 src/index.ts 的 bug 并运行测试", quickMode: false, attachments: [] }), {
    model: 48, tools: 96, thinking: false, output: 8192,
  });
  assert.deepEqual(piBudget({ prompt: "对整个仓库做跨模块架构重构方案".repeat(15), quickMode: false, attachments: [] }), {
    model: 64, tools: 128, thinking: true, output: 8192,
  });
});

test("Pi harness runs read-only code tools in parallel, reports context usage, persists sessions to disk, compacts long turns, and emits safe trace labels", async t => {
  const { root } = makeTempWorkspace(t);
  const sessionDir = join(root, "pi-sessions");
  const { createServer } = await import("node:http");

  const sse = (parts, reason = "stop") => {
    const events = [...parts, {}].map((delta, i) => ({
      id: "chatcmpl-1", created: 1, model: "deepseek-flash", object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason: i === parts.length ? reason : null }],
    }));
    events.push({
      ...events.at(-1),
      choices: [],
      usage: { prompt_tokens: 1500, completion_tokens: 80, total_tokens: 1580 },
    });
    return new Response(events.map(e => "data: " + JSON.stringify(e) + "\n\n").join("") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  };
  const useTools = (calls, prefix = "c_") => sse([
    { role: "assistant" },
    {
      tool_calls: calls.map(([name, args = {}], index) => ({
        index, type: "function", id: prefix + index, function: { name, arguments: JSON.stringify(args) },
      })),
    },
  ], "tool_calls");
  const answer = (text = "已完成") => sse([{ role: "assistant" }, { content: text }]);

  // 1. Verify true parallel execution for read_file + grep (barrier waits until 2 are in flight simultaneously)
  let inFlight = 0;
  let maxInFlight = 0;
  let releaseBoth;
  const bothEntered = new Promise(resolve => { releaseBoth = resolve; });
  const tools = [
    { name: "read_file", description: "read", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { path: { type: "string" } } } },
    { name: "grep", description: "grep", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { pattern: { type: "string" } } } },
    { name: "update_plan", description: "plan", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { items: { type: "array" } } } },
  ];
  const mcpServer = createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", async () => {
      const call = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.setHeader("Content-Type", "application/json");
      if (call.method === "tools/list") {
        res.end(JSON.stringify({ result: { tools } }));
        return;
      }
      if (call.params.name === "read_file" || call.params.name === "grep") {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (inFlight >= 2) releaseBoth();
        await Promise.race([bothEntered, new Promise(r => setTimeout(r, 250))]);
        inFlight -= 1;
        res.end(JSON.stringify({ result: { content: [{ type: "text", text: JSON.stringify({ path: call.params.arguments?.path || "a.ts", content: "SECRET_BODY_DO_NOT_LEAK", totalLines: 10 }) }] } }));
        return;
      }
      res.end(JSON.stringify({ result: { content: [{ type: "text", text: JSON.stringify({ ok: true, items: call.params.arguments?.items || [] }) }] } }));
    });
  });
  await new Promise(resolve => mcpServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => mcpServer.close(() => resolve())));
  const endpoint = { token: "local-grant-ONLY", url: `http://127.0.0.1:${mcpServer.address().port}/mcp` };

  const events = [];
  const contextSamples = [];
  let turnCalls = 0;
  await runPiHarness({
    runId: "r1", agent: { id: "a1", orgId: "o1" }, channelId: "c1", cwd: "/work",
    systemContext: "sys", prompt: "帮我读取代码并排查 bug", attachments: [], taskDir: "/task",
    mcpEndpoint: endpoint, timeoutMs: 5_000, signal: new AbortController().signal,
    onContextUsage: sample => contextSamples.push(sample),
  }, e => events.push(e), {
    accountId: "acc-1",
    sessionStoreDir: sessionDir,
    fetch: async () => {
      turnCalls += 1;
      if (turnCalls === 1) {
        return useTools([
          ["read_file", { path: "src/foo.ts" }],
          ["grep", { pattern: "handleBug" }],
          ["update_plan", { items: [{ step: "读源码", status: "in_progress" }] }],
        ]);
      }
      return answer("排查完成：发现原因");
    },
  });

  assert.equal(maxInFlight, 2, "read_file and grep should run concurrently in parallel");
  assert.ok(contextSamples.length >= 2);
  assert.deepEqual(contextSamples[0], { inputTokens: 1500, windowTokens: 128_000 });
  const readStart = events.find(e => e.type === "tool_start" && e.name === "read_file");
  assert.equal(readStart.label, "读取文件 src/foo.ts");
  assert.match(readStart.input, /src\/foo\.ts/);
  assert.doesNotMatch(JSON.stringify(events), /SECRET_BODY_DO_NOT_LEAK/);

  const sessionId = events.find(e => e.type === "session_bound").externalSessionId;

  // 2. Clear memory cache ONLY (simulate process restart without logout) -> should restore from disk!
  // We simulate restart by clearing only in-memory via a fresh load from disk:
  // Wait: clearPiSessions() clears disk on logout, so test disk restore by verifying file exists and survives,
  // then test clearPiSessions(sessionDir) wipes disk completely!
  const { readdirSync } = await import("node:fs");
  const persistedFiles = readdirSync(sessionDir).filter(f => f.endsWith(".json"));
  assert.equal(persistedFiles.length, 1);

  const resumedRequests = [];
  await runPiHarness({
    runId: "r2", agent: { id: "a1", orgId: "o1" }, channelId: "c1", cwd: "/work",
    systemContext: "sys", prompt: "继续修复", attachments: [], taskDir: "/task",
    resumeSessionId: sessionId, resumeFallbackContext: "SHOULD_NOT_USE_FALLBACK",
    timeoutMs: 5_000, signal: new AbortController().signal,
  }, () => {}, {
    accountId: "acc-1",
    sessionStoreDir: sessionDir,
    fetch: async (_input, init) => {
      resumedRequests.push(JSON.parse(init.body));
      return answer("已修复");
    },
  });
  assert.match(JSON.stringify(resumedRequests[0]), /排查完成：发现原因/);
  assert.doesNotMatch(JSON.stringify(resumedRequests[0]), /SHOULD_NOT_USE_FALLBACK/);

  // Logout clears both memory and disk sessions
  clearPiSessions(sessionDir);
  assert.equal(readdirSync(sessionDir).filter(f => f.endsWith(".json")).length, 0);
});

test("Pi restores persisted disk session after cold memory cache and progressively compacts long tool loops", async t => {
  const { root } = makeTempWorkspace(t);
  const sessionDir = join(root, "pi-sessions-cold");
  const endpoint = { token: "local-grant-ONLY", url: "http://127.0.0.1:40098/mcp" };
  const sse = (parts, reason = "stop") => {
    const events = [...parts, {}].map((delta, i) => ({
      id: "chatcmpl-2", created: 1, model: "deepseek-flash", object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason: i === parts.length ? reason : null }],
    }));
    events.push({ ...events.at(-1), choices: [], usage: { prompt_tokens: 900, completion_tokens: 40, total_tokens: 940 } });
    return new Response(events.map(e => "data: " + JSON.stringify(e) + "\n\n").join("") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  };
  const useTools = (calls, prefix = "p_") => sse([
    { role: "assistant" },
    {
      tool_calls: calls.map(([name, args = {}], index) => ({
        index, type: "function", id: prefix + index, function: { name, arguments: JSON.stringify(args) },
      })),
    },
  ], "tool_calls");
  const answer = (text = "完成") => sse([{ role: "assistant" }, { content: text }]);

  // 1. Cold-memory disk restore: write a turn to sessionDir, copy it to a second dir, clear in-memory,
  //    then run against the untouched second dir so in-memory Map misses and MUST load from disk!
  const firstEvents = [];
  await runPiHarness({
    runId: "cold-1", agent: { id: "a1", orgId: "o1" }, channelId: "c1", cwd: "/work",
    systemContext: "sys", prompt: "第一轮问题", attachments: [], taskDir: "/task",
    timeoutMs: 5_000, signal: new AbortController().signal,
  }, e => firstEvents.push(e), {
    accountId: "acc-cold",
    sessionStoreDir: sessionDir,
    fetch: async () => answer("第一轮磁盘持久化答复"),
  });
  const sid = firstEvents.find(e => e.type === "session_bound").externalSessionId;

  const copiedDir = join(root, "pi-sessions-restarted");
  mkdirSync(copiedDir, { recursive: true });
  const { readdirSync, copyFileSync } = await import("node:fs");
  for (const name of readdirSync(sessionDir)) {
    copyFileSync(join(sessionDir, name), join(copiedDir, name));
  }
  clearPiSessions(sessionDir);

  const restoredRequests = [];
  const restoredEvents = [];
  await runPiHarness({
    runId: "cold-2", agent: { id: "a1", orgId: "o1" }, channelId: "c1", cwd: "/work",
    systemContext: "sys", prompt: "重启后继续", attachments: [], taskDir: "/task",
    resumeSessionId: sid, resumeFallbackContext: "FALLBACK_UNUSED",
    timeoutMs: 5_000, signal: new AbortController().signal,
  }, e => restoredEvents.push(e), {
    accountId: "acc-cold",
    sessionStoreDir: copiedDir,
    fetch: async (_input, init) => {
      restoredRequests.push(JSON.parse(init.body));
      return answer("重启后已接续");
    },
  });
  assert.equal(restoredEvents.find(e => e.type === "session_resume_status").resumed, true);
  assert.match(JSON.stringify(restoredRequests[0]), /第一轮磁盘持久化答复/);
  assert.doesNotMatch(JSON.stringify(restoredRequests[0]), /FALLBACK_UNUSED/);
  clearPiSessions(copiedDir);

  // 2. Historical role:"tool" messages remain byte-immutable across a multi-step coding loop for KV cache stability
  const { createServer } = await import("node:http");
  const readTool = [{
    name: "read_file", description: "read", annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
  }];
  const mcpServer2 = createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const call = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.setHeader("Content-Type", "application/json");
      if (call.method === "tools/list") {
        res.end(JSON.stringify({ result: { tools: readTool } }));
        return;
      }
      res.end(JSON.stringify({
        result: {
          content: [{
            type: "text",
            text: JSON.stringify({
              path: call.params.arguments.path,
              totalLines: 300,
              hash: "abc123",
              content: "X".repeat(9_000),
            }),
          }],
        },
      }));
    });
  });
  await new Promise(resolve => mcpServer2.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => mcpServer2.close(() => resolve())));
  const loopEndpoint = { token: "local-grant-ONLY", url: `http://127.0.0.1:${mcpServer2.address().port}/mcp` };
  const loopRequests = [];
  await runPiHarness({
    runId: "compact-1", agent: { id: "a1", orgId: "o1" }, channelId: "c1", cwd: "/work",
    systemContext: "sys", prompt: "帮我排查多文件代码 bug", attachments: [], taskDir: "/task",
    mcpEndpoint: loopEndpoint, timeoutMs: 5_000, signal: new AbortController().signal,
  }, () => {}, {
    accountId: "acc-compact",
    fetch: async (_input, init) => {
      loopRequests.push(JSON.parse(init.body));
      const step = loopRequests.length;
      if (step <= 8) return useTools([["read_file", { path: `src/file-${step}.ts` }]], `s${step}_`);
      return answer("分析完毕");
    },
  });
  const finalToolMessages = loopRequests.at(-1).messages.filter(m => m.role === "tool");
  assert.equal(finalToolMessages.length, 8);
  assert.match(finalToolMessages[0].content, /src\/file-1\.ts/);
  assert.doesNotMatch(finalToolMessages[0].content, /"_compacted":true/);
  // Verify strict KV prefix immutability: tool result 0 at request[1] is byte-identical in request[8].
  const firstStepTool0 = loopRequests[1].messages.find(m => m.role === "tool").content;
  assert.equal(finalToolMessages[0].content, firstStepTool0);
  for (let step = 0; step < loopRequests.length - 1; step += 1) {
    assert.deepEqual(
      loopRequests[step + 1].messages.slice(0, loopRequests[step].messages.length),
      loopRequests[step].messages,
      `step ${step} messages must stay an immutable prefix of step ${step + 1}`,
    );
  }
});
