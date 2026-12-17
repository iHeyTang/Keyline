import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { handleWorkspaceMcpTool } from "./mcp/handlers-workspace.ts";
import { normalizeCanonicalToolInvocation } from "./mcp/toolset-registry.ts";
import { ensureProjectWikiScaffold } from "./project-wiki.ts";
import {
  buildProjectLivePulseHint,
  detectStaleWikiDrifts,
  formatStaleWikiDriftWarning,
} from "./project-pulse.ts";
import { evaluateMemoryWriteInProjectContext } from "./memory-write-guard.ts";
import { applyCliMemoryUpdatesFile } from "./unified-memory.ts";
import { auditMemoryHealth } from "./memory-governance.ts";

function makeTempDir(t, prefix = "keyline-p3-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setupFixture(store, dir) {
  const org = store.workspace.upsertOrganization({ name: "Pulse Org" });
  const agent = store.workspace.upsertAgent({
    orgId: org.id,
    name: "架构师",
    description: "架构设计",
    memoryMode: "shared_global",
    mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: true },
  });
  const project = store.workspace.upsertProject({
    orgId: org.id,
    name: "Billing Engine",
    description: "计费核心服务",
    defaultCwd: join(dir, "billing-repo"),
    defaultAgentId: agent.id,
  });
  const orgWsDir = store.orgWorkspaceRoot(project.orgId);
  const scaffold = ensureProjectWikiScaffold(orgWsDir, project);
  if (scaffold.createdAgents) {
    store.wikiVersions.recordInitialScaffold(orgWsDir, project);
  }
  const channel = store.workspace.ensureAgentDirectChannel(agent);
  return { org, agent, project, orgWsDir, channel };
}

test("project live pulse surfaces active sibling tasks and recent library revisions while omitting self", (t) => {
  const dir = makeTempDir(t);
  const store = new AgentStore(dir);
  t.after(() => store.close());

  const { agent, project, orgWsDir, channel } = setupFixture(store, dir);
  const matterA = store.createBackgroundTask({
    orgId: project.orgId,
    projectId: project.id,
    requestId: "req-a",
    title: "重构账单对账任务",
    text: "对账",
    channelId: channel.id,
    assigneeAgentId: agent.id,
    ownerAgentId: agent.id,
    taskKind: "matter",
    bossSummary: "正在重构对账状态机",
  });
  const matterB = store.createBackgroundTask({
    orgId: project.orgId,
    projectId: project.id,
    requestId: "req-b",
    title: "新增发票导出接口",
    text: "导出发票",
    channelId: channel.id,
    assigneeAgentId: agent.id,
    ownerAgentId: agent.id,
    taskKind: "matter",
  });

  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/architecture.md", content: "# Arch\n\n## Billing\n- v2\n" }],
    provenance: { actorType: "agent", actorId: agent.id, matterId: matterA.id, reason: "升级账单状态机字段" },
  });

  const pulseForB = buildProjectLivePulseHint({
    project,
    currentRootTaskId: matterB.id,
    siblingMatters: store.listMatters({ projectId: project.id, limit: 10 }),
    recentRevisions: store.wikiVersions.listRevisions({ projectId: project.id, limit: 5 }),
    resolveAgentName: (id) => (id === agent.id ? agent.name : undefined),
  });
  assert.ok(pulseForB);
  assert.match(pulseForB, /重构账单对账任务/);
  assert.doesNotMatch(pulseForB, /新增发票导出接口/);
  assert.match(pulseForB, /wiki\/architecture\.md/);
  assert.match(pulseForB, /升级账单状态机字段/);
});

test("stale wiki drift detection warns task B when task A updates a previously read file and clears after diff", async (t) => {
  const dir = makeTempDir(t);
  const store = new AgentStore(dir);
  t.after(() => store.close());

  const { agent, project, orgWsDir, channel } = setupFixture(store, dir);
  const matterA = store.createBackgroundTask({
    orgId: project.orgId,
    projectId: project.id,
    requestId: "req-drift-a",
    title: "任务 A",
    text: "A",
    channelId: channel.id,
    assigneeAgentId: agent.id,
    ownerAgentId: agent.id,
    taskKind: "matter",
  });
  const matterB = store.createBackgroundTask({
    orgId: project.orgId,
    projectId: project.id,
    requestId: "req-drift-b",
    title: "任务 B",
    text: "B",
    channelId: channel.id,
    assigneeAgentId: agent.id,
    ownerAgentId: agent.id,
    taskKind: "matter",
  });

  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/decisions.md", content: "# 决策\n\n## 税率\n- 按 6% 计算\n" }],
    provenance: { actorType: "user", reason: "初始税率规则" },
  });

  const ctx = {
    store,
    callbacks: {
      hostCall: async () => ({}),
      onTaskCreated: () => {},
      onMailSent: () => {},
      onSubmitReview: () => ({}),
      requestApproval: async () => "approved",
      listRunningAgentCounts: () => ({}),
    },
  };
  const grantB = {
    runId: "run-b-1",
    channelId: channel.id,
    agentId: agent.id,
    role: "leader",
    agent,
    cwd: dir,
    taskDir: dir,
    taskId: matterB.id,
    rootTaskId: matterB.id,
    externalTrustScope: "owner",
  };

  // Task B reads wiki/decisions.md at v2 -> records watermark v2
  const readRes = await handleWorkspaceMcpTool(ctx, grantB, "project_wiki_read", {
    relativePath: "wiki/decisions.md",
  });
  assert.equal(readRes.currentRevision, 2);

  // Task A updates wiki/decisions.md to v3
  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/decisions.md", content: "# 决策\n\n## 税率\n- 改为按地区阶梯税率\n" }],
    provenance: { actorType: "agent", actorId: agent.id, matterId: matterA.id, reason: "切换地区阶梯税率" },
  });

  // Drift check for Task B flags v2 -> v3
  const drifts = detectStaleWikiDrifts({
    versionStore: store.wikiVersions,
    rootTaskId: matterB.id,
    projectId: project.id,
    orgWorkspaceDir: orgWsDir,
    project,
  });
  assert.equal(drifts.length, 1);
  assert.equal(drifts[0]?.readSeq, 2);
  assert.equal(drifts[0]?.latestSeq, 3);
  assert.equal(drifts[0]?.matterId, matterA.id);
  const warning = formatStaleWikiDriftWarning(drifts);
  assert.match(warning ?? "", /v2 → v3/);
  assert.match(warning ?? "", /切换地区阶梯税率/);

  // Task B inspects diff -> watermark advances to v3 -> drift clears!
  await handleWorkspaceMcpTool(ctx, grantB, "project_wiki_history", {
    action: "diff",
    relativePath: "wiki/decisions.md",
    fromRevision: 2,
  });
  const afterDiffDrifts = detectStaleWikiDrifts({
    versionStore: store.wikiVersions,
    rootTaskId: matterB.id,
    projectId: project.id,
    orgWorkspaceDir: orgWsDir,
    project,
  });
  assert.equal(afterDiffDrifts.length, 0);
});

