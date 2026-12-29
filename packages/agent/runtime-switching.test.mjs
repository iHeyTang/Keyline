import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { remoteWorkspaceArgs } from "./remote-workspace.ts";
import { LATEST_LOCAL_SCHEMA_VERSION } from "./migrations/index.ts";
import { buildMcpCatalogForGrant } from "./mcp/tool-catalog.ts";
import { handleTeamMcpTool } from "./mcp/handlers-team.ts";
import { classifyAcpPermissionRequest } from "./runtime-adapter.ts";
import { classifyRuntimePermissionAction } from "./runtime-permissions.ts";

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-runtime-switch-"));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

test("3-tier runtime inheritance (task > space > partner), matter_set_runtime, matter_instruct, and schedule overrides work end-to-end", (t) => {
  const dir = makeTempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  // Prevent automatic execution so we inspect persisted tasks and resolved runtime agents deterministically
  engine.tickBackground = () => ({ needsConnection: false });

  assert.equal(LATEST_LOCAL_SCHEMA_VERSION, 39);

  const codex = store.workspace.upsertProvider({
    id: "rt:codex",
    kind: "cli_process",
    preset: "codex",
    name: "Codex CLI",
    command: "codex",
    available: true,
    config: { model: "gpt-5.4" },
  });
  const claude = store.workspace.upsertProvider({
    id: "rt:claude",
    kind: "cli_process",
    preset: "claude",
    name: "Claude Code CLI",
    command: "claude",
    available: true,
    config: { model: "claude-sonnet-4-6" },
  });
  const gemini = store.workspace.upsertProvider({
    id: "rt:gemini",
    kind: "cli_process",
    preset: "gemini",
    name: "Gemini CLI",
    command: "gemini",
    available: true,
    config: { model: "gemini-2.5-pro" },
  });

  const org = engine.handle("organization_upsert", { name: "多引擎测试工作区", mission: "验证三层基模切换" });
  const partner = engine.handle("agent_upsert", {
    orgId: org.id,
    name: "幕僚长",
    description: "主力伙伴",
    runtimeProviderId: codex.id,
    runtimeOverride: { model: "gpt-5.4", reasoningEffort: "high" },
  });
  const space = engine.handle("project_upsert", {
    orgId: org.id,
    name: "架构与写作空间",
    runtimeProviderId: claude.id,
    runtimeOverride: { model: "claude-sonnet-4-6", reasoningEffort: "medium" },
  });

  // 1. Direct 3-tier resolution helper checks
  const tierPartner = engine.resolveEffectiveRuntimeAgent(partner, undefined, undefined);
  assert.equal(tierPartner.effectiveAgent.runtimeProviderId, codex.id);
  assert.equal(tierPartner.effectiveAgent.runtimeOverride?.model, "gpt-5.4");
  assert.equal(tierPartner.effectiveReasoningEffort, "high");

  const tierSpace = engine.resolveEffectiveRuntimeAgent(partner, space, undefined);
  assert.equal(tierSpace.effectiveAgent.runtimeProviderId, claude.id);
  assert.equal(tierSpace.effectiveAgent.runtimeOverride?.model, "claude-sonnet-4-6");
  assert.equal(tierSpace.effectiveReasoningEffort, "medium");

  const tierCrossEngineNoModel = engine.resolveEffectiveRuntimeAgent(partner, space, {
    runtimeProviderId: gemini.id,
  });
  assert.equal(tierCrossEngineNoModel.effectiveAgent.runtimeProviderId, gemini.id);
  assert.equal(
    tierCrossEngineNoModel.effectiveAgent.runtimeOverride?.model,
    undefined,
    "cross-engine switch without explicit model must NOT leak Space/Partner model ID",
  );
  assert.equal(tierCrossEngineNoModel.effectiveReasoningEffort, undefined);

  const tierTaskFull = engine.resolveEffectiveRuntimeAgent(partner, space, {
    runtimeProviderId: gemini.id,
    runtimeModel: "gemini-2.5-flash",
    reasoningEffort: "low",
  });
  assert.equal(tierTaskFull.effectiveAgent.runtimeProviderId, gemini.id);
  assert.equal(tierTaskFull.effectiveAgent.runtimeOverride?.model, "gemini-2.5-flash");
  assert.equal(tierTaskFull.effectiveReasoningEffort, "low");

  // 2. matter_create persists runtimeProviderId + runtimeModel + reasoningEffort
  const created = engine.handle("matter_create", {
    orgId: org.id,
    projectId: space.id,
    title: "用 Gemini 调研",
    text: "调研最新技术方案",
    runtimeProviderId: gemini.id,
    runtimeModel: "gemini-2.5-pro",
    reasoningEffort: "high",
  });
  assert.equal(created.task.runtimeProviderId, gemini.id);
  assert.equal(created.task.runtimeModel, "gemini-2.5-pro");
  assert.equal(created.task.reasoningEffort, "high");

  // Complete root turn: primary model is now locked for routine switching,
  // while explicit recoveryOverride allows switching via the anomaly recovery card.
  const rootRun = store.begin({
    requestId: "run-root-gemini",
    text: created.task.text,
    channelId: created.task.channelId,
    agentId: partner.id,
  }, created.task.text, created.task.id);
  store.finish(rootRun.id, "completed");

  assert.throws(
    () => engine.handle("matter_set_runtime", {
      taskId: created.task.id,
      runtimeProviderId: codex.id,
      runtimeModel: "gpt-5.4-mini",
      reasoningEffort: "medium",
    }),
    /主对话已锁定/,
  );

  // Spoofed recoveryOverride on a healthy completed task is rejected; only abnormal state allows recovery switch
  assert.throws(
    () => engine.handle("matter_set_runtime", {
      taskId: created.task.id,
      runtimeProviderId: codex.id,
      runtimeModel: "gpt-5.4-mini",
      reasoningEffort: "medium",
      recoveryOverride: true,
    }),
    /主对话已锁定/,
  );

  // Explicit recoveryOverride switches Matter + queued follow-ups once in abnormal recovery state
  store.db.prepare("UPDATE background_tasks SET status = 'failed' WHERE id = ?").run(created.task.id);
  const switched = engine.handle("matter_set_runtime", {
    taskId: created.task.id,
    runtimeProviderId: codex.id,
    runtimeModel: "gpt-5.4-mini",
    reasoningEffort: "medium",
    recoveryOverride: true,
  });
  store.db.prepare("UPDATE background_tasks SET status = 'completed' WHERE id = ?").run(created.task.id);
  assert.equal(switched.task.runtimeProviderId, codex.id);
  assert.equal(switched.task.runtimeModel, "gpt-5.4-mini");
  assert.equal(switched.task.reasoningEffort, "medium");

  // Follow-up inherits the Matter runtime automatically
  engine.handle("matter_instruct", {
    taskId: created.task.id,
    instruction: "现在按方案写代码",
    deliveryMode: "queue",
  });
  const f1 = store.background.listFollowupsForMatter(created.task.id).at(-1);
  assert.equal(f1?.runtimeProviderId, codex.id);
  assert.equal(f1?.runtimeModel, "gpt-5.4-mini");
  assert.equal(f1?.reasoningEffort, "medium");

  // Routine matter_instruct attempting to switch runtime without recoveryOverride is rejected
  assert.throws(
    () => engine.handle("matter_instruct", {
      taskId: created.task.id,
      instruction: "改用 Claude 深度审校",
      deliveryMode: "queue",
      runtimeProviderId: claude.id,
      runtimeModel: "claude-opus-4-6",
      reasoningEffort: "high",
    }),
    /主对话已锁定/,
  );

  // Spoofed recoveryOverride on a healthy completed task is still rejected
  assert.throws(
    () => engine.handle("matter_set_runtime", {
      taskId: created.task.id,
      runtimeProviderId: null,
      runtimeModel: null,
      reasoningEffort: null,
      recoveryOverride: true,
    }),
    /主对话已锁定/,
  );

  // Only when the task enters an abnormal state (failed/interrupted/stopped) does recoveryOverride clear/switch runtime
  store.db.prepare("UPDATE background_tasks SET status = 'failed' WHERE id = ?").run(created.task.id);
  const reset = engine.handle("matter_set_runtime", {
    taskId: created.task.id,
    runtimeProviderId: null,
    runtimeModel: null,
    reasoningEffort: null,
    recoveryOverride: true,
  });
  assert.equal(reset.task.runtimeProviderId, undefined);
  assert.equal(reset.task.runtimeModel, undefined);
  assert.equal(reset.task.reasoningEffort, undefined);

  // 3. Schedule-level runtime override persists in schedule_config_json and propagates to spawned tasks
  const sched = engine.handle("schedule_create", {
    orgId: org.id,
    projectId: space.id,
    title: "每日轻量巡检",
    text: "快速检查线上状态",
    startsAt: Date.now() + 3_600_000,
    timeZone: "Asia/Shanghai",
    cadence: "daily",
    runtimeProviderId: gemini.id,
    runtimeModel: "gemini-2.5-flash",
    reasoningEffort: "low",
  });
  assert.equal(sched.runtimeProviderId, gemini.id);
  assert.equal(sched.runtimeModel, "gemini-2.5-flash");
  assert.equal(sched.reasoningEffort, "low");

  const spawned = store.background.runScheduleNow(sched.id, Date.now());
  assert.equal(spawned.runtimeProviderId, gemini.id);
  assert.equal(spawned.runtimeModel, "gemini-2.5-flash");
  assert.equal(spawned.reasoningEffort, "low");

  // 4. Remote workspace allowlist permits matter_set_runtime and runtimeModel cleanly
  const remoteSet = remoteWorkspaceArgs("matter_set_runtime", {
    taskId: created.task.id,
    runtimeProviderId: claude.id,
    runtimeModel: "claude-opus-4-6",
    reasoningEffort: "high",
    extraIgnored: "nope",
  });
  assert.deepEqual(remoteSet, {
    taskId: created.task.id,
    runtimeProviderId: claude.id,
    runtimeModel: "claude-opus-4-6",
    reasoningEffort: "high",
  });
});

