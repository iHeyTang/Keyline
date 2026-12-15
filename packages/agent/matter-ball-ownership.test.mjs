import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { extractReadableSummary, stripAgentDirectives } from "./text-sanitize.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-ball-ownership-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitUntil(fn, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

test("stripAgentDirectives strips legacy keyline-handoff blocks and extractReadableSummary skips a2ui fences", () => {
  const legacyRaw = [
    "已完成登录模块的重构，改动集中在 `auth.ts` 与 `session.ts`。",
    "",
    "```keyline-handoff",
    JSON.stringify({ currentState: "legacy", readiness: "needs_next_step", nextActions: [] }),
    "```",
  ].join("\n");
  assert.equal(stripAgentDirectives(legacyRaw), "已完成登录模块的重构，改动集中在 `auth.ts` 与 `session.ts`。");

  const withA2UI = [
    "已完成登录模块的重构，改动集中在 `auth.ts` 与 `session.ts`。",
    "",
    "```a2ui",
    JSON.stringify({ type: "Card", children: [{ type: "Text", text: "内部卡片" }] }),
    "```",
  ].join("\n");
  assert.equal(extractReadableSummary(withA2UI, 120), "已完成登录模块的重构，改动集中在 auth.ts 与 session.ts。");
});

test("matter_mark_viewed never clears needs_action, and dependency/timer wake-ups support notify and auto_resume", async (t) => {
  const dir = tempDir(t);
  const cliPath = join(dir, "mock-handoff-cli.mjs");
  writeFileSync(cliPath, `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const prompt = readFileSync(0, "utf8");
if (prompt.includes("自动续跑验证")) {
  console.log("已自动承接任务B的接口文档，前端联调完成！");
} else if (prompt.includes("任务B")) {
  console.log(\`任务B接口文档已补全，下游可以接入。

\\\`\\\`\\\`a2ui
{
  "type": "Card",
  "children": [
    { "type": "Text", "text": "接口文档已就绪" },
    { "type": "Button", "label": "校验示例请求", "variant": "filled", "prompt": "请补充 curl 验证示例" }
  ]
}
\\\`\\\`\\\`\`);
} else {
  console.log("初版页面已完成，等待任务B的接口文档。");
}
`, { mode: 0o755 });

  const store = new AgentStore(dir);
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  const provider = engine.handle("runtime_provider_upsert", {
    id: "rt:mock-ball",
    name: "Mock Ball CLI",
    kind: "cli_process",
    preset: "custom",
    command: process.execPath,
    config: { argsTemplate: [cliPath], promptMode: "stdin", outputMode: "plain_text", mcpInjectMode: "env_only" },
    available: true,
  });
  const coder = engine.handle("agent_upsert", {
    id: "agent:coder",
    slug: "coder",
    name: "研发伙伴",
    runtimeProviderId: provider.id,
  });

  // 1. Create Task A and wait for delivery
  const createdA = await engine.handle("matter_create", {
    requestId: "ball-a-1",
    title: "任务A：前端页面",
    text: "先完成初版前端页面布局",
    ownerAgentId: coder.id,
  });
  const deliveredA = await waitUntil(() => {
    const m = store.listMatters({}).find((x) => x.task.id === createdA.task.id);
    return m && m.matterPhase === "completed" ? m : null;
  });
  assert.equal(deliveredA.disposition, "needs_action");
  assert.ok(deliveredA.lastDeliveredAt && deliveredA.lastDeliveredAt > 0);
  assert.equal(deliveredA.lastViewedAt, undefined);
  assert.match(deliveredA.bossSummary, /初版页面已完成/);

  // 2. Peeking at Task A sets lastViewedAt but NEVER clears disposition (`needs_action` -> viewedPending)
  const viewedA = engine.handle("matter_mark_viewed", { taskId: createdA.task.id });
  assert.equal(viewedA.disposition, "needs_action");
  assert.ok(viewedA.lastViewedAt && viewedA.lastViewedAt >= viewedA.lastDeliveredAt);

  // 3. Create Task C (snoozed with wakeAt in the past) to verify timer wake-up
  const createdC = await engine.handle("matter_create", {
    requestId: "ball-c-1",
    title: "任务C：定时提醒测试",
    text: "整理纪要",
    ownerAgentId: coder.id,
  });
  await waitUntil(() => {
    const m = store.listMatters({}).find((x) => x.task.id === createdC.task.id);
    return m && m.matterPhase === "completed" ? m : null;
  });
  const pastWake = Date.now() - 1_000;
  engine.handle("matter_set_disposition", {
    taskId: createdC.task.id,
    disposition: "waiting",
    waitingMeta: { reason: "晚点再看", wakeAt: pastWake, onWakeAction: "notify_user" },
  });
  // `matter_set_disposition` calls tickBackground immediately so a past wakeAt wakes right back to needs_action!
  const wokeC = store.listMatters({}).find((x) => x.task.id === createdC.task.id);
  assert.equal(wokeC.disposition, "needs_action");
  assert.match(wokeC.bossSummary ?? "", /晚点再看/);

  // 4. Create Task B (with inline keyline-handoff block) and park Task A waiting on Task B with auto_resume!
  // Hold Task B queued briefly? No, create Task B and immediately set A waiting on B before/or wait for a paused B.
  // To guarantee deterministic order without race, create Task B while pausing nothing: use an unassigned/not-yet-completed task first, or create B and wait?
  // Better: create a second agent without provider so Task B stays queued until we bind provider!
  const pausedAgent = engine.handle("agent_upsert", {
    id: "agent:paused-dep",
    slug: "paused-dep",
    name: "待启动伙伴",
    runtimeProviderId: "",
  });
  const createdB = await engine.handle("matter_create", {
    requestId: "ball-b-1",
    title: "任务B：接口文档",
    text: "补全任务B接口文档",
    ownerAgentId: pausedAgent.id,
  });
  assert.equal(createdB.disposition, "in_progress");

  // Park Task A waiting on Task B with auto_resume checked!
  const waitingA = engine.handle("matter_set_disposition", {
    taskId: createdA.task.id,
    disposition: "waiting",
    waitingMeta: {
      reason: "等接口文档完成",
      waitForMatterIds: [createdB.task.id],
      onWakeAction: "auto_resume",
      autoResumePrompt: "自动续跑验证：请根据任务B接口文档完成联调",
    },
  });
  assert.equal(waitingA.disposition, "waiting");
  assert.deepEqual(waitingA.waitingMeta?.waitForMatterIds, [createdB.task.id]);
  assert.equal(waitingA.waitingMeta?.onWakeAction, "auto_resume");

  // Now bind provider to pausedAgent and tick so Task B runs and delivers!
  engine.handle("agent_upsert", {
    id: pausedAgent.id,
    slug: "paused-dep",
    name: "待启动伙伴",
    runtimeProviderId: provider.id,
  });
  engine.handle("background_tick", {});

  // Wait for Task B to finish with readable bossSummary skipping the trailing a2ui block
  const deliveredB = await waitUntil(() => {
    const m = store.listMatters({}).find((x) => x.task.id === createdB.task.id);
    return m && m.matterPhase === "completed" ? m : null;
  });
  assert.equal(deliveredB.disposition, "needs_action");
  assert.equal(deliveredB.bossSummary, "任务B接口文档已补全，下游可以接入。");

  // Task A should have auto-resumed and completed its follow-up!
  const autoResumedA = await waitUntil(() => {
    const xray = engine.handle("matter_xray", { taskId: createdA.task.id });
    const doneFollowup = xray.timeline.find(
      (item) => item.kind === "followup" && item.subKind === "followup_completed" && item.body.includes("前端联调完成"),
    );
    return doneFollowup ? xray : null;
  });
  assert.equal(autoResumedA.matter.disposition, "needs_action");
  assert.equal(autoResumedA.matter.waitingMeta, undefined);

  // 5. Closing Task B sets disposition=closed cleanly
  const closeRes = engine.handle("matter_set_disposition", {
    taskId: createdB.task.id,
    disposition: "closed",
  });
  assert.equal(closeRes.disposition, "closed");
  assert.ok(closeRes.closedAt && closeRes.closedAt > 0);

  // 6. Sending a follow-up instruction on closed Task B automatically reopens & runs it!
  const instructRes = engine.handle("matter_instruct", {
    taskId: createdB.task.id,
    instruction: "请补充 curl 验证示例",
  });
  assert.equal(instructRes.matter.disposition, "in_progress");
  assert.equal(instructRes.matter.closedAt, undefined);

  // 7. Shelving Task A and directly sending an instruction automatically clears waitingMeta and resumes!
  const futureWake = Date.now() + 60 * 60 * 1000;
  const shelvedA = engine.handle("matter_set_disposition", {
    taskId: createdA.task.id,
    disposition: "waiting",
    waitingMeta: { reason: "等产品确认", wakeAt: futureWake, onWakeAction: "notify_user" },
  });
  assert.equal(shelvedA.disposition, "waiting");
  assert.equal(shelvedA.waitingMeta?.reason, "等产品确认");

  const resumedFromWait = engine.handle("matter_instruct", {
    taskId: createdA.task.id,
    instruction: "产品已确认，直接按方案一实现",
  });
  assert.equal(resumedFromWait.matter.disposition, "in_progress");
  assert.equal(resumedFromWait.matter.matterPhase, "running");
  assert.equal(resumedFromWait.matter.waitingMeta, undefined);

  // 8. Reopening a cancelled matter via matter_set_disposition clears cancelled matterPhase cleanly
  store.updateMatterMeta(createdC.task.id, { matterPhase: "cancelled", disposition: "closed" });
  const reopenedCancelled = engine.handle("matter_set_disposition", {
    taskId: createdC.task.id,
    disposition: "needs_action",
  });
  assert.equal(reopenedCancelled.disposition, "needs_action");
  assert.notEqual(reopenedCancelled.matterPhase, "cancelled");
});
