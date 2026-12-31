import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildMcpCatalogForGrant } from "./mcp/tool-catalog.ts";
import { classifyKeylineNativeMcpPermission } from "./runtime-permissions.ts";
import { BUILTIN_SLASH_COMMANDS, parseMatterReviewInstruction } from "./composer-commands.ts";
import { AgentStore } from "./store.ts";
import { DEFAULT_CHANNEL_ID } from "./protocol.ts";
import { classifyToolExecution } from "./execution-trace.ts";
import {
  compactSubagentProgressPayload,
  isSubagentToolName,
  parseSubagentProgressPayload,
} from "./subagent-protocol.ts";
import {
  ANTIGRAVITY_DEFAULT_SYNC_WAIT_SEC,
  defaultSyncWaitSecForCaller,
  inspectSubagentPaths,
  normalizePiSubagentInput,
  normalizeRunEngineSubagentInput,
  resolveSubagentPath,
  resolveSubagentTargetProvider,
  resolveSubagentWorkingDirectory,
  runIsolatedEngineSubagent,
} from "./subagent-runner.ts";
import {
  AsyncSubagentManager,
  buildAsyncSubagentTriggerLabel,
  buildAsyncSubagentWakeupPrompt,
} from "./async-subagent-manager.ts";
import {
  PI_SUBAGENT_MAX_CONCURRENCY,
  PiSubagentConcurrencyGate,
  buildPiSubagentDirectTools,
  resolveKeylineSubagentModel,
  runInProcessPiSubagent,
} from "./pi-subagent.ts";
import { KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

function makeMockGrant(overrides = {}) {
  return {
    token: "tok-test",
    runId: "run-parent-1",
    channelId: "ch-1",
    agentId: "agent-1",
    runtimeProviderId: "rt:claude",
    taskId: "task-1",
    rootTaskId: "task-1",
    role: "owner",
    agent: {
      id: "agent-1",
      orgId: "org-1",
      name: "幕僚长",
      runtimeProviderId: "rt:claude",
      executionSafetyMode: "workspace_write",
      mcpPolicy: {
        team: true,
        artifacts: true,
        extensions: false,
        memoryRead: true,
        memoryWrite: true,
        partnerAdmin: false,
      },
    },
    taskDir: tmpdir(),
    cwd: tmpdir(),
    externalTrustScope: "owner",
    ...overrides,
  };
}

function makeMockMcpCtx(providers = []) {
  const list = providers.length > 0 ? providers : [
    { id: "rt:claude", name: "Claude Code CLI", preset: "claude", kind: "cli_process", command: "claude", available: true },
    { id: "rt:codex", name: "Codex CLI", preset: "codex", kind: "cli_process", command: "codex", available: true },
    { id: KEYLINE_RUNTIME_ID, name: "Keyline AI", preset: "keyline", kind: "acp_local", command: "builtin:keyline", available: true },
  ];
  return {
    store: {
      workspace: {
        listProviders: () => list,
        findProvider: (id) => list.find((p) => p.id === id),
        resolveAgentMcpServers: () => [],
      },
      background: {
        findTask: () => undefined,
      },
      connectors: {
        listBindingsForAgent: () => [],
        listChannelLinksForAgent: () => [],
      },
      skills: {
        listEffectiveSkillsForAgent: () => [],
      },
    },
    callbacks: {
      hostCall: async () => ({}),
      onTaskCreated: () => {},
      onMailSent: () => {},
      onSubmitReview: () => {},
      requestApproval: async () => "approved",
      listRunningAgentCounts: () => ({}),
    },
    assertActiveGrant: () => {},
    skillTemplateVars: () => ({}),
    syncPartnerSkills: () => ({}),
    refreshRunGrantAgent: () => {},
  };
}

test("Plan A tool exposure: external CLI sees run_engine_subagent only (never subagent); Keyline AI sees both; nested subagent sees neither", () => {
  const ctx = makeMockMcpCtx();

  // 1. External CLI normal & focused coding turn
  const extCatalog = buildMcpCatalogForGrant(makeMockGrant(), ctx);
  assert.ok(extCatalog.exposedTools.some((t) => t.name === "run_engine_subagent"), "external CLI must expose run_engine_subagent");
  assert.equal(extCatalog.authorizedTools.has("subagent"), false, "external CLI must NEVER see Keyline AI native subagent");
  assert.equal(extCatalog.authorizedTools.has("independent_verify"), false, "independent_verify must be removed from default catalog");
  assert.equal(extCatalog.authorizedTools.has("engine_handoff"), false, "engine_handoff must be removed from default catalog");

  const runEngineDesc = extCatalog.authorizedTools.get("run_engine_subagent");
  assert.deepEqual(runEngineDesc.inputSchema.required, ["prompt"]);
  assert.ok("engine" in runEngineDesc.inputSchema.properties, "engine remains optional override");
  assert.ok("taskKind" in runEngineDesc.inputSchema.properties, "taskKind is exposed for unified routing");

  const focusedCatalog = buildMcpCatalogForGrant(makeMockGrant({ hotContext: { focusedCoding: true } }), ctx);
  assert.ok(
    focusedCatalog.exposedTools.some((t) => t.name === "run_engine_subagent"),
    "run_engine_subagent must remain directly exposed in focusedCoding mode",
  );

  // 2. Keyline AI (`piHostMode: "local"`)
  const piCatalog = buildMcpCatalogForGrant(makeMockGrant({
    runtimeProviderId: KEYLINE_RUNTIME_ID,
    piHostMode: "local",
  }), ctx);
  assert.ok(piCatalog.exposedTools.some((t) => t.name === "subagent"), "Keyline AI must expose native subagent");
  assert.ok(piCatalog.exposedTools.some((t) => t.name === "run_engine_subagent"), "Keyline AI must also expose run_engine_subagent");
  const piSubDesc = piCatalog.authorizedTools.get("subagent");
  assert.deepEqual(piSubDesc.inputSchema.required, ["prompt"]);
  assert.equal("engine" in piSubDesc.inputSchema.properties, false, "Keyline AI native subagent must not have an engine field");

  // 3. Nested subagent (`piSubagentDepth > 0`) cannot recurse
  const nestedCatalog = buildMcpCatalogForGrant(makeMockGrant({
    runtimeProviderId: KEYLINE_RUNTIME_ID,
    piHostMode: "local",
    piSubagentDepth: 1,
  }), ctx);
  assert.equal(nestedCatalog.authorizedTools.has("subagent"), false, "nested subagent must not see subagent");
  assert.equal(nestedCatalog.authorizedTools.has("run_engine_subagent"), false, "nested subagent must not see run_engine_subagent");

  // 4. Non-owner external trust scope gets neither
  const untrustedCatalog = buildMcpCatalogForGrant(makeMockGrant({ externalTrustScope: "external_peer" }), ctx);
  assert.equal(untrustedCatalog.authorizedTools.has("run_engine_subagent"), false);
  assert.equal(untrustedCatalog.authorizedTools.has("subagent"), false);
});

test("Input normalization & provider resolution enforce required fields and bounds", () => {
  assert.throws(() => normalizeRunEngineSubagentInput({ engine: "codex" }), /prompt/);
  assert.throws(() => normalizePiSubagentInput({}), /prompt/);

  const autoNorm = normalizeRunEngineSubagentInput({
    prompt: "Review diff",
    taskKind: "code_review",
  });
  assert.equal(autoNorm.engine, undefined);
  assert.equal(autoNorm.taskKind, "code_review");
  assert.equal(normalizeRunEngineSubagentInput({ engine: "auto", prompt: "Search logs" }).engine, undefined);

  const norm = normalizeRunEngineSubagentInput({
    engine: "codex",
    prompt: "Check auth module",
    title: "核查认证模块",
    timeoutSec: 9999,
  });
  assert.equal(norm.engine, "codex");
  assert.equal(norm.readOnly, true);
  assert.equal(norm.timeoutSec, 900);

  const providers = [
    { id: "rt:codex", name: "Codex CLI", preset: "codex", kind: "cli_process", command: "codex", available: true },
    { id: "rt:agy", name: "Antigravity CLI", preset: "agy", kind: "cli_process", command: "agy", available: true },
  ];
  assert.equal(resolveSubagentTargetProvider(providers, "codex")?.id, "rt:codex");
  assert.equal(resolveSubagentTargetProvider(providers, "agy")?.id, "rt:agy");
  assert.equal(resolveSubagentTargetProvider(providers, "antigravity")?.id, "rt:agy");
});

test("Permissions classifier fast-allows readOnly subagent calls and guards write calls in readonly mode", () => {
  assert.equal(
    classifyKeylineNativeMcpPermission("mcp__keyline__run_engine_subagent", "readonly", { engine: "codex", prompt: "inspect", readOnly: true })?.decision,
    "allow",
  );
  assert.equal(
    classifyKeylineNativeMcpPermission("mcp__keyline__run_engine_subagent", "readonly", { engine: "codex", prompt: "edit", readOnly: false })?.decision,
    "reject",
  );
  assert.equal(
    classifyKeylineNativeMcpPermission("mcp__keyline__run_engine_subagent", "workspace_write", { engine: "codex", prompt: "edit", readOnly: false })?.decision,
    "allow",
  );
  assert.equal(
    classifyKeylineNativeMcpPermission("subagent", "readonly", { prompt: "search" }, true)?.decision,
    "allow",
  );
  assert.equal(
    classifyKeylineNativeMcpPermission("subagent", "readonly", { prompt: "edit", readOnly: false }, true)?.decision,
    "reject",
  );
});

test("Phase 1 isolated external subagent: streams live steps, isolates mcp/session, records usage, and aborts on parent stop", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "keyline-subagent-p1-"));
  const dataDir = mkdtempSync(join(tmpdir(), "keyline-subagent-data-"));
  try {
    writeFileSync(join(workDir, "sample.ts"), "export const x = 1;\n", "utf8");
    const targetProvider = {
      id: "rt:codex",
      name: "Codex CLI",
      preset: "codex",
      kind: "cli_process",
      command: "codex",
      available: true,
    };
    const grant = makeMockGrant({ cwd: workDir });

    // 1. Happy path with live steps & usage
    const progressEvents = [];
    const recordedUsages = [];
    let touchCount = 0;
    let capturedLaunch = null;

    const fakeAdapter = {
      kind: "cli_process",
      async run(req, emit) {
        capturedLaunch = req;
        emit({ type: "thinking", detail: "先检查 sample.ts 的导出结构" });
        emit({ type: "tool_start", id: "t1", name: "read_file", input: JSON.stringify({ path: "sample.ts" }) });
        emit({ type: "tool_end", id: "t1", name: "read_file", status: "completed", output: "export const x = 1;" });
        emit({ type: "text_delta", text: "检查通过：无风险。" });
        emit({ type: "usage", usage: { inputTokens: 1200, outputTokens: 280, model: "gpt-5.4-runtime" } });
        emit({ type: "completed", finalText: "检查通过：sample.ts 仅导出常量 x = 1，无异常。" });
      },
    };

    const result = await runIsolatedEngineSubagent({
      dataDir,
      grant,
      input: normalizeRunEngineSubagentInput({
        engine: "codex",
        prompt: "检查 sample.ts",
        title: "核查 sample.ts",
        model: "gpt-5.4",
        paths: ["sample.ts"],
      }),
      targetProvider,
      resolvedAgent: grant.agent,
      resolvedModel: "gpt-5.4",
      effectiveSafetyMode: "workspace_write",
      adapter: fakeAdapter,
      documents: [],
      touchRunTimeout: () => { touchCount += 1; },
      onProgress: (payload, headline) => progressEvents.push({ payload, headline }),
      onRecordUsage: (entry) => recordedUsages.push(entry),
    });

    assert.equal(result.ok, true);
    assert.equal(result.executionPath, "external_adapter");
    assert.equal(result.providerId, "rt:codex");
    assert.equal(result.model, "gpt-5.4-runtime");
    assert.match(result.output, /检查通过/);
    assert.ok(touchCount >= 5, "each child event must renew parent run timeout");
    assert.equal(capturedLaunch.mcpEndpoint, undefined, "isolated child must not receive mcpEndpoint (prevents recursion)");
    assert.equal(capturedLaunch.resumeSessionId, undefined, "isolated child must not touch parent session");
    assert.equal(capturedLaunch.executionSafetyMode, "readonly");
    assert.equal(capturedLaunch.agent.mcpPolicy.team, false);
    assert.equal(recordedUsages.length, 1);
    assert.equal(recordedUsages[0].providerId, "rt:codex");
    assert.equal(recordedUsages[0].model, "gpt-5.4-runtime");
    assert.equal(recordedUsages[0].usage.inputTokens, 1200);
    const finalSnapshot = progressEvents.at(-1)?.payload;
    assert.equal(finalSnapshot?.status, "completed");
    assert.equal(finalSnapshot?.model, "gpt-5.4-runtime");
    assert.ok(finalSnapshot?.steps.some((s) => s.name === "read_file" && s.status === "completed"));

    // 2. Parent abort cancels child immediately
    const parentAbort = new AbortController();
    let childAborted = false;
    const hangingAdapter = {
      kind: "cli_process",
      async run(req) {
        await new Promise((resolve) => {
          req.signal.addEventListener("abort", () => {
            childAborted = true;
            resolve();
          }, { once: true });
        });
      },
    };
    const abortPromise = runIsolatedEngineSubagent({
      dataDir,
      grant,
      input: normalizeRunEngineSubagentInput({ engine: "codex", prompt: "long run" }),
      targetProvider,
      resolvedAgent: grant.agent,
      effectiveSafetyMode: "workspace_write",
      adapter: hangingAdapter,
      documents: [],
      parentSignal: parentAbort.signal,
      touchRunTimeout: () => {},
      onProgress: () => {},
    });
    setTimeout(() => parentAbort.abort(), 25);
    await assert.rejects(abortPromise, /已停止|已取消/);
    assert.equal(childAborted, true);

    // 3. Rejects cwd escaping authorized workspace & rejects write mode when parent is readonly
    const outsideDir = mkdtempSync(join(tmpdir(), "keyline-sub-outside-"));
    try {
      await assert.rejects(
        () => runIsolatedEngineSubagent({
          dataDir,
          grant,
          input: normalizeRunEngineSubagentInput({ engine: "codex", prompt: "read", cwd: outsideDir }),
          targetProvider,
          resolvedAgent: grant.agent,
          effectiveSafetyMode: "workspace_write",
          adapter: fakeAdapter,
          documents: [],
          touchRunTimeout: () => {},
          onProgress: () => {},
        }),
        /工作区/,
      );
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
    await assert.rejects(
      () => runIsolatedEngineSubagent({
        dataDir,
        grant,
        input: normalizeRunEngineSubagentInput({ engine: "codex", prompt: "edit", readOnly: false }),
        targetProvider,
        resolvedAgent: grant.agent,
        effectiveSafetyMode: "readonly",
        adapter: fakeAdapter,
        documents: [],
        touchRunTimeout: () => {},
        onProgress: () => {},
      }),
      /只读安全模式/,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Timeout hardening removes 300s caps across mcp-bridge, runtime-broker, stdio-bridge, and Claude env", () => {
  const bridgeSrc = readFileSync(join(REPO_ROOT, "packages/agent/mcp-bridge.ts"), "utf8");
  assert.match(bridgeSrc, /server\.requestTimeout\s*=\s*0/);

  const brokerSrc = readFileSync(join(REPO_ROOT, "packages/agent/runtime-broker-server.ts"), "utf8");
  assert.match(brokerSrc, /srv\.requestTimeout\s*=\s*0/);

  const stdioBridgeSrc = readFileSync(join(REPO_ROOT, "runtime/mcp-stdio-bridge.mjs"), "utf8");
  assert.match(stdioBridgeSrc, /from "node:http"/);
  assert.doesNotMatch(stdioBridgeSrc, /\bfetch\(/, "mcp-stdio-bridge must avoid undici fetch 300s headersTimeout");

  const adapterSrc = readFileSync(join(REPO_ROOT, "packages/agent/runtime-adapter.ts"), "utf8");
  assert.match(adapterSrc, /MCP_TOOL_TIMEOUT:/);
  assert.match(adapterSrc, /KEYLINE_MCP_TIMEOUT_MS:/);
  const piExtIdx = adapterSrc.indexOf("export function buildPiKeylineBridgeExtensionSource()");
  const piExtSlice = adapterSrc.slice(piExtIdx, piExtIdx + 2400);
  assert.doesNotMatch(piExtSlice, /await\s+fetch\(/, "Pi CLI bridge extension must avoid undici fetch 300s headersTimeout");

  const piToolsSrc = readFileSync(join(REPO_ROOT, "packages/agent/pi-harness-tools.ts"), "utf8");
  assert.match(piToolsSrc, /from "node:http"/);
  assert.doesNotMatch(piToolsSrc, /await fetch\(endpoint\.url/, "Keyline AI PiTools rpc() must avoid undici fetch 300s headersTimeout");
});

test("Store preserves structured subagent progress against CLI toolEnd overwrite and compacts for list projection", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-subagent-store-"));
  const store = new AgentStore(dir);
  try {
    const channels = store.workspace.listChannels();
    const channelId = channels[0].id;
    const agent = store.workspace.listAgents()[0];
    const sub = store.begin({
      requestId: "req-sub-1",
      channelId,
      agentId: agent.id,
      text: "请 Codex 核查代码",
    }, "请 Codex 核查代码");
    const runId = sub.id;

    store.toolStart(runId, "call-codex-1", "mcp__keyline__run_engine_subagent", "Codex · 核查代码", JSON.stringify({
      engine: "codex",
      title: "核查代码",
      prompt: "检查认证模块",
    }));

    const matched = store.findRunningSubagentToolCall(runId, "run_engine_subagent", { engine: "codex", title: "核查代码" });
    assert.equal(matched?.id, "call-codex-1");

    const bigOutput = "详细核查结论：".repeat(120);
    const manySteps = Array.from({ length: 22 }, (_, i) => ({
      id: `s-${i + 1}`,
      kind: "tool",
      name: "read_file",
      label: `读取文件 file-${i + 1}.ts`,
      status: "completed",
      startedAt: 1000 + i * 100,
      finishedAt: 1050 + i * 100,
    }));
    const fullPayload = {
      __keylineSubagent: 1,
      executionPath: "external_adapter",
      providerId: "rt:codex",
      providerName: "Codex",
      providerPreset: "codex",
      model: "gpt-5.4",
      title: "核查代码",
      readOnly: true,
      status: "completed",
      startedAt: 1000,
      finishedAt: 5200,
      durationMs: 4200,
      steps: manySteps,
      output: bigOutput,
    };

    store.updateSubagentProgress(
      runId,
      "call-codex-1",
      "mcp__keyline__run_engine_subagent",
      "Codex · 核查代码",
      JSON.stringify(fullPayload),
      { status: "completed" },
    );

    // Outer CLI tool_end arrives later with raw JSON string — must NOT clobber structured progress
    store.toolEnd(runId, "call-codex-1", "mcp__keyline__run_engine_subagent", undefined, '{"ok":true,"output":"truncated"}');

    const detail = store.toolExecutionDetail(runId, "call-codex-1");
    const parsedDetail = parseSubagentProgressPayload(detail.output);
    assert.ok(parsedDetail, "toolExecutionDetail must return full structured subagent payload");
    assert.equal(parsedDetail.steps.length, 22);
    assert.equal(parsedDetail.output, bigOutput);

    // Compact payload stays valid JSON and marks deferred
    const compacted = compactSubagentProgressPayload(detail.output);
    assert.ok(compacted);
    assert.equal(compacted.deferred, true);
    const parsedCompact = parseSubagentProgressPayload(compacted.compactJson);
    assert.ok(parsedCompact);
    assert.equal(parsedCompact.steps.length, 16);
    assert.ok((parsedCompact.output?.length ?? 0) < bigOutput.length);

    // Execution trace classifies as `subagent` step
    const step = classifyToolExecution({
      id: "call-codex-1",
      name: "mcp__keyline__run_engine_subagent",
      status: "completed",
      output: compacted.compactJson,
      outputDeferred: true,
    }, 1);
    assert.equal(step.kind, "subagent");
    assert.equal(step.subagent?.providerName, "Codex");
    assert.equal(isSubagentToolName("mcp__keyline__run_engine_subagent"), true);
    assert.equal(isSubagentToolName("subagent"), true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 3 Keyline AI subagent: model tiers (inherit/fast/explicit), deterministic direct tools, concurrency cap 4 & write mutex, and shared abort", async () => {
  const catalogModels = [
    { id: "claude-opus-4-6", displayName: "Claude Opus", supportsImages: true, supportsReasoning: true },
    { id: "claude-haiku-4-5", displayName: "Claude Haiku", supportsImages: true, supportsReasoning: false },
    { id: "gemini-2.5-pro", displayName: "Gemini Pro", supportsImages: true, supportsReasoning: true },
    { id: "gemini-2.5-flash", displayName: "Gemini Flash", supportsImages: true, supportsReasoning: true },
  ];

  assert.equal(resolveKeylineSubagentModel(catalogModels, undefined, "claude-opus-4-6", "gemini-2.5-pro").id, "claude-opus-4-6");
  assert.equal(resolveKeylineSubagentModel(catalogModels, "inherit", "claude-opus-4-6", "gemini-2.5-pro").id, "claude-opus-4-6");
  assert.equal(resolveKeylineSubagentModel(catalogModels, "fast", "claude-opus-4-6", "gemini-2.5-pro").id, "claude-haiku-4-5");
  assert.equal(resolveKeylineSubagentModel(catalogModels, "fast", "gemini-2.5-pro", "claude-opus-4-6").id, "gemini-2.5-flash");
  assert.equal(resolveKeylineSubagentModel(catalogModels, "gemini-2.5-pro", "claude-opus-4-6", "claude-opus-4-6").id, "gemini-2.5-pro");
  assert.throws(() => resolveKeylineSubagentModel(catalogModels, "unknown-model", "claude-opus-4-6", "claude-opus-4-6"), /不在当前可用目录/);

  // Direct in-process tools: sorted, readonly subset vs scoped_write
  const workDir = mkdtempSync(join(tmpdir(), "keyline-pisub-work-"));
  try {
    writeFileSync(join(workDir, "alpha.ts"), "export const greeting = 'hello keyline';\n", "utf8");
    const ac = new AbortController();
    const roToolsA = buildPiSubagentDirectTools({ cwd: workDir, readOnly: true, safetyMode: "readonly", signal: ac.signal });
    const roToolsB = buildPiSubagentDirectTools({ cwd: workDir, readOnly: true, safetyMode: "readonly", signal: ac.signal });
    assert.deepEqual(roToolsA.map((t) => t.name), ["glob", "grep", "read_file"]);
    assert.equal(
      JSON.stringify(roToolsA.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))),
      JSON.stringify(roToolsB.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))),
      "readonly direct tool schemas must be byte-stable for prompt cache hits",
    );
    const readTool = roToolsA.find((t) => t.name === "read_file");
    const readRes = await readTool.execute("tc-1", { path: "alpha.ts" }, ac.signal);
    assert.match(readRes.content[0].text, /hello keyline/);

    const rwTools = buildPiSubagentDirectTools({ cwd: workDir, readOnly: false, safetyMode: "workspace_write", signal: ac.signal });
    assert.deepEqual(rwTools.map((t) => t.name), ["apply_patch", "edit_file", "glob", "grep", "read_file"]);

    // Concurrency gate: 3 parallel readonly run concurrently, 6 capped at 4, write runs exclusively
    const gate = new PiSubagentConcurrencyGate(PI_SUBAGENT_MAX_CONCURRENCY);
    assert.equal(PI_SUBAGENT_MAX_CONCURRENCY, 4);
    let current = 0;
    let peak = 0;
    await Promise.all(Array.from({ length: 6 }, () => gate.run(true, undefined, async () => {
      current += 1;
      peak = Math.max(peak, current);
      await new Promise((r) => setTimeout(r, 25));
      current -= 1;
    })));
    assert.equal(peak, 4, "readonly concurrency must fan out up to 4 and cap at 4");

    // 3 concurrent in-process Pi subagents share byte-identical staticSystemPrompt & directTools and record usage
    const grant = makeMockGrant({ runtimeProviderId: KEYLINE_RUNTIME_ID, piHostMode: "local", cwd: workDir });
    const seenPrompts = new Set();
    const seenToolSignatures = new Set();
    const recordedUsages = [];
    const results = await Promise.all([1, 2, 3].map((idx) => runInProcessPiSubagent({
      grant,
      input: normalizePiSubagentInput({ prompt: `检查模块 ${idx}`, title: `并发检索 ${idx}`, model: "fast" }),
      parentModelId: "claude-opus-4-6",
      effectiveSafetyMode: "workspace_write",
      documents: [],
      gate,
      touchRunTimeout: () => {},
      onProgress: () => {},
      onRecordUsage: (entry) => recordedUsages.push(entry),
      runHarness: async ({ staticSystemPrompt, directTools, emit }) => {
        seenPrompts.add(staticSystemPrompt);
        seenToolSignatures.add(JSON.stringify(directTools.map((t) => t.name)));
        emit({ type: "tool_start", id: `g-${idx}`, name: "grep", input: JSON.stringify({ pattern: "greeting" }) });
        await new Promise((r) => setTimeout(r, 20));
        emit({ type: "tool_end", id: `g-${idx}`, name: "grep", status: "completed" });
        emit({ type: "usage", usage: { inputTokens: 400 * idx, outputTokens: 80, model: "claude-haiku-4-5" } });
        emit({ type: "completed", finalText: `分支 ${idx} 完成` });
        return { modelId: "claude-haiku-4-5" };
      },
    })));
    assert.equal(results.length, 3);
    assert.equal(seenPrompts.size, 1, "sibling readonly subagents must share byte-identical static system prompt");
    assert.equal(seenToolSignatures.size, 1, "sibling readonly subagents must share identical sorted tools");
    assert.equal(recordedUsages.length, 3);
    assert.equal(recordedUsages[0].model, "claude-haiku-4-5");
    assert.equal(results[0].executionPath, "in_process_pi");

    // Parent abort stops all parallel in-process subagents simultaneously
    const parentAbort = new AbortController();
    let abortedCount = 0;
    const parallelAborts = [1, 2, 3].map((idx) => runInProcessPiSubagent({
      grant,
      input: normalizePiSubagentInput({ prompt: `阻塞分支 ${idx}` }),
      effectiveSafetyMode: "workspace_write",
      documents: [],
      parentSignal: parentAbort.signal,
      gate,
      touchRunTimeout: () => {},
      onProgress: () => {},
      runHarness: async ({ request }) => {
        await new Promise((resolve) => {
          request.signal.addEventListener("abort", () => {
            abortedCount += 1;
            resolve();
          }, { once: true });
        });
        return { modelId: "claude-haiku-4-5" };
      },
    }));
    setTimeout(() => parentAbort.abort(), 25);
    const settled = await Promise.allSettled(parallelAborts);
    assert.ok(settled.every((s) => s.status === "rejected"));
    assert.equal(abortedCount, 3, "all parallel branches must abort together when parent stops");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("Legacy /review slash command is removed from BUILTIN_SLASH_COMMANDS while historical header parsing stays compatible", () => {
  assert.equal(BUILTIN_SLASH_COMMANDS.some((cmd) => cmd.id === "review"), false);
  const legacy = parseMatterReviewInstruction("[指令 /review：请调用 `independent_verify` 检查]\n核查边界条件");
  assert.equal(legacy.isReview, true);
  assert.equal(legacy.focusText, "核查边界条件");
  assert.equal(parseMatterReviewInstruction("/review 核查边界条件").isReview, false);
});

test("mcp-stdio-bridge.mjs forwards JSON-RPC over node:http without undici fetch timeout", async () => {
  const { createServer } = await import("node:http");
  const { spawn } = await import("node:child_process");

  const srv = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      assert.equal(req.headers.authorization, "Bearer secret-tok");
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { ok: true, method: body.method } }));
    });
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;

  try {
    const child = spawn(process.execPath, [join(REPO_ROOT, "runtime/mcp-stdio-bridge.mjs")], {
      env: {
        ...process.env,
        KEYLINE_MCP_URL: `http://127.0.0.1:${port}/mcp`,
        KEYLINE_MCP_TOKEN: "secret-tok",
        KEYLINE_MCP_TIMEOUT_MS: "960000",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const lines = [];
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) lines.push(JSON.parse(line));
      }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "run_engine_subagent" } }) + "\n");
    child.stdin.end();
    await new Promise((resolve) => child.on("close", resolve));

    assert.equal(lines.length, 2);
    assert.equal(lines[0].result.method, "initialize");
    assert.equal(lines[1].result.method, "tools/call");
  } finally {
    srv.close();
  }
});