function completeTaskForTest(store, taskId, run, text, finishedAt = Date.now()) {
  store.saveAssistant(run.id, run.assistantId, text);
  store.finish(run.id, "completed");
  store.db.prepare(
    "UPDATE background_tasks SET run_id = ?, status = 'completed', finished_at = ?, updated_at = ? WHERE id = ?",
  ).run(run.id, finishedAt, finishedAt, taskId);
}

test("Stage 1: v35 schema, per-engine channel_sessions isolation, and cross-engine continuity cue", (t) => {
  const dir = makeTempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });
  engine.tickBackground = () => ({ needsConnection: false });

  // Verify v35 schema additions exist on fresh DB
  const bgCols = store.db.prepare("PRAGMA table_info(background_tasks)").all().map((c) => c.name);
  assert.ok(bgCols.includes("runtime_routing_meta_json"));
  const fwCols = store.db.prepare("PRAGMA table_info(folder_watchers)").all().map((c) => c.name);
  assert.ok(fwCols.includes("runtime_provider_id") && fwCols.includes("runtime_override_json"));
  const sfCols = store.db.prepare("PRAGMA table_info(signal_flow_rules)").all().map((c) => c.name);
  assert.ok(sfCols.includes("runtime_provider_id") && sfCols.includes("runtime_override_json"));
  const indexes = store.db.prepare("PRAGMA index_list(channel_sessions)").all().map((i) => i.name);
  assert.ok(indexes.includes("channel_sessions_provider_lookup_idx"));

  const agy = store.workspace.upsertProvider({
    id: "rt:antigravity",
    kind: "cli_process",
    preset: "agy",
    name: "Antigravity",
    command: "agy",
    available: true,
    config: { model: "gemini-3-pro" },
  });
  const codex = store.workspace.upsertProvider({
    id: "rt:codex",
    kind: "cli_process",
    preset: "codex",
    name: "Codex CLI",
    command: "codex",
    available: true,
    config: { model: "gpt-5.4" },
  });

  const org = engine.handle("organization_upsert", { name: "单伙伴多引擎工作区", mission: "测试会话隔离" });
  const partner = engine.handle("agent_upsert", {
    orgId: org.id,
    name: "幕僚长",
    description: "主力伙伴",
    runtimeProviderId: agy.id,
  });

  const created = engine.handle("matter_create", {
    orgId: org.id,
    title: "同任务跨引擎开发与测试",
    text: "实现会话隔离",
    runtimeProviderId: agy.id,
    runtimeModel: "gemini-3-pro",
  });
  const matter = created.task;
  assert.equal(matter.runtimeRoutingMeta?.source, "manual");

  // Complete root turn on AGY and persist AGY's channel_session
  const r1 = store.begin({
    requestId: "run-agy-1",
    text: matter.text,
    channelId: matter.channelId,
    agentId: partner.id,
    runtimeProviderId: agy.id,
    runtimeModel: "gemini-3-pro",
  }, matter.text, matter.id);
  completeTaskForTest(store, matter.id, r1, "AGY 已完成会话隔离代码实现。", Date.now() - 5000);

  const agySession = store.workspace.upsertSession({
    channelId: matter.channelId,
    agentId: partner.id,
    taskId: matter.id,
    runtimeProviderId: agy.id,
    externalSessionId: "ext-agy-session-001",
    cwd: dir,
    systemContextDigest: "digest-agy-v1",
  });
  // Push AGY session updatedAt slightly earlier so Codex's intervening turn is newer
  store.db.prepare("UPDATE channel_sessions SET updated_at = ? WHERE id = ?").run(Date.now() - 4000, agySession.id);

  // Cold-start on Codex inside the same Matter: buildCrossEngineContinuityCue should give cold-start handoff digest
  const coldCue = engine.buildCrossEngineContinuityCue({
    rootTaskId: matter.id,
    currentProvider: codex,
    resumeSession: undefined,
  });
  assert.ok(coldCue && coldCue.includes("【跨引擎切换上下文交接】"));
  assert.ok(coldCue.includes("AGY 已完成会话隔离代码实现"));

  // Persist Codex's own session in the exact same (channelId, agentId, taskId) scope
  const codexSession = store.workspace.upsertSession({
    channelId: matter.channelId,
    agentId: partner.id,
    taskId: matter.id,
    runtimeProviderId: codex.id,
    externalSessionId: "ext-codex-session-001",
    cwd: dir,
    systemContextDigest: "digest-codex-v1",
  });

  // Both sessions MUST coexist independently without overwriting each other
  const activeSessions = store.workspace.listActiveSessionsForScope(matter.channelId, partner.id, matter.id);
  assert.equal(activeSessions.length, 2);
  assert.equal(
    store.workspace.getActiveSession(matter.channelId, partner.id, matter.id, agy.id)?.externalSessionId,
    "ext-agy-session-001",
  );
  assert.equal(
    store.workspace.getActiveSession(matter.channelId, partner.id, matter.id, codex.id)?.externalSessionId,
    "ext-codex-session-001",
  );
  assert.notEqual(agySession.id, codexSession.id);

  // Record a completed Codex followup turn after AGY's session updatedAt
  const f1 = store.background.createTask({
    requestId: "req-f1-codex",
    orgId: org.id,
    channelId: matter.channelId,
    assigneeAgentId: partner.id,
    taskKind: "followup",
    rootTaskId: matter.id,
    parentTaskId: matter.id,
    title: "Codex 验证测试",
    text: "跑测试并回报失败点",
    runtimeProviderId: codex.id,
    runtimeModel: "gpt-5.4",
  }, Date.now());
  const r2 = store.begin({
    requestId: "run-codex-1",
    text: f1.text,
    channelId: matter.channelId,
    agentId: partner.id,
    runtimeProviderId: codex.id,
    runtimeModel: "gpt-5.4",
  }, f1.text, f1.id);
  completeTaskForTest(store, f1.id, r2, "Codex 测试发现边界用例空值失败。", Date.now());

  // Resume AGY: buildCrossEngineContinuityCue should emit incremental cross-engine sync with Codex's intervening turn
  const agyReloaded = store.workspace.getActiveSession(matter.channelId, partner.id, matter.id, agy.id);
  const resumeCue = engine.buildCrossEngineContinuityCue({
    rootTaskId: matter.id,
    currentProvider: agy,
    resumeSession: agyReloaded,
  });
  assert.ok(resumeCue && resumeCue.includes("【跨引擎续跑增量同步】"));
  assert.ok(resumeCue.includes("Codex 测试发现边界用例空值失败"));
});

