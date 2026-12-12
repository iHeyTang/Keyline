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
