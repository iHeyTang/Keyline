import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import {
  decryptSecretsPayload,
  encryptSecretsPayload,
  expandHomePath,
  exportFullWorkspaceBackupArchive,
  inspectFullWorkspaceBackupArchive,
  normalizeHomePath,
  restoreFullWorkspaceBackupArchive,
} from "./workspace-backup-v2.ts";
import {
  createLocalSnapshot,
  deleteLocalSnapshot,
  listLocalSnapshots,
  restoreLocalSnapshot,
  runWorkspaceByoSync,
  updateBackupSyncConfig,
} from "./workspace-sync.ts";
import { ensureProjectWikiScaffold, writeProjectWikiFile, resolveProjectWikiRoot } from "./project-wiki.ts";
import { importMicroToolPackage, resolveToolDataDir } from "./micro-tool-runner.ts";

test("home path normalization converts between local home dir and portable ~/ paths", () => {
  const fakeHome = "/Users/alice";
  assert.equal(normalizeHomePath("/Users/alice/Projects/app", fakeHome), "~/Projects/app");
  assert.equal(normalizeHomePath("/Users/alice", fakeHome), "~");
  assert.equal(normalizeHomePath("/opt/shared/data", fakeHome), "/opt/shared/data");
  const destinationHome = join(tmpdir(), "bob");
  const destinationPath = join(destinationHome, "Projects", "app");
  assert.equal(expandHomePath("~/Projects/app", destinationHome), destinationPath);
  assert.equal(normalizeHomePath(destinationPath, destinationHome), "~/Projects/app");
  assert.equal(expandHomePath("~", "/Users/bob"), "/Users/bob");
  assert.equal(expandHomePath("/opt/shared/data", "/Users/bob"), "/opt/shared/data");
});

test("AES-256-GCM secrets vault encrypts/decrypts with passphrase and rejects wrong passphrase", () => {
  const entries = [
    { kind: "connector", key: "connector:feishu-1", value: "cli_secret_value_123" },
    { kind: "tool_secret", key: "gh:token", toolSlug: "gh", secretKey: "token", value: "ghp_abcdef123456" },
  ];
  const env = encryptSecretsPayload(entries, "my-strong-passphrase");
  assert.equal(env.format, "keyline-secrets-v1");
  assert.equal(env.count, 2);
  assert.equal(JSON.stringify(env).includes("cli_secret_value_123"), false);

  const decrypted = decryptSecretsPayload(env, "my-strong-passphrase");
  assert.deepEqual(decrypted, entries);
  assert.throws(() => decryptSecretsPayload(env, "wrong-passphrase"), /解密失败/);
});

