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
import { restoreWorkspaceBackupV2FromFileMap } from "./workspace-backup-v2.ts";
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

test("WP4 Mac + Windows bidirectional sync: preserves all 3 local path types, aligns spaceKey across renames & legacy baselines, syncs skillIds, skips device:* memories, and protects heterogeneous runtimes", async () => {
  const prevDisable = process.env.KEYLINE_DISABLE_AUTO_SYNC;
  process.env.KEYLINE_DISABLE_AUTO_SYNC = "1";

  const syncDir = mkdtempSync(join(tmpdir(), "keyline-wp4-sync-"));
  const mac = createTestEngine("mac");
  const win = createTestEngine("win");

  try {
    const setupSync = (store, deviceName) => updateBackupSyncConfig(store, {
      provider: "self_hosted",
      selfHostedTransport: "folder",
      syncFolderPath: syncDir,
      deviceName,
      preserveLocalPaths: true,
      conflictMode: "merge",
    });
    setupSync(mac.store, "Mac Studio");
    setupSync(win.store, "Windows Box");

    // 1. Mac sets up Codex (available), Keyline space with all 3 local paths + skillIds, and a device:* memory + global memory
    mac.store.workspace.upsertProvider({
      id: "rt:codex",
      name: "Codex CLI",
      kind: "cli_process",
      preset: "codex",
      command: "codex",
      available: true,
      config: { model: "gpt-5.4" },
    });
    win.store.workspace.upsertProvider({
      id: "rt:keyline",
      name: "Keyline AI",
      kind: "cli_process",
      preset: "keyline",
      command: "keyline",
      available: true,
      config: {},
    });

    const orgMac = mac.store.workspace.listOrganizations()[0]
      ?? mac.store.workspace.upsertOrganization({ name: "个人空间", activate: true });
    const macCodeDir = join(mac.dir, "mac-code-keyline");
    const macWikiDir = join(mac.dir, "mac-custom-wiki");
    const macRefDir = join(mac.dir, "mac-ref-docs");
    mkdirSync(macCodeDir, { recursive: true });
    mkdirSync(macWikiDir, { recursive: true });
    mkdirSync(macRefDir, { recursive: true });

    mac.store.workspace.upsertAgent({
      orgId: orgMac.id,
      name: "幕僚长",
      systemPrompt: "多设备同步伙伴",
      runtimeProviderId: "rt:codex",
      runtimeOverride: { model: "gpt-5.4" },
    });
    const macProj = mac.store.workspace.upsertProject({
      orgId: orgMac.id,
      name: "Keyline",
      slug: "keyline",
      description: "桌面本体研发",
      defaultCwd: macCodeDir,
      wikiDir: macWikiDir,
      referencePaths: [macRefDir],
      skillIds: ["superun-development", "data-charts"],
      runtimeProviderId: "rt:codex",
    });
    assert.equal(macProj.spaceKey, "keyline");
    ensureProjectWikiScaffold(orgMac.workspaceDir, macProj);
    writeProjectWikiFile(orgMac.workspaceDir, macProj, "wiki/decisions.md", "# 决策\n\n- 初始版本\n");

    const macDeviceId = mac.store.workspace.getOrCreateLocalDeviceId();
    mac.store.memoryUpdate("global", "tone_pref", "先给结论再展开", "user");
    mac.store.memoryUpdate(`device:${macDeviceId}`, "mac_notary_keychain", "Mac 钥匙串 service=Notary", "user");

    // Mac pushes -> Windows pulls
    const pushMac1 = await runWorkspaceByoSync(mac.store, "push");
    assert.equal(pushMac1.ok, true);
    const pullWin1 = await runWorkspaceByoSync(win.store, "pull");
    assert.equal(pullWin1.ok, true);
    assert.equal(listWorkspaceSyncConflicts(win.store).length, 0);

    // Verify Windows received project with same spaceKey & skillIds, ignored non-existent Mac paths (fallback to managed wikiDir!)
    const winProj1 = win.store.workspace.findProjectBySpaceKey("keyline");
    assert.ok(winProj1);
    assert.equal(winProj1.name, "Keyline");
    assert.deepEqual(winProj1.skillIds, ["superun-development", "data-charts"]);
    // Mac paths happened to exist on same test host tmpdir, so test foreign Windows path explicitly below;
    // first verify device:* memory NEVER leaked to Windows while global memory DID sync!
    assert.equal(win.store.memory.list().some((m) => m.scope.startsWith("device:")), false, "device:* memory must never sync");
    assert.equal(win.store.memory.list().find((m) => m.scope === "global" && m.key === "tone_pref")?.value, "先给结论再展开");

    // Verify heterogeneous engine protection on Windows:
    // - Partner & space keep cloud-declared rt:codex so round-trip push won't overwrite Mac!
    // - Windows records non-synced local_runtime_overrides autoFallback -> rt:keyline!
    const winAgent = win.store.workspace.listAgents(true).find((a) => a.name === "幕僚长");
    assert.equal(winAgent?.runtimeProviderId, "rt:codex");
    const winAgentOverride = win.store.workspace.getLocalRuntimeOverride(`agent:${winAgent.id}`);
    assert.equal(winAgentOverride?.runtimeProviderId, "rt:keyline");
    assert.equal(winAgentOverride?.autoFallback, true);
    const winSpaceOverride = win.store.workspace.getLocalRuntimeOverride("space:keyline");
    assert.equal(winSpaceOverride?.runtimeProviderId, "rt:keyline");
    assert.equal(winSpaceOverride?.autoFallback, true);

    // 2. Bind distinct Windows local paths for all 3 path types + write Windows-only device:* memory
    const winCodeDir = join(win.dir, "win-code-keyline");
    const winWikiDir = join(win.dir, "win-custom-wiki");
    const winRefDir = join(win.dir, "win-ref-docs");
    mkdirSync(winCodeDir, { recursive: true });
    mkdirSync(winWikiDir, { recursive: true });
    mkdirSync(winRefDir, { recursive: true });
    win.store.workspace.upsertSpaceDeviceBinding({
      spaceKey: "keyline",
      projectId: winProj1.id,
      localCwd: winCodeDir,
      localWikiDir: winWikiDir,
      localReferencePaths: [winRefDir],
    });
    const winDeviceId = win.store.workspace.getOrCreateLocalDeviceId();
    win.store.memoryUpdate(`device:${winDeviceId}`, "win_msvc_path", "C:\\Program Files\\MSVC", "user");

    // Copy current synced wiki files to Windows custom wiki dir & simulate a legacy name-based baseline on Windows
    const orgWin = win.store.workspace.listOrganizations()[0];
    const winProjBound = win.store.workspace.getProject(winProj1.id);
    const macInitialAgentsMd = readProjectWikiFile(orgMac.workspaceDir, macProj, "wiki", "AGENTS.md").content;
    ensureProjectWikiScaffold(orgWin.workspaceDir, winProjBound);
    writeProjectWikiFile(orgWin.workspaceDir, winProjBound, "AGENTS.md", macInitialAgentsMd);
    writeProjectWikiFile(orgWin.workspaceDir, winProjBound, "wiki/decisions.md", "# 决策\n\n- 初始版本\n");

    // Rewind Windows baselines to legacy `project::name:keyline` and `wiki_file::keyline::wiki/decisions.md`
    // to prove zero false conflicts on first sync after v39 -> v40 upgrade!
    const rawBaselines = win.store.workspace.getWorkspaceSettingJson("sync_entity_baselines_v1") ?? {};
    for (const scopeMap of Object.values(rawBaselines)) {
      if (!scopeMap || typeof scopeMap !== "object") continue;
      if (scopeMap["wiki_file::space:keyline::wiki/decisions.md"]) {
        scopeMap["wiki_file::keyline::wiki/decisions.md"] = scopeMap["wiki_file::space:keyline::wiki/decisions.md"];
        delete scopeMap["wiki_file::space:keyline::wiki/decisions.md"];
      }
      if (scopeMap["project::space:keyline"]) {
        scopeMap["project::name:keyline"] = scopeMap["project::space:keyline"];
        delete scopeMap["project::space:keyline"];
      }
    }
    win.store.workspace.setWorkspaceSettingJson("sync_entity_baselines_v1", rawBaselines);

    // 3. Mac renames display name "Keyline" -> "Keyline 工作台", updates skillIds & edits wiki/decisions.md
    mac.store.workspace.upsertProject({
      id: macProj.id,
      name: "Keyline 工作台",
      skillIds: ["superun-development"],
    });
    writeProjectWikiFile(orgMac.workspaceDir, mac.store.workspace.getProject(macProj.id), "wiki/decisions.md", "# 决策\n\n- 初始版本\n- 改名后持续同步\n");
    await runWorkspaceByoSync(mac.store, "push");

    // Windows pulls: MUST match by spaceKey (no split!), zero false conflict from legacy baseline,
    // keep all 3 Windows local paths intact, update name & skillIds, and fast-forward wiki!
    const pullWin2 = await runWorkspaceByoSync(win.store, "pull");
    assert.equal(pullWin2.ok, true);
    assert.equal(listWorkspaceSyncConflicts(win.store).length, 0, "legacy baseline migration + rename must cause zero false conflicts");
    assert.equal(win.store.workspace.listProjects(true).filter((p) => p.spaceKey === "keyline").length, 1, "must not split space on rename");

    const winProjAfter = win.store.workspace.findProjectBySpaceKey("keyline");
    assert.equal(winProjAfter?.name, "Keyline 工作台");
    assert.deepEqual(winProjAfter?.skillIds, ["superun-development"]);
    assert.equal(winProjAfter?.defaultCwd, winCodeDir);
    assert.equal(winProjAfter?.wikiDir, winWikiDir);
    assert.deepEqual(winProjAfter?.referencePaths, [winRefDir]);
    assert.match(readProjectWikiFile(orgWin.workspaceDir, winProjAfter, "wiki", "wiki/decisions.md").content, /改名后持续同步/);

    // 4. Windows pushes back -> Mac pulls:
    // - Mac keeps its own 3 local paths
    // - Mac keeps rt:codex (not overwritten by Windows rt:keyline fallback!)
    // - Windows device:* memory does NOT leak to Mac
    await runWorkspaceByoSync(win.store, "push");
    const pullMac2 = await runWorkspaceByoSync(mac.store, "pull");
    assert.equal(pullMac2.ok, true);
    assert.equal(listWorkspaceSyncConflicts(mac.store).length, 0);

    const macProjAfter = mac.store.workspace.findProjectBySpaceKey("keyline");
    assert.equal(macProjAfter?.defaultCwd, macCodeDir);
    assert.equal(macProjAfter?.wikiDir, macWikiDir);
    assert.deepEqual(macProjAfter?.referencePaths, [macRefDir]);
    assert.equal(macProjAfter?.runtimeProviderId, "rt:codex");
    assert.equal(mac.store.workspace.listAgents(true).find((a) => a.name === "幕僚长")?.runtimeProviderId, "rt:codex");
    assert.equal(mac.store.memory.list().some((m) => m.key === "win_msvc_path"), false);

    // 5. Foreign OS wikiDir on a brand-new device falls back cleanly to managed default wikiDir
    const freshDevice = createTestEngine("fresh-mac");
    try {
      const { restoreWorkspaceBackupV2FromFileMap } = await import("./workspace-backup-v2.ts");
      const foreignWorkspace = {
        organizations: [{ id: "org:default", name: "个人空间", slug: "default" }],
        projects: [{
          id: "proj:foreign-win",
          orgId: "org:default",
          spaceKey: "win-app",
          name: "Win App",
          slug: "win-app",
          description: "Windows repo",
          color: "#2563eb",
          defaultCwd: "D:\\CodeRepo\\WinApp",
          wikiDir: "D:\\Docs\\WinAppWiki",
          referencePaths: ["D:\\Refs\\Spec.md"],
        }],
        agents: [],
        memories: [],
        skills: [],
        mcpServers: [],
        playbooks: [],
        schedules: [],
        watchers: [],
        githubWatchers: [],
        connectors: { endpoints: [], partnerBindings: [] },
        microTools: [],
      };
      const fileMap = new Map([
        ["manifest.json", Buffer.from(JSON.stringify({ schemaVersion: 3, minReaderVersion: 3, exportedAt: Date.now() }))],
        ["workspace.json", Buffer.from(JSON.stringify(foreignWorkspace))],
        ["wiki/win-app/AGENTS.md", Buffer.from("# Win App\n")],
      ]);
      await restoreWorkspaceBackupV2FromFileMap(freshDevice.store, {
        fileMap,
        conflictMode: "merge",
        syncOptions: { preserveLocalPaths: true },
      });
      const restoredForeign = freshDevice.store.workspace.findProjectBySpaceKey("win-app");
      assert.ok(restoredForeign);
      assert.equal(restoredForeign.defaultCwd, undefined, "foreign Windows defaultCwd must be ignored on non-Windows");
      assert.equal(restoredForeign.wikiDir, undefined, "foreign Windows wikiDir must fall back to managed default");
      assert.equal(restoredForeign.referencePaths, undefined, "foreign Windows referencePaths must be filtered out");
    } finally {
      freshDevice.engine.close();
      freshDevice.store.close();
      rmSync(freshDevice.dir, { recursive: true, force: true });
    }

    // 6. Cross-device memory RPC & tombstone hardening + syncedPlaceholder recovery + symmetric pre-v40 baseline migration
    const localMacDevId = mac.store.workspace.getOrCreateLocalDeviceId();
    mac.store.memoryUpdate(`device:${localMacDevId}`, "self_local_key", "mac-only-val", "user");
    mac.store.memoryUpdate("Device:dev-other999999", "foreign_key", "other-val", "user");

    // memory_list & store.snapshot() must hide foreign device:* (case-insensitively)
    const listedMems = mac.engine.handle("memory_list", {});
    assert.equal(listedMems.some((m) => m.key === "self_local_key"), true);
    assert.equal(listedMems.some((m) => m.key === "foreign_key"), false);
    const snapMems = mac.store.snapshot().memory;
    assert.equal(snapMems.some((m) => m.key === "foreign_key"), false);

    // memory_update / memory_delete must reject foreign device:*
    assert.throws(() => mac.engine.handle("memory_update", { scope: "device:dev-other999999", key: "foreign_key", value: "tamper" }));
    assert.throws(() => mac.engine.handle("memory_delete", { scope: "Device:dev-other999999", key: "foreign_key" }));

    // device:* tombstones must never be recorded or applied
    const { recordSyncTombstone, listSyncTombstones } = await import("./workspace-sync.ts");
    recordSyncTombstone(mac.store, "memory", `device:${localMacDevId}::self_local_key`);
    assert.equal(listSyncTombstones(mac.store).some((t) => t.entityId.toLowerCase().startsWith("device:")), false);
    const appliedDevTombstone = mac.store.applySyncTombstone({
      entityType: "memory",
      entityId: `device:${localMacDevId}::self_local_key`,
      deletedAt: Date.now() + 60_000,
      deletedByDeviceId: "dev-other999999",
    });
    assert.equal(appliedDevTombstone, false);
    assert.equal(mac.store.memory.list().some((m) => m.key === "self_local_key"), true);

    // syncedPlaceholder must clear automatically when provider later becomes available
    const winCodexPlaceholder = win.store.workspace.findProvider("rt:codex");
    assert.equal(winCodexPlaceholder?.config?.syncedPlaceholder, true);
    const winCodexReady = win.store.workspace.upsertProvider({
      id: "rt:codex",
      name: "Codex",
      kind: "cli_process",
      preset: "codex",
      command: "codex",
      config: { ...winCodexPlaceholder.config },
      available: true,
    });
    assert.equal(winCodexReady.config?.syncedPlaceholder, undefined, "available provider must strip syncedPlaceholder");

    // Pre-v40 legacy baseline symmetry:
    // (a) Local edited description while remote only upgraded to v40 -> keep_local (zero false conflict!)
    // (b) Local added skillIds while remote edited description -> conflict detected (no silent loss of local skillIds!)
    const { restoreWorkspaceBackupV2FromFileMap: restoreV2 } = await import("./workspace-backup-v2.ts");
    const { canonicalProjectProjection: canonProj, hashCanonicalObject: hashObj } = await import("./sync-conflicts.ts");
    const migDev = createTestEngine("pre-v40-mig");
    try {
      const migOrg = migDev.store.workspace.upsertOrganization({ name: "个人空间", slug: "default" });
      const migProj = migDev.store.workspace.upsertProject({
        orgId: migOrg.id,
        spaceKey: "demo-space",
        name: "Demo Space",
        slug: "demo-space",
        description: "Local edited description",
        color: "#2563eb",
      });
      const legacyBaseHash = hashObj(canonProj({
        name: "Demo Space",
        description: "Original description",
        color: "#2563eb",
      }));
      const makeWorkspaceFileMap = (remoteProj) => new Map([
        ["manifest.json", Buffer.from(JSON.stringify({ schemaVersion: 3, minReaderVersion: 3, exportedAt: Date.now() }))],
        ["workspace.json", Buffer.from(JSON.stringify({
          organizations: [{ id: migOrg.id, name: "个人空间", slug: "default" }],
          projects: [remoteProj],
          agents: [], memories: [], skills: [], mcpServers: [], playbooks: [], schedules: [],
          watchers: [], githubWatchers: [], connectors: { endpoints: [], partnerBindings: [] }, microTools: [],
        }))],
      ]);

      // Case (a): remote untouched except v40 spaceKey -> keep_local, 0 conflicts
      const conflictsA = [];
      await restoreV2(migDev.store, {
        fileMap: makeWorkspaceFileMap({
          id: migProj.id, orgId: migOrg.id, spaceKey: "demo-space", name: "Demo Space", slug: "demo-space",
          description: "Original description", color: "#2563eb",
        }),
        conflictMode: "merge_new",
        syncOptions: {
          preserveLocalPaths: true,
          threeWay: {
            sourceDeviceId: "dev-remote-a",
            sourceDeviceName: "Remote Mac",
            baselines: { "project::name:demo space": legacyBaseHash },
            selfPushedHashes: {},
            resolutions: {},
            detectedConflicts: conflictsA,
            convergedLogicalKeys: new Set(),
          },
        },
      });
      assert.equal(conflictsA.length, 0, "local-only edit vs v40-upgraded remote must not false-conflict");
      assert.equal(migDev.store.workspace.getProject(migProj.id).description, "Local edited description");

      // Case (b): local added skillIds (keeping original description) while remote edited description -> conflict (no silent wipe!)
      migDev.store.workspace.upsertProject({
        id: migProj.id,
        name: "Demo Space",
        description: "Original description",
        skillIds: ["superun-development"],
      });
      const conflictsB = [];
      await restoreV2(migDev.store, {
        fileMap: makeWorkspaceFileMap({
          id: migProj.id, orgId: migOrg.id, spaceKey: "demo-space", name: "Demo Space", slug: "demo-space",
          description: "Remote edited description", color: "#2563eb",
        }),
        conflictMode: "merge_new",
        syncOptions: {
          preserveLocalPaths: true,
          threeWay: {
            sourceDeviceId: "dev-remote-b",
            sourceDeviceName: "Remote Win",
            baselines: { "project::name:demo space": legacyBaseHash },
            selfPushedHashes: {},
            resolutions: {},
            detectedConflicts: conflictsB,
            convergedLogicalKeys: new Set(),
          },
        },
      });
      assert.equal(conflictsB.length, 1, "local skillIds addition vs remote edit must raise conflict instead of wiping skillIds");
      assert.deepEqual(migDev.store.workspace.getProject(migProj.id).skillIds, ["superun-development"]);
    } finally {
      migDev.engine.close();
      migDev.store.close();
      rmSync(migDev.dir, { recursive: true, force: true });
    }
  } finally {
    mac.engine.close();
    win.engine.close();
    mac.store.close();
    win.store.close();
    rmSync(syncDir, { recursive: true, force: true });
    rmSync(mac.dir, { recursive: true, force: true });
    rmSync(win.dir, { recursive: true, force: true });
    if (prevDisable === undefined) delete process.env.KEYLINE_DISABLE_AUTO_SYNC;
    else process.env.KEYLINE_DISABLE_AUTO_SYNC = prevDisable;
  }
});