test("Stage 1: engine_handoff with autoReturn (AGY -> Codex -> AGY), task_plan_steps, and tool permissions", async (t) => {
  const dir = makeTempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });
  engine.tickBackground = () => ({ needsConnection: false });

  // Verify new canonical tools are auto-allowed without permission prompts
  for (const tool of ["mcp__keyline__engine_handoff", "mcp__keyline__task_plan_steps"]) {
    assert.equal(classifyAcpPermissionRequest(tool, {}, "workspace_write").decision, "allow");
    assert.equal(classifyRuntimePermissionAction(tool, "execute", {}, "workspace_write").decision, "allow");
  }

  const agy = store.workspace.upsertProvider({
    id: "rt:antigravity",
    kind: "cli_process",
    preset: "agy",
    name: "Antigravity",
    command: "agy",
    available: true,
    config: { model: "gemini-3-pro" },
  });
  const codex = store.workspace.upsertProvider({
    id: "rt:codex",
    kind: "cli_process",
    preset: "codex",
    name: "Codex CLI",
    command: "codex",
    available: true,
    config: { model: "gpt-5.4" },
  });
  const org = engine.handle("organization_upsert", { name: "跨引擎接力测试", mission: "AGY 接力 Codex 自动回传" });
  const partner = engine.handle("agent_upsert", {
    orgId: org.id,
    name: "幕僚长",
    description: "主力伙伴",
    runtimeProviderId: agy.id,
  });

  const created = engine.handle("matter_create", {
    orgId: org.id,
    title: "重构并跑通集成测试",
    text: "先写实现再请 Codex 验证",
    runtimeProviderId: agy.id,
    runtimeModel: "gemini-3-pro",
  });
  const matter = created.task;

  // Save AGY's preserved session
  store.workspace.upsertSession({
    channelId: matter.channelId,
    agentId: partner.id,
    taskId: matter.id,
    runtimeProviderId: agy.id,
    externalSessionId: "ext-agy-relay-01",
    cwd: dir,
    systemContextDigest: "digest-agy",
  });

  const grant = {
    token: "test-token",
    runId: "run-agy-relay-1",
    channelId: matter.channelId,
    agentId: partner.id,
    agent: partner,
    taskId: matter.id,
    rootTaskId: matter.id,
    runtimeProviderId: agy.id,
    runtimeModel: "gemini-3-pro",
    unlockedToolsets: new Set(["team"]),
  };
  const mcpCtx = engine.mcp.createToolContext();

  // 1. Catalog retires engine_handoff and exposes run_engine_subagent + locked task_plan_steps
  const catalog = buildMcpCatalogForGrant(grant, mcpCtx);
  assert.equal(catalog.authorizedTools.has("engine_handoff"), false, "engine_handoff must be retired from default catalog");
  const subagentTool = catalog.authorizedTools.get("run_engine_subagent");
  const planTool = catalog.authorizedTools.get("task_plan_steps");
  assert.ok(subagentTool, "run_engine_subagent should be authorized");
  assert.ok(planTool, "task_plan_steps should be authorized");
  assert.ok(subagentTool.description.includes("rt:antigravity") && subagentTool.description.includes("rt:codex"));

  // 2. Legacy handler remains tolerant if invoked directly, and task_plan_steps inherits locked primary model
  await assert.rejects(
    () => handleTeamMcpTool(mcpCtx, grant, "engine_handoff", {
      targetEngine: "antigravity",
      subject: "自己转给自己",
      summary: "不应允许",
    }),
    /目标引擎与当前引擎相同/,
  );

  // 5. task_plan_steps no longer overrides step engines (inherits Matter's locked primary model)
  const planned = await handleTeamMcpTool(mcpCtx, grant, "task_plan_steps", {
    steps: [
      { key: "arch", title: "架构核查", text: "核查模块边界", targetEngine: "antigravity", model: "gemini-3-pro" },
      { key: "tests", title: "全量单测", text: "执行单测回归", targetEngine: "codex", model: "gpt-5.4", reasoningEffort: "medium", dependsOnKeys: ["arch"] },
    ],
  });
  assert.equal(planned.created.length, 2);
  const step1 = store.background.task(planned.created[0].taskId);
  const step2 = store.background.task(planned.created[1].taskId);
  assert.equal(step1.runtimeProviderId, agy.id);
  assert.equal(step2.runtimeProviderId, agy.id, "substep targeting another engine must inherit locked Matter primary engine");
  assert.notEqual(step2.runtimeModel, "gpt-5.4");
});