test("full v2 ZIP backup preserves memories, wiki, multi-file micro-tools + data, skills, MCP, connectors, watchers, and encrypted secrets", async () => {
  const srcDir = mkdtempSync(join(tmpdir(), "keyline-bakv2-src-"));
  const dstDir = mkdtempSync(join(tmpdir(), "keyline-bakv2-dst-"));
  const toolSrcDir = mkdtempSync(join(tmpdir(), "keyline-bakv2-tool-"));
  const srcStore = new AgentStore(srcDir);
  const dstStore = new AgentStore(dstDir);
  const restoredSecretsLog = [];

  try {
    const org = srcStore.workspace.upsertOrganization({ name: "核心研发组" });
    const proj = srcStore.workspace.upsertProject({
      orgId: org.id,
      name: "Keyline 核心",
      description: "桌面工作台",
      instructions: "先写测试再重构",
      defaultCwd: join(homedir(), "Projects", "keyline"),
      color: "#2563eb",
    });

    // Write project Wiki docs
    const orgWsDir = org.workspaceDir;
    ensureProjectWikiScaffold(orgWsDir, proj);
    writeProjectWikiFile(orgWsDir, proj, "wiki/adr-001.md", "# ADR 001\n\nUse local-first SQLite.");

    // Agent with full policy, memoryMode, avatar
    const agent = srcStore.workspace.upsertAgent({
      orgId: org.id,
      name: "全栈搭档",
      roleTitle: "架构师",
      systemPrompt: "严谨交付",
      memoryMode: "shared_global",
      mcpPolicy: {
        team: true,
        artifacts: true,
        memoryRead: true,
        memoryWrite: true,
        extensions: true,
        partnerAdmin: true,
      },
      extensionIds: ["*"],
    });

    // Unified long-term memory (normal + secret that must be scrubbed)
    srcStore.memoryUpdate("global", "code_style", "TypeScript 严格模式，零 any", "owner");
    srcStore.memoryUpdate(`agent:${agent.id}`, "preferred_test_runner", "node:test", "owner");

    // User skill
    srcStore.skills.import("---\nname: release-checklist\ndescription: 发版检查\n---\n\n1. 跑全量单测\n", true);

    // External MCP server
    srcStore.workspace.upsertMcpServer({
      name: "Linear MCP",
      transport: "stdio",
      command: "npx",
      args: ["-y", "linear-mcp"],
      requireApprovalOnWrite: true,
      enabled: true,
    });

    // Connector endpoint + binding
    const ep = srcStore.connectors.upsertEndpoint({
      platform: "github",
      identityKind: "user_oauth",
      label: "个人 GitHub",
      enabled: true,
      config: { apiBaseUrl: "https://api.github.com" },
    });
    srcStore.connectors.upsertPartnerConnector({
      agentId: agent.id,
      endpointId: ep.id,
      platform: "github",
      label: "个人 GitHub",
      enabled: true,
      modes: ["interactive"],
      outboundPolicy: "require_approval",
    });

    // GitHub watcher
    srcStore.background.createGitHubWatcher({
      orgId: org.id,
      projectId: proj.id,
      title: "监控 Keyline Issues",
      endpointId: ep.id,
      repo: "acme/keyline",
      events: ["issues_opened"],
      labelFilter: ["bug"],
      ignoreSelf: true,
      pollIntervalSec: 120,
      replyMode: "draft_approval",
      promptTemplate: "分析 Issue",
      targetAgentId: agent.id,
    }, Date.now());

    // Multi-file .ktool v2 package + persisted tool data
    writeFileSync(join(toolSrcDir, "manifest.json"), JSON.stringify({
      schemaVersion: 2,
      slug: "multi-file-tool",
      title: "多文件测试工具",
      description: "含辅助模块",
      version: "1.2.0",
      ui: "schema",
      entry: "command.mjs",
      permissions: ["storage"],
      inputSchema: { type: "object", properties: {} },
    }));
    writeFileSync(join(toolSrcDir, "helper.mjs"), "export const MAGIC = 42;\n");
    writeFileSync(join(toolSrcDir, "command.mjs"), "import { MAGIC } from './helper.mjs';\nexport default async function run() { return { magic: MAGIC }; }\n");
    const imported = importMicroToolPackage(
      toolSrcDir,
      join(srcDir, "micro-tools"),
      "community_package",
    );
    srcStore.workspace.upsertTool(imported);
    const srcToolDataDir = resolveToolDataDir(srcDir, "multi-file-tool");
    mkdirSync(srcToolDataDir, { recursive: true });
    writeFileSync(join(srcToolDataDir, "state.json"), JSON.stringify({ lastRun: 12345 }));

    // Export full v2 ZIP with tool data + browser bookmarks + encrypted secrets
    const exported = await exportFullWorkspaceBackupArchive(srcStore, {
      includeToolData: true,
      browserLibrary: { bookmarks: [{ id: "b1", title: "Docs", url: "https://example.com" }] },
      passphrase: "vault-password-2026",
      secretCallbacks: {
        collectSecrets: async () => [
          { kind: "connector", key: ep.credentialKey, value: "ghp_real_token_999" },
        ],
      },
    });

    assert.ok(exported.filename.endsWith(".keyline-backup"));
    assert.equal(exported.manifest.schemaVersion, 2);
    assert.equal(exported.manifest.hasEncryptedSecrets, true);
    assert.equal(exported.manifest.counts.memories, 2);
    assert.ok(exported.manifest.counts.wikiFiles >= 2);
    assert.equal(exported.manifest.counts.skills, 1);
    assert.equal(exported.manifest.counts.mcpServers, 1);
    assert.equal(exported.manifest.counts.microTools, 1);
    assert.equal(exported.manifest.counts.microToolDataFiles, 1);
    assert.equal(exported.manifest.counts.githubWatchers, 1);
    assert.equal(exported.manifest.counts.connectors, 1);
    assert.equal(exported.manifest.counts.browserBookmarks, 1);
    assert.equal(exported.manifest.counts.encryptedSecrets, 1);

    // Inspect archive
    const inspection = inspectFullWorkspaceBackupArchive({ base64: exported.base64 });
    assert.equal(inspection.format, "zip_v2");
    assert.equal(inspection.requiresPassphrase, true);
    assert.equal(inspection.counts.memories, 2);

    // Restore into fresh workspace
    const restoreRes = await restoreFullWorkspaceBackupArchive(dstStore, {
      base64: exported.base64,
      conflictMode: "merge_new",
      passphrase: "vault-password-2026",
      secretCallbacks: {
        restoreSecrets: async (entries) => {
          restoredSecretsLog.push(...entries);
          return entries.length;
        },
      },
    });

    assert.equal(restoreRes.format, "zip_v2");
    assert.equal(restoreRes.restored.projects, 1);
    assert.equal(restoreRes.restored.memories, 2);
    assert.ok(restoreRes.restored.wikiFiles >= 2);
    assert.equal(restoreRes.restored.skills, 1);
    assert.equal(restoreRes.restored.mcpServers, 1);
    assert.equal(restoreRes.restored.microTools, 1);
    assert.equal(restoreRes.restored.microToolDataFiles, 1);
    assert.equal(restoreRes.restored.githubWatchers, 1);
    assert.equal(restoreRes.restored.connectors, 1);
    assert.equal(restoreRes.restored.browserBookmarks, 1);
    assert.equal(restoreRes.restored.encryptedSecrets, 1);
    assert.equal(restoredSecretsLog.length, 1);

    // Verify restored agent preserved mcpPolicy & memoryMode
    const dstOrgs = dstStore.workspace.listOrganizations();
    const dstAgent = dstOrgs.flatMap((o) => dstStore.workspace.listAgents(false, o.id)).find((a) => a.name === "全栈搭档");
    assert.ok(dstAgent);
    assert.equal(dstAgent.memoryMode, "shared_global");
    assert.equal(dstAgent.mcpPolicy.partnerAdmin, true);
    assert.equal(dstAgent.mcpPolicy.extensions, true);
    assert.equal(dstAgent.mcpPolicy.memoryWrite, true);

    // Verify restored project Wiki content
    const dstProj = dstOrgs.flatMap((o) => dstStore.workspace.listProjects(false, o.id)).find((p) => p.name === "Keyline 核心");
    assert.ok(dstProj);
    const dstOrgWs = dstOrgs.find((o) => o.id === dstProj.orgId)?.workspaceDir ?? dstOrgs[0].workspaceDir;
    const dstWikiRoot = resolveProjectWikiRoot(dstOrgWs, dstProj);
    assert.ok(readFileSync(join(dstWikiRoot.path, "wiki/adr-001.md"), "utf8").includes("local-first SQLite"));

    // Verify restored multi-file tool helper + data
    const dstToolPkgDir = join(dstDir, "micro-tools", "multi-file-tool");
    assert.equal(existsSync(join(dstToolPkgDir, "helper.mjs")), true);
    const dstToolData = join(resolveToolDataDir(dstDir, "multi-file-tool"), "state.json");
    assert.equal(JSON.parse(readFileSync(dstToolData, "utf8")).lastRun, 12345);

    // Verify memories were restored and legacy agent:* memories converged into global scope (v32)
    const dstMems = dstStore.memory.list();
    assert.ok(dstMems.some((m) => m.scope === "global" && m.key === "code_style"));
    assert.ok(dstMems.some((m) => m.scope === "global" && m.key === "preferred_test_runner"));
  } finally {
    srcStore.close();
    dstStore.close();
    rmSync(srcDir, { recursive: true, force: true });
    rmSync(dstDir, { recursive: true, force: true });
    rmSync(toolSrcDir, { recursive: true, force: true });
  }
});

