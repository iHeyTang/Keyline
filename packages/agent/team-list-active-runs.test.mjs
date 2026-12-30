import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { AgentStore } from "./store.ts";

function setupMcpFixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keyline-active-runs-mcp-")));
  const store = new AgentStore(join(root, "agent.sqlite"));
  const orgId = store.workspace.listOrganizations()[0]?.id;
  const chief = store.workspace.upsertAgent({
    orgId,
    name: "幕僚长",
    slug: "chief",
    description: "Chief of Staff",
    systemPrompt: "Chief",
    executionSafetyMode: "readonly",
  });
  const dev = store.workspace.upsertAgent({
    orgId,
    name: "研发",
    slug: "dev",
    description: "Engineer",
    systemPrompt: "Dev",
    executionSafetyMode: "workspace_write",
  });

  const now = Date.now();
  const sampleRuns = [
    {
      source: "run",
      kind: "chat",
      runId: "run-owner-chat",
      agentId: chief.id,
      agentName: chief.name,
      channelId: "channel:general",
      channelTitle: "主对话",
      title: "主对话",
      phase: "running",
      startedAt: now - 3000,
      elapsedMs: 3000,
      link: `keyline://agent/${chief.id}`,
    },
    {
      source: "run",
      kind: "task",
      runId: "run-matter-1",
      agentId: chief.id,
      agentName: chief.name,
      channelId: "channel:matter-1",
      channelTitle: "评估优化语音输入",
      taskId: "task-1",
      rootTaskId: "task-1",
      title: "评估优化语音输入",
      phase: "running",
      startedAt: now - 12000,
      elapsedMs: 12000,
      link: "keyline://task/task-1",
    },
    {
      source: "async_command",
      kind: "async_command",
      runId: "run-async-cmd-1",
      jobId: "cmd-1",
      agentId: dev.id,
      agentName: dev.name,
      channelId: "channel:matter-2",
      taskId: "task-2",
      rootTaskId: "task-2",
      title: "构建验证 · npm run build",
      phase: "waiting_async_command",
      startedAt: now - 25000,
      elapsedMs: 25000,
      link: "keyline://task/task-2",
    },
  ];

  const bridge = new LocalMcpBridge(store, {
    listRunningAgentCounts: () => ({ [chief.id]: 2, [dev.id]: 1 }),
    listActiveRunDetails: () => sampleRuns,
  });

  t.after(async () => {
    await bridge.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  async function openSession(grantOverrides = {}) {
    const { url, token } = await bridge.issueToken({
      runId: "run-owner-chat",
      channelId: "channel:general",
      role: "lead",
      agentId: chief.id,
      agent: chief,
      taskDir: root,
      cwd: root,
      externalTrustScope: "owner",
      ...grantOverrides,
    });
    const rpc = async (method, params) => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const json = await res.json();
      if (json.error) throw new Error(json.error.message);
      return json.result;
    };
    return {
      names: async () => (await rpc("tools/list")).tools.map((item) => item.name),
      call: async (name, args = {}) => {
        const res = await rpc("tools/call", { name, arguments: args });
        const payload = JSON.parse(res.content[0].text);
        if (res.isError) throw new Error(payload.error);
        return payload;
      },
    };
  }

  return { chief, dev, openSession };
}

test("team_list_active_runs exposes full org breakdown for owner and marks isCurrentRun", async (t) => {
  const { chief, dev, openSession } = setupMcpFixture(t);
  const session = await openSession();

  const names = await session.names();
  assert.ok(names.includes("team_list_active_runs"), "should expose team_list_active_runs directly");

  const all = await session.call("team_list_active_runs", {});
  assert.equal(all.trustScope, "owner");
  assert.equal(all.total, 3);
  assert.deepEqual(all.byAgent, { [chief.id]: 2, [dev.id]: 1 });
  assert.equal(all.note, undefined);

  const current = all.runs.find((r) => r.runId === "run-owner-chat");
  assert.equal(current?.isCurrentRun, true);
  assert.equal(all.runs.find((r) => r.runId === "run-matter-1")?.isCurrentRun, false);

  // Filter by slug
  const devOnly = await session.call("team_list_active_runs", { agentId: "dev" });
  assert.equal(devOnly.total, 1);
  assert.deepEqual(devOnly.byAgent, { [dev.id]: 1 });
  assert.equal(devOnly.runs[0].jobId, "cmd-1");
});

