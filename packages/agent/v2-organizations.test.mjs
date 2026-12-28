import assert from "node:assert/strict";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep, toNamespacedPath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import { ensureMatterSharedDir, prepareExecutionWorkspace } from "./workspace-isolation.ts";


test("Windows reopens stored Agent paths without relocating workspaces or rewriting the database", {skip: process.platform !== "win32"}, t => {
  const {dir, onCleanup} = createTemporaryDirectory(t, "keyline-win-");
  const original = new AgentStore(dir);
  const org = original.workspace.upsertOrganization({ name: "原有工作区" });
  const shared = ensureMatterSharedDir(org.workspaceDir, "task");
  writeFileSync(join(shared, "资料.md"), "existing");
  const command = join(dir, "cli-tools", "npm", "node_modules", ".bin", "helper.cmd");
  original.workspace.upsertProvider({
    id: "rt:previous", name: "Existing CLI", kind: "cli_process", preset: "custom", command: toNamespacedPath(command),
  });
  original.close();
  const db = new DatabaseSync(join(dir, "agent.sqlite"));
  db.prepare("UPDATE organizations SET workspace_dir = ?, state_dir = ? WHERE id = ?")
    .run(toNamespacedPath(org.workspaceDir), toNamespacedPath(org.stateDir), org.id);
  db.close();

  const current = new AgentStore(dir);
  onCleanup(() => current.close());
  const reopened = current.workspace.getOrganization(org.id);
  assert.equal(reopened.workspaceDir, org.workspaceDir);
  assert.equal(reopened.stateDir, org.stateDir);
  assert.equal(current.workspace.getProvider("rt:previous").command, command);
  assert.ok(existsSync(join(ensureMatterSharedDir(reopened.workspaceDir, "task"), "资料.md")));
  const check = new DatabaseSync(join(dir, "agent.sqlite"), {readOnly: true});
  try {
    assert.equal(check.prepare("SELECT workspace_dir FROM organizations WHERE id = ?").get(org.id).workspace_dir,
      toNamespacedPath(org.workspaceDir));
  } finally { check.close(); }
});

test("fresh install starts with zero organizations and guides Org -> First Agent seamlessly", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-orgs-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  // 1. Brand-new database has ZERO user organizations (triggers Step 1 onboarding in UI)
  const initialBundle = engine.handle("channel_workspace_bundle", {});
  assert.deepEqual(initialBundle.organizations, []);
  assert.equal(initialBundle.activeOrgId, null);

  // 2. Step 1: User creates first organization -> becomes active, starts with ZERO agents (triggers Step 2 onboarding)
  const org = engine.handle("organization_upsert", {
    name: "星尘工作室",
    mission: "独立打造克制高效的桌面智能体产品",
    color: "#2563eb",
  });
  assert.equal(org.name, "星尘工作室");
  assert.equal(org.mission, "独立打造克制高效的桌面智能体产品");
  assert.equal(org.color, "#2563eb");

  const afterOrgBundle = engine.handle("channel_workspace_bundle", {});
  assert.equal(afterOrgBundle.organizations.length, 1);
  assert.equal(afterOrgBundle.activeOrgId, org.id);
  assert.deepEqual(afterOrgBundle.agents, [], "newly created org must have zero agents before Step 2");
  assert.deepEqual(afterOrgBundle.channels, [], "newly created org must have zero channels before Step 2");
  assert.deepEqual(afterOrgBundle.matters, []);
  assert.equal(afterOrgBundle.secretaryAgentId, undefined);

  // 3. Step 2: User creates first agent inside org -> auto-becomes org anchor & creates 1:1 direct channel
  const firstAgent = engine.handle("agent_upsert", {
    orgId: org.id,
    name: "林默",
    slug: "partner",
    roleTitle: "核心搭档",
    description: "梳理产品规划并协同执行",
    systemPrompt: "说话直接克制，先给结论。",
  });
  assert.equal(firstAgent.orgId, org.id);
  assert.equal(store.workspace.getPrimaryPartner(org.id).id, firstAgent.id);

  const afterAgentBundle = engine.handle("channel_workspace_bundle", {});
  assert.equal(afterAgentBundle.agents.length, 1);
  assert.equal(afterAgentBundle.agents[0].id, firstAgent.id);
  assert.equal(afterAgentBundle.secretaryAgentId, firstAgent.id);
  assert.equal(afterAgentBundle.channels.length, 1);
  assert.equal(afterAgentBundle.channels[0].kind, "direct");
  assert.equal(afterAgentBundle.channels[0].primaryAgentId, firstAgent.id);
  assert.equal(afterAgentBundle.organizations[0].memberCount, 1);
});

