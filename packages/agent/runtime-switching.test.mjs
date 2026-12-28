import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { remoteWorkspaceArgs } from "./remote-workspace.ts";
import { LATEST_LOCAL_SCHEMA_VERSION } from "./migrations/index.ts";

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

  assert.equal(LATEST_LOCAL_SCHEMA_VERSION, 34);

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

  // Complete root turn, then verify matter_set_runtime switches Matter + queued follow-ups mid-conversation
  const rootRun = store.begin({
    requestId: "run-root-gemini",
    text: created.task.text,
    channelId: created.task.channelId,
    agentId: partner.id,
  }, created.task.text, created.task.id);
  store.finish(rootRun.id, "completed");

  const switched = engine.handle("matter_set_runtime", {
    taskId: created.task.id,
    runtimeProviderId: codex.id,
    runtimeModel: "gpt-5.4-mini",
    reasoningEffort: "medium",
  });
  assert.equal(switched.task.runtimeProviderId, codex.id);
  assert.equal(switched.task.runtimeModel, "gpt-5.4-mini");
  assert.equal(switched.task.reasoningEffort, "medium");

  // Follow-up inherits the switched Matter runtime automatically
  engine.handle("matter_instruct", {
    taskId: created.task.id,
    instruction: "现在按方案写代码",
    deliveryMode: "queue",
  });
  const f1 = store.background.listFollowupsForMatter(created.task.id).at(-1);
  assert.equal(f1?.runtimeProviderId, codex.id);
  assert.equal(f1?.runtimeModel, "gpt-5.4-mini");
  assert.equal(f1?.reasoningEffort, "medium");

  // Inline override via matter_instruct switches root & queued follow-up together
  engine.handle("matter_instruct", {
    taskId: created.task.id,
    instruction: "改用 Claude 深度审校",
    deliveryMode: "queue",
    runtimeProviderId: claude.id,
    runtimeModel: "claude-opus-4-6",
    reasoningEffort: "high",
  });
  const updatedRoot = store.background.task(created.task.id);
  assert.equal(updatedRoot.runtimeProviderId, claude.id);
  assert.equal(updatedRoot.runtimeModel, "claude-opus-4-6");
  assert.equal(updatedRoot.reasoningEffort, "high");

  // Resetting Matter runtime back to null clears explicit override (falls back to Space default)
  const reset = engine.handle("matter_set_runtime", {
    taskId: created.task.id,
    runtimeProviderId: null,
    runtimeModel: null,
    reasoningEffort: null,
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
