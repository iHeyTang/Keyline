import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { ensureProjectWikiScaffold, readProjectWikiFile, writeProjectWikiFile } from "./project-wiki.ts";
import {
  evaluateThreeWayMerge,
  mergeBrowserLibraryPayloads,
} from "./sync-conflicts.ts";
import {
  listLocalSnapshots,
  listWorkspaceSyncConflicts,
  runWorkspaceByoSync,
  updateBackupSyncConfig,
} from "./workspace-sync.ts";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createTestEngine(label) {
  const dir = makeTempDir(`keyline-3way-${label}-`);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(
    store,
    async (method) => {
      if (method === "connector.secret_get") return { value: null };
      if (method === "connector.secret_set" || method === "connector.secret_delete") return { ok: true };
      return null;
    },
    () => {},
  );
  return { dir, store, engine };
}

test("evaluateThreeWayMerge and mergeBrowserLibraryPayloads enforce causal safety and lossless union", () => {
  // Identical
  assert.equal(evaluateThreeWayMerge({ localHash: "h1", remoteHash: "h1" }), "identical");
  // Single-side remote edit -> fast-forward
  assert.equal(evaluateThreeWayMerge({ localHash: "h1", remoteHash: "h2", baseHash: "h1" }), "fast_forward_remote");
  // Single-side local edit -> keep local
  assert.equal(evaluateThreeWayMerge({ localHash: "h2", remoteHash: "h1", baseHash: "h1" }), "keep_local");
  // Remote echoes our own previously pushed revision -> keep local (no false conflict)
  assert.equal(
    evaluateThreeWayMerge({ localHash: "h2", remoteHash: "h1", selfPushedHashes: ["h1"] }),
    "keep_local",
  );
  // True concurrent edit -> conflict
  assert.equal(evaluateThreeWayMerge({ localHash: "h2", remoteHash: "h3", baseHash: "h1" }), "conflict");
  // Independent first-time join with divergent content -> conflict
  assert.equal(evaluateThreeWayMerge({ localHash: "hA", remoteHash: "hB" }), "conflict");
  // Causal resolution: remote explicitly superseded our current localHash -> fast-forward
  assert.equal(
    evaluateThreeWayMerge({
      localHash: "hA",
      remoteHash: "hB",
      resolution: {
        logicalKey: "agent::name:test",
        entityType: "agent",
        winningHash: "hB",
        supersededHashes: ["hA"],
        resolvedAt: Date.now(),
        resolvedByDeviceId: "dev-b",
      },
    }),
    "fast_forward_remote",
  );
  // Causal resolution does NOT clobber a brand-new local edit hC that was NOT superseded!
  assert.equal(
    evaluateThreeWayMerge({
      localHash: "hC",
      remoteHash: "hB",
      resolution: {
        logicalKey: "agent::name:test",
        entityType: "agent",
        winningHash: "hB",
        supersededHashes: ["hA"],
        resolvedAt: Date.now(),
        resolvedByDeviceId: "dev-b",
      },
    }),
    "conflict",
  );

  // Lossless BrowserLibrary union merge
  const merged = mergeBrowserLibraryPayloads(
    {
      bookmarks: [
        { id: "b1", title: "Local Docs", url: "https://a.example.com/", bucket: "bookmark_bar", folderPath: [], addedAt: 100, source: "manual" },
      ],
      quickSites: [{ id: "q1", label: "GitHub", url: "https://github.com" }],
      quickSitesCustomized: true,
      history: [{ url: "https://a.example.com", title: "A", visitCount: 2, lastVisitAt: 100, source: "keyline" }],
      prefs: { showBookmarksBar: true, searchEngine: "bing" },
    },
    {
      bookmarks: [
        { id: "b2", title: "Remote Docs", url: "https://b.example.com", bucket: "bookmark_bar", folderPath: ["Work"], addedAt: 200, source: "manual" },
        { id: "b1-dup", title: "Local Docs Updated", url: "https://a.example.com", bucket: "bookmark_bar", folderPath: ["Dev"], addedAt: 300, source: "manual" },
      ],
      quickSites: [{ id: "q2", label: "Notion", url: "https://notion.so" }],
      quickSitesCustomized: false,
      history: [{ url: "https://b.example.com", title: "B", visitCount: 5, lastVisitAt: 500, source: "keyline" }],
      prefs: { showBookmarksBar: false, isolateTabsByConversation: true },
    },
  );
  assert.equal(merged.bookmarks.length, 2, "must preserve bookmarks from both devices without overwriting");
  assert.equal(merged.quickSites.length, 2, "must union quickSites from both devices");
  assert.equal(merged.quickSitesCustomized, true);
  assert.equal(merged.history.length, 2);
  assert.equal(merged.prefs.showBookmarksBar, true, "must preserve local pref when set");
  assert.equal(merged.prefs.isolateTabsByConversation, true, "must fill missing local pref from remote");
});

