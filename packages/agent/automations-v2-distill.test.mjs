import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  distillTaskToMicroToolDraft,
  distillTaskToPlaybookDraft,
  evaluateTwoStageGate,
} from "./automation-pipeline.ts";
import { deriveAutomationTaskSource } from "./background-store.ts";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

test("evaluateTwoStageGate handles always, on_non_empty, and on_change modes accurately", () => {
  const emptyJson = evaluateTwoStageGate({
    mode: "on_non_empty",
    toolOutputText: '{"changed":false}',
    rawOutput: { changed: false },
  });
  assert.equal(emptyJson.shouldWakeAgent, false);
  assert.ok(emptyJson.skipReason);

  const nonEmpty = evaluateTwoStageGate({
    mode: "on_non_empty",
    toolOutputText: '{"changed":true,"items":["a"]}',
    rawOutput: { changed: true, items: ["a"] },
  });
  assert.equal(nonEmpty.shouldWakeAgent, true);

  const firstChange = evaluateTwoStageGate({
    mode: "on_change",
    toolOutputText: "price=199",
    rawOutput: "price=199",
  });
  assert.equal(firstChange.shouldWakeAgent, true);

  const sameChange = evaluateTwoStageGate({
    mode: "on_change",
    toolOutputText: "price=199",
    rawOutput: "price=199",
    previousHash: firstChange.hash,
  });
  assert.equal(sameChange.shouldWakeAgent, false);
  assert.match(sameChange.skipReason ?? "", /一致/);

  const changedAgain = evaluateTwoStageGate({
    mode: "on_change",
    toolOutputText: "price=179",
    rawOutput: "price=179",
    previousHash: firstChange.hash,
  });
  assert.equal(changedAgain.shouldWakeAgent, true);
});

test("distillTaskToPlaybookDraft auto-parameterizes URLs, paths, and ISO dates", () => {
  const draft = distillTaskToPlaybookDraft({
    title: "每日接口巡检",
    text: "请检查 https://api.example.com/v1/health 与 /Users/alice/logs/app.log 在 2026-12-12 的异常情况",
    bossSummary: "汇总接口与日志异常",
    ownerAgentId: "agent-ops",
  });
  assert.equal(draft.promptTemplate.includes("{{链接}}"), true);
  assert.equal(draft.promptTemplate.includes("{{文件路径}}"), true);
  assert.equal(draft.promptTemplate.includes("{{日期}}"), true);
  assert.deepEqual(draft.detectedVariables, ["链接", "文件路径", "日期"]);
  assert.equal(draft.agentId, "agent-ops");

  const toolDraft = distillTaskToMicroToolDraft({
    title: "日志关键词提取",
    text: "提取 error 行",
  });
  assert.ok(toolDraft.slug.length >= 3);
  assert.ok(toolDraft.code.includes("export default async function run"));
});