test("rolling local snapshots prune to keepCount and restore cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-snap-test-"));
  const store = new AgentStore(dir);
  try {
    updateBackupSyncConfig(store, { autoSnapshotKeepCount: 2 });
    store.memoryUpdate("global", "favorite_editor", "Neovim", "owner");

    const s1 = await createLocalSnapshot(store, { reason: "first" });
    await new Promise((r) => setTimeout(r, 15));
    const s2 = await createLocalSnapshot(store, { reason: "second" });
    await new Promise((r) => setTimeout(r, 15));
    const s3 = await createLocalSnapshot(store, { reason: "third" });

    const listed = listLocalSnapshots(store);
    assert.equal(listed.length, 2, "must prune oldest snapshots beyond keepCount=2");
    assert.equal(listed.some((s) => s.id === s1.id), false);
    assert.equal(listed.some((s) => s.id === s2.id), true);
    assert.equal(listed.some((s) => s.id === s3.id), true);

    // Delete memory and restore from snapshot s3
    store.memoryDelete("global", "favorite_editor");
    assert.equal(store.memory.list().some((m) => m.key === "favorite_editor"), false);

    const res = await restoreLocalSnapshot(store, s3.id, "merge_new");
    assert.equal(res.restored.memories, 1);
    assert.equal(store.memory.list().some((m) => m.key === "favorite_editor" && m.value === "Neovim"), true);

    assert.equal(deleteLocalSnapshot(store, s2.id), true);
    assert.equal(listLocalSnapshots(store).length, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BYO-Storage folder sync and private Git repo sync push & pull across two workspaces", async () => {
  const srcDir = mkdtempSync(join(tmpdir(), "keyline-sync-src-"));
  const dstDir = mkdtempSync(join(tmpdir(), "keyline-sync-dst-"));
  const cloudFolder = mkdtempSync(join(tmpdir(), "keyline-sync-folder-"));
  const gitSyncDir = mkdtempSync(join(tmpdir(), "keyline-sync-git-"));
  const srcStore = new AgentStore(srcDir);
  const dstStore = new AgentStore(dstDir);
  const srcEngine = new AgentEngine(srcStore, async () => ({ output: null }), () => {});
  const dstEngine = new AgentEngine(dstStore, async () => ({ output: null }), () => {});

  try {
    const org = srcStore.workspace.upsertOrganization({ name: "跨机组织" });
    srcStore.workspace.upsertProject({ orgId: org.id, name: "跨机同步测试项目", description: "来自 Mac A" });
    srcStore.memoryUpdate("global", "sync_marker", "from-mac-a", "owner");

    // 1. Folder sync (iCloud / Dropbox style — per-device sharded v3 layout)
    await srcEngine.handle("workspace_sync_config_update", {
      syncMode: "folder",
      syncFolderPath: cloudFolder,
    });
    const srcCfg = await srcEngine.handle("workspace_sync_config_get", {});
    const pushRes = await srcEngine.handle("workspace_sync_run", { action: "push" });
    assert.equal(pushRes.ok, true);
    assert.equal(pushRes.pushed, true);
    assert.equal(existsSync(join(cloudFolder, "devices", srcCfg.deviceId, "manifest.json")), true);
    assert.equal(existsSync(join(cloudFolder, "devices", srcCfg.deviceId, "workspace.json")), true);

    await dstEngine.handle("workspace_sync_config_update", {
      syncMode: "folder",
      syncFolderPath: cloudFolder,
    });
    const pullRes = await dstEngine.handle("workspace_sync_run", { action: "pull" });
    assert.equal(pullRes.ok, true);
    assert.equal(pullRes.pulled, true);
    assert.ok(dstStore.memory.list().some((m) => m.key === "sync_marker" && m.value === "from-mac-a"));

    // 2. Private Git repo sync (readable diff-friendly per-device sharded tree + commit)
    updateBackupSyncConfig(srcStore, {
      syncMode: "git",
      gitRepoDir: gitSyncDir,
      gitBranch: "main",
    });
    const gitPush = await runWorkspaceByoSync(srcStore, "push");
    assert.equal(gitPush.ok, true);
    assert.equal(existsSync(join(gitSyncDir, ".git")), true);
    assert.equal(existsSync(join(gitSyncDir, "devices", srcCfg.deviceId, "workspace.json")), true);
    const logOut = execFileSync("git", ["-C", gitSyncDir, "log", "-n", "1", "--oneline"], { encoding: "utf8" });
    assert.ok(logOut.includes("keyline sync"));
  } finally {
    await srcEngine.close();
    await dstEngine.close();
    srcStore.close();
    dstStore.close();
    rmSync(srcDir, { recursive: true, force: true });
    rmSync(dstDir, { recursive: true, force: true });
    rmSync(cloudFolder, { recursive: true, force: true });
    rmSync(gitSyncDir, { recursive: true, force: true });
  }
});