test("Daily single-side edits fast-forward cleanly across devices while preserving local paths and ignoring own echoes", async () => {
  const prevDisable = process.env.KEYLINE_DISABLE_AUTO_SYNC;
  process.env.KEYLINE_DISABLE_AUTO_SYNC = "1";
  const syncDir = makeTempDir("keyline-3way-ff-cloud-");
  const localCwdB = makeTempDir("keyline-3way-cwd-b-");
  const devA = createTestEngine("ff-a");
  const devB = createTestEngine("ff-b");

  try {
    updateBackupSyncConfig(devA.store, { provider: "self_hosted", selfHostedTransport: "folder", syncFolderPath: syncDir, deviceName: "公司 Mac" });
    updateBackupSyncConfig(devB.store, { provider: "self_hosted", selfHostedTransport: "folder", syncFolderPath: syncDir, deviceName: "家里 Mac" });

    // 1. Device A creates Organization, Agent, Project, Memory, Playbook, MCP, and Bookmarks -> pushes
    const orgA = devA.store.workspace.upsertOrganization({ name: "默认组织" });
    const agentA = devA.store.workspace.upsertAgent({
      orgId: orgA.id,
      name: "架构师",
      systemPrompt: "提示词 v1",
      description: "v1 简介",
    });
    const projA = devA.store.workspace.upsertProject({
      orgId: orgA.id,
      name: "核心项目",
      description: "项目 v1",
      instructions: "遵守规范 v1",
      color: "#4A80F0",
    });
    devA.store.memoryUpdate("global", "代码风格", "优先 TypeScript 严格模式", "user");
    const pbA = devA.store.workspace.upsertQuickAction({
      title: "代码审查",
      description: "审查 v1",
      kind: "agent_prompt",
      slashSlug: "review",
      defaultMode: "chat",
      promptTemplate: "请按清单 v1 审查",
      autoSend: false,
      showInLauncher: true,
      showInContext: true,
      acceptsInput: "text",
      pinned: false,
    });
    const mcpA = devA.store.workspace.upsertMcpServer({
      name: "本地检索",
      transport: "stdio",
      command: "npx",
      args: ["-y", "mcp-v1"],
      requireApprovalOnWrite: true,
      enabled: true,
    });
    devA.store.workspace.setWorkspaceSettingJson("browser_library_backup", {
      bookmarks: [{ id: "bm-a", title: "A 书签", url: "https://a.dev", bucket: "bookmark_bar", folderPath: [], addedAt: 100, source: "manual" }],
      quickSites: [],
      quickSitesCustomized: false,
      history: [],
      prefs: { showBookmarksBar: true },
    });

    await runWorkspaceByoSync(devA.store, "push");

    // 2. Device B pulls & sets its own local project CWD and adds its own bookmark
    const syncB1 = await runWorkspaceByoSync(devB.store, "both");
    assert.equal(syncB1.ok, true);
    assert.equal(listWorkspaceSyncConflicts(devB.store).length, 0);

    const projB = devB.store.workspace.listProjects(true).find((p) => p.name === "核心项目");
    assert.ok(projB);
    devB.store.workspace.upsertProject({ ...projB, defaultCwd: localCwdB });
    const libB = devB.store.workspace.getWorkspaceSettingJson("browser_library_backup");
    devB.store.workspace.setWorkspaceSettingJson("browser_library_backup", {
      ...libB,
      bookmarks: [
        ...libB.bookmarks,
        { id: "bm-b", title: "B 书签", url: "https://b.dev", bucket: "bookmark_bar", folderPath: [], addedAt: 200, source: "manual" },
      ],
    });
    await runWorkspaceByoSync(devB.store, "push");

    // 3. BEFORE A pulls B's echoed v1, A edits Agent, Project, Memory, Playbook, MCP to v2!
    devA.store.workspace.upsertAgent({ ...agentA, systemPrompt: "提示词 v2（新增安全规范）" });
    devA.store.workspace.upsertProject({ ...projA, instructions: "遵守规范 v2（启用三方合并）" });
    devA.store.memoryUpdate("global", "代码风格", "优先 TypeScript 严格模式 + 零静默降级", "user");
    devA.store.workspace.upsertQuickAction({ ...pbA, promptTemplate: "请按清单 v2 审查" });
    devA.store.workspace.upsertMcpServer({ ...mcpA, args: ["-y", "mcp-v2"] });

    // A runs bidirectional sync: B's echoed v1 must NOT trigger false conflict on A!
    const syncA2 = await runWorkspaceByoSync(devA.store, "both");
    assert.equal(syncA2.ok, true);
    assert.equal(listWorkspaceSyncConflicts(devA.store).length, 0, "echoed v1 from B must never cause a false conflict on A");
    // A also received B's bookmark losslessly!
    const libAAfter = devA.store.workspace.getWorkspaceSettingJson("browser_library_backup");
    assert.equal(libAAfter.bookmarks.length, 2, "A must merge B's new bookmark losslessly");

    // 4. B pulls A's v2 -> ALL edited entities fast-forward cleanly AND B keeps its local defaultCwd!
    const syncB2 = await runWorkspaceByoSync(devB.store, "both");
    assert.equal(syncB2.ok, true);
    assert.equal(listWorkspaceSyncConflicts(devB.store).length, 0, "single-side edits from A must fast-forward on B with zero conflicts");

    const agentBAfter = devB.store.workspace.listAgents(true).find((a) => a.name === "架构师");
    assert.equal(agentBAfter?.systemPrompt, "提示词 v2（新增安全规范）");
    const projBAfter = devB.store.workspace.listProjects(true).find((p) => p.name === "核心项目");
    assert.equal(projBAfter?.instructions, "遵守规范 v2（启用三方合并）");
    assert.equal(projBAfter?.defaultCwd, localCwdB, "fast-forward must still preserve Device B's local defaultCwd");
    const memBAfter = devB.store.memory.list().find((m) => m.scope === "global" && m.key === "代码风格");
    assert.equal(memBAfter?.value, "优先 TypeScript 严格模式 + 零静默降级");
    const pbBAfter = devB.store.workspace.listQuickActions().find((q) => q.slashSlug === "review");
    assert.equal(pbBAfter?.promptTemplate, "请按清单 v2 审查");
    const mcpBAfter = devB.store.workspace.listMcpServers(false).find((m) => m.name === "本地检索");
    assert.deepEqual(mcpBAfter?.args, ["-y", "mcp-v2"]);
  } finally {
    devA.engine.close();
    devB.engine.close();
    devA.store.close();
    devB.store.close();
    rmSync(syncDir, { recursive: true, force: true });
    rmSync(localCwdB, { recursive: true, force: true });
    rmSync(devA.dir, { recursive: true, force: true });
    rmSync(devB.dir, { recursive: true, force: true });
    if (prevDisable === undefined) delete process.env.KEYLINE_DISABLE_AUTO_SYNC;
    else process.env.KEYLINE_DISABLE_AUTO_SYNC = prevDisable;
  }
});