test("User manual model switch applies to subsequent turns without altering in-flight runs, while silent oneShotRuntime swap is rejected", async () => {
  const { AgentEngine } = await import("./engine.ts");
  const dir = mkdtempSync(join(tmpdir(), "keyline-lock-engine-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  engine.tickBackground = () => ({ needsConnection: false });
  try {
    const pClaude = store.workspace.upsertProvider({
      id: "rt:claude",
      name: "Claude Code CLI",
      preset: "claude",
      kind: "cli_process",
      command: "claude",
      available: true,
    });
    const pCodex = store.workspace.upsertProvider({
      id: "rt:codex",
      name: "Codex CLI",
      preset: "codex",
      kind: "cli_process",
      command: "codex",
      available: true,
    });
    const channel = store.workspace.listChannels()[0];
    const agent = store.workspace.listAgents()[0];
    const task = store.createBackgroundTask({
      requestId: "req-lock-1",
      title: "手动切模与静默切模边界测试",
      text: "实现功能 A",
      channelId: channel.id,
      assigneeAgentId: agent.id,
      taskKind: "matter",
      runtimeProviderId: pClaude.id,
    });
    // Create an already-running followup turn on Claude + a queued followup turn
    const runningFollowup = store.createBackgroundTask({
      requestId: "req-running-1",
      title: "进行中的轮次",
      text: "正在执行当前改动",
      channelId: channel.id,
      assigneeAgentId: agent.id,
      taskKind: "followup",
      rootTaskId: task.id,
      parentTaskId: task.id,
      runtimeProviderId: pClaude.id,
    });
    store.db.prepare("UPDATE background_tasks SET status = 'running' WHERE id = ?").run(runningFollowup.id);

    const queuedFollowup = store.createBackgroundTask({
      requestId: "req-queued-1",
      title: "后续排队轮次",
      text: "下一轮内容",
      channelId: channel.id,
      assigneeAgentId: agent.id,
      taskKind: "followup",
      rootTaskId: task.id,
      parentTaskId: task.id,
      runtimeProviderId: pClaude.id,
    });

    // 1. User manual matter_set_runtime succeeds even while a turn is running:
    //    applies to root + queued subsequent turns, leaving the already-running turn on Claude intact.
    const switched = await engine.handle("matter_set_runtime", {
      taskId: task.id,
      runtimeProviderId: pCodex.id,
    });
    assert.equal(switched.task.runtimeProviderId, pCodex.id);
    assert.equal(store.background.task(runningFollowup.id).runtimeProviderId, pClaude.id, "in-flight running turn must keep its original model");
    assert.equal(store.background.task(queuedFollowup.id).runtimeProviderId, pCodex.id, "queued subsequent turn must adopt newly selected model");

    // 2. Silent oneShotRuntime single-turn swap is still rejected
    await assert.rejects(
      async () => engine.handle("matter_instruct", {
        taskId: task.id,
        instruction: "帮我检查一下",
        oneShotRuntime: { runtimeProviderId: pClaude.id },
      }),
      /不支持静默单轮换模/,
    );

    // 3. Explicit user model switch on subsequent matter_instruct succeeds
    await engine.handle("matter_instruct", {
      taskId: task.id,
      instruction: "后续内容改回 Claude",
      deliveryMode: "queue",
      runtimeProviderId: pClaude.id,
    });
    assert.equal(store.background.task(task.id).runtimeProviderId, pClaude.id);
    assert.equal(store.background.task(runningFollowup.id).runtimeProviderId, pClaude.id);
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PiSubagentConcurrencyGate prevents writer starvation and drains queued readers when head writer aborts", async () => {
  const gate = new PiSubagentConcurrencyGate(4);
  const events = [];
  let releaseReader1;
  const r1Ready = new Promise((r) => { releaseReader1 = r; });

  // Reader 1 holds a read slot
  const r1 = gate.run(true, undefined, async () => {
    events.push("r1:start");
    await r1Ready;
    events.push("r1:end");
  });
  await new Promise((r) => setTimeout(r, 10));

  // Writer queues behind Reader 1 (waiting for activeReadOnly === 0)
  const writerAbort = new AbortController();
  const w1 = gate.run(false, writerAbort.signal, async () => {
    events.push("w1:start");
  });
  await new Promise((r) => setTimeout(r, 10));

  // Reader 2 arrives AFTER Writer — must NOT jump ahead of queued Writer
  let r2Started = false;
  const r2 = gate.run(true, undefined, async () => {
    r2Started = true;
    events.push("r2:start");
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(r2Started, false, "Reader 2 must wait behind queued Writer to prevent writer starvation");

  // Aborting queued Writer must immediately drain Reader 2 even while Reader 1 is still active
  writerAbort.abort();
  await assert.rejects(w1, /已停止|已取消/);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(r2Started, true, "Aborting head Writer must drain waiting Reader immediately");

  releaseReader1();
  await Promise.all([r1, r2]);
  assert.deepEqual(events, ["r1:start", "r2:start", "r1:end"]);
});

test("Subagent usage_ledger records accumulated usage even on child failure, and execution-trace summarizes subagent steps", async () => {
  const { buildRunTraceDigest, buildRunExecutionTrace, summarizeExecutionTrace } = await import("./execution-trace.ts");
  const workDir = mkdtempSync(join(tmpdir(), "keyline-sub-usage-fail-"));
  const dataDir = mkdtempSync(join(tmpdir(), "keyline-sub-usage-data-"));
  try {
    const grant = makeMockGrant({ cwd: workDir, taskDir: workDir, runtimeProviderId: "rt:claude", piHostMode: false });
    const targetProvider = {
      id: "rt:codex",
      name: "Codex CLI",
      preset: "codex",
      kind: "cli_process",
      command: "codex",
      available: true,
    };
    const recorded = [];
    const failingAdapter = {
      async run(_req, onEvent) {
        onEvent({ type: "usage", usage: { model: "gpt-5.4", inputTokens: 900, outputTokens: 210 } });
        onEvent({ type: "failed", error: "upstream rate limited" });
      },
    };
    await assert.rejects(
      () => runIsolatedEngineSubagent({
        dataDir,
        grant,
        input: normalizeRunEngineSubagentInput({ engine: "codex", prompt: "audit" }),
        targetProvider,
        resolvedAgent: grant.agent,
        effectiveSafetyMode: "workspace_write",
        adapter: failingAdapter,
        documents: [],
        touchRunTimeout: () => {},
        onProgress: () => {},
        onRecordUsage: (rec) => recorded.push(rec),
      }),
      /upstream rate limited/,
    );
    assert.equal(recorded.length, 1, "failed subagent must still persist accumulated usage");
    assert.equal(recorded[0].usage.inputTokens, 900);

    const payload = JSON.stringify({
      __keylineSubagent: 1,
      executionPath: "external_adapter",
      providerId: "rt:codex",
      providerName: "Codex",
      title: "核查安全边界",
      readOnly: true,
      status: "completed",
      startedAt: 1000,
      finishedAt: 6000,
      durationMs: 5000,
      steps: [],
      output: "通过",
    });
    const tools = [
      { id: "tc-sub-1", name: "run_engine_subagent", status: "completed", output: payload, startedAt: 1000, finishedAt: 6000 },
    ];
    const mockRun = {
      id: "run-1",
      status: "completed",
      createdAt: 1000,
      updatedAt: 6000,
      tools,
      thinking: [],
      artifacts: [],
    };
    const trace = buildRunExecutionTrace(mockRun);
    const summary = summarizeExecutionTrace(mockRun, trace);
    assert.match(summary, /协同处理 1 项/);
    const digest = buildRunTraceDigest(tools);
    assert.ok(digest, "buildRunTraceDigest must not drop subagent-only runs");
    assert.equal(digest.otherToolCount, 1);
    assert.ok(digest.highlights.some((h) => h.includes("核查安全边界")));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("resolveSubagentPath resolves relative paths against resolvedCwd first while preserving root fallback and sandbox boundary", () => {
  const rootDir = mkdtempSync(join(tmpdir(), "keyline-sub-path-root-"));
  try {
    const subDir = join(rootDir, ".worktrees", "dev", "Keyline");
    mkdirSync(join(subDir, "src"), { recursive: true });
    writeFileSync(join(subDir, "src", "trace.tsx"), "export {};\n", "utf8");
    writeFileSync(join(rootDir, "root-only.md"), "# root\n", "utf8");

    const grant = makeMockGrant({ cwd: rootDir, taskDir: rootDir, runtimeProviderId: "rt:agy", piHostMode: false });
    const resolvedCwd = resolveSubagentWorkingDirectory(grant, ".worktrees/dev/Keyline");
    assert.equal(resolvedCwd, subDir);

    const checked = inspectSubagentPaths(
      ["src/trace.tsx", ".worktrees/dev/Keyline/src/trace.tsx", "root-only.md", "src/missing.tsx"],
      (raw) => resolveSubagentPath(grant, resolvedCwd, raw),
    );
    const traceEntry = checked.find((p) => p.raw === "src/trace.tsx");
    assert.ok(traceEntry);
    assert.equal(traceEntry.exists, true);
    assert.equal(traceEntry.resolved, join(subDir, "src", "trace.tsx"));

    const rootOnly = checked.find((p) => p.raw === "root-only.md");
    assert.ok(rootOnly);
    assert.equal(rootOnly.exists, true);
    assert.equal(rootOnly.resolved, join(rootDir, "root-only.md"));

    const missing = checked.find((p) => p.raw === "src/missing.tsx");
    assert.ok(missing);
    assert.equal(missing.exists, false);
    assert.equal(missing.resolved, join(subDir, "src", "missing.tsx"));

    // Sandbox escapes must be rejected across absolute, relative traversal, and symlink targets.
    const outsideDir = mkdtempSync(join(tmpdir(), "keyline-sub-path-outside-"));
    try {
      const outsideFile = join(outsideDir, "secret.txt");
      writeFileSync(outsideFile, "secret\n", "utf8");
      const escapeLink = join(subDir, "src", "escape-link.txt");
      symlinkSync(outsideFile, escapeLink);

      assert.throws(() => resolveSubagentPath(grant, subDir, outsideFile), /超出当前任务授权工作区范围/);
      assert.throws(() => resolveSubagentPath(grant, subDir, "../../../../etc/passwd"), /超出当前任务授权工作区范围/);
      assert.throws(() => resolveSubagentPath(grant, rootDir, "../outside.txt"), /超出当前任务授权工作区范围/);
      assert.throws(() => resolveSubagentPath(grant, subDir, "src/escape-link.txt"), /超出当前任务授权工作区范围/);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Store updateSubagentProgress never overwrites terminal failed status with late orphan completion", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "keyline-sub-failed-guard-"));
  const store = new AgentStore(dataDir);
  try {
    const channels = store.workspace.listChannels();
    const channelId = channels[0]?.id ?? DEFAULT_CHANNEL_ID;
    const agent = store.workspace.listAgents()[0];
    const run = store.begin({
      requestId: "req-fail-guard",
      channelId,
      agentId: agent.id,
      text: "check subagent",
    }, "check subagent");
    store.toolStart(run.id, "tc-orphan-1", "run_engine_subagent", "Codex 审核", "{}");
    store.toolEnd(run.id, "tc-orphan-1", "run_engine_subagent", "MCP tool call timed out after 3m0s", "", { status: "failed" });

    const latePayload = JSON.stringify({
      __keylineSubagent: 1,
      executionPath: "external_adapter",
      providerId: "rt:codex",
      providerName: "Codex",
      title: "Codex 审核",
      readOnly: true,
      status: "completed",
      startedAt: 1_000,
      finishedAt: 196_000,
      durationMs: 195_000,
      steps: [],
      output: "late orphan completion",
    });
    store.updateSubagentProgress(run.id, "tc-orphan-1", "run_engine_subagent", "Codex · 审核", latePayload, {
      status: "completed",
    });

    const row = store.db
      .prepare("SELECT status, error, output FROM tool_executions WHERE run_id = ? AND id = ?")
      .get(run.id, "tc-orphan-1");
    assert.equal(row.status, "failed", "late completed progress must NOT overwrite terminal failed status");
    assert.match(String(row.error ?? ""), /timed out after 3m0s/);
    assert.equal(row.output, "");
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Caller disconnect aborts sync subagent and mcp-stdio-bridge aborts in-flight HTTP on notifications/cancelled", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "keyline-sub-abort-work-"));
  const dataDir = mkdtempSync(join(tmpdir(), "keyline-sub-abort-data-"));
  const { createServer } = await import("node:http");
  const { spawn } = await import("node:child_process");

  try {
    const grant = makeMockGrant({ cwd: workDir, taskDir: workDir, runtimeProviderId: "rt:agy", piHostMode: false });
    const targetProvider = {
      id: "rt:codex",
      name: "Codex CLI",
      preset: "codex",
      kind: "cli_process",
      command: "codex",
      available: true,
    };
    const reqAbort = new AbortController();
    let childSawAbort = false;
    const slowAdapter = {
      async run(req) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 5_000);
          req.signal.addEventListener("abort", () => {
            childSawAbort = true;
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
      },
    };
    setTimeout(() => reqAbort.abort(), 35);
    await assert.rejects(
      () => runIsolatedEngineSubagent({
        dataDir,
        grant,
        input: normalizeRunEngineSubagentInput({ engine: "codex", prompt: "long check" }),
        targetProvider,
        resolvedAgent: grant.agent,
        effectiveSafetyMode: "workspace_write",
        adapter: slowAdapter,
        documents: [],
        requestSignal: reqAbort.signal,
        touchRunTimeout: () => {},
        onProgress: () => {},
      }),
      /连接已中断/,
    );
    assert.equal(childSawAbort, true, "child adapter signal must abort immediately on caller disconnect");

    let serverSawClose = false;
    let closeResolve;
    const closedPromise = new Promise((r) => { closeResolve = r; });
    let serverSawCallResolve;
    const serverSawCall = new Promise((r) => { serverSawCallResolve = r; });
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (parsed.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { ok: true } }));
        return;
      }
      if (parsed.method === "notifications/cancelled") {
        res.writeHead(202);
        res.end();
        return;
      }
      res.on("close", () => {
        if (!res.writableEnded) {
          serverSawClose = true;
          closeResolve?.();
        }
      });
      serverSawCallResolve?.();
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const bridgePath = fileURLToPath(new URL("../../runtime/mcp-stdio-bridge.mjs", import.meta.url));
    const child = spawn(process.execPath, [bridgePath], {
      env: {
        ...process.env,
        KEYLINE_MCP_URL: `http://127.0.0.1:${port}/mcp`,
        KEYLINE_MCP_TOKEN: "test-token",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    try {
      const initDonePromise = new Promise((r) => {
        child.stdout.once("data", () => r());
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
      await initDonePromise;
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "run_engine_subagent" } }) + "\n");
      await serverSawCall;
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2, reason: "timeout" } }) + "\n");
      await Promise.race([
        closedPromise,
        new Promise((_, rej) => setTimeout(() => rej(new Error("expected server to see closed socket")), 2_000)),
      ]);
      assert.equal(serverSawClose, true);
    } finally {
      child.kill();
      server.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("AsyncSubagentManager supports fast sync, lossless timeout auto-detach, explicit async, and cancel", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "keyline-sub-dual-work-"));
  const dataDir = mkdtempSync(join(tmpdir(), "keyline-sub-dual-data-"));
  const logDir = join(dataDir, "async-subagents");

  assert.equal(
    defaultSyncWaitSecForCaller({ id: "rt:agy", name: "Antigravity CLI", preset: "agy", kind: "acp_local", command: "agy" }),
    ANTIGRAVITY_DEFAULT_SYNC_WAIT_SEC,
  );
  assert.equal(
    defaultSyncWaitSecForCaller({ id: "rt:codex", name: "Codex CLI", preset: "codex", kind: "cli_process", command: "codex" }),
    undefined,
  );

  const finished = [];
  const stateChanges = [];
  const manager = new AsyncSubagentManager({
    logDir,
    onJobFinished: (snap) => finished.push(snap),
    onJobStateChanged: (snap) => stateChanges.push(snap),
  });

  const grant = makeMockGrant({
    cwd: workDir,
    taskDir: workDir,
    runtimeProviderId: "rt:agy",
    piHostMode: false,
    taskId: "task-1",
    rootTaskId: "matter-1",
  });
  const targetProvider = {
    id: "rt:codex",
    name: "Codex CLI",
    preset: "codex",
    kind: "cli_process",
    command: "codex",
    available: true,
  };

  try {
    const fastAdapter = {
      async run(_req, onEvent) {
        onEvent({ type: "tool_start", id: "t1", name: "read", label: "读取 trace.tsx" });
        onEvent({ type: "tool_end", id: "t1", name: "read", status: "completed" });
        onEvent({ type: "completed", finalText: "快速复核通过" });
      },
    };
    const fastRes = await manager.startOrWait({
      dataDir,
      grant,
      input: normalizeRunEngineSubagentInput({ engine: "codex", title: "快速复核", prompt: "quick check" }),
      targetProvider,
      resolvedAgent: grant.agent,
      effectiveSafetyMode: "workspace_write",
      adapter: fastAdapter,
      documents: [],
      effectiveSyncWaitSec: 5,
      touchRunTimeout: () => {},
      onProgress: () => {},
    });
    assert.equal("output" in fastRes ? fastRes.output : "", "快速复核通过");
    assert.equal(manager.listActiveSummaries().length, 0);
    assert.equal(finished.length, 0);

    let releaseSlow;
    const slowGate = new Promise((r) => { releaseSlow = r; });
    const reqAbort = new AbortController();
    const slowAdapter = {
      async run(req, onEvent) {
        onEvent({ type: "tool_start", id: "s1", name: "shell", label: "git show 986ab44f" });
        await slowGate;
        if (req.signal.aborted) {
          onEvent({ type: "failed", error: "unexpected abort after detach" });
          return;
        }
        onEvent({ type: "tool_end", id: "s1", name: "shell", status: "completed" });
        onEvent({ type: "completed", finalText: "深度审核完成：无 P0/P1 阻塞" });
      },
    };
    const detachRes = await manager.startOrWait({
      dataDir,
      grant,
      input: normalizeRunEngineSubagentInput({
        engine: "codex",
        title: "深度三提交审核",
        prompt: "audit 49 files",
        syncWaitSec: 1,
        wakeNote: "回来后继续收口",
      }),
      targetProvider,
      resolvedAgent: grant.agent,
      effectiveSafetyMode: "workspace_write",
      adapter: slowAdapter,
      documents: [],
      requestSignal: reqAbort.signal,
      effectiveSyncWaitSec: 1,
      touchRunTimeout: () => {},
      onProgress: () => {},
    });
    assert.equal(detachRes.mode, "detached_async");
    assert.equal(detachRes.detached, true);
    assert.equal(detachRes.status, "running");
    assert.equal(manager.listActiveForMatter("matter-1").length, 1);
    assert.equal(manager.listActiveForMatter("matter-1")[0].detachedFromSync, true);

    reqAbort.abort();
    releaseSlow();
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(finished.length, 1);
    assert.equal(finished[0].jobId, detachRes.jobId);
    assert.equal(finished[0].status, "completed");
    assert.equal(finished[0].detached, true);
    assert.equal(finished[0].output, "深度审核完成：无 P0/P1 阻塞");
    assert.ok(finished[0].outputPath && existsSync(finished[0].outputPath));
    assert.ok(finished[0].compactPayloadJson);
    assert.match(buildAsyncSubagentTriggerLabel(finished[0]), /Codex 子代理已完成/);
    assert.match(buildAsyncSubagentWakeupPrompt(finished[0]), /同步超时后自动无损转后台/);
    assert.match(buildAsyncSubagentWakeupPrompt(finished[0]), /回来后继续收口/);

    let cancelAdapterAborted = false;
    const blockingAdapter = {
      async run(req) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 10_000);
          req.signal.addEventListener("abort", () => {
            cancelAdapterAborted = true;
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
      },
    };
    const asyncRes = await manager.startOrWait({
      dataDir,
      grant,
      input: normalizeRunEngineSubagentInput({
        engine: "codex",
        title: "并行异步审核",
        prompt: "parallel audit",
        async: true,
      }),
      targetProvider,
      resolvedAgent: grant.agent,
      effectiveSafetyMode: "workspace_write",
      adapter: blockingAdapter,
      documents: [],
      touchRunTimeout: () => {},
      onProgress: () => {},
    });
    assert.equal(asyncRes.mode, "async");
    assert.equal(manager.listActiveForMatter("matter-1").length, 1);

    const cancelRes = manager.cancel(asyncRes.jobId, { reason: '不再需要 password="SyntheticCancel123"', suppressWakeup: true });
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.job?.status, "cancelled");
    assert.match(cancelRes.job?.error ?? "", /不再需要/);
    assert.doesNotMatch(JSON.stringify(cancelRes.job), /SyntheticCancel123/);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(cancelAdapterAborted, true);
    assert.equal(manager.listActiveForMatter("matter-1").length, 0);
    assert.equal(finished.length, 1, "cancelled async subagent must not fire wakeup");
    assert.ok(stateChanges.length >= 2);

    // 4. Explicit async must still reject when parentSignal is already aborted on entry.
    const abortedParent = new AbortController();
    abortedParent.abort();
    let startedAfterParentAbort = false;
    await assert.rejects(
      () => manager.startOrWait({
        dataDir,
        grant,
        input: normalizeRunEngineSubagentInput({
          engine: "codex",
          title: "已停止父轮不应拉起",
          prompt: "should not launch",
          async: true,
        }),
        targetProvider,
        resolvedAgent: grant.agent,
        effectiveSafetyMode: "workspace_write",
        adapter: {
          ...blockingAdapter,
          async run() {
            startedAfterParentAbort = true;
          },
        },
        documents: [],
        parentSignal: abortedParent.signal,
        touchRunTimeout: () => {},
        onProgress: () => {},
      }),
      /当前任务或对话已停止/,
    );
    assert.equal(startedAfterParentAbort, false);
  } finally {
    manager.close();
    rmSync(workDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("LocalMcpBridge.restoreRunGrant preserves runtimeProviderId, runtimeModel, and executionSafetyMode after broker restart", async () => {
  const { LocalMcpBridge } = await import("./mcp-bridge.ts");
  const dataDir = mkdtempSync(join(tmpdir(), "keyline-sub-broker-restore-"));
  const store = new AgentStore(dataDir);
  let seenGrant = null;
  const bridge = new LocalMcpBridge(store, {
    onRunEngineSubagent: async (grant) => {
      seenGrant = grant;
      return {
        mode: "async",
        jobId: "sub_restore_check",
        status: "running",
        detached: false,
        engine: "codex",
        providerId: "rt:codex",
        providerName: "Codex CLI",
        title: "恢复测试",
        readOnly: true,
        startedAt: Date.now(),
        wakeOnComplete: true,
        message: "ok",
      };
    },
  });
  try {
    const agent = store.workspace.listAgents()[0];
    const token = "0123456789abcdef0123456789abcdef0123456789abcdef";
    const url = await bridge.restoreRunGrant({
      token,
      runId: "run-broker-restore-1",
      channelId: DEFAULT_CHANNEL_ID,
      agentId: agent.id,
      runtimeProviderId: "rt:agy",
      runtimeModel: "gemini-3-pro",
      executionSafetyMode: "auto_approve",
      role: "leader",
      agent,
      taskDir: dataDir,
      cwd: dataDir,
      externalTrustScope: "owner",
    });
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "run_engine_subagent",
          arguments: { engine: "codex", prompt: "audit", async: true },
        },
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(!body.error, body.error?.message);
    assert.ok(seenGrant);
    assert.equal(seenGrant.runtimeProviderId, "rt:agy");
    assert.equal(seenGrant.runtimeModel, "gemini-3-pro");
    assert.equal(seenGrant.executionSafetyMode, "auto_approve");
  } finally {
    await bridge.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("AsyncSubagentManager close() and cancel() finalize progress tracker synchronously and expose live steps on summaries", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "keyline-sub-close-work-"));
  const dataDir = mkdtempSync(join(tmpdir(), "keyline-sub-close-data-"));
  const logDir = join(dataDir, "async-subagents");
  const manager = new AsyncSubagentManager({ logDir });
  const targetProvider = {
    id: "rt:codex",
    name: "Codex CLI",
    preset: "codex",
    kind: "cli_process",
    command: "codex",
    available: true,
  };
  const grant = makeMockGrant({ cwd: workDir, taskDir: workDir, runtimeProviderId: "rt:agy", piHostMode: false });
  const seenPayloads = [];
  const slowAdapter = {
    async run(req, onEvent) {
      onEvent({ type: "tool_start", id: "tool-1", name: "shell", label: "rg -n asyncSubagents packages/agent" });
      onEvent({ type: "tool_end", id: "tool-1", name: "shell", status: "completed" });
      onEvent({ type: "tool_start", id: "tool-2", name: "shell", label: "nl -ba packages/agent/engine.ts" });
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 10_000);
        req.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
    },
  };

  try {
    const res = await manager.startOrWait({
      dataDir,
      grant,
      input: normalizeRunEngineSubagentInput({
        engine: "codex",
        prompt: "inspect async subagent lifecycle",
        title: "检查重启终态",
        async: true,
      }),
      targetProvider,
      resolvedAgent: grant.agent,
      effectiveSafetyMode: "auto_approve",
      adapter: slowAdapter,
      documents: [],
      touchRunTimeout: () => {},
      onProgress: (payload) => {
        seenPayloads.push(structuredClone(payload));
      },
    });
    assert.equal(res.mode, "async");
    await new Promise((r) => setTimeout(r, 40));

    const active = manager.listActiveSummaries({ rootTaskId: grant.rootTaskId });
    assert.equal(active.length, 1);
    assert.equal(active[0].steps?.length, 2, "active async subagent summary must expose compact live steps");
    assert.equal(active[0].steps[0].status, "completed");
    assert.equal(active[0].steps[1].status, "running");

    // Closing the manager (daemon shutdown) must synchronously invoke tracker.finish so
    // tool_executions persists a terminal failed state before DB closes.
    manager.close("应用或后台服务已重启，后台子代理已中断。");
    const lastPayload = seenPayloads.at(-1);
    assert.ok(lastPayload);
    assert.equal(lastPayload.status, "failed");
    assert.match(lastPayload.error ?? "", /重启|中断/);
    assert.equal(manager.listActiveSummaries().length, 0);

    // Late events or duplicate finish() after terminal state must not overwrite reason or steps.
    const countAfterClose = seenPayloads.length;
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(seenPayloads.length, countAfterClose, "no late payload must overwrite terminal close state");
    assert.equal(seenPayloads.at(-1)?.error, "应用或后台服务已重启，后台子代理已中断。");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("AgentStore startup recovery heals orphaned running subagent tool rows on already-completed runs", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "keyline-sub-startup-heal-"));
  try {
    const store1 = new AgentStore(dataDir);
    const channels = store1.workspace.listChannels();
    const channelId = channels[0]?.id ?? DEFAULT_CHANNEL_ID;
    const agent = store1.workspace.listAgents()[0];
    const run = store1.begin({
      requestId: "req-zombie-heal",
      channelId,
      agentId: agent.id,
      text: "launch async subagent",
    }, "launch async subagent");

    const runningPayload = (jobId, { pretty = false, error } = {}) => JSON.stringify({
      __keylineSubagent: 1,
      executionPath: "external_adapter",
      providerId: "rt:codex",
      providerName: "Codex",
      title: "僵尸实测",
      readOnly: true,
      status: "running",
      startedAt: Date.now() - 60_000,
      durationMs: 0,
      activeLabel: "rg -n engine.ts",
      ...(error ? { error } : {}),
      steps: [
        { id: "s1", kind: "tool", name: "shell", label: "rg -n engine.ts", status: "running", startedAt: Date.now() - 30_000 },
      ],
      jobId,
      asyncMode: "async",
    }, null, pretty ? 2 : 0);

    // Case 1: SQL status still 'running' on a completed parent run
    store1.updateSubagentProgress(run.id, "tc-zombie-running", "run_engine_subagent", "Codex · 僵尸1", runningPayload("sub_z1"), {
      status: "running",
      createIfMissing: true,
    });
    // Case 2: SQL status already 'completed' (dispatch returned) but JSON payload stuck at status='running'
    store1.toolStart(run.id, "tc-zombie-payload", "run_engine_subagent", "Codex · 僵尸2", "{}");
    store1.toolEnd(run.id, "tc-zombie-payload", "run_engine_subagent", undefined, runningPayload("sub_z2"), { status: "completed" });
    // Case 3: Pretty-printed (spaced) JSON payload stuck at status='running' (must also be preserved by finish() and healed on startup)
    store1.updateSubagentProgress(run.id, "tc-zombie-spaced", "run_engine_subagent", "Codex · 僵尸3", runningPayload("sub_z3", { pretty: true }), {
      status: "running",
      createIfMissing: true,
    });

    // Case 3b: Async subagent that already failed before parent run finished must NOT become SQL 'completed'
    const earlyFailedAsyncPayload = JSON.stringify({
      __keylineSubagent: 1,
      executionPath: "external_adapter",
      providerId: "rt:codex",
      providerName: "Codex",
      title: "提前失败异步子代理",
      readOnly: true,
      status: "failed",
      startedAt: Date.now() - 55_000,
      finishedAt: Date.now() - 40_000,
      durationMs: 15_000,
      error: "命令执行超时",
      steps: [],
      jobId: "sub_early_fail",
      asyncMode: "async",
    });
    store1.updateSubagentProgress(run.id, "tc-early-failed-async", "run_engine_subagent", "Codex · 提前失败", earlyFailedAsyncPayload, {
      status: "running",
      createIfMissing: true,
    });

    store1.finish(run.id, "completed");

    // Verify finish() preserved spaced JSON async dispatch row as 'completed' AND kept early-failed async as 'failed'.
    const spacedAfterFinish = store1.db
      .prepare("SELECT status FROM tool_executions WHERE run_id = ? AND id = ?")
      .get(run.id, "tc-zombie-spaced");
    assert.equal(spacedAfterFinish.status, "completed", "finish() must recognize spaced JSON asyncMode payloads");
    const earlyFailAfterFinish = store1.db
      .prepare("SELECT status, error FROM tool_executions WHERE run_id = ? AND id = ?")
      .get(run.id, "tc-early-failed-async");
    assert.equal(earlyFailAfterFinish.status, "failed", "finish('completed') must preserve already-failed async subagent status");
    assert.equal(earlyFailAfterFinish.error, "命令执行超时");

    // Case 4: SQL status still 'running' after a partial crash, while structured payload already reached 'completed' (with stale placeholder error inside payload)
    const completedPayload = JSON.stringify({
      __keylineSubagent: 1,
      executionPath: "external_adapter",
      providerId: "rt:codex",
      providerName: "Codex",
      title: "已完成子代理",
      readOnly: true,
      status: "completed",
      startedAt: Date.now() - 45_000,
      finishedAt: Date.now() - 5_000,
      durationMs: 40_000,
      error: "执行结果未知。",
      output: "审核通过，无风险。",
      steps: [
        { id: "s1", kind: "tool", name: "shell", label: "git diff", status: "completed", startedAt: Date.now() - 40_000, finishedAt: Date.now() - 10_000 },
      ],
      jobId: "sub_done_lag",
      asyncMode: "async",
    });
    store1.db.prepare(
      "INSERT INTO tool_executions (run_id, id, name, label, status, input, output) VALUES (?, ?, ?, ?, 'running', '{}', ?)",
    ).run(run.id, "tc-completed-lag", "run_engine_subagent", "Codex · 完成滞后", completedPayload);

    // Case 5a: Legacy failed row with SQL error '执行结果未知。' and no payload.error while payload status is still 'running'
    store1.db.prepare(
      "INSERT INTO tool_executions (run_id, id, name, label, status, error, input, output) VALUES (?, ?, ?, ?, 'failed', '执行结果未知。', '{}', ?)",
    ).run(run.id, "tc-legacy-unknown-sql-err", "run_engine_subagent", "Codex · 旧SQL占位错误", runningPayload("sub_z5a"));

    // Case 5b: Legacy failed row where both SQL error and payload.error carry '执行结果未知。'
    store1.db.prepare(
      "INSERT INTO tool_executions (run_id, id, name, label, status, error, input, output) VALUES (?, ?, ?, ?, 'failed', '执行结果未知。', '{}', ?)",
    ).run(run.id, "tc-legacy-unknown-err", "run_engine_subagent", "Codex · 旧占位错误", runningPayload("sub_z5b", { error: "执行结果未知。" }));

    // Case 5c: SQL status lagging at 'running' while payload already reached terminal 'failed' with a real reason
    const cancelledPayload = JSON.stringify({
      __keylineSubagent: 1,
      executionPath: "external_adapter",
      providerId: "rt:codex",
      providerName: "Codex",
      title: "手动停止子代理",
      readOnly: true,
      status: "failed",
      startedAt: Date.now() - 40_000,
      finishedAt: Date.now() - 10_000,
      durationMs: 30_000,
      error: "已手动停止",
      steps: [],
      jobId: "sub_cancel_lag",
      asyncMode: "async",
    });
    store1.db.prepare(
      "INSERT INTO tool_executions (run_id, id, name, label, status, input, output) VALUES (?, ?, ?, ?, 'running', '{}', ?)",
    ).run(run.id, "tc-failed-lag", "run_engine_subagent", "Codex · 失败滞后", cancelledPayload);

    // Case 5d: SQL failed + payload failed where BOTH still hold legacy '执行结果未知。'
    const bothFailedUnknownPayload = JSON.stringify({
      __keylineSubagent: 1,
      executionPath: "external_adapter",
      providerId: "rt:codex",
      providerName: "Codex",
      title: "双侧旧占位错误",
      readOnly: true,
      status: "failed",
      startedAt: Date.now() - 42_000,
      finishedAt: Date.now() - 12_000,
      durationMs: 30_000,
      error: "执行结果未知。",
      steps: [],
      jobId: "sub_both_unknown",
      asyncMode: "async",
    });
    store1.db.prepare(
      "INSERT INTO tool_executions (run_id, id, name, label, status, error, input, output) VALUES (?, ?, ?, ?, 'failed', '执行结果未知。', '{}', ?)",
    ).run(run.id, "tc-both-failed-unknown", "run_engine_subagent", "Codex · 双侧旧占位", bothFailedUnknownPayload);

    // Case 5e: Unicode-escaped "running" inside JSON payload ("r\u0075nning")
    const escapedRunningPayload = runningPayload("sub_z5e").replace('"status":"running"', '"status":"r\\u0075nning"');
    store1.db.prepare(
      "INSERT INTO tool_executions (run_id, id, name, label, status, input, output) VALUES (?, ?, ?, ?, 'completed', '{}', ?)",
    ).run(run.id, "tc-unicode-escaped-running", "run_engine_subagent", "Codex · 转义状态", escapedRunningPayload);

    // Case 6: Already-completed subagent whose output text happens to contain the word "running" must remain untouched
    const completedMentioningRunning = JSON.stringify({
      __keylineSubagent: 1,
      executionPath: "external_adapter",
      providerId: "rt:codex",
      providerName: "Codex",
      title: "正文含 running 字样",
      readOnly: true,
      status: "completed",
      startedAt: Date.now() - 30_000,
      finishedAt: Date.now() - 2_000,
      durationMs: 28_000,
      output: "All services are running smoothly.",
      steps: [],
      jobId: "sub_benign_text",
      asyncMode: "async",
    });
    store1.db.prepare(
      "INSERT INTO tool_executions (run_id, id, name, label, status, input, output) VALUES (?, ?, ?, ?, 'completed', '{}', ?)",
    ).run(run.id, "tc-benign-completed", "run_engine_subagent", "Codex · 正常完成", completedMentioningRunning);

    // Case 7: Parent run ITSELF was still 'running' at crash time, with one completed subagent and one running subagent
    const crashedRun = store1.begin({
      requestId: "req-crashed-parent",
      channelId,
      agentId: agent.id,
      text: "crashed parent run",
    }, "crashed parent run");
    store1.db.prepare(
      "INSERT INTO tool_executions (run_id, id, name, label, status, input, output) VALUES (?, ?, ?, ?, 'running', '{}', ?)",
    ).run(crashedRun.id, "tc-crash-completed-sub", "run_engine_subagent", "Codex · 崩溃前已完成", completedPayload);
    store1.db.prepare(
      "INSERT INTO tool_executions (run_id, id, name, label, status, input, output) VALUES (?, ?, ?, ?, 'running', '{}', ?)",
    ).run(crashedRun.id, "tc-crash-running-sub", "run_engine_subagent", "Codex · 崩溃时运行中", runningPayload("sub_crash_run"));

    store1.close();

    // Simulate daemon restart: opening a fresh AgentStore must heal orphan rows and preserve completed ones.
    const store2 = new AgentStore(dataDir);
    try {
      for (const toolId of [
        "tc-zombie-running",
        "tc-zombie-payload",
        "tc-zombie-spaced",
        "tc-legacy-unknown-sql-err",
        "tc-legacy-unknown-err",
        "tc-unicode-escaped-running",
      ]) {
        const row = store2.db
          .prepare("SELECT status, error, output FROM tool_executions WHERE run_id = ? AND id = ?")
          .get(run.id, toolId);
        assert.equal(row.status, "failed", `${toolId} must be finalized to failed on startup`);
        assert.match(String(row.error ?? ""), /重启|中断/, `${toolId} SQL error must reflect restart interruption`);
        assert.notEqual(row.error, "执行结果未知。", `${toolId} SQL error must not keep legacy placeholder`);
        const parsed = JSON.parse(String(row.output));
        assert.equal(parsed.status, "failed", `${toolId} payload status must no longer be running`);
        assert.match(String(parsed.error ?? ""), /重启|中断/, `${toolId} payload.error must reflect restart interruption`);
        assert.notEqual(parsed.error, "执行结果未知。", `${toolId} payload.error must not keep legacy placeholder`);
        assert.equal(parsed.activeLabel, undefined);
        assert.equal(parsed.steps[0].status, "failed");
        assert.ok(typeof parsed.finishedAt === "number" && parsed.finishedAt > 0);
      }

      const bothFailedRow = store2.db
        .prepare("SELECT status, error, output FROM tool_executions WHERE run_id = ? AND id = ?")
        .get(run.id, "tc-both-failed-unknown");
      assert.equal(bothFailedRow.status, "failed");
      assert.match(String(bothFailedRow.error ?? ""), /重启|中断/, "failed+failed placeholder SQL error must be cleaned");
      assert.match(String(JSON.parse(String(bothFailedRow.output)).error ?? ""), /重启|中断/, "failed+failed placeholder payload error must be cleaned");

      const failedLagRow = store2.db
        .prepare("SELECT status, error, output FROM tool_executions WHERE run_id = ? AND id = ?")
        .get(run.id, "tc-failed-lag");
      assert.equal(failedLagRow.status, "failed");
      assert.equal(failedLagRow.error, "已手动停止", "terminal failed payload reason must be preserved");
      assert.equal(JSON.parse(String(failedLagRow.output)).error, "已手动停止");

      const completedLagRow = store2.db
        .prepare("SELECT status, error, output FROM tool_executions WHERE run_id = ? AND id = ?")
        .get(run.id, "tc-completed-lag");
      assert.equal(completedLagRow.status, "completed", "completed payload with lagging SQL status must promote to completed");
      assert.equal(completedLagRow.error, null);
      const parsedCompletedLag = JSON.parse(String(completedLagRow.output));
      assert.equal(parsedCompletedLag.status, "completed");
      assert.equal(parsedCompletedLag.error, undefined, "completed payload must strip stale placeholder error");
      assert.equal(parsedCompletedLag.output, "审核通过，无风险。");

      const benignRow = store2.db
        .prepare("SELECT status, error, output FROM tool_executions WHERE run_id = ? AND id = ?")
        .get(run.id, "tc-benign-completed");
      assert.equal(benignRow.status, "completed", "completed subagent mentioning 'running' in output must stay untouched");
      assert.equal(benignRow.error, null);
      assert.equal(JSON.parse(String(benignRow.output)).status, "completed");

      // Crashed parent run recovery must preserve already-completed subagent and properly mark running subagent interrupted.
      const crashCompletedSub = store2.db
        .prepare("SELECT status, error, output FROM tool_executions WHERE run_id = ? AND id = ?")
        .get(crashedRun.id, "tc-crash-completed-sub");
      assert.equal(crashCompletedSub.status, "completed", "completed subagent on crashed parent run must not be clobbered to failed");
      assert.equal(crashCompletedSub.error, null);
      assert.equal(JSON.parse(String(crashCompletedSub.output)).error, undefined);

      const crashRunningSub = store2.db
        .prepare("SELECT status, error, output FROM tool_executions WHERE run_id = ? AND id = ?")
        .get(crashedRun.id, "tc-crash-running-sub");
      assert.equal(crashRunningSub.status, "failed");
      assert.match(String(crashRunningSub.error ?? ""), /重启|中断/);
      assert.match(String(JSON.parse(String(crashRunningSub.output)).error ?? ""), /重启|中断/);
    } finally {
      store2.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("failure accounting survives sync and async endings and explicit cancellation", async t => {
  const dataDir=mkdtempSync(join(tmpdir(),"keyline-failed-accounting-"));
  t.after(()=>rmSync(dataDir,{recursive:true,force:true}));
  const grant=makeMockGrant({cwd:dataDir,taskDir:dataDir});
  const targetProvider={id:"rt:codex",preset:"codex",kind:"cli_process",command:"codex",available:true,name:"Codex"};
  for(const mode of ["sync","async","cancel"]){
    const terminal=[];
    const manager=new AsyncSubagentManager({logDir:join(dataDir,"log")});
    const finished=Promise.withResolvers();
    const run=manager.startOrWait({
      dataDir,grant,targetProvider,resolvedAgent:grant.agent,effectiveSafetyMode:"readonly",documents:[],
      input:normalizeRunEngineSubagentInput({prompt:"check",async:mode!=="sync"}),
      adapter:{async run(req,emit){
        emit({type:"usage",usage:{inputTokens:15,cachedInputTokens:10,outputTokens:3}});
        if(mode==="cancel")await new Promise(resolve=>req.signal.addEventListener("abort",resolve,{once:true}));
        else emit({type:"failed",error:"429 额度已用尽"});
      }},
      touchRunTimeout(){},onProgress(){},onRunFinished(e){terminal.push(e);finished.resolve();}
    });
    if(mode==="sync")await assert.rejects(run,/429/);
    else {const res=await run;if(mode==="cancel")manager.cancel(res.jobId);}
    await finished.promise;
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(terminal.length,1);
    assert.equal(terminal[0].status,mode==="cancel"?"cancelled":"failed");
    assert.equal(terminal[0].usage.inputTokens,15);
    manager.close();
  }
});
test("acceptance tool is scoped to the writable owner and never exposed to nested runs",()=>{
  for(const [override,visible] of [[{},true],[{executionSafetyMode:"readonly"},false],[{piSubagentDepth:1},false],[{externalTrustScope:"peer"},false]]){
    const catalog=buildMcpCatalogForGrant(makeMockGrant(override),makeMockMcpCtx());
    assert.equal(catalog.authorizedTools.has("engine_subagent_review"),visible);
  }
});
