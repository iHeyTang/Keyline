import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BUILTIN_CLI_PRESETS,
  buildCliProcessArgs,
  prepareCliMcpInjectionEnv,
} from "./runtime-adapter.ts";
import { RUNTIME_CATALOG_BY_PRESET } from "./runtime-catalog.ts";
import {
  classifyTaskComplexity,
  evaluateBudgetAndRoute,
  normalizeBudgetRoutingPolicy,
} from "./budget-router.ts";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";

test("Mainstream CLI runtimes (gemini, qwen, agy, cursor, droid, amp) expose MCP parity and inject MCP configs cleanly", () => {
  for (const preset of ["codex", "claude", "gemini", "agy", "cursor", "qwen", "droid", "amp", "dsh", "codebuddy"]) {
    const entry = RUNTIME_CATALOG_BY_PRESET.get(preset);
    assert.ok(entry, `catalog entry missing for ${preset}`);
    assert.equal(entry.supportsMcp, true, `${preset} should report supportsMcp=true`);
  }

  const tempDir = mkdtempSync(join(tmpdir(), "keyline-mcp-parity-"));
  try {
    const mcpFile = join(tempDir, "mcp.json");
    writeFileSync(mcpFile, JSON.stringify({ mcpServers: { keyline: { command: "node", args: ["bridge.mjs"] } } }));
    const endpoint = {
      url: "http://127.0.0.1:43210/mcp",
      token: "tok-test",
      configFilePath: mcpFile,
      stdioBridgeCommand: "node",
      stdioBridgeArgs: ["bridge.mjs"],
    };

    // Gemini & Qwen write task-scoped system settings JSON with trust:true and expose env path
    const geminiEnv = prepareCliMcpInjectionEnv({
      taskDir: tempDir,
      mcpInjectMode: "gemini_settings",
      mcpEndpoint: endpoint,
      extraMcpServers: [{ id: "docs", name: "Docs", transport: "http", url: "https://example.com/mcp", enabled: true }],
    });
    assert.ok(geminiEnv.GEMINI_CLI_SYSTEM_SETTINGS_PATH);
    assert.equal(existsSync(geminiEnv.GEMINI_CLI_SYSTEM_SETTINGS_PATH), true);
    const geminiJson = JSON.parse(readFileSync(geminiEnv.GEMINI_CLI_SYSTEM_SETTINGS_PATH, "utf8"));
    assert.equal(geminiJson.mcpServers.keyline.trust, true);
    assert.equal(geminiJson.mcpServers.keyline.env.KEYLINE_MCP_URL, endpoint.url);
    assert.equal(geminiJson.mcpServers.docs.httpUrl, "https://example.com/mcp");

    const qwenEnv = prepareCliMcpInjectionEnv({
      taskDir: tempDir,
      mcpInjectMode: "qwen_settings",
      mcpEndpoint: endpoint,
    });
    assert.ok(qwenEnv.QWEN_CLI_SYSTEM_SETTINGS_PATH);
    assert.equal(existsSync(qwenEnv.QWEN_CLI_SYSTEM_SETTINGS_PATH), true);

    // Agy print mode uses attached `-p=<prompt>` and never passes unsupported `--mcp-config` (MCP routes through `agy acp --stdio`).
    // Cursor, Droid, Amp pass --mcp-config (and Cursor passes --approve-mcps in write mode).
    const vars = { cwd: tempDir, taskDir: tempDir, briefFile: join(tempDir, "brief.md"), prompt: "hello", model: "", sessionId: "", runId: "r1", channelId: "c1", agentId: "a1" };
    const agyArgs = buildCliProcessArgs({
      executable: "/usr/local/bin/agy",
      provider: { preset: "agy", command: "agy" },
      cfg: BUILTIN_CLI_PRESETS.agy.config,
      vars,
      useResume: false,
      mcpEndpoint: endpoint,
    });
    assert.equal(agyArgs.includes("--mcp-config"), false);
    assert.ok(agyArgs.includes("-p=hello"));

    const cursorWriteArgs = buildCliProcessArgs({
      executable: "/usr/local/bin/cursor-agent",
      provider: { preset: "cursor", command: "cursor-agent" },
      cfg: BUILTIN_CLI_PRESETS.cursor.config,
      vars,
      useResume: false,
      mcpEndpoint: endpoint,
      safetyMode: "workspace_write",
    });
    assert.ok(cursorWriteArgs.includes("--mcp-config"));
    assert.ok(cursorWriteArgs.includes("--approve-mcps"));

    const cursorReadonlyArgs = buildCliProcessArgs({
      executable: "/usr/local/bin/cursor-agent",
      provider: { preset: "cursor", command: "cursor-agent" },
      cfg: BUILTIN_CLI_PRESETS.cursor.config,
      vars,
      useResume: false,
      mcpEndpoint: endpoint,
      safetyMode: "readonly",
    });
    assert.ok(cursorReadonlyArgs.includes("--mcp-config"));
    assert.equal(cursorReadonlyArgs.includes("--approve-mcps"), false);

    const droidArgs = buildCliProcessArgs({
      executable: "/usr/local/bin/droid",
      provider: { preset: "droid", command: "droid" },
      cfg: BUILTIN_CLI_PRESETS.droid.config,
      vars,
      useResume: false,
      mcpEndpoint: endpoint,
    });
    assert.ok(droidArgs.includes("--mcp-config"));

    const ampArgs = buildCliProcessArgs({
      executable: "/usr/local/bin/amp",
      provider: { preset: "amp", command: "amp" },
      cfg: BUILTIN_CLI_PRESETS.amp.config,
      vars,
      useResume: false,
      mcpEndpoint: endpoint,
    });
    assert.ok(ampArgs.includes("--mcp-config"));
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Budget guardrails and tiered model routing evaluate caps, downgrade, block, and complexity tiers", () => {
  const simple = classifyTaskComplexity("帮我把这段会议记录做个简短摘要并翻译成英文", { isAutomation: true });
  assert.equal(simple.tier, "simple");

  const complex = classifyTaskComplexity(
    "请对整个核心调度模块做深度架构重构和安全审计，重点排查多文件并发死锁与性能瓶颈，并输出完整迁移设计文档。",
    { attachmentCount: 4, taskKind: "review" },
  );
  assert.equal(complex.tier, "complex");

  const basePolicy = normalizeBudgetRoutingPolicy({
    dailyBudgetUsd: 5,
    automationDailyBudgetUsd: 1,
    onExceedAction: "downgrade_model",
    tieredRoutingEnabled: true,
  });

  // Automation daily cap exceeded -> auto-downgrade to economy model for Claude
  const downgraded = evaluateBudgetAndRoute({
    policy: basePolicy,
    spend: { dailyUsd: 1.5, weeklyUsd: 3, monthlyUsd: 10, automationDailyUsd: 1.25, agentMonthlyUsd: 1, projectMonthlyUsd: 0 },
    prompt: "执行每日仓库巡检",
    provider: { id: "rt:claude", preset: "claude", name: "Claude Code" },
    isAutomation: true,
  });
  assert.equal(downgraded.decision, "downgrade");
  assert.equal(downgraded.routedModelOverride, "haiku");
  assert.equal(downgraded.triggeredRule?.scope, "automation_daily");

  // Block policy rejects run when daily cap hit
  const blocked = evaluateBudgetAndRoute({
    policy: normalizeBudgetRoutingPolicy({ dailyBudgetUsd: 5, onExceedAction: "block" }),
    spend: { dailyUsd: 5.5, weeklyUsd: 8, monthlyUsd: 12, automationDailyUsd: 0, agentMonthlyUsd: 2, projectMonthlyUsd: 0 },
    prompt: "重构前端路由",
    provider: { id: "rt:codex", preset: "codex", name: "Codex" },
  });
  assert.equal(blocked.decision, "block");
  assert.equal(blocked.triggeredRule?.scope, "daily");

  // Simple task under budget with tieredRoutingEnabled -> routes to economy model
  const tiered = evaluateBudgetAndRoute({
    policy: basePolicy,
    spend: { dailyUsd: 0.2, weeklyUsd: 0.5, monthlyUsd: 1, automationDailyUsd: 0, agentMonthlyUsd: 0.2, projectMonthlyUsd: 0 },
    prompt: "把下面文字润色一下",
    provider: { id: "rt:gemini", preset: "gemini", name: "Gemini CLI" },
  });
  assert.equal(tiered.decision, "downgrade");
  assert.equal(tiered.routedModelOverride, "gemini-2.5-flash");
});

test("Engine RPCs persist budget policies and launch 1-click dual-engine cross-review in strict readonly mode", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-cross-review-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  try {
    // Register two distinct available engines: Codex + Claude
    store.workspace.upsertProvider({
      id: "rt:codex",
      name: "Codex CLI",
      kind: "cli_process",
      preset: "codex",
      command: "codex",
      available: true,
      config: {},
    });
    store.workspace.upsertProvider({
      id: "rt:claude",
      name: "Claude Code CLI",
      kind: "cli_process",
      preset: "claude",
      command: "claude",
      available: true,
      config: {},
    });

    // 1. Budget routing RPC round-trip
    const updated = await engine.handle("budget_routing_update", {
      policy: { dailyBudgetUsd: 8, automationDailyBudgetUsd: 2, tieredRoutingEnabled: true, onExceedAction: "downgrade_model" },
    });
    assert.equal(updated.policy.dailyBudgetUsd, 8);
    assert.equal(updated.policy.tieredRoutingEnabled, true);

    const preview = await engine.handle("budget_routing_preview", {
      prompt: "翻译这段简短标题",
    });
    assert.equal(preview.complexity.tier, "simple");

    // 2. Create a completed Matter on Codex, then trigger 1-click cross-review without explicit provider
    const owner = store.workspace.getSecretaryAgent();
    store.workspace.upsertAgent({
      ...owner,
      runtimeProviderId: "rt:codex",
    });
    const matter = store.createBackgroundTask({
      requestId: "req-cross-1",
      title: "实现支付回调幂等校验",
      text: "为 webhook 处理器增加幂等去重与签名校验",
      channelId: "channel:general",
      assigneeAgentId: owner.id,
      ownerAgentId: owner.id,
      taskKind: "matter",
      runtimeProviderId: "rt:codex",
    });

    const started = await engine.handle("matter_start_cross_review", {
      rootTaskId: matter.id,
      focusNote: "重点检查并发重放攻击与边界输入",
    });

    assert.equal(started.crossEngine, true, "must automatically select a different preset engine");
    assert.equal(started.reviewerProviderId, "rt:claude");
    assert.equal(started.reviewTask.taskKind, "review");
    assert.equal(started.reviewTask.executionSafetyMode, "readonly");
    assert.equal(started.reviewTask.runtimeProviderId, "rt:claude");
    assert.match(started.reviewTask.text, /重点检查并发重放攻击与边界输入/);

    const audits = await engine.handle("audit_trail_list", { category: "review" });
    assert.equal(audits.events.length, 1);
    assert.equal(audits.events[0].action, "matter_start_cross_review");
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
