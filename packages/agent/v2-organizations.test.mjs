import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-orgs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("fresh install starts with zero organizations and guides Org -> First Agent seamlessly", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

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
  assert.equal(firstAgent.isSecretary, true);

  const afterAgentBundle = engine.handle("channel_workspace_bundle", {});
  assert.equal(afterAgentBundle.agents.length, 1);
  assert.equal(afterAgentBundle.agents[0].id, firstAgent.id);
  assert.equal(afterAgentBundle.secretaryAgentId, firstAgent.id);
  assert.equal(afterAgentBundle.channels.length, 1);
  assert.equal(afterAgentBundle.channels[0].kind, "direct");
  assert.equal(afterAgentBundle.channels[0].primaryAgentId, firstAgent.id);
  assert.equal(afterAgentBundle.organizations[0].memberCount, 1);
});

test("strictly isolates agents, slugs, channels, matters, goals, docs, and auto-routing across organizations", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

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
  const goalA = engine.handle("goal_upsert", {
    orgId: orgA.id,
    title: "完成 v1.0 稳定版发布",
    ownerAgentId: engA.id,
  });
  const matterA = engine.handle("matter_create", {
    orgId: orgA.id,
    requestId: "req:org-a-task",
    title: "修复 TypeScript 报错",
    text: "排查并修复接口 TypeError 异常",
    goalId: goalA.id,
  });
  assert.equal(matterA.ownerAgentId, engA.id);
  assert.equal(matterA.task.orgId, orgA.id);

  const docA = engine.handle("doc_upsert", {
    orgId: orgA.id,
    rootTaskId: matterA.task.id,
    docKey: "plan",
    title: "Org A 架构计划",
    kind: "plan",
    status: "proposed",
    content: "# Plan A",
    authorAgentId: engA.id,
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
  assert.equal(emptyOrgB.goals.length, 0);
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
  assert.equal(bundleB.goals.length, 0);
  assert.equal(bundleB.inbox.some((i) => i.document?.id === docA.id), false);

  // Switch back to Org A -> sees ONLY Org A's data (including Org A's proposed plan in Inbox)
  engine.handle("organization_set_active", { orgId: orgA.id });
  const bundleA = engine.handle("channel_workspace_bundle", {});
  assert.equal(bundleA.activeOrgId, orgA.id);
  assert.deepEqual(bundleA.agents.map((a) => a.id), [engA.id]);
  assert.deepEqual(bundleA.matters.map((m) => m.task.id), [matterA.task.id]);
  assert.deepEqual(bundleA.goals.map((g) => g.id), [goalA.id]);
  assert.equal(bundleA.inbox.some((i) => i.document?.id === docA.id), true);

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
  const dir = tempDir(t);
  const store1 = new AgentStore(dir);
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

  // Simulate upgrading from a v6 database before organizations existed
  const db = new DatabaseSync(join(dir, "agent.sqlite"));
  db.exec(`
    DELETE FROM organizations;
    DELETE FROM agent_workspace_settings WHERE key = 'active_org_id';
    UPDATE agents SET org_id = NULL;
    UPDATE channels SET org_id = NULL;
    UPDATE background_tasks SET org_id = NULL;
    PRAGMA user_version = 6;
  `);
  db.close();

  const store2 = new AgentStore(dir);
  t.after(() => store2.close());
  const orgs = store2.workspace.listOrganizations();
  assert.equal(orgs.length, 1);
  assert.equal(orgs[0].id, "org:default");
  assert.equal(store2.workspace.getActiveOrganizationId(), "org:default");
  assert.equal(store2.workspace.getAgent(custom.id).orgId, "org:default");
  assert.equal(store2.background.findTask(task.id)?.orgId, "org:default");
});