test("memory write guard blocks project-specific facts in MCP and CLI file sync while allowing genuine cross-project preferences", async (t) => {
  const dir = makeTempDir(t);
  const store = new AgentStore(dir);
  t.after(() => store.close());

  const { agent, project, orgWsDir, channel } = setupFixture(store, dir);
  const matter = store.createBackgroundTask({
    orgId: project.orgId,
    projectId: project.id,
    requestId: "req-mem-guard",
    title: "修改计费接口",
    text: "改接口",
    channelId: channel.id,
    assigneeAgentId: agent.id,
    ownerAgentId: agent.id,
    taskKind: "matter",
  });

  const ctx = {
    store,
    callbacks: {
      hostCall: async () => ({}),
      onTaskCreated: () => {},
      onMailSent: () => {},
      onSubmitReview: () => ({}),
      requestApproval: async () => "approved",
      listRunningAgentCounts: () => ({}),
    },
  };
  const grant = {
    runId: "run-mg-1",
    channelId: channel.id,
    agentId: agent.id,
    role: "leader",
    agent,
    cwd: dir,
    taskDir: dir,
    taskId: matter.id,
    rootTaskId: matter.id,
    externalTrustScope: "owner",
  };

  // 1. Project-specific path / API decision blocked and redirected to project_wiki_write
  const inv1 = normalizeCanonicalToolInvocation(grant, "memory_write", {
    action: "save",
    scope: "agent",
    key: "billing_api_route",
    value: "Billing Engine 的发票接口统一改为 /api/v2/invoices",
  });
  const res1 = await handleWorkspaceMcpTool(ctx, grant, inv1.handlerToolName, inv1.handlerArgs);
  assert.equal(res1.saved, false);
  assert.equal(res1.blocked, true);
  assert.equal(res1.redirectTool, "project_wiki_write");
  assert.equal(res1.suggestedParams.projectId, project.id);

  // 2. Genuine cross-project user preference is allowed
  const inv2 = normalizeCanonicalToolInvocation(grant, "memory_write", {
    action: "save",
    scope: "global",
    key: "reply_style",
    value: "我偏好中文简洁回复，结论先行，不要废话",
    scopeIntent: "cross_project_preference",
  });
  const res2 = await handleWorkspaceMcpTool(ctx, grant, inv2.handlerToolName, inv2.handlerArgs);
  assert.equal(res2.blocked, undefined);
  assert.equal(res2.key, "reply_style");

  // 3. Direct unit check: project defaultCwd is always blocked even if scopeIntent claims preference
  const cwdBlock = evaluateMemoryWriteInProjectContext({
    project,
    orgWorkspaceDir: orgWsDir,
    scope: "global",
    key: "repo_dir",
    value: `常用仓库在 ${project.defaultCwd}`,
    scopeIntent: "cross_project_preference",
  });
  assert.equal(cwdBlock.blocked, true);

  // 4. CLI file updates channel rejects project-specific fact and accepts cross-project preference
  const updatesFile = join(dir, "memory-updates.json");
  writeFileSync(
    updatesFile,
    JSON.stringify([
      { op: "save", scope: "agent", key: "billing_rule", value: "Billing Engine 必须用 Decimal 计算" },
      { op: "save", scope: "global", key: "timezone_pref", value: "我的常用时区是 Asia/Shanghai", scopeIntent: "personal_context" },
    ]),
    "utf8",
  );
  const cliSync = applyCliMemoryUpdatesFile({
    filePath: updatesFile,
    agent,
    channelId: channel.id,
    trustScope: "owner",
    store,
    project,
    orgWorkspaceDir: orgWsDir,
  });
  assert.equal(cliSync.applied, 1);
  assert.equal(cliSync.rejected, 1);

  // 5. Legacy misplaced memory audit detects old cross-project memory referencing a project
  store.memoryUpdate("global", "old_billing_note", "Billing Engine 历史数据库在 postgres 15", "user");
  const audit = auditMemoryHealth(store.listMemory(), { projects: [project] });
  assert.equal(audit.misplacedProjectEntries.length, 1);
  assert.equal(audit.misplacedProjectEntries[0]?.key, "old_billing_note");
  assert.equal(audit.misplacedProjectEntries[0]?.projectId, project.id);
});
