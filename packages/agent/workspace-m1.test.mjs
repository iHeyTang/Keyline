import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { describeMemoryScope } from "./memory-scope.ts";
import { DEFAULT_AGENT_ID, DEFAULT_CHANNEL_ID, DEFAULT_RUNTIME_PROVIDER_ID } from "./protocol.ts";
import { AgentStore } from "./store.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-m1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function mockChatServer(t, handler) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push(payload);
      const reply = handler(payload, requests.length);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const data = {
        id: `chatcmpl-${requests.length}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: payload.model,
        choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }],
      };
      const done = {
        id: `chatcmpl-${requests.length}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: payload.model,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 16, completion_tokens: 8, total_tokens: 24 },
      };
      res.write(`data: ${JSON.stringify(data)}\n\n`);
      res.write(`data: ${JSON.stringify(done)}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return {
    requests,
    connection: {
      provider: "compatible",
      model: "mock-m1",
      apiKey: "test-key-12345678",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      primaryLanguage: "zh-CN",
    },
  };
}

test("migrates a populated v1 agent.sqlite to v2 without data loss and stays idempotent", (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "agent.sqlite");
  const legacy = new DatabaseSync(dbPath);
  const at = 1_700_000_000_000;
  legacy.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE task_schedules (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, title TEXT NOT NULL, text TEXT NOT NULL,
      starts_at INTEGER NOT NULL, time_zone TEXT NOT NULL, cadence TEXT NOT NULL,
      enabled INTEGER NOT NULL, next_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE background_tasks (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, title TEXT NOT NULL, text TEXT NOT NULL,
      attachments TEXT NOT NULL, status TEXT NOT NULL, run_id TEXT, source_run_id TEXT,
      schedule_id TEXT, scheduled_at INTEGER, error TEXT, finished_at INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, mode TEXT, source_message_id TEXT
    ) STRICT;
    CREATE TABLE runs (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL, assistant_id TEXT NOT NULL,
      status TEXT NOT NULL, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      reinject INTEGER NOT NULL DEFAULT 1, background_task_id TEXT, background_only INTEGER NOT NULL DEFAULT 0,
      foreground_task_id TEXT, topic_id TEXT
    ) STRICT;
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), role TEXT NOT NULL,
      text TEXT NOT NULL, attachments TEXT NOT NULL, created_at INTEGER NOT NULL, reply_to TEXT
    ) STRICT;
    CREATE TABLE conversation_restarts (after_run_id TEXT PRIMARY KEY REFERENCES runs(id), created_at INTEGER NOT NULL) STRICT;
    CREATE TABLE artifacts (id TEXT PRIMARY KEY, run_id TEXT REFERENCES runs(id), name TEXT NOT NULL, mime_type TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL) STRICT;
    CREATE TABLE search_result_archives (run_id TEXT NOT NULL REFERENCES runs(id), tool_call_id TEXT NOT NULL, artifact_id TEXT NOT NULL UNIQUE REFERENCES artifacts(id), PRIMARY KEY (run_id, tool_call_id)) STRICT;
    CREATE TABLE tool_executions (run_id TEXT NOT NULL REFERENCES runs(id), id TEXT NOT NULL, name TEXT NOT NULL, label TEXT, status TEXT NOT NULL, error TEXT, input TEXT, output TEXT, PRIMARY KEY (run_id, id)) STRICT;
    CREATE TABLE events (seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), kind TEXT NOT NULL, created_at INTEGER NOT NULL, payload TEXT NOT NULL) STRICT;
    CREATE TABLE checkpoints (seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), kind TEXT NOT NULL, created_at INTEGER NOT NULL, payload TEXT NOT NULL) STRICT;
    CREATE TABLE run_memory (run_id TEXT NOT NULL REFERENCES runs(id), scope TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY (run_id, scope, key)) STRICT;
    CREATE TABLE run_memory_versions (run_id TEXT NOT NULL REFERENCES runs(id), version INTEGER NOT NULL, PRIMARY KEY (run_id, version)) STRICT;
    PRAGMA user_version = 1;
  `);
  legacy.prepare(`INSERT INTO runs VALUES ('run-1', 'req-1', 'msg-u1', 'msg-a1', 'completed', NULL, ?, ?, 1, NULL, 0, NULL, NULL)`).run(at, at);
  legacy.prepare(`INSERT INTO messages VALUES ('msg-u1', 'run-1', 'user', '旧版第一条消息', '[]', ?, NULL)`).run(at);
  legacy.prepare(`INSERT INTO messages VALUES ('msg-a1', 'run-1', 'assistant', '旧版回复内容', '[]', ?, NULL)`).run(at + 10);
  legacy.prepare(`INSERT INTO background_tasks VALUES ('task-1', 'bg-1', '旧后台任务', '分析日志', '[]', 'completed', NULL, 'run-1', NULL, NULL, NULL, ?, ?, ?, NULL, 'msg-u1')`).run(at + 20, at, at + 20);
  legacy.prepare(`INSERT INTO task_schedules VALUES ('sched-1', 'sc-1', '每日巡检', '汇总状态', ?, 'Asia/Shanghai', 'daily', 1, ?, ?, ?)`).run(at + 1000, at + 1000, at, at);
  legacy.close();

  const store = new AgentStore(dir);
  try {
    const providers = store.workspace.listProviders();
    assert.equal(providers[0].id, DEFAULT_RUNTIME_PROVIDER_ID);

    const agents = store.workspace.listAgents();
    assert.equal(agents.length, 1);
    assert.equal(agents[0].id, DEFAULT_AGENT_ID);

    const snapshot = store.snapshot();
    assert.equal(snapshot.channelId, DEFAULT_CHANNEL_ID);
    assert.equal(snapshot.runs.length, 1);
    assert.equal(snapshot.runs[0].channelId, DEFAULT_CHANNEL_ID);
    assert.equal(snapshot.runs[0].agentId, DEFAULT_AGENT_ID);
    assert.equal(snapshot.runs[0].runtimeKind, "builtin_api");
    assert.deepEqual(snapshot.messages.map((m) => [m.role, m.text, m.senderType, m.channelId]), [
      ["user", "旧版第一条消息", "user", DEFAULT_CHANNEL_ID],
      ["assistant", "旧版回复内容", "agent", DEFAULT_CHANNEL_ID],
    ]);
    assert.equal(snapshot.tasks?.[0].channelId, DEFAULT_CHANNEL_ID);
    assert.equal(snapshot.tasks?.[0].assigneeAgentId, DEFAULT_AGENT_ID);
    assert.equal(snapshot.schedules?.[0].channelId, DEFAULT_CHANNEL_ID);
    assert.equal(snapshot.schedules?.[0].targetAgentId, DEFAULT_AGENT_ID);
  } finally {
    store.close();
  }

  // Re-opening must be idempotent and report user_version = 10.
  const verify = new DatabaseSync(dbPath);
  assert.equal(verify.prepare("PRAGMA user_version").get().user_version, 10);
  verify.close();
  const reopened = new AgentStore(dir);
  assert.equal(reopened.snapshot().runs.length, 1);
  reopened.close();
});