test("strictly isolates agents, slugs, channels, matters, docs, and auto-routing across organizations", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-orgs-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  // Org A: Product Engineering
  const orgA = engine.handle("organization_upsert", {
    name: "产品研发组",
    mission: "高质量迭代桌面端架构",
  });
  const engA = engine.handle("agent_upsert", {
    orgId: orgA.id,
    name: "后端架构师",
    slug: "lead",
    description: "负责 TypeScript 与 Rust 架构实现、接口调试与报错排查。",
  });
  const matterA = engine.handle("matter_create", {
    orgId: orgA.id,
    requestId: "req:org-a-task",
    title: "修复 TypeScript 报错",
    text: "排查并修复接口 TypeError 异常",
  });
  assert.equal(matterA.ownerAgentId, engA.id);
  assert.equal(matterA.task.orgId, orgA.id);

  const docA = engine.handle("doc_upsert", {
    orgId: orgA.id,
    rootTaskId: matterA.task.id,
    docKey: "plan",
    title: "Org A 架构计划",
    kind: "plan",
    content: "# Plan A",
    authorAgentId: engA.id,
  });
  const decisionA = store.workspace.createApproval({
    channelId: matterA.task.channelId,
    taskId: matterA.task.id,
    rootTaskId: matterA.task.id,
    agentId: engA.id,
    actionKind: "owner_escalation",
    title: "Org A 架构拍板",
    summary: "确认是否启用新架构",
    options: [{ id: "yes", label: "启用", tone: "primary" }],
    detail: {},
  });

  // Org B: Content Studio (reuses the exact same @lead slug independently!)
  const orgB = engine.handle("organization_upsert", {
    name: "内容创作组",
    mission: "产出深度行业观察专栏",
  });
  // Active org switched to Org B; must be completely empty before creating its first agent
  const emptyOrgB = engine.handle("channel_workspace_bundle", {});
  assert.equal(emptyOrgB.activeOrgId, orgB.id);
  assert.equal(emptyOrgB.agents.length, 0);
  assert.equal(emptyOrgB.matters.length, 0);
  assert.equal(emptyOrgB.inbox.length, 0);

  const writerB = engine.handle("agent_upsert", {
    orgId: orgB.id,
    name: "主编",
    slug: "lead", // Same slug as Org A's @lead — must succeed cleanly!
    description: "专注选题策划、长文写作与文案润色。",
  });
  assert.equal(writerB.orgId, orgB.id);
  assert.equal(writerB.slug, "lead");
  assert.equal(store.workspace.getAgentBySlug("lead", orgA.id)?.id, engA.id);
  assert.equal(store.workspace.getAgentBySlug("lead", orgB.id)?.id, writerB.id);

  // Auto-routing inside Org B must NEVER pick Org A's engineer even for a coding-sounding task!
  const matterB = engine.handle("matter_create", {
    orgId: orgB.id,
    requestId: "req:org-b-task",
    title: "写一篇 TypeScript 报错排查经验文章",
    text: "总结 TypeError 排查案例成专栏文章",
  });
  assert.equal(matterB.ownerAgentId, writerB.id, "task router must strictly stay inside Org B");
  assert.equal(matterB.task.orgId, orgB.id);

  // Verify Org B bundle sees ZERO data from Org A
  const bundleB = engine.handle("channel_workspace_bundle", {});
  assert.equal(bundleB.activeOrgId, orgB.id);
  assert.deepEqual(bundleB.agents.map((a) => a.id), [writerB.id]);
  assert.deepEqual(bundleB.matters.map((m) => m.task.id), [matterB.task.id]);
  assert.equal(bundleB.inbox.some((i) => i.approval?.id === decisionA.id), false);
  assert.equal(engine.handle("doc_list", { rootTaskId: matterB.task.id }).some((d) => d.id === docA.id), false);

  // Switch back to Org A -> sees ONLY Org A's data (including Org A's pending decision in Inbox & docA in docs)
  engine.handle("organization_set_active", { orgId: orgA.id });
  const bundleA = engine.handle("channel_workspace_bundle", {});
  assert.equal(bundleA.activeOrgId, orgA.id);
  assert.deepEqual(bundleA.agents.map((a) => a.id), [engA.id]);
  assert.deepEqual(bundleA.matters.map((m) => m.task.id), [matterA.task.id]);
  assert.equal(bundleA.inbox.some((i) => i.approval?.id === decisionA.id), true);
  assert.equal(bundleA.inbox.some((i) => i.kind === "plan_review"), false);
  assert.equal(engine.handle("doc_list", { rootTaskId: matterA.task.id }).some((d) => d.id === docA.id), true);

  // Delete Org A -> smoothly falls back to Org B; delete Org B -> back to zero orgs (onboarding state)
  const delA = engine.handle("organization_delete", { id: orgA.id });
  assert.equal(delA.deleted, true);
  assert.equal(delA.nextActiveOrgId, orgB.id);

  const delB = engine.handle("organization_delete", { id: orgB.id });
  assert.equal(delB.deleted, true);
  assert.equal(delB.nextActiveOrgId, null);
  assert.deepEqual(engine.handle("organizations_list", {}), []);
});