test("Two diverged devices joining same cloud: takes pre-merge snapshot, preserves non-conflicting union, detects conflicts, and converges cleanly on keep_local / use_remote / keep_both", async () => {
  const prevDisable = process.env.KEYLINE_DISABLE_AUTO_SYNC;
  process.env.KEYLINE_DISABLE_AUTO_SYNC = "1";
  const syncDir = makeTempDir("keyline-3way-conflict-cloud-");
  const devA = createTestEngine("conf-a");
  const devB = createTestEngine("conf-b");

  try {
    updateBackupSyncConfig(devA.store, { provider: "self_hosted", selfHostedTransport: "folder", syncFolderPath: syncDir, deviceName: "公司 Mac" });
    updateBackupSyncConfig(devB.store, { provider: "self_hosted", selfHostedTransport: "folder", syncFolderPath: syncDir, deviceName: "家里电脑" });

    // Both devices independently created overlapping AND distinct assets before ever syncing!
    // Under v32 single-partner-per-org, each org holds 1 partner while spaces (projects), memories, and wiki files can diverge freely.
    const orgA = devA.store.workspace.upsertOrganization({ name: "默认组织" });
    devA.store.workspace.upsertAgent({ orgId: orgA.id, name: "架构师", systemPrompt: "公司版系统提示词" });
    devA.store.memoryUpdate("global", "汇报偏好", "周报放周五下午（公司版）", "user");
    const projA = devA.store.workspace.upsertProject({ orgId: orgA.id, name: "研发文档", description: "共有项目", color: "#4A80F0" });
    devA.store.workspace.upsertProject({ orgId: orgA.id, name: "审稿空间", description: "公司审稿规则", color: "#10B981" });
    devA.store.workspace.upsertProject({ orgId: orgA.id, name: "A专属空间", description: "仅 A 创建", color: "#6366F1" });
    ensureProjectWikiScaffold(orgA.workspaceDir, projA);
    writeProjectWikiFile(orgA.workspaceDir, projA, "runbook.md", "# 运维手册\n\n公司版步骤\n");

    const orgB = devB.store.workspace.upsertOrganization({ name: "默认组织" });
    devB.store.workspace.upsertAgent({ orgId: orgB.id, name: "架构师", systemPrompt: "家里版系统提示词" });
    devB.store.memoryUpdate("global", "汇报偏好", "周报放周一上午（家里版）", "user");
    const projB = devB.store.workspace.upsertProject({ orgId: orgB.id, name: "研发文档", description: "共有项目", color: "#4A80F0" });
    devB.store.workspace.upsertProject({ orgId: orgB.id, name: "审稿空间", description: "家里审稿规则", color: "#10B981" });
    devB.store.workspace.upsertProject({ orgId: orgB.id, name: "B专属空间", description: "仅 B 创建", color: "#EC4899" });
    ensureProjectWikiScaffold(orgB.workspaceDir, projB);
    writeProjectWikiFile(orgB.workspaceDir, projB, "runbook.md", "# 运维手册\n\n家里版步骤\n");

    // 1. Device A pushes first; Device B joins and syncs
    await runWorkspaceByoSync(devA.store, "push");
    const syncB = await runWorkspaceByoSync(devB.store, "both");
    assert.equal(syncB.ok, true);

    // Pre-merge safety snapshot was automatically taken on B!
    const snapsB = listLocalSnapshots(devB.store);
    assert.ok(snapsB.some((s) => s.id.includes("-presyncmerge")), "must take automatic pre-sync-merge safety snapshot");

    // Non-conflicting space from A synced cleanly without being blocked by conflicts!
    assert.ok(devB.store.workspace.listProjects(true).some((p) => p.name === "A专属空间"));

    // Diverged items were NOT overwritten on B and were surfaced in conflict queue!
    assert.equal(devB.store.workspace.listAgents(true).find((a) => a.name === "架构师")?.systemPrompt, "家里版系统提示词");
    const conflictsB = await devB.engine.handle("workspace_sync_conflicts_list", {});
    const archConflict = conflictsB.find((c) => c.entityType === "agent" && c.entityName === "架构师");
    const revConflict = conflictsB.find((c) => c.entityType === "project" && c.entityName === "审稿空间");
    const memConflict = conflictsB.find((c) => c.entityType === "memory" && c.entityName.startsWith("汇报偏好"));
    const wikiConflict = conflictsB.find((c) => c.entityType === "wiki_file" && c.entityId.endsWith("runbook.md"));
    assert.ok(archConflict, "diverged agent 架构师 must appear in conflicts list");
    assert.ok(archConflict.diffs.some((d) => d.field === "systemPrompt" && d.localPreview.includes("家里版") && d.remotePreview.includes("公司版")));
    assert.ok(revConflict, "diverged project 审稿空间 must appear in conflicts list");
    assert.ok(memConflict, "diverged memory 汇报偏好 must appear in conflicts list");
    assert.ok(wikiConflict, "diverged wiki runbook.md must appear in conflicts list");
    assert.ok(wikiConflict.wikiConflictPath && existsSync(wikiConflict.wikiConflictPath), "wiki conflict copy file must exist on disk");

    // 2. Device A also pulls B before resolution -> A also detects conflicts & receives B专属空间
    await runWorkspaceByoSync(devA.store, "both");
    assert.ok(devA.store.workspace.listProjects(true).some((p) => p.name === "B专属空间"));
    assert.ok(listWorkspaceSyncConflicts(devA.store).length >= 3);

    // 3. Resolve on B using ALL THREE strategies via real AgentEngine RPC:
    // (a) keep_local for 架构师 -> B keeps "家里版系统提示词" and publishes causal resolution
    const resKeepLocal = await devB.engine.handle("workspace_sync_conflict_resolve", {
      conflictId: archConflict.id,
      strategy: "keep_local",
      syncNow: false,
    });
    assert.equal(resKeepLocal.resolved, true);

    // (b) use_remote for 汇报偏好 -> B switches to A's "周报放周五下午（公司版）"
    const resUseRemote = await devB.engine.handle("workspace_sync_conflict_resolve", {
      conflictId: memConflict.id,
      strategy: "use_remote",
      syncNow: false,
    });
    assert.equal(resUseRemote.resolved, true);
    assert.equal(
      devB.store.memory.list().find((m) => m.scope === "global" && m.key === "汇报偏好")?.value,
      "周报放周五下午（公司版）",
    );

    // (c) keep_both for 审稿空间 -> B keeps original "审稿空间" AND creates "审稿空间（来自 公司 Mac）"
    const resKeepBoth = await devB.engine.handle("workspace_sync_conflict_resolve", {
      conflictId: revConflict.id,
      strategy: "keep_both",
      syncNow: false,
    });
    assert.equal(resKeepBoth.resolved, true);
    assert.equal(devB.store.workspace.listProjects(true).find((p) => p.name === "审稿空间")?.description, "家里审稿规则");
    assert.equal(devB.store.workspace.listProjects(true).find((p) => p.name === "审稿空间（来自 公司 Mac）")?.description, "公司审稿规则");

    // (d) use_remote for Wiki runbook.md -> B updates runbook.md to 公司版步骤 and cleans up .conflict-* file!
    const resWiki = await devB.engine.handle("workspace_sync_conflict_resolve", {
      conflictId: wikiConflict.id,
      strategy: "use_remote",
      syncNow: false,
    });
    assert.equal(resWiki.resolved, true);
    assert.equal(existsSync(wikiConflict.wikiConflictPath), false, ".conflict-* file must be cleaned up on use_remote");
    assert.match(readProjectWikiFile(orgB.workspaceDir, projB, "wiki", "runbook.md").content, /公司版步骤/);

    assert.equal(listWorkspaceSyncConflicts(devB.store).length, 0, "all conflicts resolved on B");

    // 4. B pushes resolutions; A pulls B -> A MUST auto-converge on ALL 4 items with ZERO conflicts & ZERO ping-pong!
    await runWorkspaceByoSync(devB.store, "push");
    const syncAFinal = await runWorkspaceByoSync(devA.store, "both");
    assert.equal(syncAFinal.ok, true);

    assert.equal(
      devA.store.workspace.listAgents(true).find((a) => a.name === "架构师")?.systemPrompt,
      "家里版系统提示词",
      "A must causally fast-forward to B's keep_local winner without ping-pong conflict",
    );
    assert.equal(
      devA.store.memory.list().find((m) => m.scope === "global" && m.key === "汇报偏好")?.value,
      "周报放周五下午（公司版）",
    );
    assert.equal(
      devA.store.workspace.listProjects(true).find((p) => p.name === "审稿空间")?.description,
      "家里审稿规则",
    );
    assert.equal(
      devA.store.workspace.listProjects(true).find((p) => p.name === "审稿空间（来自 公司 Mac）")?.description,
      "公司审稿规则",
      "A must receive the keep_both copy so both devices hold both versions",
    );
    assert.equal(listWorkspaceSyncConflicts(devA.store).length, 0, "all conflicts on A must auto-clear once converged");

    // 5. One more round-trip sync on B confirms ZERO re-conflict ping-pong!
    const syncBFinal = await runWorkspaceByoSync(devB.store, "both");
    assert.equal(syncBFinal.ok, true);
    assert.equal(listWorkspaceSyncConflicts(devB.store).length, 0);
  } finally {
    devA.engine.close();
    devB.engine.close();
    devA.store.close();
    devB.store.close();
    rmSync(syncDir, { recursive: true, force: true });
    rmSync(devA.dir, { recursive: true, force: true });
    rmSync(devB.dir, { recursive: true, force: true });
    if (prevDisable === undefined) delete process.env.KEYLINE_DISABLE_AUTO_SYNC;
    else process.env.KEYLINE_DISABLE_AUTO_SYNC = prevDisable;
  }
});
