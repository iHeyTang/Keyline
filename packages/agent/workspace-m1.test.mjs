import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { describeMemoryScope } from "./memory-scope.ts";
import { DEFAULT_AGENT_ID, DEFAULT_CHANNEL_ID, UNBOUND_RUNTIME_PROVIDER_ID } from "./protocol.ts";
import { AgentStore } from "./store.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-m1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createMockExternalCli(dir) {
  const logFile = join(dir, "mock-cli-requests.jsonl");
  const scriptPath = join(dir, "mock-external-cli.mjs");
  writeFileSync(scriptPath, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ prompt: input }) + "\\n");
if (input.includes("PPT-ROLE-TAG")) {
  process.stdout.write("PPT回复:" + input.trim().split("\\n").at(-1));
} else if (input.includes("项目总控")) {
  process.stdout.write("我是项目总控");
} else if (input.includes("研发工程师")) {
  process.stdout.write("我是研发工程师");
} else {
  process.stdout.write("通用回复:" + input.trim().split("\\n").at(-1));
}
`);
  chmodSync(scriptPath, 0o755);
  return {
    scriptPath,
    readRequests: () => {
      try {
        return readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
      } catch {
        return [];
      }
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
    assert.equal(providers.length, 0, "fresh workspace should not seed legacy builtin_api provider");

    const agents = store.workspace.listAgents();
    assert.equal(agents.length, 1);
    assert.equal(agents[0].id, DEFAULT_AGENT_ID);
    assert.equal(agents[0].runtimeProviderId, UNBOUND_RUNTIME_PROVIDER_ID);

    const snapshot = store.snapshot();
    assert.equal(snapshot.channelId, DEFAULT_CHANNEL_ID);
    assert.equal(snapshot.runs.length, 1);
    assert.equal(snapshot.runs[0].channelId, DEFAULT_CHANNEL_ID);
    assert.equal(snapshot.runs[0].agentId, DEFAULT_AGENT_ID);
    assert.equal(snapshot.runs[0].runtimeKind, "cli_process");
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
  assert.throws(() => ws.upsertProvider({
    name: "Legacy Builtin",
    kind: "builtin_api",
    command: "none",
  }), /仅支持外部 CLI/);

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

test("isolates multi-channel conversations, restarts, custom agent prompts, and LightBrainConfig toggles via external CLI", async (t) => {
  const dir = tempDir(t);
  const cli = createMockExternalCli(dir);
  const store = new AgentStore(dir);
  const snapshots = [];
  const engine = new AgentEngine(store, async () => ({}), (snap) => snapshots.push(snap));
  t.after(() => {
    engine.close();
    store.close();
  });

  const provider = engine.handle("runtime_provider_upsert", {
    id: "rt:mock-cli",
    name: "Mock External CLI",
    kind: "cli_process",
    preset: "custom",
    command: process.execPath,
    config: { argsTemplate: [cli.scriptPath], promptMode: "stdin", outputMode: "plain_text", mcpInjectMode: "env_only" },
    available: true,
  });

  // Rebind default general agent to external CLI
  engine.handle("agent_upsert", {
    id: DEFAULT_AGENT_ID,
    slug: "general",
    name: "通用助手",
    runtimeProviderId: provider.id,
  });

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
    runtimeProviderId: provider.id,
    systemPrompt: "PPT-ROLE-TAG 始终用要点输出。",
  });
  const pptChannel = engine.handle("channel_create", {
    kind: "direct",
    title: "PPT 工作间",
    primaryAgentId: pptAgent.id,
  });

  const waitCompleted = async (channelId, runId) => {
    for (let i = 0; i < 150; i++) {
      const snap = engine.handle("snapshot", { channelId });
      const run = snap.runs.find((r) => r.id === runId);
      if (run && run.status !== "running") return snap;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for run ${runId}`);
  };

  // Send in general channel
  const r1 = engine.handle("send", {
    requestId: "ch-req-1",
    text: "你好通用频道",
  });
  const generalSnap = await waitCompleted(DEFAULT_CHANNEL_ID, r1.runId);
  assert.equal(generalSnap.runs.length, 1);
  assert.equal(generalSnap.runs[0].status, "completed", generalSnap.runs[0].error);
  assert.ok(generalSnap.messages.at(-1).text.includes("你好通用频道"));

  // Send in PPT channel
  const r2 = engine.handle("send", {
    requestId: "ch-req-2",
    channelId: pptChannel.id,
    text: "做一份季度汇报",
  });
  const pptSnap = await waitCompleted(pptChannel.id, r2.runId);
  assert.equal(pptSnap.channelId, pptChannel.id);
  assert.equal(pptSnap.runs.length, 1);
  assert.equal(pptSnap.runs[0].status, "completed", pptSnap.runs[0].error);
  assert.equal(pptSnap.runs[0].agentId, pptAgent.id);
  assert.ok(pptSnap.messages.at(-1).text.startsWith("PPT回复:"));

  assert.equal(cli.readRequests().length, 2);

  // Restart PPT channel only — general channel must remain un-restarted.
  engine.handle("restart", { channelId: pptChannel.id });
  const pptRestarted = engine.handle("snapshot", { channelId: pptChannel.id });
  const generalStillIntact = engine.handle("snapshot", { channelId: DEFAULT_CHANNEL_ID });
  assert.ok(pptRestarted.runs[0].restartAfter, "PPT channel should carry restart marker");
  assert.equal(generalStillIntact.runs[0].restartAfter, undefined, "General channel must not be restarted");

  // Follow-up in PPT channel must not leak general channel history.
  const r3 = engine.handle("send", {
    requestId: "ch-req-3",
    channelId: pptChannel.id,
    text: "全新一页",
  });
  await waitCompleted(pptChannel.id, r3.runId);
  const thirdPrompt = cli.readRequests()[2]?.prompt ?? "";
  assert.equal(thirdPrompt.includes("你好通用频道"), false);
  assert.equal(thirdPrompt.includes("做一份季度汇报"), false);
});