test("upgrades populated v6 databases to v7 by migrating existing work into default org without data loss", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-orgs-");
  const store1 = new AgentStore(dir);
  const unregisterStore1Cleanup = onCleanup(() => store1.close());
  const custom = store1.workspace.upsertAgent({
    slug: "analyst",
    name: "研究员",
    description: "行业分析",
  });
  const task = store1.createBackgroundTask({
    requestId: "legacy-v6-task",
    title: "旧版待办事项",
    text: "整理竞品动态",
    assigneeAgentId: custom.id,
  });
  store1.close();
  unregisterStore1Cleanup();

  // Simulate upgrading from a v6 database before organizations existed
  const db = new DatabaseSync(join(dir, "agent.sqlite"));
  const unregisterDbCleanup = onCleanup(() => db.close());
  db.exec(`
    DELETE FROM organizations;
    DELETE FROM agent_workspace_settings WHERE key = 'active_org_id';
    UPDATE agents SET org_id = NULL;
    UPDATE channels SET org_id = NULL;
    UPDATE background_tasks SET org_id = NULL;
    PRAGMA user_version = 6;
  `);
  db.close();
  unregisterDbCleanup();

  const store2 = new AgentStore(dir);
  onCleanup(() => store2.close());
  const orgs = store2.workspace.listOrganizations();
  assert.equal(orgs.length, 1);
  assert.equal(orgs[0].id, "org:default");
  assert.equal(store2.workspace.getActiveOrganizationId(), "org:default");
  const migratedPartner = store2.workspace.getPrimaryPartner("org:default");
  assert.equal(migratedPartner.orgId, "org:default");
  assert.equal(store2.background.findTask(task.id)?.orgId, "org:default");
  assert.equal(store2.background.findTask(task.id)?.assigneeAgentId, migratedPartner.id);
  assert.ok(orgs[0].workspaceDir && existsSync(orgs[0].workspaceDir), "v9 upgrade initializes clean org workspace directory");
  assert.ok(orgs[0].stateDir && existsSync(orgs[0].stateDir), "v9 upgrade initializes separate org runtime state directory");
  assert.notEqual(orgs[0].workspaceDir, orgs[0].stateDir);
});

