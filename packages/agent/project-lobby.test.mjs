import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { evaluateSessionRotation, formatSessionSegmentLabel } from "./session-rotation.ts";
import { LATEST_LOCAL_SCHEMA_VERSION } from "./migrations/types.ts";
import { LOCAL_MIGRATIONS } from "./migrations/registry.ts";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";
import { classifyMatterTimelineItem } from "../../src/shared/matter-thread-presentation.ts";
import { compactMobileBundle } from "../../src/shared/mobile-workspace-bundle.ts";

test("evaluateSessionRotation applies idle, day-boundary, and token thresholds only for global_lobby", () => {
  const base = new Date(2026, 5, 10, 10, 0, 0).getTime();

  // Standard matters never auto-rotate via lobby policy
  assert.deepEqual(
    evaluateSessionRotation({
      matterRole: "standard",
      lastActivityAt: base,
      now: base + 10 * 3600 * 1000,
      turnCount: 10,
      inputTokens: 100_000,
      windowTokens: 128_000,
    }),
    { shouldRotate: false },
  );

  // Within idle threshold & below token pressure -> keep active session
  assert.deepEqual(
    evaluateSessionRotation({
      matterRole: "global_lobby",
      lastActivityAt: base,
      now: base + 30 * 60 * 1000,
      turnCount: 5,
      inputTokens: 20_000,
      windowTokens: 200_000,
    }),
    { shouldRotate: false },
  );

  // Idle >= 4h -> idle_timeout
  assert.deepEqual(
    evaluateSessionRotation({
      matterRole: "global_lobby",
      lastActivityAt: base,
      now: base + 4 * 3600 * 1000,
      turnCount: 1,
    }),
    { shouldRotate: true, reason: "idle_timeout" },
  );

  // Cross local day with >= 1h idle -> day_boundary
  const lateNight = new Date(2026, 5, 10, 23, 30, 0).getTime();
  const nextMorning = new Date(2026, 5, 11, 1, 0, 0).getTime();
  assert.deepEqual(
    evaluateSessionRotation({
      matterRole: "global_lobby",
      lastActivityAt: lateNight,
      now: nextMorning,
      turnCount: 1,
    }),
    { shouldRotate: true, reason: "day_boundary" },
  );

  // Token pressure >= 60% window with >= 3 turns -> context_window
  assert.deepEqual(
    evaluateSessionRotation({
      matterRole: "global_lobby",
      lastActivityAt: base,
      now: base + 5 * 60 * 1000,
      turnCount: 3,
      inputTokens: 60_000,
      windowTokens: 100_000,
    }),
    { shouldRotate: true, reason: "context_window" },
  );

  // Token pressure >= 64k without windowTokens -> context_input
  assert.deepEqual(
    evaluateSessionRotation({
      matterRole: "global_lobby",
      lastActivityAt: base,
      now: base + 5 * 60 * 1000,
      turnCount: 3,
      inputTokens: 64_000,
    }),
    { shouldRotate: true, reason: "context_input" },
  );

  assert.match(formatSessionSegmentLabel("manual", base), /新话题/);
});

