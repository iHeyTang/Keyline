import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-m4-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitUntil(fn, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("Timed out waiting for orchestrator condition");
}

test("executes DAG dependencies in order, runs autonomous review -> requeue -> approve loop, and escalates past maxReviewRounds", async (t) => {
  const dir = tempDir(t);

  // Mock worker CLI: succeeds on round 1 with draft, fixes on round 2 when review feedback is present.
  const workerCli = join(dir, "worker-cli.mjs");
  writeFileSync(workerCli, `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const prompt = readFileSync(0, "utf8");
if (prompt.includes("补齐图表")) {
  console.log("第二版：已补齐图表和来源");
} else {
  console.log("初稿：基础大纲");
}
`, { mode: 0o755 });

  // Mock reviewer CLI: calls Keyline Local MCP team_submit_review!
  // Round 1 -> changes_requested; Round 2 -> approved!
  const reviewerCli = join(dir, "reviewer-cli.mjs");
  writeFileSync(reviewerCli, `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const prompt = readFileSync(0, "utf8");
const taskMatch = /taskId:\\s*([a-f0-9-]+)/i.exec(prompt);
const taskId = taskMatch?.[1];
const roundMatch = /第\\s*(\\d+)\\s*轮/.exec(prompt);
const round = Number(roundMatch?.[1] ?? 1);
const verdict = round === 1 ? "changes_requested" : "approved";
const summary = round === 1 ? "需要补齐图表" : "内容完整，准予放行";
const issues = round === 1 ? ["补齐图表"] : [];
const res = await fetch(process.env.KEYLINE_MCP_URL, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    authorization: "Bearer " + process.env.KEYLINE_MCP_TOKEN,
  },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "team_submit_review",
      arguments: { taskId, verdict, summary, issues },
    },
  }),
});
const data = await res.json();
console.log("REVIEW_DONE:" + JSON.stringify(data.result));
`, { mode: 0o755 });

  const store = new AgentStore(dir);
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  const workerProvider = engine.handle("runtime_provider_upsert", {
    id: "rt:m4-worker",
    name: "M4 Worker CLI",
    kind: "cli_process",
    preset: "custom",
    command: process.execPath,
    config: { argsTemplate: [workerCli], promptMode: "stdin", outputMode: "plain_text" },
    available: true,
  });
  const reviewerProvider = engine.handle("runtime_provider_upsert", {
    id: "rt:m4-reviewer",
    name: "M4 Reviewer CLI",
    kind: "cli_process",
    preset: "custom",
    command: process.execPath,
    config: { argsTemplate: [reviewerCli], promptMode: "stdin", outputMode: "plain_text" },
    available: true,
  });

  const worker = engine.handle("agent_upsert", {
    id: "agent:m4-ppt",
    slug: "m4-ppt",
    name: "PPT 执行员",
    runtimeProviderId: workerProvider.id,
  });
  const reviewer = engine.handle("agent_upsert", {
    id: "agent:m4-rev",
    slug: "m4-rev",
    name: "审校官",
    runtimeProviderId: reviewerProvider.id,
  });

  const team = engine.handle("channel_create", {
    kind: "team",
    title: "自治协作测试群",
    primaryAgentId: "agent:coordinator",
    guardrails: { maxReviewRounds: 3 },
    members: [
      { agentId: "agent:coordinator", role: "leader" },
      { agentId: worker.id, role: "worker" },
      { agentId: reviewer.id, role: "reviewer" },
    ],
  });

  // Create Task A (with reviewer) and Task B (depends on Task A)
  const taskA = engine.handle("background_submit", {
    requestId: "m4-task-a",
    title: "制作产品方案",
    text: "请输出产品发布方案",
    channelId: team.id,
    assigneeAgentId: worker.id,
    reviewerAgentId: reviewer.id,
    maxReviewRounds: 3,
  });

  // Wait until round 1 changes_requested triggers automatic re-run and round 2 approves!
  const finalReviews = await waitUntil(() => {
    const reviews = store.workspace.listReviews(taskA.id);
    return reviews.length >= 2 && reviews[1].verdict === "approved" ? reviews : null;
  });
  assert.equal(finalReviews[0].verdict, "changes_requested");
  assert.equal(finalReviews[1].verdict, "approved");

  const finalTaskA = store.backgroundDetail(taskA.id, false).task;
  assert.equal(finalTaskA.status, "completed");
  assert.match(finalTaskA.result?.text ?? "", /已补齐图表/);

  // Now verify escalation when maxReviewRounds = 1!
  const strictTask = engine.handle("background_submit", {
    requestId: "m4-task-strict",
    title: "严格一轮审校任务",
    text: "输出初稿",
    channelId: team.id,
    assigneeAgentId: worker.id,
    reviewerAgentId: reviewer.id,
    maxReviewRounds: 1,
  });
  const escalated = await waitUntil(() => {
    const t = store.backgroundDetail(strictTask.id, false).task;
    return t.status === "failed" && t.error?.includes("升级") ? t : null;
  });
  assert.match(escalated.error, /人工介入/);
  const strictReviews = store.workspace.listReviews(strictTask.id);
  assert.equal(strictReviews[0].verdict, "escalated");

  // Verify DAG gating: create Task D depending on Task C (queued without runner connection)
  const taskC = store.createBackgroundTask({
    requestId: "dag-gate-c", title: "前置任务", text: "step C", channelId: team.id, assigneeAgentId: worker.id,
  });
  const taskD = store.createBackgroundTask({
    requestId: "dag-gate-d", title: "后置任务", text: "step D", channelId: team.id, assigneeAgentId: worker.id,
  });
  store.workspace.addDependency(taskD.id, taskC.id);
  assert.equal(store.workspace.areDependenciesMet(taskD.id), false);
  engine.handle("background_tick", {});

  await waitUntil(() =>
    store.backgroundDetail(taskC.id, false).task.status === "completed" &&
    store.backgroundDetail(taskD.id, false).task.status === "completed");
  assert.equal(store.workspace.areDependenciesMet(taskD.id), true);
});