test("AgentEngine persists toolGateMode, distills completed tasks, and runs gated automation_webhook_trigger", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-auto-v2-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  try {
    // 1. Persisted toolGateMode on schedule and watcher
    const schedule = await engine.handle("schedule_create", {
      requestId: "sched-gate-1",
      title: "两段式监控",
      text: "发现变化时分析：{{toolOutput}}",
      startsAt: Date.now() + 3600_000,
      timeZone: "Asia/Shanghai",
      cadence: "hourly",
      toolGateMode: "on_change",
    });
    assert.equal(schedule.toolGateMode, "on_change");

    const watcher = await engine.handle("watcher_create", {
      title: "票据初筛",
      folderPath: dir,
      extensions: [".txt"],
      promptTemplate: "分析发票：{{toolOutput}}",
      toolGateMode: "on_non_empty",
    });
    assert.equal(watcher.toolGateMode, "on_non_empty");

    // 2. Distill a task into Playbook & Micro-Tool drafts
    const task = store.createBackgroundTask({
      requestId: "distill-src-1",
      title: "整理周报",
      text: "请整理 /Users/dev/docs/weekly.md 并核对 https://status.example.com 在 2026-12-10 的状态",
    });
    const pbRes = await engine.handle("matter_distill_draft", { taskId: task.id, target: "playbook" });
    assert.equal(pbRes.target, "playbook");
    assert.equal(pbRes.draft.promptTemplate.includes("{{文件路径}}"), true);
    assert.equal(pbRes.draft.promptTemplate.includes("{{链接}}"), true);

    const toolRes = await engine.handle("matter_distill_draft", { taskId: task.id, target: "micro_tool" });
    assert.equal(toolRes.target, "micro_tool");
    assert.ok(toolRes.draft.code.includes("run(input)"));

    // 3. Register a 0-Token micro-tool and test gated automation_webhook_trigger
    const microTool = await engine.handle("micro_tool_publish", {
      slug: "gate-checker",
      title: "条件预筛器",
      description: "测试两段式门控",
      inputSchema: { type: "object", properties: { flag: { type: "string" }, msg: { type: "string" } } },
      permissions: [],
      code: `export default async function run(input) {
        if (input?.flag === "skip") return { changed: false };
        return { changed: true, note: "found alert: " + (input?.msg || "ok") };
      }`,
    });

    const skipped = await engine.handle("automation_webhook_trigger", {
      toolSlug: "gate-checker",
      toolGateMode: "on_non_empty",
      text: "分析报警结果",
      payload: { flag: "skip" },
    });
    assert.equal(skipped.status, "skipped_by_gate");
    assert.equal(skipped.toolId, microTool.id);

    const toolOnly = await engine.handle("automation_webhook_trigger", {
      toolSlug: "gate-checker",
      payload: { msg: "disk 95%" },
    });
    assert.equal(toolOnly.status, "tool_only");
    assert.match(toolOnly.toolOutputText, /disk 95%/);
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deriveAutomationTaskSource and automation_tasks_list unify schedule, folder watcher, and GitHub watcher tasks", async () => {
  assert.deepEqual(deriveAutomationTaskSource("sched-1", "schedule:sched-1:100"), {
    kind: "schedule",
    ruleId: "sched-1",
  });
  assert.deepEqual(deriveAutomationTaskSource(null, "watcher:watch:abc123456789:1700000:a1b2c3"), {
    kind: "watcher",
    ruleId: "watch:abc123456789",
  });
  assert.deepEqual(deriveAutomationTaskSource(null, "ghwatch:ghwatch:def987654321:issue-42:1700000"), {
    kind: "github_watcher",
    ruleId: "ghwatch:def987654321",
  });
  assert.equal(deriveAutomationTaskSource(null, "manual-task-1"), undefined);

  const dir = mkdtempSync(join(tmpdir(), "keyline-auto-tasks-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  try {
    const org = await engine.handle("organization_upsert", { name: "个人空间" });
    await engine.handle("organization_set_active", { orgId: org.id });
    const projectA = await engine.handle("project_upsert", { orgId: org.id, name: "superun", color: "#f59e0b" });
    const projectB = await engine.handle("project_upsert", { orgId: org.id, name: "mofli", color: "#2563eb" });

    const schedule = await engine.handle("schedule_create", {
      orgId: org.id,
      requestId: "sched-list-1",
      projectId: projectA.id,
      title: "跟进 superun 飞书待办需求",
      text: "汇总今日待办",
      startsAt: Date.now() + 3600_000,
      timeZone: "Asia/Shanghai",
      cadence: "daily",
    });
    const schedTask = store.runScheduleNow(schedule.id);

    const watcherTask = store.createBackgroundTask({
      orgId: org.id,
      projectId: projectA.id,
      requestId: "watcher:watch:abcd1234ef56:1700001:aa11bb",
      title: "票据监听 · invoice.pdf",
      text: "提取发票金额",
    });

    const ghTask = store.createBackgroundTask({
      orgId: org.id,
      projectId: projectB.id,
      requestId: "ghwatch:ghwatch:998877665544:issue-7:1700002",
      title: "[org/repo #7] 修复崩溃",
      text: "分析 issue",
    });

    const manualTask = store.createBackgroundTask({
      orgId: org.id,
      projectId: projectA.id,
      requestId: "manual-boss-task-1",
      title: "苹果审核被拒绝了",
      text: "手动任务不应混入自动化任务列表",
    });

    const allAuto = await engine.handle("automation_tasks_list", {});
    const allIds = allAuto.map((m) => m.task.id);
    assert.ok(allIds.includes(schedTask.id));
    assert.ok(allIds.includes(watcherTask.id));
    assert.ok(allIds.includes(ghTask.id));
    assert.ok(!allIds.includes(manualTask.id), "manual task must not appear in automation_tasks_list");

    const schedEntry = allAuto.find((m) => m.task.id === schedTask.id);
    assert.deepEqual(schedEntry?.task.automationSource, { kind: "schedule", ruleId: schedule.id });

    const projAOnly = await engine.handle("automation_tasks_list", { projectId: projectA.id });
    assert.deepEqual(
      new Set(projAOnly.map((m) => m.task.id)),
      new Set([schedTask.id, watcherTask.id]),
    );

    const schedOnly = await engine.handle("automation_tasks_list", {
      ruleKind: "schedule",
      ruleId: schedule.id,
    });
    assert.deepEqual(schedOnly.map((m) => m.task.id), [schedTask.id]);

    const watcherOnly = await engine.handle("automation_tasks_list", {
      ruleKind: "watcher",
      ruleId: "watch:abcd1234ef56",
    });
    assert.deepEqual(watcherOnly.map((m) => m.task.id), [watcherTask.id]);
    assert.deepEqual(watcherOnly[0]?.task.automationSource, {
      kind: "watcher",
      ruleId: "watch:abcd1234ef56",
    });

    const ghOnly = await engine.handle("automation_tasks_list", {
      ruleKind: "github_watcher",
      ruleId: "ghwatch:998877665544",
    });
    assert.deepEqual(ghOnly.map((m) => m.task.id), [ghTask.id]);
    assert.deepEqual(ghOnly[0]?.task.automationSource, {
      kind: "github_watcher",
      ruleId: "ghwatch:998877665544",
    });
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("automation_tasks_list pages past the most recent 80 runs and keeps the original closed task openable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-auto-history-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  try {
    const org = await engine.handle("organization_upsert", { name: "个人空间" });
    const project = await engine.handle("project_upsert", { orgId: org.id, name: "巡检" });
    const anotherProject = await engine.handle("project_upsert", { orgId: org.id, name: "发布" });
    const base = Date.now() - 86_400_000;
    const schedule = store.background.createSchedule({
      orgId: org.id, projectId: project.id, requestId: "history-rule", title: "每日巡检",
      text: "汇总巡检结果", cadence: "daily", timeZone: "Asia/Shanghai", startsAt: Date.now() + 3_600_000,
    }, base);
    const addRun = (index, runAt, projectId = project.id) => store.background.createTask({
      orgId: org.id, projectId, requestId: `history-run-${index}`,
      title: `巡检 ${index}`, text: `巡检输入 ${index}`,
    }, base + 1_000 + index, { id: schedule.id, at: runAt });
    const earliest = addRun(0, base);
    store.background.markSkipped(earliest.id, "已有结果", base + 2_000);
    store.setMatterDisposition(earliest.id, "closed", { bossSummary: "保留的巡检结果", at: base + 3_000 });
    // The timestamp tie crosses the page boundary. Creation time differs from scheduling time.
    const tied = Array.from({ length: 82 }, (_, i) => addRun(i + 1, base + 50));
    const outside = addRun(100, base + 60, anotherProject.id);

    const scope = { orgId: org.id, projectId: project.id, ruleKind: "schedule", ruleId: schedule.id, limit: 80 };
    const legacy = await engine.handle("automation_tasks_list", scope);
    assert.equal(legacy.length, 80);
    assert.ok(!legacy.some(item => item.task.id === outside.id));

    const first = await engine.handle("automation_tasks_list", { ...scope, paginated: true });
    assert.equal(first.items.length, 80);
    assert.equal(first.nextCursor.runAt, base + 50);
    const newer = addRun(101, base + 70);
    const second = await engine.handle("automation_tasks_list", { ...scope, paginated: true, cursor: first.nextCursor });
    assert.equal(second.nextCursor, undefined);
    const expectedIds = [...tied.map(task => task.id).sort().reverse(), earliest.id];
    assert.deepEqual([...first.items, ...second.items].map(item => item.task.id), expectedIds);
    assert.equal(second.items.at(-1).disposition, "closed");
    const reopened = await engine.handle("matter_xray", { taskId: second.items.at(-1).task.id });
    assert.equal(reopened.matter.task.text, earliest.text);
    assert.equal(reopened.matter.bossSummary, "保留的巡检结果");

    const current = await engine.handle("automation_tasks_list", { orgId: org.id, paginated: true, limit: 1 });
    assert.equal(current.items[0].task.id, newer.id);
    const next = await engine.handle("automation_tasks_list", { orgId: org.id, paginated: true, limit: 1, cursor: current.nextCursor });
    assert.equal(next.items[0].task.id, outside.id);
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildMatterSummary marks userIntervened only for explicit user follow-up instructions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-auto-promote-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  try {
    const org = await engine.handle("organization_upsert", { name: "个人空间" });
    const schedule = store.background.createSchedule({
      orgId: org.id,
      requestId: "promote-rule",
      title: "每日简报",
      text: "汇总昨日重点",
      cadence: "daily",
      timeZone: "Asia/Shanghai",
      startsAt: Date.now() + 3_600_000,
    }, Date.now());
    const task = store.runScheduleNow(schedule.id);

    // Untouched automated matter is not promoted
    const initial = store.listMatters({ orgId: org.id }).find((m) => m.task.id === task.id);
    assert.equal(initial?.userIntervened, undefined);

    // Automated async wakeups and signal-flow wakeups must NOT promote the matter into the manual working set
    store.workspace.sendMail({
      channelId: task.channelId ?? "channel:secretary",
      rootTaskId: task.id,
      taskId: task.id,
      kind: "boss_instruction",
      subject: "后台命令完成",
      body: "自动续跑",
      metadata: { triggerKind: "async_command_completed" },
    });
    store.workspace.sendMail({
      channelId: task.channelId ?? "channel:secretary",
      rootTaskId: task.id,
      taskId: task.id,
      kind: "boss_instruction",
      subject: "信号续接",
      body: "连线流自动唤醒",
      metadata: { triggerKind: "signal_flow_wake" },
    });
    const afterWakeup = store.listMatters({ orgId: org.id }).find((m) => m.task.id === task.id);
    assert.equal(afterWakeup?.userIntervened, undefined);

    // Explicit user follow-up promotes the automated matter into the primary task rail
    store.workspace.sendMail({
      channelId: task.channelId ?? "channel:secretary",
      rootTaskId: task.id,
      taskId: task.id,
      kind: "boss_instruction",
      subject: "补充指令",
      body: "把第二项展开成详细清单",
    });
    const afterUserFollowup = store.listMatters({ orgId: org.id }).find((m) => m.task.id === task.id);
    assert.equal(afterUserFollowup?.userIntervened, true);
    assert.equal(afterUserFollowup?.automationOrigin?.kind, "schedule");
    assert.equal(afterUserFollowup?.automationOrigin?.ruleId, schedule.id);
    assert.equal(afterUserFollowup?.automationOrigin?.ruleTitle, "每日简报");
    assert.equal(afterUserFollowup?.automationOrigin?.scheduleCadence, "daily");
    assert.equal(afterUserFollowup?.automationOrigin?.ruleDeleted, undefined);

    // Deleting the schedule marks automationOrigin.ruleDeleted without crashing
    store.background.deleteSchedule(schedule.id);
    const afterDelete = store.listMatters({ orgId: org.id }).find((m) => m.task.id === task.id);
    assert.equal(afterDelete?.automationOrigin?.kind, "schedule");
    assert.equal(afterDelete?.automationOrigin?.ruleDeleted, true);
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("signal_flow multi-colon rule IDs, signalOrigin normalization, and active wakeup watches stay mapped in listMatters", async () => {
  assert.deepEqual(
    deriveAutomationTaskSource(null, "sflow:flow:keyline:issue-confirm:1766400000000:a1b2c3d4"),
    { kind: "signal_flow", ruleId: "flow:keyline:issue-confirm" },
  );
  assert.deepEqual(
    deriveAutomationTaskSource(null, "sflow:flow:keyline:issue-triage:0123456789abcdef0123456789abcdef0123"),
    { kind: "signal_flow", ruleId: "flow:keyline:issue-triage" },
  );
  assert.deepEqual(
    deriveAutomationTaskSource(null, "sflow:flow:issue:10"),
    { kind: "signal_flow", ruleId: "flow:issue" },
  );

  const dir = mkdtempSync(join(tmpdir(), "keyline-sflow-wakeup-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  try {
    const org = await engine.handle("organization_upsert", { name: "个人空间" });
    const flow = store.signalFlows.upsertFlow({
      id: "flow:keyline:issue-confirm",
      orgId: org.id,
      title: "Keyline · 新 Issue 公开确认",
      source: { kind: "webhook" },
      filter: {},
      target: { kind: "create_matter" },
    });
    const oldMatter = store.createBackgroundTask({
      orgId: org.id,
      requestId: "manual-linked-signal-matter",
      title: "Issue #9 公开确认",
      text: "确认 Issue #9",
      taskKind: "matter",
      matterPhase: "completed",
      disposition: "needs_action",
    });
    store.signalFlows.upsertEntityState({
      sourceId: flow.id,
      entityKey: "issue:9",
      flowId: flow.id,
      sourceKind: "github_repo",
      title: "Issue #9",
      fingerprint: "fp-issue-9",
      status: "active",
      linkedTargetKind: "matter",
      linkedTargetId: oldMatter.id,
    });
    // Create a newer completed matter so `limit: 1` would drop `oldMatter` unless its active wakeup watch elevates it.
    store.createBackgroundTask({
      orgId: org.id,
      requestId: "newer-completed-matter",
      title: "更新的普通已完成任务",
      text: "已完成",
      taskKind: "matter",
      matterPhase: "completed",
      disposition: "closed",
    });
    engine.asyncWakeups.create({
      kind: "timer",
      label: "等待作者公开确认",
      agentId: oldMatter.ownerAgentId ?? "agent:secretary",
      targetAgentId: oldMatter.ownerAgentId ?? "agent:secretary",
      channelId: oldMatter.channelId ?? "channel:secretary",
      taskId: oldMatter.id,
      rootTaskId: oldMatter.id,
      wakePrompt: "继续检查 Issue 回复",
      config: { wakeAt: Date.now() + 60_000 },
    });

    const topOne = store.listMatters({ orgId: org.id, limit: 1 });
    assert.equal(topOne.length, 1);
    assert.equal(topOne[0]?.task.id, oldMatter.id);
    assert.deepEqual(topOne[0]?.task.automationSource, { kind: "signal_flow", ruleId: "flow:keyline:issue-confirm" });
    assert.equal(topOne[0]?.signalOrigin?.flowId, "flow:keyline:issue-confirm");
    assert.equal(topOne[0]?.activeWakeupWatches?.length, 1);
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