test("global_lobby lifecycle, guards, new-topic segmentation, sync shard, and presentation", () => {
  assert.ok(LATEST_LOCAL_SCHEMA_VERSION >= 46);

  const dir = mkdtempSync(join(tmpdir(), "keyline-global-lobby-test-"));
  try {
    const store = new AgentStore(dir);
    const engine = new AgentEngine(store, async () => ({}), () => {});

    const org = store.workspace.listOrganizations(true)[0] ?? store.workspace.upsertOrganization({ name: "Test Org" });
    const orgId = org.id;
    const project = store.workspace.upsertProject({
      orgId,
      name: "Unrelated Project",
    });

    // 1. global_lobby_ensure is idempotent and returns a single global_lobby with projectId = undefined
    const xray1 = engine.handle("global_lobby_ensure", { orgId });
    const xray2 = engine.handle("global_lobby_ensure", { orgId });
    assert.equal(xray1.matter.task.id, xray2.matter.task.id);
    assert.equal(xray1.matter.task.matterRole, "global_lobby");
    assert.equal(xray1.matter.matterRole, "global_lobby");
    assert.equal(xray1.matter.task.projectId, undefined);
    assert.equal(xray1.matter.task.orgId, orgId);

    const lobbyId = xray1.matter.task.id;

    // 2. Closing, deleting, or assigning global_lobby to a project is rejected; stopping never closes it
    assert.throws(
      () => engine.handle("matter_set_disposition", { taskId: lobbyId, disposition: "closed" }),
      /不支持关闭/,
    );
    assert.throws(
      () => engine.handle("matter_delete", { taskId: lobbyId }),
      /不可手动删除/,
    );
    assert.throws(
      () => engine.handle("matter_set_project", { taskId: lobbyId, projectId: project.id }),
      /不可归入或移动到具体项目/,
    );
    engine.handle("background_stop", { taskId: lobbyId });
    const afterStop = store.background.findTask(lobbyId);
    assert.notEqual(afterStop?.disposition, "closed");
    assert.notEqual(afterStop?.matterPhase, "cancelled");

    // 3. matter_start_new_topic resets active sessions and appends a session_segment status mail
    const xrayAfterTopic = engine.handle("matter_start_new_topic", { taskId: lobbyId });
    const segmentEvent = xrayAfterTopic.timeline.find(
      (ev) => ev.kind === "mail" && ev.subKind === "status" && ev.metadata?.noticeKind === "session_segment",
    );
    assert.ok(segmentEvent, "expected a session_segment timeline event");

    const presentation = classifyMatterTimelineItem(segmentEvent, {
      timeline: xrayAfterTopic.timeline,
      decisions: [],
    });
    assert.equal(presentation.kind, "system_notice");
    assert.equal(presentation.tone, "muted");

    // 4. Sync V3 shard preserves matter_role = global_lobby
    const shards = store.exportSyncThreadShards();
    const lobbyShard = shards.find((s) => s.tasks.some((t) => t.id === lobbyId));
    assert.ok(lobbyShard, "expected lobby shard in exportSyncThreadShards");
    const exportedTask = lobbyShard.tasks.find((t) => t.id === lobbyId);
    assert.equal(exportedTask?.matter_role, "global_lobby");

    // 5. Mobile workspace bundle preserves matterRole & sourceMatterId
    const compacted = compactMobileBundle({
      activeOrgId: orgId,
      organizations: [],
      projects: [{ id: project.id, name: project.name, archived: false }],
      agents: [],
      channels: [],
      matters: [
        {
          ...xray1.matter,
          sourceMatterId: "src-1",
          task: { ...xray1.matter.task, sourceMatterId: "src-1" },
        },
      ],
      approvals: [],
      liveRuns: [],
      activeAsyncCommands: [],
    });
    const compactedMatter = compacted.matters[0];
    assert.equal(compactedMatter.matterRole, "global_lobby");
    assert.equal(compactedMatter.sourceMatterId, "src-1");
    assert.equal(compactedMatter.task.matterRole, "global_lobby");
    assert.equal(compactedMatter.task.sourceMatterId, "src-1");

    engine.close();
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migration v46 drops project_lobby index, deletes empty legacy shells, and preserves non-empty legacy lobbies as standard", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE background_tasks (
        id TEXT PRIMARY KEY,
        org_id TEXT,
        project_id TEXT,
        parent_task_id TEXT,
        root_task_id TEXT,
        matter_role TEXT NOT NULL DEFAULT 'standard'
      );
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        background_task_id TEXT,
        foreground_task_id TEXT,
        topic_id TEXT REFERENCES background_tasks(id)
      );
      CREATE TABLE agent_mailbox (id TEXT PRIMARY KEY, task_id TEXT, root_task_id TEXT);
      CREATE TABLE channel_sessions (id TEXT PRIMARY KEY, task_id TEXT REFERENCES background_tasks(id));
      CREATE UNIQUE INDEX idx_background_tasks_project_lobby
        ON background_tasks(project_id)
        WHERE matter_role = 'project_lobby' AND project_id IS NOT NULL;
      INSERT INTO background_tasks (id, org_id, project_id, root_task_id, matter_role) VALUES
        ('empty-lobby', 'org-1', 'proj-1', 'empty-lobby', 'project_lobby'),
        ('mail-lobby', 'org-1', 'proj-2', 'mail-lobby', 'project_lobby'),
        ('run-lobby', 'org-1', 'proj-3', 'run-lobby', 'project_lobby');
      INSERT INTO channel_sessions (id, task_id) VALUES ('sess-empty', 'empty-lobby');
      INSERT INTO agent_mailbox (id, task_id, root_task_id) VALUES
        ('mail-1', 'mail-lobby', 'mail-lobby');
      INSERT INTO runs (id, background_task_id, topic_id) VALUES
        ('run-1', 'run-lobby', 'run-lobby');
    `);

    const m46 = LOCAL_MIGRATIONS.find((m) => m.version === 46);
    assert.ok(m46, "expected migration v46");
    m46.up({ db });

    const remaining = db.prepare("SELECT id, matter_role FROM background_tasks ORDER BY id").all().map((r) => ({ ...r }));
    assert.deepEqual(remaining, [
      { id: "mail-lobby", matter_role: "standard" },
      { id: "run-lobby", matter_role: "standard" },
    ]);

    // Verify old index dropped and new global unique index enforces 1 global_lobby per org
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name);
    assert.ok(!indexes.includes("idx_background_tasks_project_lobby"));
    assert.ok(indexes.includes("idx_background_tasks_global_lobby"));

    db.exec("INSERT INTO background_tasks (id, org_id, project_id, matter_role) VALUES ('g1', 'org-1', NULL, 'global_lobby');");
    assert.throws(() => {
      db.exec("INSERT INTO background_tasks (id, org_id, project_id, matter_role) VALUES ('g2', 'org-1', NULL, 'global_lobby');");
    }, /UNIQUE constraint failed/);
  } finally {
    db.close();
  }
});
