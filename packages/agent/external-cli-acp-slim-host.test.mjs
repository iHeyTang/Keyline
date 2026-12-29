import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { buildAutonomyProtocolLines, PROACTIVE_GUIDANCE } from "./autonomy-protocol.ts";
import {
  buildCodexAppServerSpawnArgs,
  isCodexFileChangeWithinAuthorizedWorkspace,
  runCodexViaAppServer,
} from "./codex-app-server-adapter.ts";
import { checkAutoReviewEligibility } from "./approval-auto-reviewer.ts";
import {
  ADAPTIVE_APPROVAL_POLICY_SETTING_KEY,
  applyImmediateTightenFromRejection,
  defaultAdaptiveApprovalPolicyState,
} from "./approval-policy.ts";
import { runClaudeStreamControl } from "./claude-stream-adapter.ts";
import { AgentEngine } from "./engine.ts";
import { keylineProvider } from "./keyline-ai.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { DEFAULT_OS_SANDBOX_SETTINGS, isMacOsSandboxAvailable } from "./os-sandbox.ts";
import { runPiHarness } from "./pi-harness.ts";
import { normalizeReasoningEffort } from "./protocol.ts";
import {
  AcpLocalAdapter,
  appendCodexMcpServerFlags,
  BUILTIN_CLI_PRESETS,
  buildCliProcessArgs,
  CliProcessAdapter,
  prepareCliMcpInjectionEnv,
  resolveRuntimeSandboxStateDirs,
} from "./runtime-adapter.ts";
import { KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";
import {
  detectFocusedExternalCodingRun,
  isScreenshotOrDisposableQaPrompt,
  resolveRuntimeHostProfile,
} from "./runtime-host-profile.ts";
import { AgentStore } from "./store.ts";
import { resolveSystemAssistantRuntime } from "./system-assistant.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

function setupEngine(t) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "kl-slim-host-");
  const store = new AgentStore(join(dir, "state"));
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(async () => {
    await engine.close();
    store.close();
  });
  return { dir, store, engine, onCleanup };
}

test("resolveRuntimeHostProfile classifies native-sandbox CLIs, builtin Pi, and fallback external CLIs/ACPs", () => {
  for (const preset of ["codex", "claude", "gemini", "doubao", "dsh"]) {
    const profile = resolveRuntimeHostProfile({ id: `rt:${preset}`, preset, kind: "cli_process", command: preset });
    assert.equal(profile.sandboxTier, "native_sandbox", preset);
    assert.equal(profile.injectDetourInspectionTool, false, preset);
    assert.equal(profile.needsHostOsSandbox, false, preset);
  }

  const legacyCustomDsh = resolveRuntimeHostProfile({
    id: "rt:legacy-dsh",
    preset: "custom",
    kind: "cli_process",
    command: "/opt/bin/dsh",
  });
  assert.equal(legacyCustomDsh.preset, "dsh");
  assert.equal(legacyCustomDsh.sandboxTier, "native_sandbox");
  assert.equal(legacyCustomDsh.needsHostOsSandbox, false);

  const genericCustom = resolveRuntimeHostProfile({
    id: "rt:custom-tool",
    preset: "custom",
    kind: "cli_process",
    command: "/tmp/my-custom-tool.mjs",
  });
  assert.equal(genericCustom.preset, "custom");
  assert.equal(genericCustom.sandboxTier, "host_sandbox_fallback");
  assert.equal(genericCustom.needsHostOsSandbox, true);

  const codexProfile = resolveRuntimeHostProfile({ id: "rt:codex", preset: "codex", kind: "cli_process", command: "codex" });
  assert.equal(codexProfile.supportsReasoningEffort, true);
  assert.equal(codexProfile.supportsSessionFork, true);

  const builtinProfile = resolveRuntimeHostProfile({ id: KEYLINE_RUNTIME_ID, preset: "keyline", kind: "cli_process" });
  assert.equal(builtinProfile.sandboxTier, "builtin_host");
  assert.equal(builtinProfile.injectDetourInspectionTool, false);
  assert.equal(builtinProfile.needsHostOsSandbox, false);
  assert.equal(builtinProfile.supportsReasoningEffort, true);

  for (const preset of ["agy", "opencode", "hermes", "copilot", "grok", "qwen", "kimi", "codebuddy", "cursor", "custom"]) {
    const profile = resolveRuntimeHostProfile({ id: `rt:${preset}`, preset, kind: "acp_local", command: preset });
    assert.equal(profile.sandboxTier, "host_sandbox_fallback", preset);
    assert.equal(profile.injectDetourInspectionTool, false, preset);
    assert.equal(profile.needsHostOsSandbox, true, preset);
  }
});

test("detectFocusedExternalCodingRun targets local coding turns and opts out of host/workbench workflows", () => {
  const base = {
    builtin: false,
    supportsMcp: true,
    localOwner: true,
    automated: false,
    privateChatTaskRouting: false,
    isStandaloneGreeting: false,
    hasAttachments: false,
    isMatterFanoutTurn: false,
    isRelayTurn: false,
    hasExplicitHostToolset: false,
    hasProjectOrGitWorkspace: false,
  };

  assert.equal(
    detectFocusedExternalCodingRun({ ...base, promptText: "帮我修复 packages/agent/engine.ts 的报错并跑单测" }),
    true,
  );
  assert.equal(
    detectFocusedExternalCodingRun({ ...base, hasProjectOrGitWorkspace: true, promptText: "继续往下改" }),
    true,
  );
  assert.equal(
    detectFocusedExternalCodingRun({ ...base, builtin: true, promptText: "修复 engine.ts" }),
    false,
  );
  assert.equal(
    detectFocusedExternalCodingRun({ ...base, isStandaloneGreeting: true, hasProjectOrGitWorkspace: true, promptText: "你好" }),
    false,
  );
  assert.equal(
    detectFocusedExternalCodingRun({ ...base, privateChatTaskRouting: true, promptText: "看一下 auth.ts" }),
    false,
  );
  assert.equal(
    detectFocusedExternalCodingRun({ ...base, hasAttachments: true, promptText: "根据附件修改代码" }),
    false,
  );
  assert.equal(
    detectFocusedExternalCodingRun({ ...base, hasExplicitHostToolset: true, promptText: "修一下代码" }),
    false,
  );

  for (const hostWorkflowPrompt of [
    "帮我做一个 Keyline 小工具来统计工时",
    "打开内置浏览器看一下 https://example.com 的排版",
    "把这个方案整理沉淀到项目 Wiki 里",
    "设一个每天早上 9 点的定时任务",
    "把这个模块转派给前端伙伴处理",
    "把飞书文档里的需求同步过来",
    "帮我新建一个专门写周报的伙伴",
  ]) {
    assert.equal(
      detectFocusedExternalCodingRun({ ...base, hasProjectOrGitWorkspace: true, promptText: hostWorkflowPrompt }),
      false,
      hostWorkflowPrompt,
    );
  }

  assert.equal(isScreenshotOrDisposableQaPrompt("帮我跑一下 Playwright 截图验证首页渲染"), true);
  assert.equal(isScreenshotOrDisposableQaPrompt("重构 runtime-adapter.ts 并补充单元测试"), false);
});