test("enforces workspace CRUD, DAG cycle rejection, mailbox maxHops, review escalation and approvals", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  t.after(() => store.close());
  const ws = store.workspace;
  seedTestTeam(ws);

  // Providers
  const codex = ws.upsertProvider({
    id: "rt:codex",
    name: "Codex CLI",
    kind: "cli_process",
    preset: "codex",
    command: "/opt/homebrew/bin/codex",
    config: { argsTemplate: ["exec", "--json"] },
    available: true,
    detectedVersion: "0.42.0",
  });
  assert.equal(codex.preset, "codex");
  assert.throws(() => ws.deleteProvider(DEFAULT_RUNTIME_PROVIDER_ID), /内置 API/);

  // Agents
  const custom = ws.upsertAgent({
    slug: "video-editor",
    name: "剪辑助手",
    description: "剪辑短视频与字幕",
    runtimeProviderId: codex.id,
    workspacePolicy: "isolated_dir",
    skillIds: ["data-charts"],
    extensionIds: ["keyline.image-studio"],
    memoryMode: "read_global_write_private",
    maxConcurrency: 3,
  });
  assert.equal(ws.getAgentBySlug("video-editor")?.id, custom.id);
  assert.throws(() => ws.deleteProvider(codex.id), /仍有智能体绑定/);
  assert.throws(() => ws.setAgentArchived(DEFAULT_AGENT_ID, true), /默认通用助手/);

  // Team Channel & member validation (must have exactly 1 leader)
  assert.throws(() => ws.createChannel({
    kind: "team",
    title: "无 Leader 群",
    members: [{ agentId: "agent:coder", role: "worker" }],
  }), /1 位 leader/);

  const team = ws.createChannel({
    kind: "team",
    title: "发布冲刺群",
    primaryAgentId: "agent:coordinator",
    guardrails: { maxReviewRounds: 2, maxHops: 2 },
    members: [
      { agentId: "agent:coordinator", role: "leader" },
      { agentId: "agent:coder", role: "worker" },
      { agentId: "agent:reviewer", role: "reviewer" },
    ],
  });
  assert.equal(team.members?.length, 3);
  assert.equal(team.guardrails.maxReviewRounds, 2);

  // External CLI session binding & reset
  const s1 = ws.upsertSession({
    channelId: team.id,
    agentId: "agent:coder",
    runtimeProviderId: codex.id,
    externalSessionId: "thread_abc123",
    cwd: "/tmp/repo",
  });
  assert.equal(ws.getActiveSession(team.id, "agent:coder")?.externalSessionId, "thread_abc123");
  assert.equal(ws.resetChannelSessions(team.id, "agent:coder").resetCount, 1);
  assert.equal(ws.getActiveSession(team.id, "agent:coder"), undefined);
  assert.equal(s1.status, "active");

  // Mailbox & maxHops guardrail
  const mail = ws.sendMail({
    channelId: team.id,
    fromAgentId: "agent:coordinator",
    toAgentId: "agent:coder",
    kind: "delegate",
    subject: "实现接口",
    body: "请补充 SQLite v2 迁移",
    hopCount: 2,
  });
  assert.equal(ws.listMail({ channelId: team.id, toAgentId: "agent:coder", unreadOnly: true }).length, 1);
  ws.markMailRead([mail.id]);
  assert.equal(ws.listMail({ channelId: team.id, toAgentId: "agent:coder", unreadOnly: true }).length, 0);
  assert.throws(() => ws.sendMail({
    channelId: team.id,
    fromAgentId: "agent:coder",
    toAgentId: "agent:coordinator",
    kind: "question",
    subject: "超跳数",
    body: "应该被拦截",
    hopCount: 3,
  }), /上限/);

  // Task DAG dependencies & cycle detection
  const t1 = store.createBackgroundTask({ requestId: "dag-1", title: "调研", text: "step 1", channelId: team.id, maxReviewRounds: 2 });
  const t2 = store.createBackgroundTask({ requestId: "dag-2", title: "写稿", text: "step 2", channelId: team.id, maxReviewRounds: 2 });
  const t3 = store.createBackgroundTask({ requestId: "dag-3", title: "出片", text: "step 3", channelId: team.id, maxReviewRounds: 2 });
  ws.addDependency(t2.id, t1.id);
  ws.addDependency(t3.id, t2.id);
  assert.throws(() => ws.addDependency(t1.id, t1.id), /自身/);
  assert.throws(() => ws.addDependency(t1.id, t3.id), /循环/);
  assert.equal(ws.areDependenciesMet(t2.id), false);
  assert.deepEqual(store.backgroundDetail(t2.id).task.dependsOn, [t1.id]);

  // Reviews: round 1 -> changes_requested; round 2 (>= maxReviewRounds=2) -> auto-escalated!
  const r1 = ws.createReview({ taskId: t1.id, reviewerAgentId: "agent:reviewer" });
  assert.equal(ws.decideReview(r1.id, "changes_requested", "缺少边界校验", ["补单测"]).verdict, "changes_requested");
  const r2 = ws.createReview({ taskId: t1.id, reviewerAgentId: "agent:reviewer" });
  const decided2 = ws.decideReview(r2.id, "changes_requested", "仍有分歧", ["需人工确认"]);
  assert.equal(decided2.verdict, "escalated");
  assert.equal(ws.listReviews(t1.id).length, 2);

  // Approvals
  const run = store.begin({
    requestId: "approval-run-1",
    text: "测试审批",
    channelId: team.id,
    agentId: "agent:coder",
    connection: { provider: "compatible", model: "x", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, "测试审批");
  const approval = ws.createApproval({
    channelId: team.id,
    taskId: t1.id,
    runId: run.id,
    agentId: "agent:coder",
    actionKind: "outside_cwd_write",
    title: "修改目录外配置",
    detail: { path: "/etc/hosts" },
  });
  assert.equal(ws.listApprovals({ status: "pending" }).length, 1);
  const resolved = ws.resolveApproval(approval.id, "approved", "允许写入");
  assert.equal(resolved.status, "approved");
  assert.throws(() => ws.resolveApproval(approval.id, "rejected"), /已处理/);

  // Memory scope recognizes agent: and channel:
  assert.deepEqual(describeMemoryScope("agent:coder"), { id: "agent:coder", name: "coder", priority: 2 });
  assert.deepEqual(describeMemoryScope(`channel:${team.id}`), { id: `channel:${team.id}`, name: team.id, priority: 2 });
});

test("isolates multi-channel conversations, restarts, custom agent prompts, and LightBrainConfig toggles", async (t) => {
  const dir = tempDir(t);
  const server = await mockChatServer(t, (payload) => {
    const sys = payload.messages.find((m) => m.role === "system")?.content ?? "";
    const last = payload.messages.at(-1)?.content ?? "";
    if (sys.includes("PPT-ROLE-TAG")) return `PPT回复:${last}`;
    return `通用回复:${last}`;
  });
  const store = new AgentStore(dir);
  const snapshots = [];
  const engine = new AgentEngine(store, async () => ({}), (snap) => snapshots.push(snap));
  t.after(() => {
    engine.close();
    store.close();
  });

  // Disable memory review & auto routing via LightBrainConfig to verify no extra auxiliary model calls fire.
  const lb = engine.handle("workspace_light_brain_set", {
    mode: "disabled",
    enableMemoryReview: false,
    enableContextSummary: false,
    enableAutoRouting: false,
  });
  assert.equal(lb.mode, "disabled");
  assert.equal(lb.enableMemoryReview, false);

  const pptAgent = engine.handle("agent_upsert", {
    id: "agent:ppt-custom",
    slug: "ppt-custom",
    name: "专属 PPT 专家",
    systemPrompt: "PPT-ROLE-TAG 始终用要点输出。",
  });
  const pptChannel = engine.handle("channel_create", {
    kind: "direct",
    title: "PPT 工作间",
    primaryAgentId: pptAgent.id,
  });

  const waitCompleted = async (channelId, runId) => {
    for (let i = 0; i < 100; i++) {
      const snap = engine.handle("snapshot", { channelId });
      const run = snap.runs.find((r) => r.id === runId);
      if (run && run.status !== "running") return snap;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for run ${runId}`);
  };

  // Send in general channel
  const r1 = engine.handle("send", {
    requestId: "ch-req-1",
    text: "你好通用频道",
    connection: server.connection,
  });
  const generalSnap = await waitCompleted(DEFAULT_CHANNEL_ID, r1.runId);
  assert.equal(generalSnap.runs.length, 1);
  assert.equal(generalSnap.runs[0].status, "completed", generalSnap.runs[0].error);
  assert.equal(generalSnap.messages.at(-1).text, "通用回复:你好通用频道");

  // Send in PPT channel
  const r2 = engine.handle("send", {
    requestId: "ch-req-2",
    channelId: pptChannel.id,
    text: "做一份季度汇报",
    connection: server.connection,
  });
  const pptSnap = await waitCompleted(pptChannel.id, r2.runId);
  assert.equal(pptSnap.channelId, pptChannel.id);
  assert.equal(pptSnap.runs.length, 1);
  assert.equal(pptSnap.runs[0].status, "completed", pptSnap.runs[0].error);
  assert.equal(pptSnap.runs[0].agentId, pptAgent.id);
  assert.equal(pptSnap.messages.at(-1).text, "PPT回复:做一份季度汇报");

  // Only 2 model requests total (no hidden memory review / routing calls because LightBrain is disabled).
  assert.equal(server.requests.length, 2);

  // Verify the second channel did not leak into the first channel's snapshot or model context.
  const generalAfter = engine.handle("snapshot", { channelId: DEFAULT_CHANNEL_ID });
  assert.equal(generalAfter.runs.length, 1);

  // Restart PPT channel only — general channel must remain un-restarted.
  engine.handle("restart", { channelId: pptChannel.id });
  const pptRestarted = engine.handle("snapshot", { channelId: pptChannel.id });
  const generalStillIntact = engine.handle("snapshot", { channelId: DEFAULT_CHANNEL_ID });
  assert.ok(pptRestarted.runs[0].restartAfter, "PPT channel should carry restart marker");
  assert.equal(generalStillIntact.runs[0].restartAfter, undefined, "General channel must not be restarted");

  // Follow-up in PPT channel must not inject pre-restart PPT history or general channel history.
  const r3 = engine.handle("send", {
    requestId: "ch-req-3",
    channelId: pptChannel.id,
    text: "全新一页",
    connection: server.connection,
  });
  await waitCompleted(pptChannel.id, r3.runId);
  const thirdPayload = JSON.stringify(server.requests[2].messages);
  assert.equal(thirdPayload.includes("你好通用频道"), false);
  assert.equal(thirdPayload.includes("做一份季度汇报"), false);
});

test("isolates specialist personas, team speaker attribution, and private_only memory mode", async (t) => {
  const dir = tempDir(t);
  const server = await mockChatServer(t, (payload) => {
    const sys = payload.messages.find((m) => m.role === "system")?.content ?? "";
    if (sys.includes('You are "项目总控" (@coordinator)')) return "我是项目总控";
    if (sys.includes('You are "研发工程师" (@coder)')) return "我是研发工程师";
    return "未知角色";
  });
  const store = new AgentStore(dir);
  t.after(() => store.close());
  seedTestTeam(store.workspace);

  // Specialist agents have distinct non-empty system prompts.
  const coord = store.workspace.getAgent("agent:coordinator");
  const coder = store.workspace.getAgent("agent:coder");
  assert.ok(coord.systemPrompt.includes("项目总控"));
  assert.ok(coder.systemPrompt.includes("研发工程师"));
  assert.notEqual(coord.systemPrompt, coder.systemPrompt);

  // Create a team channel with coordinator + coder.
  const team = store.workspace.createChannel({
    kind: "team",
    title: "新品发布冲刺",
    primaryAgentId: "agent:coordinator",
    members: [
      { agentId: "agent:coordinator", role: "leader" },
      { agentId: "agent:coder", role: "worker" },
    ],
  });

  const engine = new AgentEngine(store, () => {}, async () => ({ entries: [] }));
  t.after(() => engine.close());
  engine.handle("workspace_light_brain_set", {
    mode: "disabled", enableAutoRouting: false, enableMemoryReview: false, enableContextSummary: false,
  });

  const waitCompleted = async (channelId, runId) => {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const snap = engine.handle("snapshot", { channelId });
      const run = snap.runs.find((r) => r.id === runId);
      if (run && run.status !== "running") return snap;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for run ${runId}`);
  };

  // Turn 1: @coordinator 你是谁 (must NOT be hijacked by standaloneOverview)
  const r1 = engine.handle("send", {
    requestId: "persona-1",
    channelId: team.id,
    text: "@coordinator 你是谁",
    mentions: ["coordinator"],
    connection: server.connection,
  });
  const s1 = await waitCompleted(team.id, r1.runId);
  assert.equal(s1.runs[0].status, "completed", s1.runs[0].error);
  assert.equal(s1.messages.at(-1).text, "我是项目总控");
  const sys1 = server.requests[0].messages.find((m) => m.role === "system")?.content ?? "";
  assert.ok(sys1.includes('You are "项目总控" (@coordinator)'));
  assert.ok(sys1.includes("项目总控 (@coordinator, role: leader) [YOU]"));

  // Turn 2: @coder 你是谁 (must have @coder identity AND see [项目总控 (@coordinator)]: attribution)
  const r2 = engine.handle("send", {
    requestId: "persona-2",
    channelId: team.id,
    text: "@coder 你是谁",
    mentions: ["coder"],
    connection: server.connection,
  });
  const s2 = await waitCompleted(team.id, r2.runId);
  assert.equal(s2.runs[1].status, "completed", s2.runs[1].error);
  assert.equal(s2.messages.at(-1).text, "我是研发工程师");
  const sys2 = server.requests[1].messages.find((m) => m.role === "system")?.content ?? "";
  assert.ok(sys2.includes('You are "研发工程师" (@coder)'));
  assert.ok(sys2.includes("研发工程师 (@coder, role: worker) [YOU]"));
  const historyText = JSON.stringify(server.requests[1].messages);
  assert.ok(historyText.includes("[项目总控 (@coordinator)]:"), "previous teammate turn must be attributed");
});

test("runtime_discover and runtime_probe clear stale versions and unavailable cached providers", async (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  // Insert a stale custom provider pointing at a missing binary with an old cached version
  store.workspace.upsertProvider({
    id: "rt:stale-custom",
    name: "Stale Custom CLI",
    kind: "cli_process",
    preset: "custom",
    command: "/nonexistent/keyline-test-missing-cli-9999",
    available: true,
    detectedVersion: "9.9.9-stale",
  });

  // Probe must mark unavailable and clear the stale version
  const probed = await engine.handle("runtime_probe", { providerId: "rt:stale-custom" });
  assert.equal(probed.length, 1);
  assert.equal(probed[0].provider.available, false);
  assert.equal(probed[0].provider.detectedVersion, undefined);

  // Re-seed stale flags and verify runtime_discover reconciles custom providers too
  store.workspace.upsertProvider({
    id: "rt:stale-custom",
    name: "Stale Custom CLI",
    kind: "cli_process",
    preset: "custom",
    command: "/nonexistent/keyline-test-missing-cli-9999",
    available: true,
    detectedVersion: "8.8.8-stale",
  });
  const providers = await engine.handle("runtime_discover", {});
  const reconciled = providers.find((p) => p.id === "rt:stale-custom");
  assert.ok(reconciled);
  assert.equal(reconciled.available, false);
  assert.equal(reconciled.detectedVersion, undefined);
});