test("Stage 1: matter_retry_with_runtime (re-answer), watcher and signal flow runtime overrides", (t) => {
  const dir = makeTempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });
  engine.tickBackground = () => ({ needsConnection: false });

  const codex = store.workspace.upsertProvider({
    id: "rt:codex",
    kind: "cli_process",
    preset: "codex",
    name: "Codex CLI",
    command: "codex",
    available: true,
    config: { model: "gpt-5.4" },
  });
  const claude = store.workspace.upsertProvider({
    id: "rt:claude",
    kind: "cli_process",
    preset: "claude",
    name: "Claude Code",
    command: "claude",
    available: true,
    config: { model: "claude-opus-4-6" },
  });
  const org = engine.handle("organization_upsert", { name: "重答与自动化测试", mission: "验证换引擎重答和自动化覆盖" });
  const partner = engine.handle("agent_upsert", {
    orgId: org.id,
    name: "幕僚长",
    description: "主力伙伴",
    runtimeProviderId: codex.id,
  });

  // 1. Re-answer a completed turn with another engine while keeping prior reply intact
  const created = engine.handle("matter_create", {
    orgId: org.id,
    title: "设计缓存失效方案",
    text: "给出分布式缓存失效设计建议",
    runtimeProviderId: codex.id,
    runtimeModel: "gpt-5.4",
  });
  const rootRun = store.begin({
    requestId: "run-codex-orig",
    text: created.task.text,
    channelId: created.task.channelId,
    agentId: partner.id,
    runtimeProviderId: codex.id,
    runtimeModel: "gpt-5.4",
  }, created.task.text, created.task.id);
  completeTaskForTest(store, created.task.id, rootRun, "Codex 原版回答：采用双删 + TTL。");

  assert.throws(
    () => engine.handle("matter_retry_with_runtime", {
      taskId: created.task.id,
      runtimeProviderId: claude.id,
      runtimeModel: "claude-opus-4-6",
    }),
    /主对话已锁定/,
  );

  assert.throws(
    () => engine.handle("matter_retry_with_runtime", {
      taskId: created.task.id,
      runtimeProviderId: claude.id,
      runtimeModel: "claude-opus-4-6",
      recoveryOverride: true,
    }),
    /主对话已锁定|未处于运行异常/,
  );

  // Simulate abnormal failure state so the recovery card can switch to backup model
  store.db.prepare("UPDATE background_tasks SET status = 'failed' WHERE id = ?").run(created.task.id);
  engine.handle("matter_retry_with_runtime", {
    taskId: created.task.id,
    runtimeProviderId: claude.id,
    runtimeModel: "claude-opus-4-6",
    reasoningEffort: "high",
    recoveryOverride: true,
    sourceTurnText: "给出分布式缓存失效设计建议",
    sourceProviderId: codex.id,
    sourceModel: "gpt-5.4",
  });
  const retryFollowup = store.background.listFollowupsForMatter(created.task.id).at(-1);
  assert.ok(retryFollowup, "matter_retry_with_runtime should create a followup task");
  assert.equal(retryFollowup.runtimeProviderId, claude.id);
  assert.equal(retryFollowup.runtimeModel, "claude-opus-4-6");
  assert.equal(retryFollowup.reasoningEffort, "high");
  assert.equal(retryFollowup.runtimeRoutingMeta?.source, "manual");
  assert.equal(retryFollowup.runtimeRoutingMeta?.reason, "reanswer");
  // Original reply must remain untouched on the root task
  const origMessages = store.backgroundDetail(created.task.id, false).messages;
  assert.equal(origMessages.filter((m) => m.role === "assistant").at(-1)?.text, "Codex 原版回答：采用双删 + TTL。");

  // 2. Folder watcher runtime override persistence + clear
  const watcher = engine.handle("watcher_create", {
    orgId: org.id,
    title: "归档 PDF 监控",
    folderPath: dir,
    extensions: ["pdf"],
    promptTemplate: "提取合同关键条款",
    runtimeProviderId: claude.id,
    runtimeOverride: { model: "claude-opus-4-6", reasoningEffort: "medium" },
  });
  assert.equal(watcher.runtimeProviderId, claude.id);
  assert.equal(watcher.runtimeOverride?.model, "claude-opus-4-6");
  assert.equal(watcher.runtimeOverride?.reasoningEffort, "medium");

  const watcherCleared = engine.handle("watcher_update", {
    watcherId: watcher.id,
    runtimeProviderId: null,
    runtimeOverride: null,
  });
  assert.equal(watcherCleared.runtimeProviderId, undefined);
  assert.equal(watcherCleared.runtimeOverride, undefined);

  // 3. Signal flow rule runtime override persistence + clear
  const flow = engine.handle("signal_flow_upsert", {
    orgId: org.id,
    title: "高优工单自动分拣",
    source: { kind: "webhook", secret: "sec-123" },
    target: { kind: "matter", promptTemplate: "分析工单 {{payload}}" },
    runtimeProviderId: claude.id,
    runtimeOverride: { model: "claude-opus-4-6", reasoningEffort: "low" },
  });
  assert.equal(flow.runtimeProviderId, claude.id);
  assert.equal(flow.runtimeOverride?.model, "claude-opus-4-6");
  assert.equal(flow.runtimeOverride?.reasoningEffort, "low");

  const flowCleared = engine.handle("signal_flow_upsert", {
    id: flow.id,
    orgId: org.id,
    title: "高优工单自动分拣",
    source: { kind: "webhook", secret: "sec-123" },
    target: { kind: "matter", promptTemplate: "分析工单 {{payload}}" },
    runtimeProviderId: null,
    runtimeOverride: null,
  });
  assert.equal(flowCleared.runtimeProviderId, undefined);
  assert.equal(flowCleared.runtimeOverride, undefined);
});