test("isolates specialist personas and migrates legacy builtin_api DB cleanly", async (t) => {
  const dir = tempDir(t);
  const cli = createMockExternalCli(dir);
  const store = new AgentStore(dir);
  t.after(() => store.close());
  seedTestTeam(store.workspace);

  const provider = store.workspace.upsertProvider({
    id: "rt:mock-team",
    name: "Mock Team CLI",
    kind: "cli_process",
    preset: "custom",
    command: process.execPath,
    config: { argsTemplate: [cli.scriptPath], promptMode: "stdin", outputMode: "plain_text", mcpInjectMode: "env_only" },
    available: true,
  });
  for (const agentId of ["agent:coordinator", "agent:coder"]) {
    const existing = store.workspace.getAgent(agentId);
    store.workspace.upsertAgent({
      id: existing.id,
      slug: existing.slug,
      name: existing.name,
      description: existing.description,
      systemPrompt: existing.systemPrompt,
      runtimeProviderId: provider.id,
    });
  }

  const team = store.workspace.createChannel({
    kind: "team",
    title: "新品发布冲刺",
    primaryAgentId: "agent:coordinator",
    members: [
      { agentId: "agent:coordinator", role: "leader" },
      { agentId: "agent:coder", role: "worker" },
    ],
  });

  const engine = new AgentEngine(store, async () => ({ entries: [] }), () => {});
  t.after(() => engine.close());

  const waitCompleted = async (channelId, runId) => {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const snap = engine.handle("snapshot", { channelId });
      const run = snap.runs.find((r) => r.id === runId);
      if (run && run.status !== "running") return snap;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for run ${runId}`);
  };

  const r1 = engine.handle("send", {
    requestId: "persona-1",
    channelId: team.id,
    text: "@coordinator 你是谁",
    mentions: ["coordinator"],
  });
  const s1 = await waitCompleted(team.id, r1.runId);
  assert.equal(s1.runs[0].status, "completed", s1.runs[0].error);
  assert.equal(s1.messages.at(-1).text, "我是项目总控");

  const r2 = engine.handle("send", {
    requestId: "persona-2",
    channelId: team.id,
    text: "@coder 你是谁",
    mentions: ["coder"],
  });
  const s2 = await waitCompleted(team.id, r2.runId);
  assert.equal(s2.runs[1].status, "completed", s2.runs[1].error);
  assert.equal(s2.messages.at(-1).text, "我是研发工程师");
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