test("separates software runtime state from agent-operable workspaces, gives each agent persistent dirs, and purges cleanly", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-orgs-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  // Create two organizations — each gets separate operable workspace (<dataDir>/workspaces/) and software state (<dataDir>/runtime-state/orgs/)
  const orgA = engine.handle("organization_upsert", { name: "个人工作室", mission: "日常研究", activate: true });
  const orgB = engine.handle("organization_upsert", { name: "产品研发组", mission: "版本交付", activate: false });

  assert.ok(orgA.workspaceDir && existsSync(orgA.workspaceDir));
  assert.ok(orgA.stateDir && existsSync(orgA.stateDir));
  assert.notEqual(orgA.workspaceDir, orgA.stateDir);
  assert.ok(orgA.workspaceDir.startsWith(join(dir, "workspaces")));
  assert.ok(orgA.stateDir.startsWith(join(dir, "runtime-state", "orgs")));

  // Operable workspace contains strictly human/agent-facing folders — ZERO internal software files
  assert.ok(existsSync(join(orgA.workspaceDir, "shared", "docs")));
  assert.ok(existsSync(join(orgA.workspaceDir, "agents")));
  assert.ok(existsSync(join(orgA.workspaceDir, "matters")));
  assert.equal(existsSync(join(orgA.workspaceDir, "org.json")), false, "org.json must not pollute operable workspace");
  assert.equal(existsSync(join(orgA.workspaceDir, "artifacts")), false, "UUID artifact blobs must not pollute operable workspace");
  assert.equal(existsSync(join(orgA.workspaceDir, "runs")), false, "run configs/tokens must not pollute operable workspace");

  // Software internal state holds org.json, artifacts, agents, runs, worktrees
  assert.ok(existsSync(join(orgA.stateDir, "org.json")));
  assert.ok(existsSync(join(orgA.stateDir, "artifacts")));
  assert.ok(existsSync(join(orgA.stateDir, "agents")));
  assert.ok(existsSync(join(orgA.stateDir, "runs")));
  assert.ok(existsSync(join(orgA.stateDir, "worktrees")));

  assert.ok(orgB.workspaceDir && existsSync(orgB.workspaceDir));
  assert.ok(orgB.stateDir && existsSync(orgB.stateDir));
  assert.notEqual(orgA.workspaceDir, orgB.workspaceDir);
  assert.notEqual(orgA.stateDir, orgB.stateDir);

  // Create agents -> each gets both a persistent workstation in workspaceDir/agents/<slug> and private state in stateDir/agents/<id>
  const chiefA = engine.handle("agent_upsert", { orgId: orgA.id, name: "幕僚长", description: "统筹目标" });
  const devB = engine.handle("agent_upsert", { orgId: orgB.id, name: "研发工程师", description: "编写代码" });
  const chA = store.workspace.listChannels(false, orgA.id)[0];
  const chB = store.workspace.listChannels(false, orgB.id)[0];

  const chiefWorkDir = join(orgA.workspaceDir, "agents", chiefA.slug);
  const chiefStateDir = join(orgA.stateDir, "agents", chiefA.id.replace(/[^a-zA-Z0-9._-]/g, "_"));
  assert.ok(existsSync(chiefWorkDir), "agent gets persistent operable workstation");
  assert.equal(existsSync(join(chiefWorkDir, "profile.json")), false, "agent metadata must not pollute agent workstation");
  assert.ok(existsSync(join(chiefStateDir, "profile.json")), "agent metadata stored inside Keyline stateDir");

  // Attachments stored strictly inside org stateDir/artifacts
  const runA = store.begin({
    requestId: "req-chat-a",
    text: "帮我看这份资料",
    channelId: chA.id,
    agentId: chiefA.id,
    attachments: [{ name: "notes-a.txt", mimeType: "text/plain", base64: Buffer.from("secret-org-a").toString("base64") }],
  }, "帮我看这份资料");
  const artA = runA.artifacts[0];
  assert.ok(existsSync(join(orgA.stateDir, "artifacts", artA.id)), "Org A attachment stored inside Org A stateDir");
  assert.equal(existsSync(join(orgA.workspaceDir, "artifacts", artA.id)), false, "Org A attachment must not be in operable workspace");
  assert.equal(existsSync(join(dir, "artifacts", artA.id)), false, "Org A attachment not leaked to global artifacts folder");
  assert.equal(store.readArtifactBytes(artA.id).toString("utf8"), "secret-org-a");

  const runB = store.begin({
    requestId: "req-chat-b",
    text: "研发文档",
    channelId: chB.id,
    agentId: devB.id,
    attachments: [{ name: "spec-b.txt", mimeType: "text/plain", base64: Buffer.from("keep-org-b").toString("base64") }],
  }, "研发文档");
  const artB = runB.artifacts[0];
  assert.ok(existsSync(join(orgB.stateDir, "artifacts", artB.id)), "Org B attachment stored inside Org B stateDir");

  // Matter shared dir lives in operable workspaceDir/matters/, while run plumbing (brief.md, mcp.json) lives in stateDir/runs/
  const matterA = engine.handle("matter_create", { orgId: orgA.id, requestId: "m-a", title: "工作室方案", text: "输出完整方案" });
  const sharedA = ensureMatterSharedDir(store.orgWorkspaceRoot(orgA.id), matterA.task.id);
  assert.ok(sharedA.startsWith(realpathSync(orgA.workspaceDir)), "Matter shared dir lives under Org A workspaceDir");
  writeFileSync(join(sharedA, "draft.md"), "# draft", "utf8");

  const wsA = await prepareExecutionWorkspace({
    stateDir: store.orgStateRoot(orgA.id),
    workspaceDir: store.orgWorkspaceRoot(orgA.id),
    runId: runA.id,
    policy: "shared",
    baseCwd: chiefWorkDir,
    rootTaskId: matterA.task.id,
    briefMarkdown: "# Brief A",
    attachments: [],
    mcpEndpoint: { url: "http://127.0.0.1:9999/mcp", token: "secret-tok", stdioBridgeCommand: "node", stdioBridgeArgs: [] },
  });
  assert.ok(wsA.taskDir.startsWith(orgA.stateDir), "Execution plumbing (brief.md, mcp.json) lives inside Org A stateDir");
  assert.equal(wsA.cwd, chiefWorkDir, "Direct agent execution uses agent persistent workstation as cwd");
  assert.equal(existsSync(join(wsA.cwd, "mcp.json")), false, "mcp.json never placed inside agent cwd");
  assert.ok(existsSync(wsA.mcpConfigPath), "mcp.json written cleanly inside stateDir/runs/<runId>");

  // Mirrored doc lives under workspaceDir/shared/docs/
  const docA = engine.handle("doc_upsert", {
    orgId: orgA.id,
    channelId: chA.id,
    rootTaskId: matterA.task.id,
    docKey: "plan.md",
    title: "方案文档",
    content: "# Plan A",
  });
  assert.ok(docA.id);
  const shortDocId = docA.id.replace(/^doc:/, "").slice(0, 8);
  assert.ok(existsSync(join(orgA.workspaceDir, "shared", "docs", `${shortDocId}-plan.md`)), "Mirrored doc stored under workspaceDir/shared/docs");

  // Permanently delete Org A -> both stateDir and managed workspaceDir + all SQLite rows must vanish, while Org B remains intact
  const delA = engine.handle("organization_delete", { id: orgA.id });
  assert.equal(delA.deleted, true);
  assert.equal(delA.nextActiveOrgId, orgB.id);
  assert.equal(existsSync(orgA.workspaceDir), false, "Org A managed workspaceDir completely removed");
  assert.equal(existsSync(orgA.stateDir), false, "Org A stateDir completely removed");
  assert.equal(store.workspace.findOrganization(orgA.id), undefined, "Org A hard-deleted from organizations table");
  assert.deepEqual(store.workspace.listAgents(true, orgA.id), [], "Org A agents purged");
  assert.deepEqual(store.workspace.listChannels(true, orgA.id), [], "Org A channels purged");
  assert.deepEqual(store.listMatters({ orgId: orgA.id }), [], "Org A matters purged");
  assert.deepEqual(store.workspace.listDocuments({ orgId: orgA.id }), [], "Org A docs purged");
  assert.throws(() => store.artifact(artA.id), /未找到附件/);

  // Org B data & files remain 100% untouched
  assert.ok(existsSync(orgB.workspaceDir), "Org B workspaceDir untouched");
  assert.ok(existsSync(orgB.stateDir), "Org B stateDir untouched");
  assert.equal(store.readArtifactBytes(artB.id).toString("utf8"), "keep-org-b");
  assert.equal(store.workspace.listAgents(false, orgB.id).length, 1);

  // Delete remaining Org B -> disk clean & zero organizations
  const delB = engine.handle("organization_delete", { id: orgB.id });
  assert.equal(delB.deleted, true);
  assert.equal(delB.nextActiveOrgId, null);
  assert.equal(existsSync(orgB.workspaceDir), false, "Org B managed workspaceDir completely removed");
  assert.equal(existsSync(orgB.stateDir), false, "Org B stateDir completely removed");
  assert.deepEqual(engine.handle("organizations_list", { includeArchived: true }), []);
});

