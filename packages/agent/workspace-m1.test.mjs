import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { describeMemoryScope } from "./memory-scope.ts";
import { DEFAULT_AGENT_ID, DEFAULT_CHANNEL_ID, UNBOUND_RUNTIME_PROVIDER_ID } from "./protocol.ts";
import { LATEST_LOCAL_SCHEMA_VERSION } from "./migrations/index.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import { seedTestTeam } from "./test-team-fixture.mjs";

function createMockExternalCli(dir, historyMarkers = []) {
  const scriptPath = join(dir, "mock-external-cli.mjs");
  writeFileSync(scriptPath, `#!/usr/bin/env node
let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
const markers = ${JSON.stringify(historyMarkers)};
if (markers.length) console.error("mock-history:" + JSON.stringify(markers.map(text => input.includes(text))));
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
  return { scriptPath };
}

test("migrates a populated v1 agent.sqlite to v2 without data loss and stays idempotent", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-m1-");
  const dbPath = join(dir, "agent.sqlite");
  const legacy = new DatabaseSync(dbPath);
  const unregisterLegacyCleanup = onCleanup(() => legacy.close());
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
  unregisterLegacyCleanup();

  const store = new AgentStore(dir);
  const unregisterStoreCleanup = onCleanup(() => store.close());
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
    unregisterStoreCleanup();
  }

  // Re-opening must be idempotent and report LATEST_LOCAL_SCHEMA_VERSION.
  const verify = new DatabaseSync(dbPath);
  const unregisterVerifyCleanup = onCleanup(() => verify.close());
  assert.equal(verify.prepare("PRAGMA user_version").get().user_version, LATEST_LOCAL_SCHEMA_VERSION);
  verify.close();
  unregisterVerifyCleanup();
  const reopened = new AgentStore(dir);
  const unregisterReopenedCleanup = onCleanup(() => reopened.close());
  assert.equal(reopened.snapshot().runs.length, 1);
  reopened.close();
  unregisterReopenedCleanup();
});

test("enforces workspace CRUD, DAG cycle rejection, mailbox maxHops, review escalation and approvals", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-m1-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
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
  assert.throws(() => ws.deleteProvider(codex.id), /仍有伙伴绑定/);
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

test("isolates multi-channel conversations, restarts, and custom agent prompts via external CLI", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-m1-");
  const generalQuestion = "你好通用频道";
  const pptQuestion = "季度汇报一般有哪些部分？";
  const cli = createMockExternalCli(dir, [generalQuestion, pptQuestion]);
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const snapshots = [];
  const engine = new AgentEngine(store, async () => ({}), (snap) => snapshots.push(snap));
  onCleanup(() => engine.close());
  const promptMarkers = (runId) => engine.handle("run_logs", { runId })
    .filter(log => log.stream === "stderr" && log.line.startsWith("mock-history:"))
    .map(log => JSON.parse(log.line.slice("mock-history:".length)));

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
    text: generalQuestion,
  });
  const generalSnap = await waitCompleted(DEFAULT_CHANNEL_ID, r1.runId);
  assert.equal(generalSnap.runs.length, 1);
  assert.equal(generalSnap.runs[0].status, "completed", generalSnap.runs[0].error);
  assert.ok(generalSnap.messages.at(-1).text.includes("你好通用频道"));

  // Send in PPT channel
  const r2 = engine.handle("send", {
    requestId: "ch-req-2",
    channelId: pptChannel.id,
    text: pptQuestion,
  });
  const pptSnap = await waitCompleted(pptChannel.id, r2.runId);
  assert.equal(pptSnap.channelId, pptChannel.id);
  assert.equal(pptSnap.runs.length, 1);
  assert.equal(pptSnap.runs[0].status, "completed", pptSnap.runs[0].error);
  assert.equal(pptSnap.runs[0].agentId, pptAgent.id);
  assert.ok(pptSnap.messages.at(-1).text.startsWith("PPT回复:"));

  assert.deepEqual(promptMarkers(r1.runId), [[true, false]]);
  assert.deepEqual(promptMarkers(r2.runId), [[false, true]]);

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
  const restarted = await waitCompleted(pptChannel.id, r3.runId);
  const thirdRun = restarted.runs.find(run => run.id === r3.runId);
  assert.equal(thirdRun.status, "completed", thirdRun.error);
  assert.deepEqual(promptMarkers(r3.runId), [[false, false]]);
});

test("isolates specialist personas and migrates legacy builtin_api DB cleanly", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-m1-");
  const cli = createMockExternalCli(dir);
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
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
  onCleanup(() => engine.close());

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
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-m1-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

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

test("migrates legacy builtin_api, per-org slug, and approval schemas with FK-referencing org data intact", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-m1-");
  const dbPath = join(dir, "agent.sqlite");
  const now = 1_796_700_000_000;

  // Seed a realistic pre-external-only SQLite database with active FK relationships,
  // including ON DELETE CASCADE child tables (partner_bindings, external_channel_links)
  // and ON DELETE SET NULL child tables (external_actor_aliases).
  const seed = new DatabaseSync(dbPath);
  const unregisterSeedCleanup = onCleanup(() => seed.close());
  seed.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE organizations (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      mission TEXT NOT NULL DEFAULT '',
      icon TEXT NOT NULL DEFAULT 'sparkles',
      color TEXT NOT NULL DEFAULT '#18181b',
      workspace_dir TEXT,
      state_dir TEXT,
      archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE runtime_providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('builtin_api', 'acp_local', 'cli_process')),
      preset TEXT,
      command TEXT,
      config_json TEXT NOT NULL,
      available INTEGER NOT NULL DEFAULT 0 CHECK(available IN (0, 1)),
      detected_version TEXT,
      last_checked_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE agents (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      avatar_json TEXT NOT NULL,
      runtime_provider_id TEXT NOT NULL REFERENCES runtime_providers(id),
      runtime_override_json TEXT,
      system_prompt TEXT NOT NULL DEFAULT '',
      default_cwd TEXT,
      workspace_policy TEXT NOT NULL DEFAULT 'isolated_dir'
        CHECK(workspace_policy IN ('shared', 'isolated_dir', 'git_worktree')),
      skill_ids_json TEXT NOT NULL DEFAULT '[]',
      extension_ids_json TEXT NOT NULL DEFAULT '[]',
      mcp_policy_json TEXT NOT NULL,
      memory_mode TEXT NOT NULL DEFAULT 'shared_global'
        CHECK(memory_mode IN ('shared_global', 'private_only', 'read_global_write_private')),
      max_concurrency INTEGER NOT NULL DEFAULT 2 CHECK(max_concurrency BETWEEN 1 AND 8),
      is_builtin INTEGER NOT NULL DEFAULT 0 CHECK(is_builtin IN (0, 1)),
      archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      role_title TEXT NOT NULL DEFAULT '',
      reports_to_agent_id TEXT,
      context_rules_json TEXT NOT NULL DEFAULT '{}',
      is_secretary INTEGER NOT NULL DEFAULT 0 CHECK(is_secretary IN (0, 1)),
      monthly_budget_usd REAL,
      org_id TEXT
    ) STRICT;
    CREATE TABLE channels (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('direct', 'team')),
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      primary_agent_id TEXT REFERENCES agents(id),
      default_cwd TEXT,
      guardrails_json TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1)),
      archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
      last_activity_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      org_id TEXT
    ) STRICT;
    CREATE TABLE channel_sessions (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL REFERENCES agents(id),
      task_id TEXT,
      runtime_provider_id TEXT NOT NULL REFERENCES runtime_providers(id),
      external_session_id TEXT NOT NULL,
      cwd TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active', 'reset', 'expired')),
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE approval_requests (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL REFERENCES channels(id),
      task_id TEXT,
      root_task_id TEXT,
      run_id TEXT,
      agent_id TEXT NOT NULL REFERENCES agents(id),
      action_kind TEXT NOT NULL CHECK(action_kind IN ('outside_cwd_write', 'system_change', 'destructive_command', 'extension_write', 'schedule_write', 'owner_escalation', 'tool_publish', 'plan_approval', 'budget_override')),
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      attempted_json TEXT NOT NULL DEFAULT '[]',
      options_json TEXT NOT NULL DEFAULT '[]',
      chosen_option_id TEXT,
      detail_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending', 'approved', 'rejected', 'expired')),
      decision_note TEXT,
      created_at INTEGER NOT NULL,
      resolved_at INTEGER
    ) STRICT;
    CREATE TABLE tool_drafts (
      id TEXT PRIMARY KEY,
      target_tool_id TEXT,
      root_task_id TEXT,
      author_agent_id TEXT NOT NULL REFERENCES agents(id),
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      staging_dir TEXT NOT NULL,
      manifest_json TEXT NOT NULL,
      test_report_json TEXT,
      status TEXT NOT NULL CHECK(status IN ('drafting', 'tested', 'awaiting_approval', 'published', 'rejected')),
      approval_id TEXT REFERENCES approval_requests(id),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE platform_endpoints (
      id TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      identity_kind TEXT NOT NULL,
      label TEXT NOT NULL,
      external_app_id TEXT,
      config_json TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'disconnected',
      status_message TEXT,
      bot_open_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE partner_bindings (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      endpoint_id TEXT NOT NULL REFERENCES platform_endpoints(id) ON DELETE CASCADE,
      enabled INTEGER NOT NULL DEFAULT 1,
      modes_json TEXT NOT NULL DEFAULT '["interactive"]',
      scope_json TEXT NOT NULL DEFAULT '{}',
      outbound_policy TEXT NOT NULL DEFAULT 'require_approval',
      relay_policy_json TEXT NOT NULL DEFAULT '{}',
      triage_policy_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(agent_id, endpoint_id)
    ) STRICT;
    CREATE TABLE external_channel_links (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL UNIQUE REFERENCES channels(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      endpoint_id TEXT NOT NULL REFERENCES platform_endpoints(id) ON DELETE CASCADE,
      platform TEXT NOT NULL,
      external_chat_id TEXT NOT NULL,
      external_thread_id TEXT NOT NULL DEFAULT '',
      source_kind TEXT NOT NULL,
      trust_scope TEXT NOT NULL,
      external_title TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      last_message_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(endpoint_id, external_chat_id, external_thread_id)
    ) STRICT;
    CREATE TABLE external_actor_aliases (
      id TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      endpoint_id TEXT NOT NULL REFERENCES platform_endpoints(id) ON DELETE CASCADE,
      external_open_id TEXT NOT NULL,
      canonical_actor_id TEXT,
      user_id TEXT,
      is_owner INTEGER NOT NULL DEFAULT 0,
      managed_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
      display_name TEXT,
      updated_at INTEGER NOT NULL,
      UNIQUE(endpoint_id, external_open_id)
    ) STRICT;
    CREATE TABLE workspace_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;

    INSERT INTO organizations (id, slug, name, mission, icon, color, workspace_dir, state_dir, archived, created_at, updated_at)
    VALUES ('org:personal', 'personal', '个人空间', '个人事务', 'sparkles', '#18191c', '${join(dir, "workspaces")}', '${join(dir, "runtime-state")}', 0, ${now}, ${now});
    INSERT INTO workspace_settings (key, value_json, updated_at)
    VALUES ('active_org_id', '"org:personal"', ${now});

    INSERT INTO runtime_providers (id, name, kind, preset, command, config_json, available, created_at, updated_at)
    VALUES
      ('builtin-api', 'Keyline 内置 API', 'builtin_api', NULL, NULL, '{}', 1, ${now}, ${now}),
      ('rt:codex', 'Codex CLI', 'cli_process', 'codex', 'codex', '{}', 1, ${now}, ${now});

    INSERT INTO agents (id, slug, name, description, avatar_json, runtime_provider_id, mcp_policy_json, created_at, updated_at, role_title, is_secretary, org_id)
    VALUES
      ('agent:lead', 'lead', '幕僚长', '组织统筹', '{"icon":"sparkles"}', 'rt:codex', '{"mode":"all"}', ${now}, ${now}, 'Chief of Staff', 1, 'org:personal'),
      ('agent:feishu', 'feishu', '飞书联络员', '飞书协助', '{"icon":"message"}', 'builtin-api', '{"mode":"all"}', ${now}, ${now}, '飞书助理', 0, 'org:personal');

    INSERT INTO channels (id, kind, title, primary_agent_id, guardrails_json, last_activity_at, created_at, updated_at, org_id)
    VALUES
      ('channel:lead', 'direct', '幕僚长', 'agent:lead', '{}', ${now}, ${now}, ${now}, 'org:personal'),
      ('channel:feishu-ext', 'direct', '飞书对话', 'agent:feishu', '{}', ${now}, ${now}, ${now}, 'org:personal');

    INSERT INTO channel_sessions (id, channel_id, agent_id, runtime_provider_id, external_session_id, cwd, status, updated_at)
    VALUES
      ('sess:codex', 'channel:lead', 'agent:lead', 'rt:codex', 'ext-1', '/tmp', 'active', ${now}),
      ('sess:builtin', 'channel:feishu-ext', 'agent:feishu', 'builtin-api', 'ext-2', '/tmp', 'active', ${now});

    INSERT INTO approval_requests (id, channel_id, agent_id, action_kind, title, detail_json, status, created_at)
    VALUES ('appr:1', 'channel:lead', 'agent:lead', 'tool_publish', '发布工具', '{}', 'pending', ${now});

    INSERT INTO tool_drafts (id, author_agent_id, title, staging_dir, manifest_json, status, approval_id, created_at, updated_at)
    VALUES ('draft:1', 'agent:lead', '示例工具', '/tmp/draft', '{}', 'awaiting_approval', 'appr:1', ${now}, ${now});

    INSERT INTO platform_endpoints (id, platform, identity_kind, label, external_app_id, bot_open_id, created_at, updated_at)
    VALUES ('ep:1', 'feishu', 'bot', '飞书机器人', 'app:legacy', 'old-bot', ${now}, ${now});

    INSERT INTO partner_bindings (id, agent_id, endpoint_id, created_at, updated_at)
    VALUES ('bind:1', 'agent:feishu', 'ep:1', ${now}, ${now});

    INSERT INTO external_channel_links (id, channel_id, agent_id, endpoint_id, platform, external_chat_id, source_kind, trust_scope, external_title, last_message_at, created_at, updated_at)
    VALUES ('link:1', 'channel:feishu-ext', 'agent:feishu', 'ep:1', 'feishu', 'oc_123', 'group', 'coworker', '测试群', ${now}, ${now}, ${now});

    INSERT INTO external_actor_aliases (id, platform, endpoint_id, external_open_id, managed_agent_id, display_name, updated_at)
    VALUES ('alias:1', 'feishu', 'ep:1', 'ou_123', 'agent:feishu', '飞书联络员', ${now});

    PRAGMA user_version = 10;
  `);
  seed.close();
  unregisterSeedCleanup();

  // Opening AgentStore must migrate cleanly under Node's default PRAGMA foreign_keys = 1.
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const bundle = await engine.handle("channel_workspace_bundle", { channelId: "channel:lead" });
  assert.equal(bundle.organizations.length, 1);
  assert.equal(bundle.organizations[0].id, "org:personal");
  assert.equal(bundle.activeOrgId, "org:personal");
  assert.equal(bundle.agents.length, 2);
  assert.equal(bundle.agents.find((a) => a.id === "agent:lead")?.runtimeProviderId, "rt:codex");
  assert.equal(bundle.agents.find((a) => a.id === "agent:feishu")?.runtimeProviderId, UNBOUND_RUNTIME_PROVIDER_ID);
  assert.equal(bundle.providers.some((p) => p.id === "builtin-api"), false);
  assert.equal(bundle.providers.some((p) => p.id === "rt:codex"), true);
  assert.equal(bundle.connectors.length, 1);
  assert.equal(bundle.externalChannelLinks.length, 1);

  // Verify no ON DELETE CASCADE / SET NULL data loss occurred and FK enforcement is restored.
  const checkDb = new DatabaseSync(dbPath, { readOnly: true });
  onCleanup(() => checkDb.close());
  assert.deepEqual(checkDb.prepare("PRAGMA foreign_key_check").all(), []);
  const endpoint = store.connectors.getEndpoint("ep:1");
  assert.equal(endpoint.credentialKey, "connector:ep:1");
  assert.equal(endpoint.externalActorId, "old-bot");
  assert.equal(store.connectors.matchesChatOrigin(endpoint), true);
  assert.equal(store.connectors.matchesChatOrigin({ ...endpoint, externalActorId: "different-bot" }), false);
  assert.equal(store.connectors.matchesChatOrigin({ ...endpoint, externalAppId: "different-app" }), false);
  assert.equal(checkDb.prepare("SELECT COUNT(*) AS n FROM channel_sessions").get().n, 1);
  assert.equal(checkDb.prepare("SELECT id FROM channel_sessions").get().id, "sess:codex");
  assert.equal(checkDb.prepare("SELECT managed_agent_id FROM external_actor_aliases WHERE id = 'alias:1'").get().managed_agent_id, "agent:feishu");
  assert.equal(checkDb.prepare("SELECT approval_id FROM tool_drafts WHERE id = 'draft:1'").get().approval_id, "appr:1");
});
