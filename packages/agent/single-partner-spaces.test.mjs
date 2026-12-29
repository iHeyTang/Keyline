import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { migrateToSinglePartnerAndSpaces } from "./migrations/single-partner-spaces-migration.ts";
import { repairDanglingPartnerRefs } from "./migrations/repair-dangling-partner-refs.ts";
import { TeamOrchestrator } from "./orchestrator.ts";
import { LATEST_LOCAL_SCHEMA_VERSION } from "./migrations/types.ts";
import {
  checkCrossSpaceWriteGuard,
  extractSpaceAndChannelMentions,
  resolvePeerContextScope,
} from "./space-context.ts";
import { AgentStore } from "./store.ts";

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "keyline-single-partner-spaces-"));
}

test("fresh v32 database enforces single active partner per org and supports peer Space/Channel linking", () => {
  const dir = makeTempDir();
  const store = new AgentStore(dir);
  try {
    assert.equal(LATEST_LOCAL_SCHEMA_VERSION, 41);
    const org = store.workspace.listOrganizations()[0] ?? store.workspace.upsertOrganization({ name: "本机工作区" });
    assert.ok(org);

    // Create the single partner in the org
    const partner = store.workspace.upsertAgent({
      orgId: org.id,
      name: "Mofli",
      description: "我的专属桌面伙伴",
    });
    const initialAgents = store.workspace.listAgents(false, org.id);
    assert.equal(initialAgents.length, 1);
    assert.equal(store.workspace.getPrimaryPartner(org.id).id, partner.id);

    // Updating the existing partner succeeds
    const updated = store.workspace.upsertAgent({
      id: partner.id,
      orgId: org.id,
      name: "Mofli 2",
      description: "我的专属桌面伙伴",
    });
    assert.equal(updated.name, "Mofli 2");

    // Attempting to create a second specialist partner in the same org is rejected
    assert.throws(
      () => store.workspace.upsertAgent({ orgId: org.id, name: "周报专业助手" }),
      /唯一一位总伙伴/,
    );

    // Create business Space (with folder) & function Space (Weekly Report without folder, linked to Dev Space)
    const devSpace = store.workspace.upsertProject({
      orgId: org.id,
      name: "Keyline 研发",
      icon: "code",
      color: "#2563eb",
      defaultCwd: join(dir, "repo-keyline"),
    });
    const reportSpace = store.workspace.upsertProject({
      orgId: org.id,
      name: "我的周报",
      icon: "file-text",
      color: "#16a34a",
      contextScopeMode: "linked",
      linkedProjectIds: [devSpace.id],
      linkedChannelIds: ["channel:ext:feishu-dev"],
    });
    assert.equal(devSpace.icon, "code");
    assert.equal(devSpace.contextScopeMode, "self");
    const defaultIconSpace = store.workspace.upsertProject({
      orgId: org.id,
      name: "默认图标空间",
    });
    assert.equal(defaultIconSpace.icon, "");
    const legacyFolderSpace = store.workspace.upsertProject({
      orgId: org.id,
      name: "旧 folder 图标空间",
      icon: "folder",
    });
    assert.equal(legacyFolderSpace.icon, "");
    assert.equal(reportSpace.defaultCwd, undefined);
    assert.equal(reportSpace.contextScopeMode, "linked");
    assert.deepEqual(reportSpace.linkedProjectIds, [devSpace.id]);
    assert.deepEqual(reportSpace.linkedChannelIds, ["channel:ext:feishu-dev"]);

    // channel_members table does not exist in v32
    const hasChannelMembers = store.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'channel_members'",
    ).get();
    assert.equal(hasChannelMembers, undefined);

    // Cross-engine review stores runtime/model/label without reviewer_agent_id
    const matter = store.background.createTask({
      orgId: org.id,
      projectId: devSpace.id,
      requestId: "req-review-test",
      title: "验证跨引擎复核",
      text: "实现功能并复核",
    }, Date.now());
    const review = store.workspace.createReview({
      taskId: matter.id,
      reviewerRuntimeProviderId: "rt:claude",
      reviewerModel: "claude-sonnet-4",
      reviewerLabel: "Claude Code · claude-sonnet-4",
    });
    assert.equal(review.reviewerRuntimeProviderId, "rt:claude");
    assert.equal(review.reviewerModel, "claude-sonnet-4");
    assert.equal(review.reviewerLabel, "Claude Code · claude-sonnet-4");

    // Deleting devSpace automatically scrubs its ID from reportSpace.linkedProjectIds
    store.workspace.deleteProject(devSpace.id);
    const refreshedReport = store.workspace.getProject(reportSpace.id);
    assert.deepEqual(refreshedReport.linkedProjectIds ?? [], []);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v32 migration losslessly converges legacy multi-partner v31 database with zero FK violations", () => {
  const dir = makeTempDir();
  const dbPath = join(dir, "legacy-v31.db");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA foreign_keys = OFF;");
    const now = 1_700_000_000_000;

    // Construct a realistic v31 multi-partner schema + data
    db.exec(`
      CREATE TABLE organizations (
        id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, mission TEXT NOT NULL DEFAULT '',
        icon TEXT NOT NULL DEFAULT 'sparkles', color TEXT NOT NULL DEFAULT '#18181b',
        archived INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE runtime_providers (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, preset TEXT, command TEXT,
        config_json TEXT NOT NULL, available INTEGER NOT NULL DEFAULT 1,
        detected_version TEXT, last_checked_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE agents (
        id TEXT PRIMARY KEY, slug TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
        avatar_json TEXT NOT NULL, runtime_provider_id TEXT NOT NULL DEFAULT '', runtime_override_json TEXT,
        fallback_runtime_provider_ids_json TEXT NOT NULL DEFAULT '[]', system_prompt TEXT NOT NULL DEFAULT '',
        default_cwd TEXT, workspace_policy TEXT NOT NULL DEFAULT 'isolated_dir',
        skill_ids_json TEXT NOT NULL DEFAULT '[]', extension_ids_json TEXT NOT NULL DEFAULT '[]',
        mcp_policy_json TEXT NOT NULL, memory_mode TEXT NOT NULL DEFAULT 'shared_global',
        execution_safety_mode TEXT NOT NULL DEFAULT 'auto_approve', max_concurrency INTEGER NOT NULL DEFAULT 2,
        sort_order INTEGER, is_builtin INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
        role_title TEXT NOT NULL DEFAULT '', reports_to_agent_id TEXT, context_rules_json TEXT NOT NULL DEFAULT '{}',
        is_secretary INTEGER NOT NULL DEFAULT 0, monthly_budget_usd REAL, org_id TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE channels (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
        primary_agent_id TEXT REFERENCES agents(id), default_cwd TEXT, guardrails_json TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, org_id TEXT, parent_task_id TEXT,
        last_activity_at INTEGER NOT NULL, last_reply_at INTEGER, last_viewed_at INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE channel_members (
        channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL REFERENCES agents(id),
        role TEXT NOT NULL, auto_participate INTEGER NOT NULL DEFAULT 1, added_at INTEGER NOT NULL,
        PRIMARY KEY (channel_id, agent_id)
      ) STRICT;
      CREATE TABLE task_projects (
        id TEXT PRIMARY KEY, org_id TEXT NOT NULL, slug TEXT NOT NULL DEFAULT '', name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '', instructions TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '#2563eb',
        default_cwd TEXT, wiki_dir TEXT, reference_paths_json TEXT NOT NULL DEFAULT '[]',
        context_urls_json TEXT NOT NULL DEFAULT '[]', pinned_doc_ids_json TEXT NOT NULL DEFAULT '[]',
        default_agent_id TEXT, archived INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE runs (id TEXT PRIMARY KEY, agent_id TEXT REFERENCES agents(id)) STRICT;
      CREATE TABLE background_tasks (
        id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, title TEXT NOT NULL, text TEXT NOT NULL,
        attachments TEXT NOT NULL, status TEXT NOT NULL, run_id TEXT REFERENCES runs(id),
        source_run_id TEXT REFERENCES runs(id), schedule_id TEXT, scheduled_at INTEGER, error TEXT,
        finished_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        mode TEXT, source_message_id TEXT, channel_id TEXT, assignee_agent_id TEXT,
        creator_agent_id TEXT, reviewer_agent_id TEXT, parent_task_id TEXT,
        workspace_mode TEXT NOT NULL DEFAULT 'isolated_dir', workspace_path TEXT,
        review_round INTEGER NOT NULL DEFAULT 0, max_review_rounds INTEGER NOT NULL DEFAULT 3,
        priority INTEGER NOT NULL DEFAULT 0, task_kind TEXT NOT NULL DEFAULT 'matter',
        root_task_id TEXT, owner_agent_id TEXT, collaborator_ids_json TEXT NOT NULL DEFAULT '[]',
        matter_phase TEXT, progress_done INTEGER NOT NULL DEFAULT 0, progress_total INTEGER NOT NULL DEFAULT 0,
        recovery_attempts INTEGER NOT NULL DEFAULT 0, max_recovery_attempts INTEGER NOT NULL DEFAULT 3,
        boss_summary TEXT, org_id TEXT, project_id TEXT, execution_safety_mode TEXT, reasoning_effort TEXT,
        disposition TEXT, last_delivered_at INTEGER, last_viewed_at INTEGER, closed_at INTEGER,
        waiting_meta_json TEXT, handoff_brief_json TEXT, working_ledger_json TEXT,
        partner_creation_json TEXT, runtime_provider_id TEXT, title_source TEXT
      ) STRICT;
      CREATE TABLE task_reviews (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES background_tasks(id) ON DELETE CASCADE,
        round INTEGER NOT NULL, reviewer_agent_id TEXT NOT NULL REFERENCES agents(id),
        review_run_id TEXT REFERENCES runs(id), verdict TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
        issues_json TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, decided_at INTEGER,
        acknowledged_action TEXT
      ) STRICT;
      CREATE TABLE task_schedules (
        id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, title TEXT NOT NULL, text TEXT NOT NULL,
        target_agent_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE quick_actions (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, agent_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE platform_endpoints (
        id TEXT PRIMARY KEY, platform TEXT NOT NULL, label TEXT NOT NULL, credential_key TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE partner_bindings (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        endpoint_id TEXT NOT NULL REFERENCES platform_endpoints(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL DEFAULT 1, modes_json TEXT NOT NULL DEFAULT '["interactive"]',
        scope_json TEXT NOT NULL DEFAULT '{}', outbound_policy TEXT NOT NULL DEFAULT 'require_approval',
        relay_policy_json TEXT NOT NULL DEFAULT '{}', triage_policy_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(agent_id, endpoint_id)
      ) STRICT;
      CREATE TABLE external_channel_links (
        id TEXT PRIMARY KEY, channel_id TEXT NOT NULL UNIQUE REFERENCES channels(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        endpoint_id TEXT NOT NULL REFERENCES platform_endpoints(id) ON DELETE CASCADE,
        platform TEXT NOT NULL, external_chat_id TEXT NOT NULL, external_thread_id TEXT NOT NULL DEFAULT '',
        source_kind TEXT NOT NULL, trust_scope TEXT NOT NULL, external_title TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}', last_message_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE memory_items (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, scope_id TEXT NOT NULL, key TEXT NOT NULL,
        key_id TEXT NOT NULL, kind TEXT NOT NULL, forgotten INTEGER NOT NULL DEFAULT 0, UNIQUE(scope_id, key_id)
      ) STRICT;
      CREATE TABLE memory_versions (
        id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
        version INTEGER NOT NULL, value TEXT NOT NULL, source TEXT NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
    `);

    // Seed org, providers, chief + 2 specialists
    db.prepare("INSERT INTO organizations VALUES ('org:1', 'personal', '工作区', '', 'sparkles', '#18181b', 0, ?, ?)").run(now, now);
    db.prepare("INSERT INTO runtime_providers VALUES ('rt:codex', 'Codex', 'cli_process', 'codex', 'codex', '{}', 1, NULL, NULL, ?, ?)").run(now, now);
    db.prepare("INSERT INTO runtime_providers VALUES ('rt:claude', 'Claude Code', 'cli_process', 'claude', 'claude', '{}', 1, NULL, NULL, ?, ?)").run(now, now);

    db.prepare(`INSERT INTO agents VALUES
      ('agent:chief', 'chief', '总管', '', '{}', 'rt:codex', NULL, '[]', '', NULL, 'isolated_dir', '["skill-a"]', '["ext-a"]', '{}', 'shared_global', 'auto_approve', 2, 0, 1, 0, '总管', NULL, '{}', 1, NULL, 'org:1', ?, ?),
      ('agent:writer', 'writer', '写作助手', '', '{}', 'rt:claude', '{"model":"sonnet-4"}', '[]', '', NULL, 'isolated_dir', '["skill-b"]', '["ext-b"]', '{}', 'shared_global', 'auto_approve', 2, 1, 0, 0, '写作', 'agent:chief', '{}', 0, NULL, 'org:1', ?, ?),
      ('agent:coder', 'coder', '研发助手', '', '{}', 'rt:codex', NULL, '[]', '', NULL, 'isolated_dir', '["skill-a","skill-c"]', '[]', '{}', 'shared_global', 'auto_approve', 2, 2, 0, 0, '研发', 'agent:chief', '{}', 0, NULL, 'org:1', ?, ?)
    `).run(now, now, now, now, now, now);

    // Space bound explicitly to writer specialist -> should inherit writer's rt:claude + model
    db.prepare("INSERT INTO task_projects VALUES ('proj:content', 'org:1', 'content', '内容创作', '', '', '#2563eb', NULL, NULL, '[]', '[]', '[]', 'agent:writer', 0, 0, ?, ?)").run(now, now);

    // Channels: general + writer direct (should archive) + external feishu group on writer (should stay active & repoint)
    db.prepare("INSERT INTO channels VALUES ('channel:general', 'direct', '默认', '', 'agent:chief', NULL, '{}', 1, 0, 'org:1', NULL, ?, NULL, NULL, ?, ?)").run(now, now, now);
    db.prepare("INSERT INTO channels VALUES ('channel:writer-dm', 'direct', '写作助手', '', 'agent:writer', NULL, '{}', 0, 0, 'org:1', NULL, ?, NULL, NULL, ?, ?)").run(now, now, now);
    db.prepare("INSERT INTO channels VALUES ('channel:ext-1', 'direct', '飞书群', '', 'agent:writer', NULL, '{}', 0, 0, 'org:1', NULL, ?, NULL, NULL, ?, ?)").run(now, now, now);
    db.prepare("INSERT INTO channel_members VALUES ('channel:general', 'agent:chief', 'leader', 1, ?)").run(now);
    db.prepare("INSERT INTO platform_endpoints VALUES ('ep:1', 'feishu', 'Feishu', 'cred:1', ?, ?)").run(now, now);
    db.prepare("INSERT INTO partner_bindings VALUES ('bind:1', 'agent:chief', 'ep:1', 1, '[\"interactive\"]', '{\"allowChatIds\":[\"c1\"]}', 'require_approval', '{}', '{}', ?, ?)").run(now, now);
    db.prepare("INSERT INTO partner_bindings VALUES ('bind:2', 'agent:writer', 'ep:1', 1, '[\"digest\"]', '{\"allowChatIds\":[\"c2\"]}', 'require_approval', '{}', '{}', ?, ?)").run(now, now);
    db.prepare("INSERT INTO external_channel_links VALUES ('link:1', 'channel:ext-1', 'agent:writer', 'ep:1', 'feishu', 'chat-1', '', 'group', 'group', '产研群', '{}', ?, ?, ?)").run(now, now, now);

    // Task + Review by writer specialist
    db.prepare(`INSERT INTO background_tasks (id, request_id, title, text, attachments, status, created_at, updated_at, channel_id, assignee_agent_id, creator_agent_id, reviewer_agent_id, owner_agent_id, collaborator_ids_json, org_id, project_id)
      VALUES ('t:1', 'req:1', '发版文案', '写公告', '[]', 'completed', ?, ?, 'channel:general', 'agent:coder', 'agent:chief', 'agent:writer', 'agent:chief', '["agent:writer"]', 'org:1', 'proj:content')`).run(now, now);
    db.prepare("INSERT INTO task_reviews VALUES ('rev:1', 't:1', 1, 'agent:writer', NULL, 'approved', '不错', '[]', ?, ?, NULL)").run(now, now);

    // Memories:
    // 1) global tone = "简洁"
    // 2) writer tone = "不用感叹号" (key collision with different value -> disambiguated in global!)
    // 3) writer format = "三段式" (unique key -> moved cleanly into global!)
    // 4) coder tone = "简洁" (exact duplicate of global -> deduplicated!)
    db.prepare("INSERT INTO memory_items VALUES ('m1', 'global', 'global', '写作风格', '写作风格', 'preference', 0)").run();
    db.prepare("INSERT INTO memory_versions VALUES ('mv1', 'm1', 1, '简洁', 'user', ?)").run(now);
    db.prepare("INSERT INTO memory_items VALUES ('m2', 'agent:agent:writer', 'agent:agent:writer', '写作风格', '写作风格', 'preference', 0)").run();
    db.prepare("INSERT INTO memory_versions VALUES ('mv2', 'm2', 1, '不用感叹号', 'auto', ?)").run(now);
    db.prepare("INSERT INTO memory_items VALUES ('m3', 'agent:agent:writer', 'agent:agent:writer', '输出结构', '输出结构', 'preference', 0)").run();
    db.prepare("INSERT INTO memory_versions VALUES ('mv3', 'm3', 1, '三段式', 'auto', ?)").run(now);
    db.prepare("INSERT INTO memory_items VALUES ('m4', 'agent:agent:coder', 'agent:agent:coder', '写作风格', '写作风格', 'preference', 0)").run();
    db.prepare("INSERT INTO memory_versions VALUES ('mv4', 'm4', 1, '简洁', 'auto', ?)").run(now);

    // Run v32 migration
    migrateToSinglePartnerAndSpaces(db, now + 1000);

    // Verify FK integrity!
    db.exec("PRAGMA foreign_keys = ON;");
    const fkViolations = db.prepare("PRAGMA foreign_key_check").all();
    assert.deepEqual(fkViolations, []);

    // Verify single partner remained with merged skills & extensions
    const agents = db.prepare("SELECT * FROM agents").all();
    assert.equal(agents.length, 1);
    assert.equal(agents[0].id, "agent:chief");
    assert.deepEqual(JSON.parse(agents[0].skill_ids_json).sort(), ["skill-a", "skill-b", "skill-c"]);
    assert.deepEqual(JSON.parse(agents[0].extension_ids_json).sort(), ["ext-a", "ext-b"]);

    // Verify channel_members dropped
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'channel_members'").get(), undefined);

    // Verify Space inherited writer's runtime & default_agent_id column removed
    const proj = db.prepare("SELECT * FROM task_projects WHERE id = 'proj:content'").get();
    assert.equal(proj.runtime_provider_id, "rt:claude");
    assert.equal(proj.runtime_override_json, '{"model":"sonnet-4"}');
    assert.equal(proj.context_scope_mode, "self");
    assert.equal("default_agent_id" in proj, false);

    // Verify memories: 0 agent:* left; exact dup removed; colliding key preserved with origin tag; unique key moved to global
    const remainingAgentMem = db.prepare("SELECT COUNT(*) AS n FROM memory_items WHERE scope_id LIKE 'agent:%'").get();
    assert.equal(remainingAgentMem.n, 0);
    const globalMems = db.prepare(`
      SELECT i.key, v.value, v.source
      FROM memory_items i JOIN memory_versions v ON v.item_id = i.id
      WHERE i.scope_id = 'global'
      ORDER BY i.id
    `).all();
    assert.equal(globalMems.length, 3);
    assert.ok(globalMems.some((m) => m.value === "简洁" && m.key === "写作风格"));
    assert.ok(globalMems.some((m) => m.value === "不用感叹号" && m.key.includes("写作助手") && m.source.includes("legacy_partner:写作助手")));
    assert.ok(globalMems.some((m) => m.value === "三段式" && m.key === "输出结构" && m.source.includes("legacy_partner:写作助手")));

    // Verify external bindings merged & external channel kept active while specialist DM archived
    const bindings = db.prepare("SELECT * FROM partner_bindings").all();
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0].agent_id, "agent:chief");
    assert.deepEqual(JSON.parse(bindings[0].scope_json).allowChatIds.sort(), ["c1", "c2"]);
    assert.equal(db.prepare("SELECT archived FROM channels WHERE id = 'channel:writer-dm'").get().archived, 1);
    assert.equal(db.prepare("SELECT archived, primary_agent_id FROM channels WHERE id = 'channel:ext-1'").get().archived, 0);
    assert.equal(db.prepare("SELECT primary_agent_id FROM channels WHERE id = 'channel:ext-1'").get().primary_agent_id, "agent:chief");
    assert.equal(db.prepare("SELECT linked_project_ids_json FROM external_channel_links WHERE id = 'link:1'").get().linked_project_ids_json, "[]");

    // Verify task_reviews migrated to cross-engine metadata
    const rev = db.prepare("SELECT * FROM task_reviews WHERE id = 'rev:1'").get();
    assert.equal(rev.reviewer_runtime_provider_id, "rt:claude");
    assert.equal(rev.reviewer_model, "sonnet-4");
    assert.match(rev.reviewer_label, /Claude Code/);
    assert.equal("reviewer_agent_id" in rev, false);

    // Verify background_tasks dropped multi-partner columns and migrated reviewer engine
    const task = db.prepare("SELECT * FROM background_tasks WHERE id = 't:1'").get();
    assert.equal(task.assignee_agent_id, "agent:chief");
    assert.equal(task.reviewer_runtime_provider_id, "rt:claude");
    assert.equal(task.reviewer_model, "sonnet-4");
    assert.equal("owner_agent_id" in task, false);
    assert.equal("collaborator_ids_json" in task, false);
    assert.equal("partner_creation_json" in task, false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("peer Space <-> External Channel linking, @mentions, trustScope boundaries, and cross-space write guard", () => {
  const devSpace = {
    id: "proj:dev",
    orgId: "org:1",
    slug: "keyline-dev",
    name: "Keyline 研发",
    description: "",
    icon: "code",
    color: "#2563eb",
    defaultCwd: "/tmp/keyline-repo",
    wikiDir: "/tmp/keyline-wiki/dev",
    contextScopeMode: "self",
    archived: false,
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
  };
  const weeklySpace = {
    id: "proj:weekly",
    orgId: "org:1",
    slug: "weekly",
    name: "我的周报",
    description: "",
    icon: "file-text",
    color: "#16a34a",
    contextScopeMode: "linked",
    linkedProjectIds: ["proj:dev"],
    linkedChannelIds: ["channel:ext:feishu-dev"],
    archived: false,
    sortOrder: 1,
    createdAt: 1,
    updatedAt: 1,
  };
  const financeSpace = {
    id: "proj:finance",
    orgId: "org:1",
    slug: "finance",
    name: "家庭账本",
    description: "",
    icon: "wallet",
    color: "#ea580c",
    contextScopeMode: "self",
    archived: false,
    sortOrder: 2,
    createdAt: 1,
    updatedAt: 1,
  };
  const feishuGroup = {
    id: "link:group",
    channelId: "channel:ext:feishu-dev",
    agentId: "agent:chief",
    endpointId: "ep:1",
    platform: "feishu",
    externalChatId: "oc_123",
    sourceKind: "group",
    trustScope: "group",
    externalTitle: "飞书产研群",
    linkedProjectIds: ["proj:dev"],
    lastMessageAt: 1,
    createdAt: 1,
    updatedAt: 1,
  };
  const ownerDm = {
    ...feishuGroup,
    id: "link:owner",
    channelId: "channel:ext:owner-dm",
    sourceKind: "dm",
    trustScope: "owner",
    externalTitle: "我的飞书私聊",
    linkedProjectIds: [],
  };

  const allSpaces = [devSpace, weeklySpace, financeSpace];
  const allExternalLinks = [feishuGroup, ownerDm];

  // 1. Weekly Report Space gets linked Dev Space + linked Feishu Group (and NOT Finance Space)
  const weeklyScope = resolvePeerContextScope({
    currentProject: weeklySpace,
    allSpaces,
    allExternalLinks,
    promptText: "帮我生成本周周报",
  });
  assert.deepEqual(weeklyScope.readableSpaceIds, ["proj:dev"]);
  assert.deepEqual(weeklyScope.readableChannelIds, ["channel:ext:feishu-dev"]);

  // 2. Temporary @mention in local Space pulls in mentioned Space on demand
  const mentions = extractSpaceAndChannelMentions("顺便把 @家庭账本 和 @飞书产研群 的要点也看一下", allSpaces, allExternalLinks);
  assert.equal(mentions.length, 2);
  const devWithMention = resolvePeerContextScope({
    currentProject: devSpace,
    allSpaces,
    allExternalLinks,
    promptText: "参考 @我的周报 里的上周结论",
  });
  assert.deepEqual(devWithMention.readableSpaceIds, ["proj:weekly"]);

  // 3. External Group Channel is strictly limited to its linkedProjectIds (even if someone @mentions 家庭账本!)
  const groupScope = resolvePeerContextScope({
    currentExternalLink: feishuGroup,
    allSpaces,
    allExternalLinks,
    promptText: "查一下 @家庭账本 和 @Keyline 研发 的情况",
  });
  assert.equal(groupScope.unrestricted, false);
  assert.deepEqual(groupScope.readableSpaceIds, ["proj:dev"]);
  assert.deepEqual(groupScope.readableChannelIds, []);

  // 4. External Owner DM is unrestricted across all spaces and external channels
  const ownerScope = resolvePeerContextScope({
    currentExternalLink: ownerDm,
    allSpaces,
    allExternalLinks,
    promptText: "看下所有项目进展",
  });
  assert.equal(ownerScope.unrestricted, true);
  assert.deepEqual(ownerScope.readableSpaceIds.sort(), ["proj:dev", "proj:finance", "proj:weekly"]);
  assert.deepEqual(ownerScope.readableChannelIds, ["channel:ext:feishu-dev"]);

  // 5. Cross-space write guard blocks writes from Weekly Report into Dev Space cwd or wikiDir
  const blockedCwd = checkCrossSpaceWriteGuard({
    currentProjectId: "proj:weekly",
    targetPath: "/tmp/keyline-repo/src/index.ts",
    allSpaces,
  });
  assert.equal(blockedCwd.allowed, false);
  assert.equal(blockedCwd.targetSpace?.id, "proj:dev");

  const blockedWiki = checkCrossSpaceWriteGuard({
    currentProjectId: "proj:weekly",
    targetPath: "/tmp/keyline-wiki/dev/AGENTS.md",
    allSpaces,
  });
  assert.equal(blockedWiki.allowed, false);

  const allowedOwn = checkCrossSpaceWriteGuard({
    currentProjectId: "proj:dev",
    targetPath: "/tmp/keyline-repo/src/index.ts",
    allSpaces,
  });
  assert.equal(allowedOwn.allowed, true);
});

test("v33 migration and runtime resolution heal dangling partner references on historical conversations", () => {
  const dir = makeTempDir();
  const dbPath = join(dir, "agent.sqlite");
  let store = new AgentStore(dir);
  try {
    const org = store.workspace.upsertOrganization({ name: "研发工作区", activate: true });
    const primary = store.workspace.upsertAgent({
      orgId: org.id,
      name: "唯一主伙伴",
      description: "当前工作区唯一伙伴",
    });
    const ch = store.workspace.createChannel({
      orgId: org.id,
      kind: "direct",
      title: "历史对话",
      primaryAgentId: primary.id,
    });
    const matter = store.createBackgroundTask({
      orgId: org.id,
      requestId: "legacy-matter:1",
      title: "历史任务对话",
      text: "帮我继续推进这个历史任务",
      channelId: ch.id,
      assigneeAgentId: primary.id,
    });
    store.close();

    // Simulate a v32 DB where historical conversations still reference a deleted/retired partner ID
    // (or removed agent:general / system:partner-creation) and rewind user_version to 32.
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb.exec("PRAGMA foreign_keys = OFF;");
      rawDb.prepare("DELETE FROM agents WHERE id = 'agent:general'").run();
      rawDb.prepare("UPDATE background_tasks SET assignee_agent_id = 'agent:deleted-specialist' WHERE id = ?").run(matter.id);
      rawDb.prepare("UPDATE channels SET primary_agent_id = 'agent:deleted-specialist' WHERE id = ?").run(ch.id);
      rawDb.prepare("DELETE FROM schema_migrations WHERE version = 33").run();
      rawDb.exec("PRAGMA user_version = 32;");
    } finally {
      rawDb.close();
    }

    // Reopening AgentStore runs v33 repair migration and passes FK checks
    store = new AgentStore(dir);
    assert.equal(store.workspace.getChannel(ch.id).primaryAgentId, primary.id);
    assert.equal(store.background.task(matter.id).assigneeAgentId, primary.id);

    // Even if a stale ID slips in at runtime (e.g. cloud sync/cached UI), runtime resolution heals gracefully
    // instead of throwing "找不到这个伙伴。"
    assert.equal(store.workspace.resolveAgent("agent:nonexistent-legacy", org.id).id, primary.id);
    assert.equal(store.workspace.resolveAgent("agent:general", org.id).id, primary.id);

    // Verify follow-up instruction & mail on historical matter with stale assignee works cleanly
    const rawDb2 = store.db;
    rawDb2.exec("PRAGMA foreign_keys = OFF;");
    rawDb2.prepare("UPDATE background_tasks SET assignee_agent_id = 'system:partner-creation' WHERE id = ?").run(matter.id);
    rawDb2.exec("PRAGMA foreign_keys = ON;");

    const summary = store.getMatterXray(matter.id).matter;
    assert.equal(summary.ownerAgentId, primary.id);

    const orch = new TeamOrchestrator(store, {
      onStateChange: () => {},
      scheduleTick: () => {},
    });
    const xray = orch.instructMatter(matter.id, "继续补充第二步", [], { deferTick: true });
    assert.equal(xray.matter.ownerAgentId, primary.id);

    // Creating a new channel / side chat with a stale primaryAgentId resolves to the org's active partner
    const sideChat = store.workspace.createChannel({
      orgId: org.id,
      parentTaskId: matter.id,
      kind: "direct",
      title: "历史任务侧栏对话",
      primaryAgentId: "agent:deleted-specialist",
    });
    assert.equal(sideChat.primaryAgentId, primary.id);

    // Direct repairDanglingPartnerRefs is idempotent
    repairDanglingPartnerRefs(store.db, Date.now());
    assert.equal(store.workspace.getChannel(ch.id).primaryAgentId, primary.id);
  } finally {
    try { store.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deleting a Space cleanly unlinks peer automations (schedules, watchers, signal flows) and external channels without removing rules", () => {
  const dir = makeTempDir();
  const store = new AgentStore(dir);
  try {
    const org = store.workspace.listOrganizations()[0] ?? store.workspace.upsertOrganization({ name: "本机工作区" });
    const partner = store.workspace.upsertAgent({
      orgId: org.id,
      name: "Mofli",
      description: "专属伙伴",
    });
    const space = store.workspace.upsertProject({
      orgId: org.id,
      name: "临时业务空间",
      color: "#2563eb",
    });

    const now = Date.now();
    const sched = store.background.createSchedule({
      orgId: org.id,
      projectId: space.id,
      requestId: "req-peer-sched",
      title: "每日简报",
      text: "汇总昨日重点",
      startsAt: now + 60_000,
      timeZone: "Asia/Shanghai",
      cadence: "daily",
    }, now);
    const watcher = store.background.createWatcher({
      orgId: org.id,
      projectId: space.id,
      title: "监听收件目录",
      folderPath: join(dir, "inbox"),
      promptTemplate: "整理新增文件",
    }, now);
    const flow = store.signalFlows.upsertFlow({
      orgId: org.id,
      projectId: space.id,
      title: "网页变化提醒",
      source: { kind: "web_url", url: "https://example.com/status" },
      target: {
        kind: "wake_or_create_matter",
        projectId: space.id,
        promptTemplate: "分析状态变更",
      },
    });
    const ep = store.connectors.upsertEndpoint({
      platform: "feishu",
      label: "飞书测试",
      config: { appId: "cli_test" },
    });
    const extChannel = store.workspace.createChannel({
      orgId: org.id,
      kind: "direct",
      title: "研发群",
      primaryAgentId: partner.id,
    });
    store.connectors.upsertChannelLink({
      endpointId: ep.id,
      platform: "feishu",
      externalChatId: "oc_test_group",
      externalTitle: "研发群",
      channelId: extChannel.id,
      agentId: partner.id,
      sourceKind: "group",
      trustScope: "external_group",
      linkedProjectIds: [space.id],
    });

    const del = store.workspace.deleteProject(space.id);
    assert.equal(del.deleted, true);
    assert.equal(del.unlinkedSchedules, 1);
    assert.equal(del.unlinkedWatchers, 1);
    assert.equal(del.unlinkedSignalFlows, 1);

    // All peer automations survive with projectId cleared
    assert.equal(store.background.schedule(sched.id).projectId, undefined);
    assert.equal(store.background.watcher(watcher.id).projectId, undefined);
    const refreshedFlow = store.signalFlows.getFlow(flow.id);
    assert.ok(refreshedFlow);
    assert.equal(refreshedFlow.projectId, undefined);
    assert.equal("projectId" in refreshedFlow.target ? refreshedFlow.target.projectId : undefined, undefined);

    // External channel linkedProjectIds is also scrubbed
    const refreshedLink = store.connectors.findChannelLinkByChannelId(extChannel.id);
    assert.ok(refreshedLink);
    assert.deepEqual(refreshedLink.linkedProjectIds ?? [], []);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