test("v9 migration cleanly splits legacy v8 mixed orgs/<folder> into runtime-state and workspaces without losing files, and purge protects external workspaces", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-orgs-");
  const externalUserProject = join(dir, "user-external-project");
  mkdirSync(externalUserProject, { recursive: true });
  writeFileSync(join(externalUserProject, "keep-me.txt"), "important user file", "utf8");

  // Seed a store, create an org + artifact, then simulate a v8 legacy mixed layout on disk
  const store1 = new AgentStore(dir);
  const unregisterStore1Cleanup = onCleanup(() => store1.close());
  const org = store1.workspace.upsertOrganization({ name: "旧版组织", mission: "测试迁移", activate: true });
  const agent = store1.workspace.upsertAgent({ orgId: org.id, name: "研究员", description: "调研" });
  const ch = store1.workspace.listChannels(false, org.id)[0];
  const run = store1.begin({
    requestId: "legacy-req",
    text: "迁移测试",
    channelId: ch.id,
    agentId: agent.id,
    attachments: [{ name: "old.txt", mimeType: "text/plain", base64: Buffer.from("legacy-blob-content").toString("base64") }],
  }, "迁移测试");
  const artId = run.artifacts[0].id;
  store1.close();
  unregisterStore1Cleanup();

  // Rearrange disk and SQLite to simulate a v8 database with mixed <dataDir>/orgs/<folder>
  const legacyOrgDir = join(dir, "orgs", "legacy-mixed");
  mkdirSync(join(legacyOrgDir, "artifacts"), { recursive: true });
  mkdirSync(join(legacyOrgDir, "docs"), { recursive: true });
  mkdirSync(join(legacyOrgDir, "matters", "m-legacy", "shared"), { recursive: true });
  mkdirSync(join(legacyOrgDir, "workspaces", "run-legacy"), { recursive: true });
  writeFileSync(join(legacyOrgDir, "org.json"), '{"legacy":true}', "utf8");
  writeFileSync(join(legacyOrgDir, "artifacts", artId), "legacy-blob-content", "utf8");
  writeFileSync(join(legacyOrgDir, "docs", "old-plan.md"), "# Old Plan", "utf8");
  writeFileSync(join(legacyOrgDir, "matters", "m-legacy", "shared", "deliverable.md"), "# Deliverable", "utf8");
  writeFileSync(join(legacyOrgDir, "workspaces", "run-legacy", "brief.md"), "# Legacy Brief", "utf8");
  rmSync(org.stateDir, { recursive: true, force: true });
  rmSync(org.workspaceDir, { recursive: true, force: true });

  const db = new DatabaseSync(join(dir, "agent.sqlite"));
  const unregisterDbCleanup = onCleanup(() => db.close());
  db.prepare("UPDATE organizations SET workspace_dir = ?, state_dir = NULL WHERE id = ?").run(legacyOrgDir, org.id);
  db.exec("PRAGMA user_version = 8;");
  db.close();
  unregisterDbCleanup();

  // Reopen -> triggers v9 upgrade & automatic split migration
  const store2 = new AgentStore(dir);
  onCleanup(() => store2.close());

  const migrated = store2.workspace.getOrganization(org.id);
  assert.ok(migrated.workspaceDir && migrated.workspaceDir.startsWith(join(dir, "workspaces")));
  assert.ok(migrated.stateDir && migrated.stateDir.startsWith(join(dir, "runtime-state", "orgs")));
  assert.equal(existsSync(legacyOrgDir), false, "Legacy mixed folder retired once migrated");
  assert.ok(existsSync(join(migrated.stateDir, "artifacts", artId)), "Legacy blob moved to stateDir/artifacts");
  assert.ok(existsSync(join(migrated.stateDir, "runs", "run-legacy", "brief.md")), "Legacy run files moved to stateDir/runs");
  assert.ok(existsSync(join(migrated.workspaceDir, "shared", "docs", "old-plan.md")), "Legacy docs moved to workspaceDir/shared/docs");
  assert.ok(existsSync(join(migrated.workspaceDir, "matters", "m-legacy", "shared", "deliverable.md")), "Legacy matter files moved to workspaceDir/matters");
  assert.ok(existsSync(join(migrated.workspaceDir, "agents", agent.slug)), "Existing agent got persistent workstation on upgrade");
  assert.equal(store2.readArtifactBytes(artId).toString("utf8"), "legacy-blob-content");

  // External workspace protection: if an org points to an external user folder, purging the org removes stateDir ONLY
  const extDb = new DatabaseSync(join(dir, "agent.sqlite"));
  const unregisterExtDbCleanup = onCleanup(() => extDb.close());
  extDb.prepare("UPDATE organizations SET workspace_dir = ? WHERE id = ?").run(externalUserProject, org.id);
  extDb.close();
  unregisterExtDbCleanup();

  const purgeRes = store2.purgeOrganization(org.id);
  assert.equal(purgeRes.deleted, true);
  assert.equal(existsSync(migrated.stateDir), false, "Keyline internal stateDir removed on purge");
  assert.equal(purgeRes.removedWorkspaceDir, null, "External workspace must not be reported as deleted");
  assert.ok(existsSync(join(externalUserProject, "keep-me.txt")), "External user project directory strictly preserved!");
});