test("Space-owned skills sync across devices by spaceKey even with differing local projectIds, and moving back to global propagates cleanly", async () => {
  const prevDisable = process.env.KEYLINE_DISABLE_AUTO_SYNC;
  process.env.KEYLINE_DISABLE_AUTO_SYNC = "1";
  const syncDir = mkdtempSync(join(tmpdir(), "kl-sync-space-skill-shared-"));
  const mac = createTestEngine("mac-space-skill");
  const win = createTestEngine("win-space-skill");

  try {
    const setupSync = (store, deviceName) => updateBackupSyncConfig(store, {
      provider: "self_hosted",
      selfHostedTransport: "folder",
      syncFolderPath: syncDir,
      deviceName,
      preserveLocalPaths: true,
      conflictMode: "merge",
    });
    setupSync(mac.store, "Mac Studio");
    setupSync(win.store, "Windows Box");

    // Pre-create matching Space on both devices with intentionally DIFFERENT local project IDs but identical spaceKey
    const macOrg = mac.store.workspace.listOrganizations()[0]
      ?? mac.store.workspace.upsertOrganization({ name: "个人空间", activate: true });
    const winOrg = win.store.workspace.listOrganizations()[0]
      ?? win.store.workspace.upsertOrganization({ name: "个人空间", activate: true });
    const macProj = mac.store.workspace.upsertProject({ orgId: macOrg.id, name: "superun", spaceKey: "superun" });
    const winProj = win.store.workspace.upsertProject({ orgId: winOrg.id, name: "superun", spaceKey: "superun" });
    assert.notEqual(macProj.id, winProj.id);

    // Mac creates a Space-owned internal skill inside superun
    mac.engine.handle("skill_import", {
      markdown: "---\nname: superun-internal-ops\ndescription: Internal superun ops\n---\nRun inside superun.\n",
      replace: true,
      projectId: macProj.id,
    });
    assert.equal(mac.store.skills.get("superun-internal-ops")?.projectId, macProj.id);

    // Push from Mac -> Pull on Windows: skill must bind to Windows' local `winProj.id` via `spaceKey`!
    await runWorkspaceByoSync(mac.store, "push");
    await runWorkspaceByoSync(win.store, "pull");
    const winSkill = win.store.skills.get("superun-internal-ops");
    assert.ok(winSkill);
    assert.equal(winSkill.projectId, winProj.id);

    // Now simulate stale legacy skillIds on Windows before Mac moves the skill back to Global -> Push -> Pull
    win.store.workspace.upsertProject({ id: winProj.id, name: "superun", skillIds: ["superun-internal-ops"] });
    mac.engine.handle("skill_set_project", { id: "superun-internal-ops", projectId: null });
    assert.equal(mac.store.skills.get("superun-internal-ops")?.projectId, undefined);
    await runWorkspaceByoSync(mac.store, "push");
    await runWorkspaceByoSync(win.store, "pull");
    assert.equal(win.store.skills.get("superun-internal-ops")?.projectId, undefined);
    // P1 #5 regression: moving back to Global must scrub stale legacy skillIds on receiving peer
    assert.deepEqual(win.store.workspace.getProject(winProj.id).skillIds ?? [], []);

    // P0 #1 regression:
    // (A) Skill owned by an archived Space on Mac is NOT exported and NEVER leaks to Global on Windows
    const archivedSpace = mac.store.workspace.upsertProject({ orgId: macOrg.id, name: "Archived Lab", spaceKey: "archived-lab" });
    mac.engine.handle("skill_import", {
      markdown: "---\nname: archived-secret-skill\ndescription: Secret inside archived space\n---\nSecret.\n",
      replace: true,
      projectId: archivedSpace.id,
    });
    mac.store.workspace.setProjectArchived(archivedSpace.id, true);
    await runWorkspaceByoSync(mac.store, "push");
    await runWorkspaceByoSync(win.store, "pull");
    assert.equal(win.store.skills.get("archived-secret-skill"), undefined);

    // (B) Direct backup restore with an unresolvable remoteSpaceKey MUST skip and never promote to Global
    const ghostWorkspace = {
      organizations: [{ id: winOrg.id, name: "个人空间", slug: "default" }],
      projects: [],
      agents: [],
      memories: [],
      skills: [
        {
          id: "ghost-space-skill",
          name: "Ghost Space Skill",
          description: "Belongs to missing space",
          instructions: "Should never leak to global.",
          enabled: true,
          projectId: "proj:missing-999",
          spaceKey: "missing-space-key",
          hasPackageFiles: false,
        },
      ],
      mcpServers: [],
      playbooks: [],
      schedules: [],
      watchers: [],
      githubWatchers: [],
      microTools: [],
      connectors: { endpoints: [], partnerBindings: [] },
    };
    const restoreRes = await restoreWorkspaceBackupV2FromFileMap(
      win.store,
      {
        fileMap: new Map([
          ["manifest.json", Buffer.from(JSON.stringify({ schemaVersion: 3, minReaderVersion: 3, exportedAt: Date.now() }), "utf8")],
          ["workspace.json", Buffer.from(JSON.stringify(ghostWorkspace), "utf8")],
        ]),
        conflictMode: "merge_new",
      },
    );
    assert.equal(win.store.skills.get("ghost-space-skill"), undefined);
    assert.equal(restoreRes.warnings.some((w) => w.includes("ghost-space-skill") || w.includes("Ghost Space Skill")), true);
  } finally {
    mac.engine.close();
    win.engine.close();
    mac.store.close();
    win.store.close();
    rmSync(syncDir, { recursive: true, force: true });
    rmSync(mac.dir, { recursive: true, force: true });
    rmSync(win.dir, { recursive: true, force: true });
    if (prevDisable === undefined) delete process.env.KEYLINE_DISABLE_AUTO_SYNC;
    else process.env.KEYLINE_DISABLE_AUTO_SYNC = prevDisable;
  }
});