test("matter_xray engineSessions, clean-context followup, one-shot autoReturn, and run sessionMode work end-to-end", async (t) => {
  const dir = makeTempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });
  engine.tickBackground = () => ({ needsConnection: false });

  const agy = store.workspace.upsertProvider({
    id: "rt:antigravity",
    kind: "cli_process",
    preset: "agy",
    name: "Antigravity",
    command: "agy",
    available: true,
    config: { model: "gemini-4-neon-xhigh" },
  });
  const astra = store.workspace.upsertProvider({
    id: "rt:astra",
    kind: "cli_process",
    preset: "codex",
    name: "Astra",
    command: "astra",
    available: true,
    config: { model: "astra-1" },
  });

  const org = engine.handle("organization_upsert", { name: "上下文与回传测试工作区", mission: "验证通用切模与回传" });
  const partner = engine.handle("agent_upsert", {
    orgId: org.id,
    name: "幕僚长",
    description: "主力伙伴",
    runtimeProviderId: agy.id,
  });

  const created = engine.handle("matter_create", {
    orgId: org.id,
    title: "通用跨引擎上下文与自动切回验证",
    text: "实现缓存模块",
    runtimeProviderId: agy.id,
    runtimeModel: "gemini-4-neon-xhigh",
  });
  const matter = created.task;

  // Complete root turn on AGY and bind AGY's warm session + started event with sessionMode
  const rootRun = store.begin({
    requestId: "run-root-agy",
    text: matter.text,
    channelId: matter.channelId,
    agentId: partner.id,
    runtimeProviderId: agy.id,
    runtimeModel: "gemini-4-neon-xhigh",
  }, matter.text, matter.id);
  store.event(rootRun.id, "started", {
    provider: agy.id,
    runtimeKind: agy.kind,
    model: "gemini-4-neon-xhigh",
    sessionMode: "fresh",
    cwd: dir,
  });
  completeTaskForTest(store, matter.id, rootRun, "已完成首版缓存实现，核心逻辑在 cache.ts。");
  store.workspace.upsertSession({
    channelId: matter.channelId,
    agentId: partner.id,
    taskId: matter.id,
    runtimeProviderId: agy.id,
    externalSessionId: "ext-agy-warm-01",
    cwd: dir,
    contextInputTokens: 48_000,
    incrementTurns: true,
  });

  // 1. matter_xray exposes engineSessions and sessionMode
  const xray1 = engine.handle("matter_xray", { taskId: matter.id });
  assert.equal(xray1.engineSessions?.length, 1);
  assert.equal(xray1.engineSessions?.[0]?.runtimeProviderId, agy.id);
  assert.equal(xray1.engineSessions?.[0]?.turnCount, 1);
  assert.equal(xray1.engineSessions?.[0]?.contextInputTokens, 48_000);
  assert.equal(xray1.runsByTask?.[matter.id]?.sessionMode, "fresh");

  // 2. Silent one-shot cross-engine instruct is rejected under locked primary model
  assert.throws(
    () => engine.handle("matter_instruct", {
      taskId: matter.id,
      instruction: "独立检查 cache.ts 是否有并发竞态",
      contextMode: "clean",
      autoReturn: true,
      oneShotRuntime: {
        runtimeProviderId: astra.id,
        runtimeModel: "astra-1",
        reasoningEffort: "high",
      },
    }),
    /不支持静默单轮换模/,
  );

  // Primary matter runtime & AGY warm session MUST remain intact
  const matterAfterOneShot = store.background.task(matter.id);
  assert.equal(matterAfterOneShot.runtimeProviderId, agy.id);
  assert.equal(matterAfterOneShot.runtimeModel, "gemini-4-neon-xhigh");
  assert.equal(
    store.workspace.getActiveSession(matter.channelId, partner.id, matter.id, agy.id)?.externalSessionId,
    "ext-agy-warm-01",
  );

  // 3. Remote workspace allowlist permits recoveryOverride on matter_retry_with_runtime & matter_set_runtime
  const remoteRetry = remoteWorkspaceArgs("matter_retry_with_runtime", {
    taskId: matter.id,
    runtimeProviderId: astra.id,
    recoveryOverride: true,
    ignoredField: "drop-me",
  });
  assert.deepEqual(remoteRetry, {
    taskId: matter.id,
    runtimeProviderId: astra.id,
    recoveryOverride: true,
  });
});