test("work persists across task turns, and direct chat stays in its own workstation", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-orgs-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const org = engine.handle("organization_upsert", { name: "个人空间", mission: "持久化验证", activate: true });
  const scriptPath = join(dir, "mock-agent-cli.mjs");
  writeFileSync(scriptPath, `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const cwd = process.cwd();
const noteFile = join(cwd, "agent-memory.txt");
for await (const chunk of process.stdin) { /* consume the full mock request before exiting */ }
const hadPrev = existsSync(noteFile);
const prev = hadPrev ? readFileSync(noteFile, "utf8").trim() : "NONE";
if (process.env.KEYLINE_TASK_ID) writeFileSync(noteFile, hadPrev ? prev + "+turn2" : "turn1", "utf8");
const leakedMcp = existsSync(join(cwd, "mcp.json")) || existsSync(join(cwd, "..", "mcp.json"));
console.log(JSON.stringify({ cwd, prev, leakedMcp }));
`, { mode: 0o755 });

  const provider = engine.handle("runtime_provider_upsert", {
    id: "rt:mock-persist",
    name: "Mock Persist CLI",
    kind: "cli_process",
    preset: "custom",
    command: process.execPath,
    config: { argsTemplate: [scriptPath], promptMode: "stdin", outputMode: "plain_text" },
    available: true,
  });

  const agent = engine.handle("agent_upsert", {
    orgId: org.id,
    name: "幕僚长",
    description: "统筹",
    runtimeProviderId: provider.id,
    workspacePolicy: "shared",
  });
  const ch = store.workspace.listChannels(false, org.id)[0];

  const waitRun = async (runId) => {
    for (let i = 0; i < 60; i += 1) {
      const snap = engine.handle("snapshot", { channelId: ch.id });
      const run = snap.runs.find((r) => r.id === runId);
      if (run && run.status !== "running") return { run, snap };
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`Run ${runId} timed out`);
  };

  const turn1 = engine.handle("send", { requestId: "t1", text: "第一轮", channelId: ch.id, agentId: agent.id });
  const res1 = await waitRun(turn1.runId);
  assert.equal(res1.run.status, "completed", res1.run.error);
  const out1 = JSON.parse(res1.snap.messages.filter((m) => m.runId === turn1.runId && m.role === "assistant")[0].text.trim());

  const turn2 = engine.handle("send", { requestId: "t2", text: "第二轮", channelId: ch.id, agentId: agent.id });
  const res2 = await waitRun(turn2.runId);
  assert.equal(res2.run.status, "completed", res2.run.error);
  const older = engine.handle("channel_workspace_bundle", { orgId: org.id, channelId: ch.id, beforeRunId: turn2.runId });
  assert.equal(older.snapshot.channelId, ch.id);
  assert.deepEqual(older.snapshot.runs.map(r => r.id), [turn1.runId]);
  assert.deepEqual(engine.handle("channel_workspace_bundle", { orgId: org.id, channelId: ch.id })
    .snapshot.runs.map(r => r.id), [turn1.runId, turn2.runId]);
  const out2 = JSON.parse(res2.snap.messages.filter((m) => m.runId === turn2.runId && m.role === "assistant")[0].text.trim());

  const expectedWorkstation = realpathSync(join(org.workspaceDir, "agents", agent.slug));
  assert.equal(realpathSync(out1.cwd), expectedWorkstation, "Turn 1 runs in agent's persistent workstation");
  assert.equal(realpathSync(out2.cwd), expectedWorkstation, "Turn 2 reuses the exact same agent workstation");
  assert.equal(out1.prev, "NONE");
  assert.equal(out2.prev, "NONE", "Conversation did not write a work file in the agent workstation");
  assert.equal(out1.leakedMcp, false, "mcp.json never appears in agent cwd or parent");
  assert.equal(out2.leakedMcp, false);

  const created = await engine.handle("matter_create", {
    orgId: org.id, channelId: ch.id, ownerAgentId: agent.id,
    requestId: "task-workspace", title: "维护工作记录", text: "创建工作记录",
  });
  const taskId = created.task.id;
  const waitTaskResult = async (selectTurn) => {
    for (let i = 0; i < 80; i++) {
      const turn = selectTurn();
      if (turn?.status === "failed") assert.fail(turn.error);
      if (turn?.result?.text && turn.status === "completed") return JSON.parse(turn.result.text);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail("Task turn did not deliver a result");
  };
  const first = await waitTaskResult(() => store.backgroundDetail(taskId, false).task);
  await engine.handle("matter_instruct", { taskId, instruction: "继续更新这份工作记录" });
  const second = await waitTaskResult(() => {
    const followup = store.background.listFollowupsForMatter(taskId)[0];
    return followup ? store.backgroundDetail(followup.id, false).task : undefined;
  });
  const taskWorkspace = realpathSync(first.cwd);
  assert.ok(taskWorkspace.startsWith(realpathSync(org.workspaceDir) + sep));
  assert.notEqual(taskWorkspace, expectedWorkstation);
  assert.equal(realpathSync(second.cwd), taskWorkspace);
  assert.equal(first.prev, "NONE");
  assert.equal(second.prev, "turn1", "The task follow-up sees the first turn's saved work");
  assert.equal(first.leakedMcp, false);
  assert.equal(second.leakedMcp, false);
});

test("agent defaultCwd expands leading tilde paths and clears whitespace-only values", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-orgs-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const org = store.workspace.upsertOrganization({ name: "目录测试空间" });
  const created = store.workspace.upsertAgent({
    orgId: org.id,
    name: "目录测试伙伴",
    defaultCwd: "~/projects/demo",
  });
  assert.equal(created.defaultCwd, join(homedir(), "projects/demo"));

  const homeOnly = store.workspace.upsertAgent({
    id: created.id,
    slug: created.slug,
    orgId: org.id,
    name: "目录测试伙伴",
    defaultCwd: "~",
  });
  assert.equal(homeOnly.defaultCwd, homedir());

  const cleared = store.workspace.upsertAgent({
    id: created.id,
    slug: created.slug,
    orgId: org.id,
    name: "目录测试伙伴",
    defaultCwd: "   ",
  });
  assert.equal(cleared.defaultCwd, undefined);
});