test("BYO sync catches up on an unchanged manifest when conversation sync is enabled", async () => {
  const root = mkdtempSync(join(tmpdir(), "keyline-thread-catchup-"));
  const source = new AgentStore(join(root, "source"));
  const destination = new AgentStore(join(root, "destination"));
  const syncFolderPath = join(root, "sync");
  mkdirSync(syncFolderPath);
  try {
    const sourceConfig = updateBackupSyncConfig(source, { syncMode: "folder", syncFolderPath });
    updateBackupSyncConfig(destination, { syncMode: "folder", syncFolderPath, syncThreads: false });
    const text = "Offline conversation from the origin device";
    const run = source.begin({ requestId: "offline-chat", text }, text);
    source.finish(run.id, "completed");
    assert.equal((await runWorkspaceByoSync(source, "push")).ok, true);
    const manifest = join(syncFolderPath, "devices", sourceConfig.deviceId, "manifest.json");
    const unchangedManifest = readFileSync(manifest, "utf8");
    const threadPath = Object.keys(JSON.parse(unchangedManifest).files).find((path) => path.startsWith("threads/"));
    assert.ok(threadPath);
    const shardFile = join(syncFolderPath, "devices", sourceConfig.deviceId, threadPath);
    const shardContents = readFileSync(shardFile);

    assert.equal((await runWorkspaceByoSync(destination, "pull")).ok, true);
    assert.equal(destination.exportSyncThreadShards().flatMap((shard) => shard.messages).some((message) => message.text === text), false);

    updateBackupSyncConfig(destination, { syncThreads: true });
    writeFileSync(shardFile, "{}");
    assert.equal((await runWorkspaceByoSync(destination, "pull")).stats.importedMessages, 0);
    writeFileSync(shardFile, shardContents);
    assert.equal((await runWorkspaceByoSync(destination, "pull")).ok, true);
    assert.equal(destination.exportSyncThreadShards().flatMap((shard) => shard.messages).filter((message) => message.text === text).length, 1);
    assert.equal((await runWorkspaceByoSync(destination, "pull")).stats.importedMessages, 0);
    assert.equal(readFileSync(manifest, "utf8"), unchangedManifest);
  } finally {
    source.close();
    destination.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("automatic BYO sync keeps offline changes pending across a restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "keyline-offline-sync-"));
  const dataDir = join(root, "data");
  const unavailable = join(root, "unavailable");
  const syncFolderPath = join(root, "sync");
  writeFileSync(unavailable, "");
  mkdirSync(syncFolderPath);
  let store = new AgentStore(dataDir);
  let engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    updateBackupSyncConfig(store, { syncMode: "folder", syncFolderPath: unavailable });
    store.memoryUpdate("global", "offline_marker", "made during outage", "owner");
    engine.markWorkspaceSyncDirty();
    const failure = await engine.handle("workspace_sync_run", { action: "push" });
    assert.equal(failure.ok, false);
    assert.equal(store.workspace.getWorkspaceSettingJson("workspaceSyncPendingPush"), true);
    await engine.close();
    store.close();

    store = new AgentStore(dataDir);
    engine = new AgentEngine(store, async () => ({}), () => {});
    const config = updateBackupSyncConfig(store, { syncMode: "folder", syncFolderPath });
    engine.initAutoWorkspaceSync();
    assert.ok(engine.workspaceSyncDirtyAt > 0);
    const recovery = await engine.handle("workspace_sync_run", { action: "both" });
    assert.equal(recovery.ok && recovery.pushed, true);
    assert.equal(store.workspace.getWorkspaceSettingJson("workspaceSyncPendingPush"), false);
    const workspace = JSON.parse(readFileSync(join(syncFolderPath, "devices", config.deviceId, "workspace.json"), "utf8"));
    assert.ok(workspace.memories.some((memory) => memory.key === "offline_marker" && memory.value === "made during outage"));
  } finally {
    await engine.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