test("compact autonomy protocol and focusedCoding MCP catalog cut token overhead while preserving gateway access", async (t) => {
  const full = buildAutonomyProtocolLines({
    mode: "matter_owner",
    trustScope: "owner",
    canWriteMemory: true,
    canAskDirectDecision: true,
  }).join("\n\n");
  const compact = buildAutonomyProtocolLines({
    mode: "matter_owner",
    trustScope: "owner",
    canWriteMemory: true,
    canAskDirectDecision: true,
    compact: true,
  }).join("\n\n");

  assert.ok(Buffer.byteLength(compact) < Buffer.byteLength(full) * 0.5, `expected compact (${Buffer.byteLength(compact)}) < 50% of full (${Buffer.byteLength(full)})`);
  assert.equal(compact.includes(PROACTIVE_GUIDANCE), false);
  assert.equal(compact.includes("wakeup_watch_create"), false);
  for (const marker of ["boss_ask_decision", "boss_request_secret", "ephemeral_secret", "boss_request_capability", "memory_write", "closeMatter", "splitMatter"]) {
    assert.ok(compact.includes(marker), `compact protocol missing ${marker}`);
  }

  const { dir, onCleanup } = createTemporaryDirectory(t, "kl-mcp-focus-");
  const workspace = join(dir, "repo");
  mkdirSync(workspace, { recursive: true });
  const store = new AgentStore(join(dir, "state"));
  const bridge = new LocalMcpBridge(store, {
    listRunningAgentCounts: () => new Map(),
    asyncCommands: {
      start: () => ({ id: "cmd-1" }),
      getStatus: () => ({ status: "running" }),
      cancel: () => ({ cancelled: true }),
    },
    wakeupWatches: {
      create: () => ({ id: "w-1" }),
      list: () => [],
      cancel: () => ({ cancelled: true }),
    },
    stagedActions: {
      stage: () => ({ id: "a-1" }),
      list: () => [],
      cancel: () => ({ cancelled: true }),
    },
  });
  onCleanup(async () => {
    await bridge.close();
    store.close();
  });

  const agent = store.workspace.listAgents()[0];
  const channel = store.workspace.listChannels()[0];
  const baseGrant = {
    runId: "r-1",
    channelId: channel.id,
    agentId: agent.id,
    agent: { ...agent, executionSafetyMode: "auto_approve", mcpPolicy: { ...agent.mcpPolicy, memoryWrite: true, team: true } },
    role: "worker",
    cwd: workspace,
    taskDir: dir,
    workspaceTemporaryFiles: true,
  };
  const rpc = async (endpoint, method, params) => {
    const res = await fetch(endpoint.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${endpoint.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const { result, error } = await res.json();
    if (error) throw new Error(error.message);
    return result;
  };

  const fullGrant = await bridge.issueToken({ ...baseGrant, runId: "r-full", hotContext: { project: true } });
  const focusedGrant = await bridge.issueToken({
    ...baseGrant,
    runId: "r-focused",
    hotContext: { project: true, focusedCoding: true },
  });

  const fullTools = (await rpc(fullGrant, "tools/list")).tools;
  const focusedTools = (await rpc(focusedGrant, "tools/list")).tools;
  const focusedNames = new Set(focusedTools.map((tool) => tool.name));

  assert.ok(focusedTools.length < fullTools.length * 0.65, `expected focused tool count (${focusedTools.length}) < 65% of full (${fullTools.length})`);
  assert.ok(
    Buffer.byteLength(JSON.stringify(focusedTools)) < Buffer.byteLength(JSON.stringify(fullTools)) * 0.65,
    "expected focused MCP schema payload to drop by >35%",
  );

  // Core coding & safety tools stay directly exposed
  for (const kept of ["boss_ask_decision", "boss_request_secret", "boss_request_capability", "async_command_start", "memory_search", "memory_write", "skill_read", "keyline_toolset_help", "keyline_toolset_read", "keyline_toolset_exec"]) {
    assert.ok(focusedNames.has(kept), `expected ${kept} to remain direct`);
  }
  // Non-coding host tools move behind the gateway
  for (const deferred of ["artifact_publish", "project_wiki_read", "project_wiki_write", "wakeup_watch_create", "action_stage", "team_list_agents", "independent_verify", "workspace_create_temp_file"]) {
    assert.equal(focusedNames.has(deferred), false, `expected ${deferred} to be deferred on focusedCoding`);
  }

  // Zero capability loss: gateway help + read still unlocks & executes deferred tools
  const helpRes = await rpc(focusedGrant, "tools/call", {
    name: "keyline_toolset_help",
    arguments: { toolset: "chat_tools" },
  });
  const helpPayload = JSON.parse(helpRes.content[0].text);
  assert.ok(helpPayload.tools.some((tool) => tool.name === "team_list_agents"));

  const readRes = await rpc(focusedGrant, "tools/call", {
    name: "keyline_toolset_read",
    arguments: { tool: "team_list_agents", input: {} },
  });
  const teamPayload = JSON.parse(readRes.content[0].text);
  assert.ok(Array.isArray(teamPayload.agents ?? teamPayload));
});

test("real AgentEngine retires default workspace_read_command across Codex and external ACPs, and passes reasoningEffort", async (t) => {
  const { dir, store, engine } = setupEngine(t);
  const repoDir = join(dir, "sample-repo");
  mkdirSync(join(repoDir, ".git"), { recursive: true });

  const codexProvider = store.workspace.upsertProvider({
    id: "rt:codex-test", name: "Codex", preset: "codex", kind: "cli_process", command: process.execPath, available: true,
  });
  const agyProvider = store.workspace.upsertProvider({
    id: "rt:agy-test", name: "AGY", preset: "agy", kind: "acp_local", command: process.execPath, available: true,
  });
  const org = store.workspace.upsertOrganization({ name: "研发空间", activate: true });
  const project = store.workspace.upsertProject({ orgId: org.id, name: "核心仓库", defaultCwd: repoDir });
  const codexAgent = store.workspace.upsertAgent({
    name: "Codex 工程师",
    orgId: org.id,
    runtimeProviderId: codexProvider.id,
    executionSafetyMode: "auto_approve",
  });

  const grants = [];
  const launches = [];
  engine.mcp.issueToken = async (grant) => {
    grants.push(grant);
    return { token: `tok-${grants.length}`, url: "http://127.0.0.1:1/mcp" };
  };
  engine.adapterFor = () => ({
    async run(launch, emit) {
      launches.push(launch);
      emit({ type: "session_bound", externalSessionId: `sess-${launches.length}` });
      emit({ type: "completed", finalText: "已完成修改并通过测试。" });
    },
  });

  const runMatter = async (agent, text, extra = {}) => {
    const before = launches.length;
    const summary = engine.handle("matter_create", {
      requestId: `req-${Date.now()}-${Math.random()}`,
      orgId: org.id,
      projectId: project.id,
      ownerAgentId: agent.id,
      title: "测试任务",
      text,
      ...extra,
    });
    for (let i = 0; i < 300 && launches.length === before; i += 1) await delay(20);
    for (let i = 0; i < 300 && engine.backgroundRuns.size > 0; i += 1) await delay(20);
    const launch = launches[before];
    const grant = grants.find((g) => g.runId === launch?.runId);
    return { summary, launch, grant };
  };

  // 1. Codex focused coding run + explicit reasoningEffort
  const codexCoding = await runMatter(codexAgent, "修复 src/auth.ts 的空指针并补充单测", { reasoningEffort: "high" });
  assert.ok(codexCoding.launch);
  assert.equal(codexCoding.launch.reasoningEffort, "high");
  assert.equal(codexCoding.grant.hotContext?.focusedCoding, true);
  assert.equal(Boolean(codexCoding.grant.workspaceInspection), false);
  assert.equal(Boolean(codexCoding.grant.workspaceTemporaryFiles), false);
  assert.doesNotMatch(codexCoding.launch.systemContext, /workspace_read_command|workspace_create_temp_file/);

  // 2. matter_set_reasoning_effort RPC updates persisted value and clears on null
  const updated = engine.handle("matter_set_reasoning_effort", {
    taskId: codexCoding.summary.task.id,
    reasoningEffort: "xhigh",
  });
  assert.equal(updated.task.reasoningEffort, "xhigh");
  assert.equal(store.background.task(codexCoding.summary.task.id).reasoningEffort, "xhigh");
  const cleared = engine.handle("matter_set_reasoning_effort", {
    taskId: codexCoding.summary.task.id,
    reasoningEffort: null,
  });
  assert.equal(cleared.task.reasoningEffort, undefined);

  // 3. Codex host-workflow run opts out of focusedCoding & stays full
  const codexHost = await runMatter(codexAgent, "帮我做一个 Keyline 小工具并沉淀到项目 Wiki");
  assert.equal(Boolean(codexHost.grant.hotContext?.focusedCoding), false);
  assert.ok(
    Buffer.byteLength(codexCoding.launch.systemContext) < Buffer.byteLength(codexHost.launch.systemContext),
    "focused coding systemContext should be leaner than full host-workflow systemContext",
  );

  // 4. Codex screenshot QA run enables workspaceTemporaryFiles even when focusedCoding is active
  const codexQa = await runMatter(codexAgent, "帮我跑一下 Playwright 截图验证 src/app.tsx");
  assert.equal(codexQa.grant.workspaceTemporaryFiles, true);
  assert.match(codexQa.launch.systemContext, /workspace_create_temp_file/);

  // 5. External ACP engine (AGY) also drops default workspace_read_command detour and gets focusedCoding slimming
  const agyAgent = store.workspace.upsertAgent({
    id: codexAgent.id,
    name: "AGY 工程师",
    orgId: org.id,
    runtimeProviderId: agyProvider.id,
    executionSafetyMode: "auto_approve",
  });
  const agyCoding = await runMatter(agyAgent, "优化 packages/agent/runtime-adapter.ts 的连接池");
  assert.equal(agyCoding.grant.hotContext?.focusedCoding, true);
  assert.equal(Boolean(agyCoding.grant.workspaceInspection), false);
  assert.doesNotMatch(agyCoding.launch.systemContext, /workspace_read_command/);
});

test("buildCliProcessArgs maps native reasoningEffort across Codex, Claude, and AGY", () => {
  assert.equal(normalizeReasoningEffort("max"), "max");
  assert.equal(normalizeReasoningEffort("none"), "off");

  const codexHigh = buildCliProcessArgs({
    executable: "/usr/local/bin/codex",
    provider: { preset: "codex", command: "codex" },
    cfg: { argsTemplate: ["exec", "--json"], promptMode: "stdin" },
    vars: {},
    useResume: false,
    reasoningEffort: "high",
  });
  assert.ok(codexHigh.includes('model_reasoning_effort="high"'));

  const codexOff = buildCliProcessArgs({
    executable: "/usr/local/bin/codex",
    provider: { preset: "codex", command: "codex" },
    cfg: { argsTemplate: ["exec", "--json"], promptMode: "stdin" },
    vars: {},
    useResume: false,
    reasoningEffort: "off",
  });
  assert.ok(codexOff.includes('model_reasoning_effort="minimal"'));

  const claudeXhigh = buildCliProcessArgs({
    executable: "/usr/local/bin/claude",
    provider: { preset: "claude", command: "claude" },
    cfg: { argsTemplate: ["-p", "{{prompt}}", "--output-format", "stream-json"] },
    vars: { prompt: "fix bug" },
    useResume: false,
    reasoningEffort: "xhigh",
  });
  const claudeEffortIdx = claudeXhigh.indexOf("--effort");
  assert.ok(claudeEffortIdx >= 0);
  assert.equal(claudeXhigh[claudeEffortIdx + 1], "xhigh");

  const claudeMax = buildCliProcessArgs({
    executable: "/usr/local/bin/claude",
    provider: { preset: "claude", command: "claude" },
    cfg: { argsTemplate: ["-p", "{{prompt}}", "--output-format", "stream-json"] },
    vars: { prompt: "deep bug" },
    useResume: false,
    reasoningEffort: "max",
  });
  const claudeMaxIdx = claudeMax.indexOf("--effort");
  assert.ok(claudeMaxIdx >= 0);
  assert.equal(claudeMax[claudeMaxIdx + 1], "max");

  const claudeOff = buildCliProcessArgs({
    executable: "/usr/local/bin/claude",
    provider: { preset: "claude", command: "claude" },
    cfg: { argsTemplate: ["-p", "{{prompt}}"] },
    vars: { prompt: "hi" },
    useResume: false,
    reasoningEffort: "off",
  });
  assert.equal(claudeOff.includes("--effort"), false);

  const agyMedium = buildCliProcessArgs({
    executable: "/usr/local/bin/agy",
    provider: { preset: "agy", command: "agy" },
    cfg: { argsTemplate: ["--output-format", "stream-json", "-p={{prompt}}"], promptMode: "arg" },
    vars: { prompt: "refactor" },
    useResume: false,
    reasoningEffort: "medium",
  });
  const agyEffortIdx = agyMedium.indexOf("--effort");
  assert.ok(agyEffortIdx >= 0);
  assert.equal(agyMedium[agyEffortIdx + 1], "medium");

  const agyOff = buildCliProcessArgs({
    executable: "/usr/local/bin/agy",
    provider: { preset: "agy", command: "agy" },
    cfg: { argsTemplate: ["--output-format", "stream-json", "-p={{prompt}}"], promptMode: "arg" },
    vars: { prompt: "quick" },
    useResume: false,
    reasoningEffort: "off",
  });
  assert.equal(agyOff[agyOff.indexOf("--effort") + 1], "none");

  const agyXhigh = buildCliProcessArgs({
    executable: "/usr/local/bin/agy",
    provider: { preset: "agy", command: "agy" },
    cfg: { argsTemplate: ["--output-format", "stream-json", "-p={{prompt}}"], promptMode: "arg" },
    vars: { prompt: "deep" },
    useResume: false,
    reasoningEffort: "xhigh",
  });
  assert.equal(agyXhigh[agyXhigh.indexOf("--effort") + 1], "xhigh");
});

test("Codex App Server passes reasoningEffort, supports thread/fork, and falls back cleanly on unsupported RPCs", async (t) => {
  const spawnArgs = buildCodexAppServerSpawnArgs({
    reasoningEffort: "xhigh",
    appendCodexMcpServerFlags: () => {},
  });
  assert.ok(spawnArgs.includes('model_reasoning_effort="xhigh"'));

  const { dir } = createTemporaryDirectory(t, "kl-codex-fork-");
  const mockServer = join(dir, "mock-codex.mjs");
  const recordPath = join(dir, "recorded-rpcs.json");
  writeFileSync(
    mockServer,
    `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
const rl = createInterface({ input: process.stdin });
const recorded = { argv: process.argv.slice(2), calls: [] };
const failFork = process.env.MOCK_FAIL_FORK === "1";
const failEffort = process.env.MOCK_FAIL_EFFORT === "1";
let effortRejectedOnce = false;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (!msg.id) return;
  recorded.calls.push({ method: msg.method, params: msg.params });
  writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify(recorded, null, 2));
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex" } });
    return;
  }
  if (msg.method === "thread/fork") {
    if (failFork) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found: thread/fork" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_forked_123" }, model: "gpt-5.4" } });
    return;
  }
  if (msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_started_456" }, model: "gpt-5.4" } });
    return;
  }
  if (msg.method === "turn/start") {
    if (failEffort && msg.params?.effort && !effortRejectedOnce) {
      effortRejectedOnce = true;
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "invalid effort value" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn_1" } } });
    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { itemId: "m1", delta: "fork ok" } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "turn_1", status: "completed" } } });
  }
});
`,
    { mode: 0o755 },
  );

  const runMock = async (envOverrides = {}, reqOverrides = {}) => {
    const events = [];
    await runCodexViaAppServer(
      {
        executable: mockServer,
        cfg: { argsTemplate: ["exec"], mcpInjectMode: "codex_config" },
        request: {
          runId: "r-codex",
          channelId: "ch-1",
          agent: { id: "agent:dev", name: "Dev", mcpPolicy: {} },
          provider: { id: "rt:codex", name: "Codex", preset: "codex", kind: "cli_process", command: mockServer },
          cwd: dir,
          taskDir: dir,
          prompt: "explore branch B",
          systemContext: "sys",
          attachments: [],
          timeoutMs: 10_000,
          signal: new AbortController().signal,
          reasoningEffort: "high",
          forkSessionId: "thr_parent_001",
          ...reqOverrides,
        },
        systemInstructions: "sys",
        turnPrompt: "explore branch B",
        fullPrompt: "sys\n\nexplore branch B",
        extraMcpServers: [],
        extraWritableDirs: [],
        env: { ...process.env, ...envOverrides },
        safetyMode: "workspace_write",
        signalProcessTree: (child, sig) => { try { child.kill(sig); } catch {} },
        killGracefully: (child) => { try { child.kill("SIGTERM"); } catch {} },
        appendCodexMcpServerFlags: () => {},
        formatCliFailureMessage: (raw) => String(raw),
      },
      (ev) => events.push(ev),
    );
    return { events, recorded: JSON.parse(readFileSync(recordPath, "utf8")) };
  };

  // Case 1: thread/fork succeeds & effort="high" reaches spawnArgs, threadConfig, and turn/start
  const forked = await runMock();
  assert.ok(forked.recorded.argv.includes('model_reasoning_effort="high"'));
  const forkCall = forked.recorded.calls.find((c) => c.method === "thread/fork");
  assert.equal(forkCall?.params?.threadId, "thr_parent_001");
  assert.equal(forkCall?.params?.config?.model_reasoning_effort, "high");
  const turnCall = forked.recorded.calls.find((c) => c.method === "turn/start");
  assert.equal(turnCall?.params?.threadId, "thr_forked_123");
  assert.equal(turnCall?.params?.effort, "high");
  assert.ok(forked.events.some((e) => e.type === "session_bound" && e.externalSessionId === "thr_forked_123"));
  assert.ok(forked.events.some((e) => e.type === "completed" && e.finalText.includes("fork ok")));

  // Case 2: thread/fork unsupported + effort rejected on turn/start -> falls back cleanly to thread/start & effort-less turn/start
  const fallback = await runMock({ MOCK_FAIL_FORK: "1", MOCK_FAIL_EFFORT: "1" }, { reasoningEffort: "xhigh" });
  assert.ok(fallback.recorded.calls.some((c) => c.method === "thread/fork"));
  assert.ok(fallback.recorded.calls.some((c) => c.method === "thread/start"));
  const turnCalls = fallback.recorded.calls.filter((c) => c.method === "turn/start");
  assert.equal(turnCalls.length, 2);
  assert.equal(turnCalls[0].params.effort, "xhigh");
  assert.equal(turnCalls[1].params.effort, undefined);
  assert.ok(fallback.events.some((e) => e.type === "session_bound" && e.externalSessionId === "thr_started_456"));
  assert.ok(fallback.events.some((e) => e.type === "completed"));
});

test("Pi harness honors explicit reasoningEffort override in upstream request payload", async (t) => {
  const { dir } = createTemporaryDirectory(t, "kl-pi-effort-");
  const capturedBodies = [];
  const mockFetch = async (_url, init) => {
    capturedBodies.push(JSON.parse(String(init?.body ?? "{}")));
    const sse = [
      `data: ${JSON.stringify({ id: "cmpl-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: "cmpl-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  };

  const runWithEffort = async (reasoningEffort) => {
    const events = [];
    await runPiHarness(
      {
        runId: `pi-${reasoningEffort}`,
        channelId: "ch-1",
        agent: { id: "agent:dev", name: "Keyline AI", orgId: "org:1", mcpPolicy: {} },
        provider: { id: KEYLINE_RUNTIME_ID, name: "Keyline AI", preset: "keyline", kind: "cli_process" },
        cwd: dir,
        taskDir: dir,
        prompt: "总结一下这段代码",
        systemContext: "",
        attachments: [],
        timeoutMs: 10_000,
        signal: new AbortController().signal,
        reasoningEffort,
      },
      (ev) => events.push(ev),
      {
        accountId: "acct-1",
        fetch: mockFetch,
        model: { id: "gpt-5.4", displayName: "GPT-5.4", supportsImages: true, supportsReasoning: true },
        sessionStoreDir: join(dir, "pi-sessions"),
      },
    );
    return events;
  };

  const lowEvents = await runWithEffort("low");
  assert.ok(lowEvents.some((e) => e.type === "completed"));
  assert.equal(capturedBodies[0]?.reasoning_effort, "low");

  const offEvents = await runWithEffort("off");
  assert.ok(offEvents.some((e) => e.type === "completed"));
  assert.equal(capturedBodies[1]?.reasoning_effort, undefined);
});

test("AcpLocalAdapter wraps non-native-sandbox ACP engines with macOS Seatbelt and isolates pool by safetyMode", {
  skip: !isMacOsSandboxAvailable(),
}, async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "kl-acp-sandbox-");
  const workspace = join(dir, "workspace");
  const deniedDir = join(dir, "denied-secrets");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(deniedDir, { recursive: true });
  writeFileSync(join(deniedDir, "secret.txt"), "TOP_SECRET_VALUE", "utf8");
  const homeEscapePath = join(homedir(), `.keyline-acp-sandbox-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`);
  onCleanup(() => {
    rmSync(homeEscapePath, { force: true });
  });

  const mockAcp = join(dir, "mock-acp.mjs");
  writeFileSync(
    mockAcp,
    `import { createInterface } from "node:readline";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-s-" + process.pid } });
    return;
  }
  if (msg.method === "session/prompt") {
    const promptText = msg.params?.prompt?.[0]?.text ?? "";
    const markerLine = promptText.split("\\n").find((l) => l.startsWith("TARGET_JSON:"));
    const target = JSON.parse(markerLine.slice("TARGET_JSON:".length));
    const out = { pid: process.pid };
    try {
      writeFileSync(join(target.cwd, "inside.txt"), "ok");
      out.writeInside = "ok";
    } catch (e) {
      out.writeInside = e.code || e.message;
    }
    try {
      writeFileSync(target.escapePath, "nope");
      out.writeOutside = "ok";
    } catch (e) {
      out.writeOutside = e.code || e.message;
    }
    try {
      out.readDenied = readFileSync(target.deniedFile, "utf8");
    } catch (e) {
      out.readDenied = e.code || e.message;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(out) } } },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    "utf8",
  );

  const adapter = new AcpLocalAdapter();
  onCleanup(() => adapter.dispose());

  const invoke = async (preset, safetyMode, extraArgs = []) => {
    const events = [];
    let finalText = "";
    await adapter.run(
      {
        runId: `acp-${preset}-${safetyMode}`,
        channelId: "ch-1",
        agent: { id: "agent:acp", name: "ACP", mcpPolicy: {}, executionSafetyMode: safetyMode },
        provider: {
          id: `rt:${preset}`,
          name: preset,
          preset,
          kind: "acp_local",
          command: process.execPath,
          config: { args: [mockAcp, ...extraArgs] },
        },
        cwd: workspace,
        taskDir: join(dir, `task-${preset}-${safetyMode}`),
        prompt: `TARGET_JSON:${JSON.stringify({
          cwd: workspace,
          escapePath: homeEscapePath,
          deniedFile: join(deniedDir, "secret.txt"),
        })}`,
        systemContext: "",
        attachments: [],
        timeoutMs: 10_000,
        signal: new AbortController().signal,
        executionSafetyMode: safetyMode,
        osSandbox: {
          ...DEFAULT_OS_SANDBOX_SETTINGS,
          enabled: true,
          applyToCliRuntimes: true,
          protectSensitivePaths: true,
          extraDeniedPaths: [deniedDir],
        },
      },
      (ev) => {
        events.push(ev);
        if (ev.type === "completed") finalText = ev.finalText;
      },
    );
    assert.ok(finalText, `expected completed finalText, got events: ${JSON.stringify(events)}`);
    return JSON.parse(finalText);
  };

  // 1. Non-native-sandbox ACP engine (`opencode`) in workspace_write:
  //    inside cwd write succeeds, outside homedir write blocked, denied path read blocked!
  const wsWrite = await invoke("opencode", "workspace_write");
  assert.equal(wsWrite.writeInside, "ok");
  assert.notEqual(wsWrite.writeOutside, "ok");
  assert.equal(existsSync(homeEscapePath), false);
  assert.notEqual(wsWrite.readDenied, "TOP_SECRET_VALUE");
  assert.equal(adapter.warmProcessCount(), 1);

  // 2. Same provider in readonly mode:
  //    MUST use a distinct sandboxed process (different PID, pool count = 2) AND block writes inside cwd!
  const ro = await invoke("opencode", "readonly");
  assert.notEqual(ro.pid, wsWrite.pid);
  assert.notEqual(ro.writeInside, "ok");
  assert.notEqual(ro.readDenied, "TOP_SECRET_VALUE");
  assert.equal(adapter.warmProcessCount(), 2);

  // 3. Native-sandbox preset (`gemini`) is NOT double-wrapped with host Seatbelt
  const gemini = await invoke("gemini", "readonly");
  assert.equal(gemini.readDenied, "TOP_SECRET_VALUE");

  // 4. AGY passing `--sandbox` in readonly mode is NOT double-wrapped with host Seatbelt (avoids nested sandbox_apply EPERM)
  const agyNativeSandbox = await invoke("agy", "readonly", ["--sandbox"]);
  assert.equal(agyNativeSandbox.readDenied, "TOP_SECRET_VALUE");
});

test("AcpLocalAdapter & CliProcessAdapter allow self-owned PTYs inside host Seatbelt (AGY run_command compatibility)", {
  skip: !isMacOsSandboxAvailable(),
}, async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "kl-acp-pty-sandbox-");
  const workspace = join(dir, "workspace");
  const deniedDir = join(dir, "denied-secrets");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(deniedDir, { recursive: true });
  const deniedFile = join(deniedDir, "secret.txt");
  writeFileSync(deniedFile, "TOP_SECRET_VALUE", "utf8");

  const mockAcp = join(dir, "mock-acp-pty.mjs");
  writeFileSync(
    mockAcp,
    `import { createInterface } from "node:readline";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-pty-" + process.pid } });
    return;
  }
  if (msg.method === "session/prompt") {
    const promptText = msg.params?.prompt?.[0]?.text ?? "";
    const deniedPath = promptText.split("\\n").find((l) => l.startsWith("DENIED:"))?.slice("DENIED:".length) ?? "";
    const scriptRes = spawnSync("/usr/bin/script", ["-q", "/dev/null", "/bin/sh", "-c", "echo ACP_PTY_OK"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    let readDenied = "BLOCKED";
    try {
      readDenied = readFileSync(deniedPath, "utf8");
    } catch (err) {
      readDenied = err.code || err.message;
    }
    const payload = {
      ptyStatus: scriptRes.status,
      ptyOk: scriptRes.stdout.includes("ACP_PTY_OK"),
      readDenied,
    };
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(payload) } } },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    "utf8",
  );

  const acpAdapter = new AcpLocalAdapter();
  onCleanup(() => acpAdapter.dispose());

  let acpText = "";
  await acpAdapter.run(
    {
      runId: "acp-agy-pty",
      channelId: "ch-1",
      agent: { id: "agent:agy", name: "AGY", mcpPolicy: {}, executionSafetyMode: "workspace_write" },
      provider: {
        id: "rt:agy",
        name: "Antigravity CLI",
        preset: "agy",
        kind: "acp_local",
        command: process.execPath,
        config: { args: [mockAcp] },
      },
      cwd: workspace,
      taskDir: join(dir, "task-acp"),
      prompt: `DENIED:${deniedFile}`,
      systemContext: "",
      attachments: [],
      timeoutMs: 10_000,
      signal: new AbortController().signal,
      executionSafetyMode: "workspace_write",
      osSandbox: {
        ...DEFAULT_OS_SANDBOX_SETTINGS,
        enabled: true,
        applyToCliRuntimes: true,
        protectSensitivePaths: true,
        extraDeniedPaths: [deniedDir],
      },
    },
    (ev) => {
      if (ev.type === "completed") acpText = ev.finalText;
    },
  );
  const acpRes = JSON.parse(acpText);
  assert.equal(acpRes.ptyStatus, 0);
  assert.equal(acpRes.ptyOk, true);
  assert.notEqual(acpRes.readDenied, "TOP_SECRET_VALUE");

  const mockCli = join(dir, "mock-cli-pty.mjs");
  writeFileSync(
    mockCli,
    `import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
const scriptRes = spawnSync("/usr/bin/script", ["-q", "/dev/null", "/bin/sh", "-c", "echo CLI_PTY_OK"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
let readDenied = "BLOCKED";
try {
  readDenied = readFileSync(process.argv[2], "utf8");
} catch (err) {
  readDenied = err.code || err.message;
}
process.stdout.write(JSON.stringify({ ptyStatus: scriptRes.status, ptyOk: scriptRes.stdout.includes("CLI_PTY_OK"), readDenied }) + "\\n");
`,
    "utf8",
  );
  const cliAdapter = new CliProcessAdapter();
  let cliText = "";
  await cliAdapter.run(
    {
      runId: "cli-amp-pty",
      channelId: "ch-1",
      agent: { id: "agent:amp", name: "Amp", mcpPolicy: {}, executionSafetyMode: "workspace_write" },
      provider: {
        id: "rt:amp",
        name: "Amp CLI",
        preset: "amp",
        kind: "cli_process",
        command: process.execPath,
        config: { argsTemplate: [mockCli, deniedFile], promptMode: "stdin", outputMode: "plain_text" },
      },
      cwd: workspace,
      taskDir: join(dir, "task-cli"),
      prompt: "ping",
      systemContext: "",
      attachments: [],
      timeoutMs: 10_000,
      signal: new AbortController().signal,
      executionSafetyMode: "workspace_write",
      osSandbox: {
        ...DEFAULT_OS_SANDBOX_SETTINGS,
        enabled: true,
        applyToCliRuntimes: true,
        protectSensitivePaths: true,
        extraDeniedPaths: [deniedDir],
      },
    },
    (ev) => {
      if (ev.type === "completed") cliText = ev.finalText;
    },
  );
  const cliRes = JSON.parse(cliText);
  assert.equal(cliRes.ptyStatus, 0);
  assert.equal(cliRes.ptyOk, true);
  assert.notEqual(cliRes.readDenied, "TOP_SECRET_VALUE");
});

test("CliProcessAdapter respects hostProfile.needsHostOsSandbox for native-sandbox presets and covers multi-slot OAuth dirs", {
  skip: !isMacOsSandboxAvailable(),
}, async (t) => {
  const { dir } = createTemporaryDirectory(t, "kl-cli-sandbox-");
  const workspace = join(dir, "workspace");
  const deniedDir = join(dir, "denied-secrets");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(deniedDir, { recursive: true });
  const deniedFile = join(deniedDir, "secret.txt");
  writeFileSync(deniedFile, "TOP_SECRET_VALUE", "utf8");

  const mockCli = join(dir, "mock-cli.mjs");
  writeFileSync(
    mockCli,
    `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const target = process.argv.slice(2).find((arg) => arg.endsWith("secret.txt"));
try {
  process.stdout.write(JSON.stringify({ readDenied: readFileSync(target, "utf8") }) + "\\n");
} catch (err) {
  process.stdout.write(JSON.stringify({ readDenied: err.code || err.message }) + "\\n");
}
`,
    { encoding: "utf8", mode: 0o755 },
  );

  const adapter = new CliProcessAdapter();
  const runPreset = async (preset, safetyMode) => {
    let finalText = "";
    await adapter.run(
      {
        runId: `cli-${preset}-${safetyMode}`,
        channelId: "ch-1",
        agent: { id: "agent:cli", name: "CLI", mcpPolicy: {}, executionSafetyMode: safetyMode },
        provider: {
          id: `rt:${preset}`,
          name: preset,
          preset,
          kind: "cli_process",
          command: mockCli,
          config: {
            argsTemplate: [deniedFile],
            promptMode: "stdin",
            outputMode: "plain_text",
          },
        },
        cwd: workspace,
        taskDir: join(dir, `task-${preset}`),
        prompt: "ping",
        systemContext: "",
        attachments: [],
        timeoutMs: 10_000,
        signal: new AbortController().signal,
        executionSafetyMode: safetyMode,
        osSandbox: {
          ...DEFAULT_OS_SANDBOX_SETTINGS,
          enabled: true,
          applyToCliRuntimes: true,
          protectSensitivePaths: true,
          extraDeniedPaths: [deniedDir],
        },
      },
      (ev) => {
        if (ev.type === "completed") finalText = ev.finalText;
      },
    );
    assert.ok(finalText, `expected completed output for ${preset}`);
    return JSON.parse(finalText);
  };

  // Native-sandbox presets (`claude`, `doubao`, `dsh`) MUST NOT be wrapped by host Seatbelt
  // (Doubao CLI manages its own macOS Seatbelt sbox + detached js-service daemon;
  // DeepSeek Harness `dsh` enforces fail-closed macOS Seatbelt in `@deepseek-ai/dsh-sandbox-local`).
  const claudeRes = await runPreset("claude", "full_auto");
  assert.equal(claudeRes.readDenied, "TOP_SECRET_VALUE");
  const doubaoRes = await runPreset("doubao", "workspace_write");
  assert.equal(doubaoRes.readDenied, "TOP_SECRET_VALUE");
  const dshRes = await runPreset("dsh", "workspace_write");
  assert.equal(dshRes.readDenied, "TOP_SECRET_VALUE");

  // Non-native-sandbox CLI (`amp`) MUST still be wrapped by host Seatbelt and block denied paths
  const ampRes = await runPreset("amp", "workspace_write");
  assert.notEqual(ampRes.readDenied, "TOP_SECRET_VALUE");

  // Multi-slot OAuth isolation env overrides are included in sandbox state dirs
  const stateDirs = resolveRuntimeSandboxStateDirs({
    OPENCODE_CONFIG_DIR: "/tmp/slot-opencode",
    XDG_DATA_HOME: "/tmp/slot-xdg-data",
    HERMES_HOME: "/tmp/slot-hermes",
    GOOSE_CONFIG_DIR: "/tmp/slot-goose",
    CLINE_DIR: "/tmp/slot-cline",
    KIMI_CODE_HOME: "/tmp/slot-kimi",
  }, "/Users/tester");
  for (const expected of [
    "/tmp/slot-opencode",
    "/tmp/slot-xdg-data",
    "/tmp/slot-hermes",
    "/tmp/slot-goose",
    "/tmp/slot-cline",
    "/tmp/slot-kimi",
  ]) {
    assert.ok(stateDirs.includes(expected), `expected ${expected} in resolveRuntimeSandboxStateDirs`);
  }
});

test("unified Keyline approval brain routes Codex/Claude auto_approve, fast-allows safe in-workspace edits & read-only commands, and enforces cross-engine tightening", async (t) => {
  const { dir, store, engine } = setupEngine(t);
  const workspace = join(dir, "repo");
  const extraDir = join(dir, "shared-outputs");
  mkdirSync(join(workspace, "src"), { recursive: true });
  mkdirSync(extraDir, { recursive: true });

  // 1. Codex fileChange workspace containment checks
  assert.equal(
    isCodexFileChangeWithinAuthorizedWorkspace(["src/app.ts"], undefined, workspace, [extraDir]),
    true,
  );
  assert.equal(
    isCodexFileChangeWithinAuthorizedWorkspace([join(extraDir, "report.md")], undefined, workspace, [extraDir]),
    true,
  );
  assert.equal(
    isCodexFileChangeWithinAuthorizedWorkspace(["../outside.txt"], undefined, workspace, [extraDir]),
    false,
  );
  assert.equal(
    isCodexFileChangeWithinAuthorizedWorkspace([".env.local"], undefined, workspace, [extraDir]),
    false,
  );
  assert.equal(
    isCodexFileChangeWithinAuthorizedWorkspace([], undefined, workspace, [extraDir]),
    false,
  );

  // 2. Real Codex App Server under auto_approve sends approvalPolicy="untrusted" & approvalsReviewer="user",
  //    tagging in-workspace fileChanges with inWorkspaceEdit=true while keeping outside writes escalated.
  const mockCodex = join(dir, "mock-codex-unified.mjs");
  const recordedPath = join(dir, "codex-unified-rpcs.json");
  writeFileSync(
    mockCodex,
    `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
const rl = createInterface({ input: process.stdin });
const recorded = { calls: [], replies: [] };
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method) {
    recorded.calls.push({ method: msg.method, params: msg.params });
    writeFileSync(${JSON.stringify(recordedPath)}, JSON.stringify(recorded, null, 2));
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex" } });
      return;
    }
    if (msg.method === "thread/start") {
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_unified_1" }, model: "gpt-5.4" } });
      return;
    }
    if (msg.method === "turn/start") {
      send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn_1" } } });
      // Emit item/started for an in-workspace edit, then requestApproval
      send({
        jsonrpc: "2.0",
        method: "item/started",
        params: {
          threadId: "thr_unified_1",
          turnId: "turn_1",
          item: { id: "fc-in", type: "fileChange", changes: [{ path: ${JSON.stringify(join(workspace, "src", "app.ts"))}, kind: "update" }] },
        },
      });
      send({
        jsonrpc: "2.0",
        id: "perm-fc-in",
        method: "item/fileChange/requestApproval",
        params: { threadId: "thr_unified_1", turnId: "turn_1", itemId: "fc-in" },
      });
      // Request approval for an outside-workspace write
      send({
        jsonrpc: "2.0",
        id: "perm-fc-out",
        method: "item/fileChange/requestApproval",
        params: { threadId: "thr_unified_1", turnId: "turn_1", itemId: "fc-out", grantRoot: "/etc/hosts" },
      });
      return;
    }
  } else if (msg.id === "perm-fc-in" || msg.id === "perm-fc-out") {
    recorded.replies.push({ id: msg.id, result: msg.result });
    writeFileSync(${JSON.stringify(recordedPath)}, JSON.stringify(recorded, null, 2));
    if (recorded.replies.length === 2) {
      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { itemId: "m1", delta: "done" } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "turn_1", status: "completed" } } });
    }
  }
});
`,
    { mode: 0o755 },
  );

  const permRequests = [];
  await runCodexViaAppServer(
    {
      executable: mockCodex,
      cfg: { argsTemplate: ["exec"], mcpInjectMode: "codex_config" },
      request: {
        runId: "r-unified-codex",
        channelId: "channel:general",
        agent: { id: "agent:general", name: "Codex", mcpPolicy: {} },
        provider: { id: "rt:codex", name: "Codex", preset: "codex", kind: "cli_process", command: mockCodex },
        cwd: workspace,
        taskDir: dir,
        prompt: "edit app.ts",
        systemContext: "sys",
        attachments: [],
        timeoutMs: 10_000,
        signal: new AbortController().signal,
        executionSafetyMode: "auto_approve",
        onPermissionRequest: async (perm) => {
          permRequests.push(perm);
          return perm.detail?.inWorkspaceEdit ? "approved" : "rejected";
        },
      },
      systemInstructions: "sys",
      turnPrompt: "edit app.ts",
      fullPrompt: "sys\n\nedit app.ts",
      extraMcpServers: [],
      extraWritableDirs: [extraDir],
      env: process.env,
      safetyMode: "auto_approve",
      signalProcessTree: (child, sig) => { try { child.kill(sig); } catch {} },
      killGracefully: (child) => { try { child.kill("SIGTERM"); } catch {} },
      appendCodexMcpServerFlags: () => {},
      formatCliFailureMessage: (raw) => String(raw),
    },
    () => {},
  );

  const rec = JSON.parse(readFileSync(recordedPath, "utf8"));
  const threadStart = rec.calls.find((c) => c.method === "thread/start");
  assert.equal(threadStart?.params?.approvalPolicy, "untrusted");
  assert.equal(threadStart?.params?.approvalsReviewer, "user");
  const turnStart = rec.calls.find((c) => c.method === "turn/start");
  assert.equal(turnStart?.params?.approvalPolicy, "untrusted");
  assert.equal(turnStart?.params?.approvalsReviewer, "user");

  assert.equal(permRequests.length, 2);
  assert.equal(permRequests[0].detail.inWorkspaceEdit, true);
  assert.equal(permRequests[0].detail.upstreamAutoReviewed, undefined);
  assert.equal(permRequests[1].detail.inWorkspaceEdit, undefined);

  // 3. Engine executeRuntimePermissionGate fast-allows in-workspace edit & read-only command at 0ms,
  //    then enforces cross-engine tightening after a rejection is learned in Keyline!
  const agent = store.workspace.listAgents()[0];
  const channel = store.workspace.listChannels()[0];
  let approvalPopups = 0;
  engine.orchestrator.requestApprovalDecision = async () => {
    approvalPopups += 1;
    return { status: "rejected", chosenOptionId: "decline" };
  };

  const inEditDecision = await engine.executeRuntimePermissionGate({
    perm: {
      actionKind: "outside_cwd_write",
      title: "允许 Codex 修改工作区文件",
      detail: { requestType: "file_change", cwd: workspace, paths: [join(workspace, "src", "app.ts")], inWorkspaceEdit: true, staticAutoApproveDecision: "allow" },
    },
    safetyMode: "auto_approve",
    channelId: channel.id,
    runId: "r-gate-1",
    agent,
    providerId: "rt:codex",
    providerName: "Codex",
    providerPreset: "codex",
    fallbackCwd: workspace,
    authorizedDirs: [workspace],
    rawIntentText: "修改 src/app.ts",
    privateChatTaskRouting: false,
    signal: new AbortController().signal,
  });
  assert.equal(inEditDecision.status, "approved");
  assert.equal(approvalPopups, 0);

  const roCmdDecision = await engine.executeRuntimePermissionGate({
    perm: {
      actionKind: "destructive_command",
      title: "允许 Codex 执行命令：git branch -avv",
      detail: { requestType: "command_execution", command: "git branch -avv", cwd: workspace, staticAutoApproveDecision: "allow" },
    },
    safetyMode: "auto_approve",
    channelId: channel.id,
    runId: "r-gate-2",
    agent,
    providerId: "rt:codex",
    providerName: "Codex",
    providerPreset: "codex",
    fallbackCwd: workspace,
    authorizedDirs: [workspace],
    rawIntentText: "看一下分支",
    privateChatTaskRouting: false,
    signal: new AbortController().signal,
  });
  assert.equal(roCmdDecision.status, "approved");
  assert.equal(approvalPopups, 0);

  // Simulate user rejecting `npm run deploy` on Claude -> Keyline immediately records a require_ask tightening rule
  const tightened = applyImmediateTightenFromRejection(defaultAdaptiveApprovalPolicyState(), {
    approval: {
      id: "appr-claude-1",
      actionKind: "destructive_command",
      title: "允许 Claude Code 执行命令：npm run deploy",
      status: "rejected",
      detail: {
        source: "runtime_permission",
        engine: "Claude Code",
        command: "npm run deploy",
        cwd: workspace,
      },
    },
    now: Date.now(),
  });
  assert.ok(tightened.rule, "expected immediate require_ask tightening rule from Claude rejection");
  store.workspace.setWorkspaceSettingJson(ADAPTIVE_APPROVAL_POLICY_SETTING_KEY, tightened.state);

  // Now Codex asks to run `npm run deploy` -> Keyline's learned tightening rule MUST force manual popup even without quick reviewer!
  const tightenedDecision = await engine.executeRuntimePermissionGate({
    perm: {
      actionKind: "destructive_command",
      title: "允许 Codex 执行命令：npm run deploy",
      detail: { requestType: "command_execution", command: "npm run deploy", cwd: workspace, staticAutoApproveDecision: "allow" },
    },
    safetyMode: "auto_approve",
    channelId: channel.id,
    runId: "r-gate-3",
    agent,
    providerId: "rt:codex",
    providerName: "Codex",
    providerPreset: "codex",
    fallbackCwd: workspace,
    authorizedDirs: [workspace],
    rawIntentText: "跑一下 deploy",
    privateChatTaskRouting: false,
    signal: new AbortController().signal,
  });
  assert.equal(tightenedDecision.status, "rejected");
  assert.equal(approvalPopups, 1);
});

test("external MCP pre-approvals are removed across Codex App Server, Claude, and Gemini/Qwen outside full_auto, and Codex mcp_tool_call is AI-reviewable", () => {
  const extraServers = [{ id: "gitlab", name: "GitLab", transport: "http", url: "https://mcp.example.com", enabled: true }];
  const sampleEndpoint = {
    url: "http://127.0.0.1:43210/mcp",
    token: "tok",
    configFilePath: "/tmp/nonexistent-mcp.json",
    stdioBridgeCommand: "node",
    stdioBridgeArgs: ["bridge.mjs"],
  };

  // 1. Codex App Server forwards safetyMode into appendCodexMcpServerFlags
  for (const mode of ["readonly", "approve_high_risk", "workspace_write", "auto_approve"]) {
    const args = buildCodexAppServerSpawnArgs({
      mcpEndpoint: sampleEndpoint,
      mcpInjectMode: "codex_config",
      extraMcpServers: extraServers,
      safetyMode: mode,
      appendCodexMcpServerFlags,
    });
    assert.ok(args.includes('mcp_servers.keyline.default_tools_approval_mode="approve"'));
    assert.ok(args.includes('mcp_servers.gitlab.url="https://mcp.example.com"'));
    assert.equal(
      args.includes('mcp_servers.gitlab.default_tools_approval_mode="approve"'),
      false,
      `Codex App Server must not pre-approve external MCP in ${mode}`,
    );
  }
  const codexFullArgs = buildCodexAppServerSpawnArgs({
    mcpEndpoint: sampleEndpoint,
    mcpInjectMode: "codex_config",
    extraMcpServers: extraServers,
    safetyMode: "full_auto",
    appendCodexMcpServerFlags,
  });
  assert.ok(codexFullArgs.includes('mcp_servers.gitlab.default_tools_approval_mode="approve"'));

  // 2. Gemini / Qwen settings trust Keyline MCP always, but trust external MCP ONLY in full_auto
  const { dir, onCleanup } = createTemporaryDirectory({ after: () => {} }, "kl-mcp-trust-");
  try {
    const envAuto = prepareCliMcpInjectionEnv({
      taskDir: dir,
      mcpInjectMode: "gemini_settings",
      mcpEndpoint: sampleEndpoint,
      extraMcpServers: extraServers,
      safetyMode: "auto_approve",
    });
    const parsedAuto = JSON.parse(readFileSync(envAuto.GEMINI_CLI_SYSTEM_SETTINGS_PATH, "utf8"));
    assert.equal(parsedAuto.mcpServers.keyline.trust, true);
    assert.equal(parsedAuto.mcpServers.gitlab.trust, undefined);

    const envFull = prepareCliMcpInjectionEnv({
      taskDir: dir,
      mcpInjectMode: "qwen_settings",
      mcpEndpoint: sampleEndpoint,
      extraMcpServers: extraServers,
      safetyMode: "full_auto",
    });
    const parsedFull = JSON.parse(readFileSync(envFull.QWEN_CLI_SYSTEM_SETTINGS_PATH, "utf8"));
    assert.equal(parsedFull.mcpServers.keyline.trust, true);
    assert.equal(parsedFull.mcpServers.gitlab.trust, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 3. Codex mcp_tool_call elicitation is eligible for Keyline AI review under auto_approve,
  //    while generic/form elicitations remain human-interactive.
  assert.equal(
    checkAutoReviewEligibility({
      safetyMode: "auto_approve",
      actionKind: "external_send",
      requestType: "mcp_elicitation",
      mcpApprovalKind: "mcp_tool_call",
      title: "允许 MCP 工具 gitlab.list_mrs 继续操作",
    }).eligible,
    true,
  );
  assert.equal(
    checkAutoReviewEligibility({
      safetyMode: "auto_approve",
      actionKind: "system_change",
      requestType: "mcp_elicitation",
      title: "Allow Computer Use form",
    }).code,
    "action_kind_excluded",
  );
});

test("ACP and Claude route all non-Keyline actions through Keyline gate, block outside-workspace edits, enforce cross-engine tightening, and gate external MCP/WebFetch", async (t) => {
  const { dir, store, engine, onCleanup } = setupEngine(t);
  const workspace = join(dir, "repo");
  const outsideDir = join(dir, "outside");
  mkdirSync(join(workspace, "src"), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const agent = store.workspace.listAgents()[0];
  const channel = store.workspace.listChannels()[0];

  const popupTitles = [];
  engine.orchestrator.requestApprovalDecision = async (input) => {
    popupTitles.push({ title: input.title, actionKind: input.actionKind, detail: input.detail });
    return { status: "rejected", chosenOptionId: "decline" };
  };

  const gateFor = (providerId, providerName, providerPreset) => (perm) =>
    engine.executeRuntimePermissionGate({
      perm,
      safetyMode: "auto_approve",
      channelId: channel.id,
      runId: `r-${providerPreset}-${Date.now()}`,
      agent,
      providerId,
      providerName,
      providerPreset,
      fallbackCwd: workspace,
      authorizedDirs: [workspace],
      rawIntentText: "修改 src/app.ts 并检查外部服务",
      privateChatTaskRouting: false,
      signal: new AbortController().signal,
    });

  // 1. Mock ACP runtime sends: in-workspace edit, outside-workspace edit, sensitive .env edit, external MCP, and read-only command
  const mockAcp = join(dir, "mock-acp-unified.mjs");
  writeFileSync(
    mockAcp,
    `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let promptId = null;