test("engine_handoff preserves calling followup grant.taskId as sourceTaskId even when caller passes root Matter ID as taskId", async (t) => {
  const dir = makeTempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });
  engine.tickBackground = () => ({ needsConnection: false });

  const agy = store.workspace.upsertProvider({
    id: "rt:agy",
    kind: "cli_process",
    preset: "agy",
    name: "Antigravity",
    command: "agy",
    available: true,
    config: { model: "gemini-4-neon-xhigh" },
  });
  const codex = store.workspace.upsertProvider({
    id: "rt:codex",
    kind: "cli_process",
    preset: "codex",
    name: "Codex CLI",
    command: "codex",
    available: true,
    config: { model: "gpt-6.3-astra" },
  });
  const org = engine.handle("organization_upsert", { name: "溯源测试", mission: "核验 follow-up 交接 sourceTaskId" });
  const partner = engine.handle("agent_upsert", {
    orgId: org.id,
    name: "幕僚长",
    runtimeProviderId: agy.id,
  });
  const created = engine.handle("matter_create", {
    orgId: org.id,
    title: "长对话滚动优化",
    text: "首轮排查",
    runtimeProviderId: agy.id,
  });
  const matter = created.task;
  const rRoot = store.begin({
    requestId: "run-root-src",
    text: matter.text,
    channelId: matter.channelId,
    agentId: partner.id,
  }, matter.text, matter.id);
  completeTaskForTest(store, matter.id, rRoot, "首轮完成");

  engine.handle("matter_instruct", { taskId: matter.id, instruction: "修复三轮复审问题并让 Codex 复审" });
  const followup = store.background.listFollowupsForMatter(matter.id).at(-1);
  assert.ok(followup && followup.id !== matter.id);

  const grant = {
    token: "tok-followup-handoff",
    runId: "run-followup-handoff",
    channelId: matter.channelId,
    agentId: partner.id,
    agent: partner,
    taskId: followup.id,
    rootTaskId: matter.id,
    runtimeProviderId: agy.id,
    runtimeModel: "gemini-4-neon-xhigh",
    unlockedToolsets: new Set(["team"]),
  };
  const mcpCtx = engine.mcp.createToolContext();

  // Model passes root Matter ID as `taskId` (common LLM pattern)
  const receipt = await handleTeamMcpTool(mcpCtx, grant, "engine_handoff", {
    taskId: matter.id,
    rootTaskId: matter.id,
    runtimeProviderId: codex.id,
    model: "gpt-6.3-astra",
    intent: "review",
    contextMode: "clean",
    subject: "Round 4 Review",
    summary: "已完成整改，请只读复审。",
  });
  const reviewTaskId = receipt.wokenTaskId;
  assert.ok(reviewTaskId);
  const reviewTask = store.background.task(reviewTaskId);
  assert.equal(reviewTask.parentTaskId, followup.id, "reviewTask.parentTaskId must point to the calling followup turn");
  const relayMails = store.workspace.listMatterRelayMail(matter.id);
  const reviewMail = relayMails.find((m) => m.metadata?.wokenTaskId === reviewTaskId);
  assert.equal(reviewMail?.metadata?.sourceTaskId, followup.id, "relay mail sourceTaskId must preserve calling followup grant.taskId");
});