test("team_list_active_runs restricts external channels to current channelId", async (t) => {
  const { chief, openSession } = setupMcpFixture(t);
  const extSession = await openSession({
    runId: "run-owner-chat",
    channelId: "channel:general",
    externalTrustScope: "trusted_external",
  });

  const scoped = await extSession.call("team_list_active_runs", {});
  assert.equal(scoped.trustScope, "trusted_external");
  assert.equal(scoped.total, 1);
  assert.deepEqual(scoped.byAgent, { [chief.id]: 1 });
  assert.equal(scoped.runs[0].channelId, "channel:general");
  assert.match(scoped.note ?? "", /外部渠道/);
});

test("AgentEngine listActiveRunDetails maintains exact count parity with activeCounts", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keyline-engine-active-runs-")));
  const store = new AgentStore(join(root, "agent.sqlite"));
  const engine = new AgentEngine(store, async () => ({ ok: true }), () => {});
  t.after(async () => {
    engine.foregroundRuns.clear();
    engine.backgroundRuns.clear();
    engine.asyncCommands.jobs.clear();
    engine.asyncSubagents.jobs.clear();
    try {
      await engine["mcp"].close();
    } finally {
      engine.close();
      store.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  const org = store.workspace.upsertOrganization({ name: "测试空间" });
  const orgId = org.id;
  const agent = store.workspace.upsertAgent({
    orgId,
    name: "幕僚长",
    slug: "chief",
    description: "Chief of Staff",
    systemPrompt: "Chief",
  });
  const project = store.workspace.upsertProject({
    orgId,
    name: "Keyline",
    rootPath: root,
  });
  const bgTask = store.createBackgroundTask({
    requestId: "req-task-1",
    title: "补齐活跃运行明细接口",
    text: "测试任务",
    channelId: "channel:task-1",
    assigneeAgentId: agent.id,
    projectId: project.id,
  });
  const schedTask = store.createBackgroundTask({
    requestId: "req-sched-1",
    title: "每日专项巡检",
    text: "定时任务",
    channelId: "channel:sched-1",
    assigneeAgentId: agent.id,
  });
  store.db.prepare("UPDATE background_tasks SET schedule_id = ? WHERE id = ?").run("sched-daily-1", schedTask.id);

  const now = Date.now();
  // 1. Live foreground chat run
  engine.foregroundRuns.set("channel:general", {
    id: "run-live-chat",
    assistantId: "asst-1",
    channelId: "channel:general",
    agentId: agent.id,
    phase: "running",
    startedAt: now - 5000,
    stopRequested: false,
  });
  // 2. Live background task run + scheduled run
  engine.backgroundRuns.set(bgTask.id, {
    id: "run-live-task",
    assistantId: "asst-2",
    channelId: "channel:task-1",
    agentId: agent.id,
    backgroundTaskId: bgTask.id,
    rootTaskId: bgTask.id,
    phase: "running",
    startedAt: now - 15000,
    stopRequested: false,
  });
  engine.backgroundRuns.set(schedTask.id, {
    id: "run-live-sched",
    assistantId: "asst-3",
    channelId: "channel:sched-1",
    agentId: agent.id,
    backgroundTaskId: schedTask.id,
    rootTaskId: schedTask.id,
    phase: "running",
    startedAt: now - 20000,
    stopRequested: false,
  });

  // 3. Inject async command jobs:
  //    a) sharing active runId -> must NOT be double counted
  //    b) wakeOnComplete=false -> must NOT be counted
  //    c) detached wakeOnComplete=true -> MUST be counted (+1)
  engine.asyncCommands.jobs.set("cmd-dup", {
    jobId: "cmd-dup",
    runId: "run-live-task",
    agentId: agent.id,
    channelId: "channel:task-1",
    taskId: bgTask.id,
    rootTaskId: bgTask.id,
    label: "dup cmd",
    command: "echo dup",
    cwd: root,
    status: "running",
    startedAt: now - 4000,
    timeoutSec: 60,
    logPath: join(root, "dup.log"),
    outputBytes: 0,
    wakeOnComplete: true,
  });
  engine.asyncCommands.jobs.set("cmd-nowake", {
    jobId: "cmd-nowake",
    runId: "run-finished-nowake",
    agentId: agent.id,
    channelId: "channel:task-1",
    label: "no wake cmd",
    command: "echo nowake",
    cwd: root,
    status: "running",
    startedAt: now - 3000,
    timeoutSec: 60,
    logPath: join(root, "nowake.log"),
    outputBytes: 0,
    wakeOnComplete: false,
  });
  engine.asyncCommands.jobs.set("cmd-detached", {
    jobId: "cmd-detached",
    runId: "run-finished-cmd",
    agentId: agent.id,
    channelId: "channel:task-1",
    taskId: bgTask.id,
    rootTaskId: bgTask.id,
    label: "npm run dev:mac",
    command: "npm run dev:mac",
    cwd: root,
    status: "running",
    startedAt: now - 30000,
    timeoutSec: 600,
    logPath: join(root, "detached.log"),
    outputBytes: 0,
    wakeOnComplete: true,
  });

  // 4. Inject detached async subagent with wakeOnComplete=true -> MUST be counted (+1)
  engine.asyncSubagents.jobs.set("sub-detached", {
    jobId: "sub-detached",
    runId: "run-finished-sub",
    agentId: agent.id,
    channelId: "channel:task-1",
    taskId: bgTask.id,
    rootTaskId: bgTask.id,
    title: "独立代码复核",
    providerId: "provider-codex",
    providerName: "Codex",
    model: "gpt-5",
    status: "running",
    isAsync: true,
    wakeOnComplete: true,
    startedAt: now - 10000,
    abortController: new AbortController(),
  });

  const counts = engine.activeCounts();
  const details = engine.listActiveRunDetails(orgId);

  assert.equal(counts.total, 5);
  assert.equal(counts.byAgent[agent.id], 5);
  assert.equal(details.length, counts.total, "details length must equal activeCounts().total");

  const detailByAgent = {};
  for (const item of details) {
    detailByAgent[item.agentId] = (detailByAgent[item.agentId] ?? 0) + 1;
  }
  assert.deepEqual(detailByAgent, counts.byAgent, "details per-agent counts must match activeCounts().byAgent");

  // Verify kinds, titles, and project enrichment
  const byRunId = new Map(details.map((d) => [d.jobId ?? d.runId, d]));
  assert.equal(byRunId.get("run-live-chat")?.kind, "chat");
  assert.equal(byRunId.get("run-live-task")?.kind, "task");
  assert.equal(byRunId.get("run-live-task")?.title, "补齐活跃运行明细接口");
  assert.equal(byRunId.get("run-live-task")?.projectName, "Keyline");
  assert.equal(byRunId.get("run-live-sched")?.kind, "schedule");
  assert.equal(byRunId.get("run-live-sched")?.scheduleId, "sched-daily-1");
  assert.equal(byRunId.get("cmd-detached")?.kind, "async_command");
  assert.match(byRunId.get("cmd-detached")?.title ?? "", /npm run dev:mac/);
  assert.equal(byRunId.get("sub-detached")?.kind, "async_subagent");
  assert.match(byRunId.get("sub-detached")?.title ?? "", /独立代码复核/);

  // 5. End-to-end via engine's real LocalMcpBridge: team_list_agents activeRuns === team_list_active_runs
  const { url, token } = await engine["mcp"].issueToken({
    runId: "run-live-chat",
    channelId: "channel:general",
    role: "lead",
    agentId: agent.id,
    agent,
    taskDir: root,
    cwd: root,
    externalTrustScope: "owner",
  });
  const callMcp = async (name, args = {}) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const json = await res.json();
    assert.equal(json.error, undefined);
    return JSON.parse(json.result.content[0].text);
  };
  const roster = await callMcp("team_list_agents");
  const active = await callMcp("team_list_active_runs");
  const chiefRow = roster.find((r) => r.id === agent.id);
  assert.equal(chiefRow?.activeRuns, 5);
  assert.equal(active.total, chiefRow?.activeRuns);
  assert.equal(active.byAgent[agent.id], chiefRow?.activeRuns);
  assert.equal(active.runs.find((r) => r.runId === "run-live-chat")?.isCurrentRun, true);
});