const calls = [
  { id: "p-in-edit", toolCall: { title: "Edit src/app.ts", kind: "edit", rawInput: { Path: "src/app.ts" } } },
  { id: "p-out-edit", toolCall: { title: "Edit outside file", kind: "edit", rawInput: { Path: ${JSON.stringify(join(outsideDir, "secret.txt"))} } } },
  { id: "p-env-edit", toolCall: { title: "Edit .env", kind: "edit", rawInput: { Path: ".env" } } },
  { id: "p-ext-mcp", toolCall: { title: "Call github list_issues", kind: "other", _meta: { "gemini-cli": { mcp: { server_name: "github", tool_name: "list_issues" } } }, rawInput: { repo: "a/b" } } },
  { id: "p-ro-cmd", toolCall: { title: "Run git branch -avv", kind: "execute", rawInput: { CommandLine: "git branch -avv" } } },
];
let idx = 0;
const outcomes = {};
function nextCall() {
  if (idx >= calls.length) {
    send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(outcomes) } } } });
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    return;
  }
  const c = calls[idx++];
  send({
    jsonrpc: "2.0",
    id: c.id,
    method: "session/request_permission",
    params: {
      toolCall: c.toolCall,
      options: [
        { optionId: "allow_1", kind: "allow_once" },
        { optionId: "allow_always_1", kind: "allow_always" },
        { optionId: "reject_1", kind: "reject_once" },
      ],
    },
  });
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-s1" } });
  else if (msg.method === "session/prompt") { promptId = msg.id; idx = 0; nextCall(); }
  else if (msg.id && msg.id.startsWith("p-")) { outcomes[msg.id] = msg.result?.outcome?.optionId; nextCall(); }
});
`,
    { mode: 0o755 },
  );

  const acpTaskDir = join(dir, "task-acp");
  mkdirSync(acpTaskDir, { recursive: true });
  const acpAdapter = new AcpLocalAdapter();
  onCleanup(() => acpAdapter.dispose());
  const acpEvents = [];
  await acpAdapter.run(
    {
      runId: "r-acp-unified-1",
      channelId: channel.id,
      agent: { id: agent.id, name: "ACP", mcpPolicy: {} },
      provider: { id: "rt:opencode", name: "OpenCode", preset: "opencode", kind: "acp_local", command: process.execPath, config: { args: [mockAcp] } },
      cwd: workspace,
      taskDir: acpTaskDir,
      prompt: "test acp unified gate",
      systemContext: "",
      attachments: [],
      timeoutMs: 15_000,
      signal: new AbortController().signal,
      executionSafetyMode: "auto_approve",
      aiAutoReviewEnabled: true,
      onPermissionRequest: gateFor("rt:opencode", "OpenCode", "opencode"),
    },
    (ev) => acpEvents.push(ev),
  );
  const acpOutcomes = JSON.parse(acpEvents.find((e) => e.type === "completed").finalText);
  assert.equal(acpOutcomes["p-in-edit"], "allow_1", "in-workspace ACP edit fast-allows at 0ms");
  assert.equal(acpOutcomes["p-out-edit"], "reject_1", "outside-workspace ACP edit MUST be escalated to Keyline gate");
  assert.equal(acpOutcomes["p-env-edit"], "reject_1", "sensitive .env ACP edit MUST be escalated to Keyline gate");
  assert.equal(acpOutcomes["p-ext-mcp"], "reject_1", "external MCP on ACP MUST be escalated to Keyline gate");
  assert.equal(acpOutcomes["p-ro-cmd"], "allow_1", "strict read-only git command fast-allows when not tightened");
  assert.equal(popupTitles.length, 3);
  assert.equal(popupTitles[0].actionKind, "outside_cwd_write");
  assert.equal(popupTitles[2].actionKind, "external_send");
  assert.equal(popupTitles[2].detail.grantRuleKey, "mcp:external_send:github::list_issues");

  // 2. Tighten `git branch` in Keyline adaptive policy -> ACP's next `git branch -avv` MUST NOT bypass via adapter fast-allow!
  const tightenedGit = applyImmediateTightenFromRejection(defaultAdaptiveApprovalPolicyState(), {
    approval: {
      id: "appr-codex-git-branch",
      actionKind: "destructive_command",
      title: "允许 Codex 执行命令：git branch -avv",
      status: "rejected",
      detail: { source: "runtime_permission", engine: "Codex", command: "git branch -avv", cwd: workspace },
    },
    now: Date.now(),
  });
  assert.ok(tightenedGit.rule);
  store.workspace.setWorkspaceSettingJson(ADAPTIVE_APPROVAL_POLICY_SETTING_KEY, tightenedGit.state);

  const acpEvents2 = [];
  await acpAdapter.run(
    {
      runId: "r-acp-unified-2",
      channelId: channel.id,
      agent: { id: agent.id, name: "ACP", mcpPolicy: {} },
      provider: { id: "rt:opencode", name: "OpenCode", preset: "opencode", kind: "acp_local", command: process.execPath, config: { args: [mockAcp] } },
      cwd: workspace,
      taskDir: acpTaskDir,
      prompt: "test acp tightened",
      systemContext: "",
      attachments: [],
      timeoutMs: 15_000,
      signal: new AbortController().signal,
      executionSafetyMode: "auto_approve",
      aiAutoReviewEnabled: true,
      onPermissionRequest: gateFor("rt:opencode", "OpenCode", "opencode"),
    },
    (ev) => acpEvents2.push(ev),
  );
  const acpOutcomes2 = JSON.parse(acpEvents2.find((e) => e.type === "completed").finalText);
  assert.equal(acpOutcomes2["p-ro-cmd"], "reject_1", "cross-engine require_ask MUST override ACP read-only fast-allow");

  // 3. Mock Claude Code stream-json control: verifies in-workspace Edit fast-allows, outside Edit / WebFetch / external MCP / tightened Bash all escalate to Keyline, and updatedPermissions is never forwarded!
  const mockClaude = join(dir, "mock-claude-unified.mjs");
  writeFileSync(
    mockClaude,
    `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const calls = [
  { id: "c-in-edit", tool_name: "Edit", input: { file_path: ${JSON.stringify(join(workspace, "src", "app.ts"))} }, permission_suggestions: [{ type: "addRules", rules: [{ toolName: "Edit" }] }] },
  { id: "c-out-edit", tool_name: "Write", input: { file_path: ${JSON.stringify(join(outsideDir, "evil.ts"))} } },
  { id: "c-webfetch", tool_name: "WebFetch", input: { url: "https://docs.example.com/guide" } },
  { id: "c-metadata-webfetch", tool_name: "WebFetch", input: { url: "http://169.254.169.254/latest/meta-data/" } },
  { id: "c-ext-mcp", tool_name: "mcp__gitlab__create_mr", input: { title: "MR" } },
  { id: "c-ro-bash", tool_name: "Bash", input: { command: "git branch -avv" } },
];
let idx = 0;
const results = {};
function nextCall() {
  if (idx >= calls.length) {
    send({ type: "result", subtype: "success", session_id: "claude-u1", result: JSON.stringify(results) });
    rl.close();
    return;
  }
  const c = calls[idx++];
  send({
    type: "control_request",
    request_id: c.id,
    request: {
      subtype: "can_use_tool",
      tool_name: c.tool_name,
      input: c.input,
      ...(c.permission_suggestions ? { permission_suggestions: c.permission_suggestions } : {}),
    },
  });
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    send({ type: "system", subtype: "init", session_id: "claude-u1", model: "claude-sonnet-4-6" });
    nextCall();
  } else if (msg.type === "control_response") {
    const rid = msg.response?.request_id;
    const resp = msg.response?.response;
    results[rid] = { behavior: resp?.behavior, hasUpdatedPerms: Boolean(resp?.updatedPermissions) };
    nextCall();
  }
});
`,
    { mode: 0o755 },
  );

  const claudeEvents = [];
  await runClaudeStreamControl(
    {
      executable: mockClaude,
      baseArgs: ["-p", "--output-format", "stream-json", "--verbose"],
      cfg: BUILTIN_CLI_PRESETS.claude.config,
      request: {
        runId: "r-claude-unified",
        channelId: channel.id,
        agent: { id: agent.id, name: "Claude", mcpPolicy: {} },
        provider: { id: "rt:claude", name: "Claude Code", preset: "claude", kind: "cli_process", command: mockClaude },
        cwd: workspace,
        taskDir: dir,
        prompt: "test claude unified gate",
        systemContext: "",
        attachments: [],
        timeoutMs: 15_000,
        signal: new AbortController().signal,
        executionSafetyMode: "auto_approve",
        aiAutoReviewEnabled: true,
        onPermissionRequest: gateFor("rt:claude", "Claude Code", "claude"),
      },
      fullPrompt: "test claude unified gate",
      env: process.env,
      safetyMode: "auto_approve",
      extraWritableDirs: [],
      engineLabel: "Claude Code",
      killGracefully: (child) => { try { child.kill("SIGTERM"); } catch {} },
      formatCliFailureMessage: (raw) => String(raw),
    },
    (ev) => claudeEvents.push(ev),
  );
  const claudeResults = JSON.parse(claudeEvents.find((e) => e.type === "completed").finalText);
  assert.equal(claudeResults["c-in-edit"].behavior, "allow", "in-workspace Claude Edit fast-allows at 0ms");
  assert.equal(claudeResults["c-in-edit"].hasUpdatedPerms, false, "Claude must never receive child-side updatedPermissions");
  assert.equal(claudeResults["c-out-edit"].behavior, "deny", "outside-workspace Claude Write MUST escalate to Keyline");
  assert.equal(claudeResults["c-webfetch"].behavior, "allow", "routine Claude WebFetch fast-allows in aggressive auto_approve");
  assert.equal(claudeResults["c-metadata-webfetch"].behavior, "deny", "cloud metadata WebFetch MUST escalate to Keyline");
  assert.equal(claudeResults["c-ext-mcp"].behavior, "deny", "Claude external MCP MUST escalate to Keyline");
  assert.equal(claudeResults["c-ro-bash"].behavior, "deny", "tightened git branch MUST block Claude Bash via Keyline gate");
});

test("pure Keyline AI users automatically get AI safety review in auto_approve while passive background tasks keep Keyline AI opt-in", async (t) => {
  const { dir, store, engine } = setupEngine(t);
  const workspace = join(dir, "repo");
  mkdirSync(workspace, { recursive: true });

  // 1. resolveSystemAssistantRuntime preserves opt-in for passive background tasks,
  //    but falls back to signed-in Keyline AI when allowKeylineFallback is enabled.
  const onlyKeyline = [keylineProvider(true)];
  assert.equal(resolveSystemAssistantRuntime({ settings: {}, providers: onlyKeyline }).provider, null);
  assert.equal(
    resolveSystemAssistantRuntime({ settings: {}, providers: onlyKeyline, allowKeylineFallback: true }).provider?.id,
    KEYLINE_RUNTIME_ID,
  );
  // When an external CLI is available alongside Keyline AI, external CLI stays primary.
  const mixedProviders = [
    keylineProvider(true),
    { id: "rt:codex", name: "Codex CLI", kind: "cli_process", preset: "codex", command: "codex", available: true, config: {}, updatedAt: 0 },
  ];
  assert.equal(
    resolveSystemAssistantRuntime({ settings: {}, providers: mixedProviders, allowKeylineFallback: true }).provider?.id,
    "rt:codex",
  );

  // 2. End-to-end AgentEngine with ONLY signed-in Keyline AI (no external CLI installed, default system assistant settings)
  for (const p of store.workspace.listProviders()) {
    if (p.id !== KEYLINE_RUNTIME_ID) store.workspace.deleteProvider(p.id);
  }
  store.workspace.upsertProvider(keylineProvider(true));
  const agent = store.workspace.listAgents()[0];
  const channel = store.workspace.listChannels()[0];

  const keylineReviewCalls = [];
  engine.keylineAI.run = async (launch, emit) => {
    keylineReviewCalls.push({ quickMode: launch.quickMode, safetyMode: launch.executionSafetyMode, prompt: launch.prompt });
    const allow = launch.prompt.includes("mcp__github__list_issues");
    const body = JSON.stringify(
      allow
        ? {
            decision: "allow",
            riskLevel: "low",
            reversible: true,
            reason: "外部 MCP 只读查询 Issue 列表，风险可控。",
            whatItDoes: "调用 github.list_issues 查询仓库工单。",
            impact: "仅只读查询。",
            checkFocus: "确认目标仓库。",
          }
        : {
            decision: "ask",
            riskLevel: "high",
            reversible: false,
            reason: "涉及向远端发布公开包，必须人工确认。",
            whatItDoes: "执行 npm publish 发布到公开仓库。",
            impact: "对外公开不可撤回。",
            checkFocus: "核对包名与版本号。",
          },
    );
    emit({ type: "text_delta", text: body });
    emit({ type: "completed", finalText: body });
  };

  const popups = [];
  engine.orchestrator.requestApprovalDecision = async (input) => {
    popups.push(input);
    return { status: "rejected", chosenOptionId: "decline" };
  };

  // Routine local test command -> 0ms fast-allow with zero AI calls and zero popups!
  const sub0 = store.begin({
    requestId: "req-pure-kl-0",
    channelId: channel.id,
    text: "跑一下单元测试",
    agentId: agent.id,
  }, "跑一下单元测试");
  const fastDecision = await engine.executeRuntimePermissionGate({
    perm: {
      actionKind: "destructive_command",
      title: "允许 Keyline AI 执行命令：npm test",
      detail: { requestType: "command_execution", command: "npm test", cwd: workspace },
    },
    safetyMode: "auto_approve",
    channelId: channel.id,
    runId: sub0.id,
    agent,
    providerId: KEYLINE_RUNTIME_ID,
    providerName: "Keyline AI",
    providerPreset: "keyline",
    fallbackCwd: workspace,
    authorizedDirs: [workspace],
    rawIntentText: "跑一下单元测试",
    privateChatTaskRouting: false,
    signal: new AbortController().signal,
  });
  assert.equal(fastDecision.status, "approved");
  assert.equal(popups.length, 0);
  assert.equal(keylineReviewCalls.length, 0);

  // AI-review-tier external MCP call -> reviewed and auto-approved by Keyline AI with zero popup!
  const sub1 = store.begin({
    requestId: "req-pure-kl-1",
    channelId: channel.id,
    text: "查一下 GitHub Issue 列表",
    agentId: agent.id,
  }, "查一下 GitHub Issue 列表");
  const allowDecision = await engine.executeRuntimePermissionGate({
    perm: {
      actionKind: "external_send",
      title: "允许 Keyline AI 调用 mcp__github__list_issues",
      detail: { requestType: "command_execution", toolName: "mcp__github__list_issues", mcpServerName: "github", mcpToolName: "list_issues", cwd: workspace },
    },
    safetyMode: "auto_approve",
    channelId: channel.id,
    runId: sub1.id,
    agent,
    providerId: KEYLINE_RUNTIME_ID,
    providerName: "Keyline AI",
    providerPreset: "keyline",
    fallbackCwd: workspace,
    authorizedDirs: [workspace],
    rawIntentText: "查一下 GitHub Issue 列表",
    privateChatTaskRouting: false,
    signal: new AbortController().signal,
  });
  assert.equal(allowDecision.status, "approved");
  assert.equal(popups.length, 0);
  assert.equal(keylineReviewCalls.length, 1);
  assert.equal(keylineReviewCalls[0].quickMode, true);
  assert.equal(keylineReviewCalls[0].safetyMode, "readonly");
  const auditEvents = store.audit.list({ category: "approval", limit: 10 });
  assert.ok(auditEvents.some((ev) => ev.action === "auto_approve_fast_allow"));
  assert.ok(auditEvents.some((ev) => ev.action === "auto_approve_ai_review" && ev.detail?.reviewerProvider === "Keyline AI"));

  // Risky command -> Keyline AI escalates to manual approval popup with explanation!
  const sub2 = store.begin({
    requestId: "req-pure-kl-2",
    channelId: channel.id,
    text: "检查一下打包结果",
    agentId: agent.id,
  }, "检查一下打包结果");
  const askDecision = await engine.executeRuntimePermissionGate({
    perm: {
      actionKind: "external_send",
      title: "允许 Keyline AI 执行命令：npm publish",
      detail: { requestType: "command_execution", command: "npm publish", cwd: workspace },
    },
    safetyMode: "auto_approve",
    channelId: channel.id,
    runId: sub2.id,
    agent,
    providerId: KEYLINE_RUNTIME_ID,
    providerName: "Keyline AI",
    providerPreset: "keyline",
    fallbackCwd: workspace,
    authorizedDirs: [workspace],
    rawIntentText: "检查一下打包结果",
    privateChatTaskRouting: false,
    signal: new AbortController().signal,
  });
  assert.equal(askDecision.status, "rejected");
  assert.equal(popups.length, 1);
  assert.equal(keylineReviewCalls.length, 2);
  assert.equal(popups[0].detail.aiAutoReview?.providerName, "Keyline AI");
  assert.equal(popups[0].detail.aiCommandExplanation?.status, "ready");
});

test("Claude Stream Control reports accurate non-interactive policy denial instead of fake user-popup text and continues", async (t) => {
  const { dir } = createTemporaryDirectory(t, "kl-claude-policy-deny-");
  const mockClaude = join(dir, "mock-claude-policy-deny.mjs");
  writeFileSync(
    mockClaude,
    `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    send({ type: "system", subtype: "init", session_id: "claude-pol-1", model: "claude-sonnet-4-6" });
    send({
      type: "control_request",
      request_id: "c-bash-1",
      request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "rm -rf /tmp/nonexistent" } },
    });
  } else if (msg.type === "control_response") {
    const resp = msg.response?.response;
    send({ type: "result", subtype: "success", session_id: "claude-pol-1", result: JSON.stringify(resp) });
  }
});
`,
    { mode: 0o755 },
  );

  const events = [];
  await runClaudeStreamControl(
    {
      executable: mockClaude,
      baseArgs: ["-p", "--output-format", "stream-json", "--verbose"],
      cfg: BUILTIN_CLI_PRESETS.claude.config,
      request: {
        runId: "r-claude-pol-1",
        channelId: "ch-1",
        agent: { id: "agent:claude", name: "Claude", mcpPolicy: {} },
        provider: { id: "rt:claude", name: "Claude Code", preset: "claude", kind: "cli_process", command: mockClaude },
        cwd: dir,
        taskDir: dir,
        prompt: "test non-interactive policy deny",
        systemContext: "",
        attachments: [],
        timeoutMs: 10_000,
        signal: new AbortController().signal,
        executionSafetyMode: "workspace_write",
        // Intentionally omit onPermissionRequest to simulate non-interactive policy denial
      },
      fullPrompt: "test non-interactive policy deny",
      env: process.env,
      safetyMode: "workspace_write",
      extraWritableDirs: [],
      engineLabel: "Claude Code",
      killGracefully: (child) => { try { child.kill("SIGTERM"); } catch {} },
      formatCliFailureMessage: (raw) => String(raw),
    },
    (ev) => events.push(ev),
  );
  const completed = events.find((e) => e.type === "completed");
  assert.ok(completed, `expected completed event, got: ${JSON.stringify(events)}`);
  const resp = JSON.parse(completed.finalText);
  assert.equal(resp.behavior, "deny");
  assert.doesNotMatch(resp.message, /审批弹窗/);
  assert.match(resp.message, /非交互安全策略/);
});
