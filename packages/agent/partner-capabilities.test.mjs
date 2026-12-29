import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ensureLegacyColumnsForExistingTables } from "./migrations/index.ts";
import { formatWorkbenchReference } from "./workbench-reference.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { DEFAULT_CHANNEL_ID } from "./protocol.ts";
import { buildSkillMarkdown, discoverLocalFilesystemSkills, resolveEffectiveAgentSkills } from "./skills.ts";
import { AgentStore } from "./store.ts";
import {
  cleanupLegacyManagedWorkspaceSkills,
  resolveAgentRuntimeSkillsDir,
  syncAgentRuntimeSkills,
  syncAgentSkillsToWorkspace,
  writeWorkspaceMcpConfig,
} from "./workspace-isolation.ts";
import {
  FIRST_AGENT_DEFAULT_EXTENSION_IDS,
  FIRST_AGENT_DEFAULT_SKILL_IDS,
  WorkspaceStore,
} from "./workspace-store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

async function mcpPost(url, token, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: res.status === 200 ? await res.json() : null };
}

test("first agent in a new workspace gets default capability preset and enforces single-partner-per-org invariant", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-cap-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const org = store.workspace.upsertOrganization({ name: "影视工作室" });
  const first = store.workspace.upsertAgent({
    orgId: org.id,
    name: "全能小助手",
    description: "首位伙伴",
    systemPrompt: "帮助推进工作",
  });
  assert.equal(store.workspace.getPrimaryPartner(org.id).id, first.id);
  assert.equal(first.mcpPolicy.partnerAdmin, true);
  assert.equal(first.mcpPolicy.team, true);
  assert.equal(first.mcpPolicy.extensions, true);
  assert.deepEqual(first.skillIds, [...FIRST_AGENT_DEFAULT_SKILL_IDS]);
  assert.deepEqual(first.extensionIds, [...FIRST_AGENT_DEFAULT_EXTENSION_IDS]);

  // Creating a second active partner in the same org is rejected in v32 Single Partner mode
  assert.throws(
    () => store.workspace.upsertAgent({
      orgId: org.id,
      name: "动效导演",
      description: "纯代码动效视频制作",
      systemPrompt: "使用 Remotion 与 ffmpeg 制作片头",
    }),
    /唯一一位总伙伴/,
  );

  // Updating the existing partner can explicitly toggle partnerAdmin
  const demoted = store.workspace.upsertAgent({
    id: first.id,
    name: first.name,
    mcpPolicy: { ...first.mcpPolicy, partnerAdmin: false },
  });
  assert.equal(demoted.mcpPolicy.partnerAdmin, false);

  const promoted = store.workspace.upsertAgent({
    id: first.id,
    name: first.name,
    mcpPolicy: { ...demoted.mcpPolicy, partnerAdmin: true },
  });
  assert.equal(promoted.mcpPolicy.partnerAdmin, true);
});

test("shared external MCP catalog supports CRUD, global enablement for the single partner, and cleanup on delete", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-cap-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const pw = store.workspace.upsertMcpServer({
    id: "playwright",
    name: "Playwright",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@playwright/mcp@latest"],
    env: { PLAYWRIGHT_HEADLESS: "1" },
  });
  const render = store.workspace.upsertMcpServer({
    id: "render-http",
    name: "Render HTTP",
    transport: "streamable_http",
    url: "https://render.example.com/mcp",
    headers: { Authorization: "Bearer tok-xyz" },
  });
  assert.equal(pw.id, "playwright");
  assert.deepEqual(pw.envKeys, ["PLAYWRIGHT_HEADLESS"]);
  assert.equal(render.transport, "streamable_http");
  assert.equal(store.workspace.listMcpServers().length, 2);

  const org1 = store.workspace.upsertOrganization({ name: "Shared MCP Org 1" });
  const org2 = store.workspace.upsertOrganization({ name: "Shared MCP Org 2" });
  const a1 = store.workspace.upsertAgent({
    orgId: org1.id,
    name: "伙伴甲",
    mcpPolicy: { serverIds: ["playwright", "render-http"] },
  });
  const a2 = store.workspace.upsertAgent({
    orgId: org2.id,
    name: "伙伴乙",
    mcpPolicy: {},
  });

  // In single-partner mode, all globally enabled MCP servers resolve automatically without per-agent binding
  const resolved1 = store.workspace.resolveAgentMcpServers(a1);
  assert.deepEqual(resolved1.map((s) => s.id), ["playwright", "render-http"]);
  assert.equal(resolved1[1].transport, "http");
  assert.equal(resolved1[1].headers?.Authorization, "Bearer tok-xyz");

  const resolved2 = store.workspace.resolveAgentMcpServers(a2);
  assert.deepEqual(resolved2.map((s) => s.id), ["playwright", "render-http"]);

  // Disabling a server globally immediately removes it from resolved servers
  store.workspace.upsertMcpServer({ ...render, enabled: false });
  assert.deepEqual(store.workspace.resolveAgentMcpServers(a2).map((s) => s.id), ["playwright"]);
  store.workspace.upsertMcpServer({ ...render, enabled: true });

  // Deleting a shared MCP server cleans dangling legacy serverIds across all agents
  assert.deepEqual(store.workspace.deleteMcpServer("playwright"), { deleted: true });
  assert.deepEqual(store.workspace.getAgent(a1.id).mcpPolicy.serverIds ?? [], ["render-http"]);
  assert.deepEqual(store.workspace.resolveAgentMcpServers(a2).map((s) => s.id), ["render-http"]);
});

test("resolveEffectiveAgentSkills activates all globally enabled skills for the single partner without per-partner binding", () => {
  const skills = [
    { id: "keyline-partner-admin", name: "Admin", description: "", instructions: "", source: "builtin", enabled: true, fileCount: 1, files: [] },
    { id: "custom-enabled", name: "Enabled Custom", description: "", instructions: "", source: "custom", enabled: true, fileCount: 1, files: [] },
    { id: "custom-disabled", name: "Disabled Custom", description: "", instructions: "", source: "custom", enabled: false, fileCount: 1, files: [] },
  ];
  const active = resolveEffectiveAgentSkills(skills, { skillIds: [], mcpPolicy: { partnerAdmin: true } });
  assert.deepEqual(active.map((s) => s.id), ["keyline-partner-admin", "custom-enabled"]);

  const nonAdmin = resolveEffectiveAgentSkills(skills, { skillIds: [], mcpPolicy: { partnerAdmin: false } });
  assert.deepEqual(nonAdmin.map((s) => s.id), ["custom-enabled"]);
});

test("legacy mcp_servers table without env_json / headers_json migrates cleanly", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-cap-");
  const dbPath = join(dir, "legacy.sqlite");
  const db = new DatabaseSync(dbPath);
  onCleanup(() => db.close());

  db.exec(`
    CREATE TABLE mcp_servers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      transport TEXT NOT NULL CHECK(transport IN ('stdio', 'sse', 'streamable_http')),
      command TEXT,
      args_json TEXT NOT NULL DEFAULT '[]',
      url TEXT,
      env_keys_json TEXT NOT NULL DEFAULT '[]',
      require_approval_on_write INTEGER NOT NULL DEFAULT 1 CHECK(require_approval_on_write IN (0, 1)),
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
      status TEXT NOT NULL DEFAULT 'disconnected',
      last_synced_at INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    INSERT INTO mcp_servers (id, name, transport, command, created_at, updated_at)
    VALUES ('legacy-srv', 'Legacy Server', 'stdio', 'npx', 1, 1);
  `);

  ensureLegacyColumnsForExistingTables(db);
  const ws = new WorkspaceStore(db, dir);
  ws.initialize();
  const list = ws.listMcpServers();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "legacy-srv");
  const updated = ws.upsertMcpServer({
    id: "legacy-srv",
    name: "Legacy Server",
    transport: "stdio",
    command: "npx",
    env: { FOO: "bar" },
  });
  assert.equal(updated.env?.FOO, "bar");
});

test("syncAgentSkillsToWorkspace writes managed SKILL.md, prunes removed managed skills, and preserves user skills", (t) => {
  const { dir } = createTemporaryDirectory(t, "keyline-cap-");
  const userSkillDir = join(dir, ".agents", "skills", "user-handwritten");
  mkdirSync(userSkillDir, { recursive: true });
  writeFileSync(join(userSkillDir, "SKILL.md"), "# User custom skill\n");

  const skillA = {
    id: "motion-director",
    name: "动效导演",
    description: "纯代码动效视频制作",
    instructions: "## SOP\n1. Use Remotion + ffmpeg.",
  };
  const skillB = {
    id: "audio-mastering",
    name: "混音母带",
    description: "配音与音量标准化",
    instructions: "## Loudness\nTarget -14 LUFS.",
  };

  const firstSync = syncAgentSkillsToWorkspace(dir, [skillA, skillB]);
  assert.equal(firstSync.length, 2);
  assert.ok(existsSync(join(dir, ".agents", "skills", "motion-director", "SKILL.md")));
  assert.ok(existsSync(join(dir, ".agents", "skills", "motion-director", ".keyline-managed")));
  assert.match(readFileSync(join(dir, ".agents", "skills", "motion-director", "SKILL.md"), "utf8"), /Remotion/);

  // Unbind skillB -> pruned automatically, while user-handwritten stays untouched
  const secondSync = syncAgentSkillsToWorkspace(dir, [skillA]);
  assert.equal(secondSync.length, 1);
  assert.equal(existsSync(join(dir, ".agents", "skills", "audio-mastering")), false);
  assert.equal(existsSync(join(userSkillDir, "SKILL.md")), true);

  // Full directory skill package sync mirrors scripts (with +x), references, and prunes stale files
  const { dir: pkgRoot } = createTemporaryDirectory(t, "keyline-pkg-skill-");
  mkdirSync(join(pkgRoot, "scripts"), { recursive: true });
  mkdirSync(join(pkgRoot, "references"), { recursive: true });
  writeFileSync(join(pkgRoot, "SKILL.md"), buildSkillMarkdown({
    id: "full-pkg",
    name: "完整技能包",
    description: "带脚本与参考资料的技能包",
    instructions: "Run scripts/check.sh before finishing.",
  }));
  writeFileSync(join(pkgRoot, "scripts", "check.sh"), "#!/usr/bin/env bash\necho ok\n");
  chmodSync(join(pkgRoot, "scripts", "check.sh"), 0o755);
  writeFileSync(join(pkgRoot, "references", "old.md"), "old");

  const pkgSkill = {
    id: "full-pkg",
    name: "完整技能包",
    description: "带脚本与参考资料的技能包",
    instructions: "Run scripts/check.sh before finishing.",
    packageDir: pkgRoot,
    files: [
      { relativePath: "SKILL.md", size: 100, kind: "skill_doc", executable: false },
      { relativePath: "scripts/check.sh", size: 30, kind: "script", executable: true },
      { relativePath: "references/old.md", size: 3, kind: "reference", executable: false },
    ],
  };
  const thirdSync = syncAgentSkillsToWorkspace(dir, [skillA, pkgSkill]);
  assert.equal(thirdSync.length, 2);
  const fullPkgThird = thirdSync.find((s) => s.id === "full-pkg");
  assert.deepEqual(fullPkgThird.supportingFiles, ["references/old.md", "scripts/check.sh"]);
  const syncedScript = join(dir, ".agents", "skills", "full-pkg", "scripts", "check.sh");
  assert.ok(existsSync(syncedScript));
  if (process.platform !== "win32") {
    assert.ok((statSync(syncedScript).mode & 0o100) !== 0);
  }
  assert.ok(existsSync(join(dir, ".agents", "skills", "full-pkg", "references", "old.md")));

  // Remove old.md from source package and re-sync -> stale file pruned in workspace
  rmSync(join(pkgRoot, "references", "old.md"));
  pkgSkill.files = pkgSkill.files.filter((f) => f.relativePath !== "references/old.md");
  const fourthSync = syncAgentSkillsToWorkspace(dir, [skillA, pkgSkill]);
  const fullPkgFourth = fourthSync.find((s) => s.id === "full-pkg");
  assert.deepEqual(fullPkgFourth.supportingFiles, ["scripts/check.sh"]);
  assert.equal(existsSync(join(dir, ".agents", "skills", "full-pkg", "references", "old.md")), false);
  assert.equal(existsSync(join(userSkillDir, "SKILL.md")), true);

  // Discover local filesystem skills from a custom root (alongside any default home skills)
  const discovered = discoverLocalFilesystemSkills([join(dir, ".agents", "skills")]);
  assert.ok(discovered.some((s) => s.id === "motion-director"));
  const foundFullPkg = discovered.find((s) => s.id === "full-pkg");
  assert.ok(foundFullPkg);
  assert.equal(foundFullPkg.fileCount, 2);
  assert.equal(foundFullPkg.resourceSummary.scripts, 1);

  // Release and Dev instances sharing one workspace never prune or overwrite each other's managed skills
  const { dir: sharedRepo } = createTemporaryDirectory(t, "keyline-shared-skills-");
  const releaseSkill = {
    id: "release-only-skill",
    name: "正式版技能",
    description: "由正式版管理",
    instructions: "Release instructions v1",
  };
  const devSkill = {
    id: "dev-only-skill",
    name: "开发版技能",
    description: "由开发版管理",
    instructions: "Dev instructions v1",
  };
  const sharedNameRelease = {
    id: "common-skill",
    name: "同名技能",
    description: "正式版版本",
    instructions: "Release owns common-skill",
  };
  const sharedNameDev = {
    id: "common-skill",
    name: "同名技能",
    description: "开发版尝试写入",
    instructions: "Dev should not clobber Release",
  };

  syncAgentSkillsToWorkspace(sharedRepo, [releaseSkill, sharedNameRelease], { ownerId: "dev.keyline.launcher" });
  assert.equal(
    readFileSync(join(sharedRepo, ".agents", "skills", "release-only-skill", ".keyline-managed"), "utf8").trim(),
    "managed-by:dev.keyline.launcher",
  );

  // Dev syncs its own skill + same-id skill: must keep release-only-skill untouched and must not overwrite common-skill
  syncAgentSkillsToWorkspace(sharedRepo, [devSkill, sharedNameDev], { ownerId: "dev.keyline.launcher.dev" });
  assert.ok(existsSync(join(sharedRepo, ".agents", "skills", "release-only-skill", "SKILL.md")));
  assert.ok(existsSync(join(sharedRepo, ".agents", "skills", "dev-only-skill", "SKILL.md")));
  assert.equal(
    readFileSync(join(sharedRepo, ".agents", "skills", "dev-only-skill", ".keyline-managed"), "utf8").trim(),
    "managed-by:dev.keyline.launcher.dev",
  );
  assert.match(
    readFileSync(join(sharedRepo, ".agents", "skills", "common-skill", "SKILL.md"), "utf8"),
    /Release owns common-skill/,
  );

  // Release unbinds release-only-skill -> only its own skill is pruned; dev-only-skill stays intact
  syncAgentSkillsToWorkspace(sharedRepo, [sharedNameRelease], { ownerId: "dev.keyline.launcher" });
  assert.equal(existsSync(join(sharedRepo, ".agents", "skills", "release-only-skill")), false);
  assert.ok(existsSync(join(sharedRepo, ".agents", "skills", "dev-only-skill", "SKILL.md")));

  // Dev unbinds dev-only-skill -> only its own skill is pruned; Release's common-skill stays intact
  syncAgentSkillsToWorkspace(sharedRepo, [], { ownerId: "dev.keyline.launcher.dev" });
  assert.equal(existsSync(join(sharedRepo, ".agents", "skills", "dev-only-skill")), false);
  assert.ok(existsSync(join(sharedRepo, ".agents", "skills", "common-skill", "SKILL.md")));

  // syncAgentRuntimeSkills materializes read-only skills into Keyline-managed runtime dir and prunes cleanly
  const runtimeDir = resolveAgentRuntimeSkillsDir(dir, "agent:rd-1");
  const rtSync1 = syncAgentRuntimeSkills(runtimeDir, [skillA, pkgSkill], {
    templateVars: { micro_tool_sources_dir: "/tmp/tools-root" },
    readOnly: true,
  });
  assert.equal(rtSync1.length, 2);
  const rtSkillDoc = join(runtimeDir, "motion-director", "SKILL.md");
  const rtScript = join(runtimeDir, "full-pkg", "scripts", "check.sh");
  assert.ok(existsSync(rtSkillDoc));
  assert.equal(statSync(rtSkillDoc).mode & 0o222, 0, "runtime SKILL.md should be read-only");
  if (process.platform !== "win32") {
    assert.ok((statSync(rtScript).mode & 0o100) !== 0, "runtime script should remain executable");
  }
  assert.equal(statSync(rtScript).mode & 0o222, 0, "runtime script should be read-only");
  // Re-syncing and pruning previously read-only directories succeeds without EACCES
  const rtSync2 = syncAgentRuntimeSkills(runtimeDir, [skillA], { readOnly: true });
  assert.equal(rtSync2.length, 1);
  assert.equal(existsSync(join(runtimeDir, "full-pkg")), false);

  // cleanupLegacyManagedWorkspaceSkills removes only this instance's old .keyline-managed folders and preserves user skills
  const { dir: legacyRepo } = createTemporaryDirectory(t, "keyline-legacy-cleanup-");
  syncAgentSkillsToWorkspace(legacyRepo, [skillA], { ownerId: "dev.keyline.launcher" });
  const handWritten = join(legacyRepo, ".agents", "skills", "user-own");
  mkdirSync(handWritten, { recursive: true });
  writeFileSync(join(handWritten, "SKILL.md"), "# Mine\n");
  cleanupLegacyManagedWorkspaceSkills(legacyRepo, { ownerId: "dev.keyline.launcher" });
  assert.equal(existsSync(join(legacyRepo, ".agents", "skills", "motion-director")), false);
  assert.equal(existsSync(join(handWritten, "SKILL.md")), true);

  const { dir: emptyAfterCleanup } = createTemporaryDirectory(t, "keyline-legacy-empty-");
  syncAgentSkillsToWorkspace(emptyAfterCleanup, [skillA], { ownerId: "dev.keyline.launcher" });
  cleanupLegacyManagedWorkspaceSkills(emptyAfterCleanup, { ownerId: "dev.keyline.launcher" });
  assert.equal(existsSync(join(emptyAfterCleanup, ".agents")), false, "empty .agents folder should be removed cleanly");

  // writeWorkspaceMcpConfig merges keyline + resolved external stdio & http MCP servers
  const mcpPath = join(dir, "state", "mcp.json");
  writeWorkspaceMcpConfig(
    mcpPath,
    { url: "http://127.0.0.1:9999/mcp", token: "tok", stdioBridgeCommand: "node", stdioBridgeArgs: ["bridge.mjs"] },
    [
      { id: "fs", transport: "stdio", command: "npx", args: ["-y", "fs-mcp"], env: { ROOT: "/tmp" }, enabled: true },
      { id: "remote", transport: "http", url: "https://example.com/mcp", headers: { "X-Key": "1" }, enabled: true },
    ],
  );
  const parsedMcp = JSON.parse(readFileSync(mcpPath, "utf8"));
  assert.ok(parsedMcp.mcpServers.keyline);
  assert.equal(parsedMcp.mcpServers.fs.command, "npx");
  assert.equal(parsedMcp.mcpServers.remote.url, "https://example.com/mcp");
});

test("capability approval preserves the current turn's mode and any partner edits made while waiting", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-cap-refresh-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const ws = store.workspace;
  const bridge = new LocalMcpBridge(store, {
    requestCapabilityGrant: async ({ agentId }) => {
      const profile = ws.getAgent(agentId);
      ws.upsertAgent({
        ...profile, description: "Edited while approval was open",
        executionSafetyMode: profile.name === "locked" ? "readonly" : "auto_approve",
        mcpPolicy: { ...profile.mcpPolicy, memoryWrite: true },
      });
      return { status: "approved" };
    },
  });
  onCleanup(() => bridge.close());
  for (const [name, turnMode, expected] of [
    ["auto", "auto_approve", "auto_approve"],
    ["manual", "approve_high_risk", "approve_high_risk"],
    ["locked", "auto_approve", "readonly"],
  ]) {
    const profile = ws.upsertAgent({
      name, executionSafetyMode: "workspace_write", mcpPolicy: { extensions: false, memoryWrite: false },
    });
    const { token } = await bridge.issueToken({
      runId: name, channelId: DEFAULT_CHANNEL_ID, agentId: profile.id, role: "worker",
      agent: { ...profile, executionSafetyMode: turnMode }, piHostMode: "local", taskDir: dir, cwd: dir,
    });
    const grant = bridge.grants.get(token);
    const response = await bridge.handleRpc(grant, "tools/call", {
      name: "boss_request_capability", arguments: { capability: "extensions", reason: "Enable tools" },
    });
    assert.equal(JSON.parse(response.content[0].text).granted, true);
    const saved = ws.getAgent(profile.id);
    assert.equal(saved.executionSafetyMode, name === "locked" ? "readonly" : "auto_approve");
    assert.equal(saved.description, "Edited while approval was open");
    assert.equal(saved.mcpPolicy.memoryWrite, true);
    assert.equal(grant.agent.mcpPolicy.extensions, true);
    assert.equal(grant.agent.executionSafetyMode, expected);
    bridge.refreshRunGrantAgent(name, { ...saved, executionSafetyMode: "full_auto" });
    assert.equal(grant.agent.executionSafetyMode, expected, "a later refresh must not loosen the turn");
  }
});

test("LocalMcpBridge gates partner provisioning on partnerAdmin and safely provisions skills, shared MCP, and seedFiles", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-cap-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const org = store.workspace.upsertOrganization({ name: "测试团队" });
  const workerOrg = store.workspace.upsertOrganization({ name: "普通专员工作区" });
  const adminAgent = store.workspace.upsertAgent({
    orgId: org.id,
    name: "一号伙伴",
    description: "统筹与装配",
  });
  assert.equal(adminAgent.mcpPolicy.partnerAdmin, true);

  const workerAgent = store.workspace.upsertAgent({
    orgId: workerOrg.id,
    name: "普通专员",
    description: "执行专员",
    mcpPolicy: { partnerAdmin: false },
  });
  assert.equal(workerAgent.mcpPolicy.partnerAdmin, false);

  let matterChangedCount = 0;
  const bridge = new LocalMcpBridge(store, {
    hostCall: async () => ({}),
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: () => ({}),
    requestApproval: async () => "approved",
    onMatterChanged: () => { matterChangedCount += 1; },
    listRunningAgentCounts: () => ({}),
  });
  onCleanup(() => bridge.close());

  const taskDir = join(dir, "task");
  const cwd = join(dir, "cwd");
  mkdirSync(taskDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const workerRun = store.begin({
    requestId: "cap-worker-run",
    text: "list",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: workerAgent.id,
    connection: { provider: "compatible", model: "x", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, "list");
  const workerGrant = await bridge.issueToken({
    runId: workerRun.id,
    channelId: DEFAULT_CHANNEL_ID,
    agentId: workerAgent.id,
    role: "worker",
    agent: workerAgent,
    taskDir,
    cwd,
  });

  // Non-admin worker gets skill_read in core and self-service skill/read tools in on-demand toolsets,
  // but CANNOT access skill_upsert / mcp_server_upsert / team_upsert_agent
  const workerTools = (await mcpPost(workerGrant.url, workerGrant.token, {
    jsonrpc: "2.0", id: 1, method: "tools/list",
  })).json.result.tools.map((x) => x.name);
  assert.ok(workerTools.includes("skill_read"));
  assert.ok(workerTools.includes("keyline_toolset_help"));
  assert.equal(workerTools.includes("skill_upsert"), false);
  assert.equal(workerTools.includes("mcp_server_upsert"), false);
  assert.equal(workerTools.includes("team_upsert_agent"), false);

  const workerSkillsHelp = JSON.parse((await mcpPost(workerGrant.url, workerGrant.token, {
    jsonrpc: "2.0", id: 11, method: "tools/call",
    params: { name: "keyline_toolset_help", arguments: { toolset: "skills_admin" } },
  })).json.result.content[0].text);
  const workerSkillNames = workerSkillsHelp.tools.map((t) => t.name);
  for (const allowed of ["skill_search_remote", "skill_install", "skill_bind", "skill_check_updates", "skill_sync"]) {
    assert.ok(workerSkillNames.includes(allowed), `worker should see ${allowed} in skills_admin`);
  }
  assert.equal(workerSkillNames.includes("skill_upsert"), false);

  const workerAdminHelp = JSON.parse((await mcpPost(workerGrant.url, workerGrant.token, {
    jsonrpc: "2.0", id: 12, method: "tools/call",
    params: { name: "keyline_toolset_help", arguments: { toolset: "partner_admin" } },
  })).json.result.content[0].text);
  const workerAdminNames = workerAdminHelp.tools.map((t) => t.name);
  assert.ok(workerAdminNames.includes("mcp_server_list"));
  assert.ok(workerAdminNames.includes("runtime_list_providers"));
  assert.equal(workerAdminNames.includes("mcp_server_upsert"), false);
  assert.equal(workerAdminNames.includes("team_upsert_agent"), false);

  // Worker can install a local skill package via skill_install and automatically bind & sync to its own workspace
  const dropSkill = join(dir, "drop-skill");
  mkdirSync(dropSkill, { recursive: true });
  writeFileSync(join(dropSkill, "SKILL.md"), buildSkillMarkdown({
    id: "chat-installed-skill",
    name: "对话安装技能",
    description: "由伙伴通过对话工具安装",
    instructions: "Follow steps.",
  }));
  const workerInstallRes = await mcpPost(workerGrant.url, workerGrant.token, {
    jsonrpc: "2.0", id: 101, method: "tools/call",
    params: { name: "skill_install", arguments: { target: dropSkill } },
  });
  const installPayload = JSON.parse(workerInstallRes.json.result.content[0].text);
  assert.equal(installPayload.installed, true);
  assert.equal(installPayload.boundAgentId, workerAgent.id);
  assert.ok(store.workspace.getAgent(workerAgent.id).skillIds.includes("chat-installed-skill"));
  assert.ok(installPayload.runtimeSkillPath);
  assert.ok(existsSync(installPayload.runtimeSkillPath));
  assert.equal(
    installPayload.runtimeSkillPath,
    join(resolveAgentRuntimeSkillsDir(dir, workerAgent.id), "chat-installed-skill", "SKILL.md"),
  );
  assert.equal(existsSync(join(cwd, ".agents")), false, "skill_install must not pollute user cwd with .agents/skills");

  const deniedUpsert = await mcpPost(workerGrant.url, workerGrant.token, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "team_upsert_agent", arguments: { name: "非法", description: "d", systemPrompt: "p" } },
  });
  assert.equal(deniedUpsert.json.result.isError, true);
  assert.equal(JSON.parse(deniedUpsert.json.result.content[0].text).code, "policy_denied");

  // Admin agent provisions skill + shared MCP + new specialist partner + workspace seedFiles
  const adminRun = store.begin({
    requestId: "cap-admin-run",
    text: "provision",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: adminAgent.id,
    connection: { provider: "compatible", model: "x", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, "provision");
  const adminGrant = await bridge.issueToken({
    runId: adminRun.id,
    channelId: DEFAULT_CHANNEL_ID,
    agentId: adminAgent.id,
    role: "leader",
    agent: adminAgent,
    taskDir,
    cwd,
  });

  const skillRes = await mcpPost(adminGrant.url, adminGrant.token, {
    jsonrpc: "2.0", id: 10, method: "tools/call",
    params: {
      name: "skill_upsert",
      arguments: {
        id: "motion-video-director",
        name: "代码动效与视频剪辑",
        description: "使用 Remotion、Canvas 和 ffmpeg 制作可复现的代码动效视频。",
        instructions: "## 工作流\n1. 先确定分辨率与帧率\n2. 编码生成并导出 MP4",
      },
    },
  });
  const savedSkill = JSON.parse(skillRes.json.result.content[0].text).skill;
  assert.equal(savedSkill.id, "motion-video-director");

  const mcpRes = await mcpPost(adminGrant.url, adminGrant.token, {
    jsonrpc: "2.0", id: 11, method: "tools/call",
    params: {
      name: "mcp_server_upsert",
      arguments: {
        id: "ffmpeg-helper",
        name: "FFmpeg Helper",
        transport: "stdio",
        command: "npx",
        args: ["-y", "ffmpeg-mcp"],
        env: { SECRET_KEY: "super-secret" },
      },
    },
  });
  const savedMcp = JSON.parse(mcpRes.json.result.content[0].text).server;
  assert.equal(savedMcp.id, "ffmpeg-helper");
  assert.deepEqual(savedMcp.envKeys, ["SECRET_KEY"]);
  assert.equal("env" in savedMcp, false);

  // List MCP servers never leaks raw secrets
  const mcpListRes = await mcpPost(workerGrant.url, workerGrant.token, {
    jsonrpc: "2.0", id: 12, method: "tools/call",
    params: { name: "mcp_server_list", arguments: {} },
  });
  const listedServers = JSON.parse(mcpListRes.json.result.content[0].text).servers;
  assert.equal(listedServers[0].id, "ffmpeg-helper");
  assert.equal("env" in listedServers[0], false);

  // Update primary partner with bound skill, extension whitelist, shared MCP, appearance design, and scaffold seedFiles
  const upsertRes = await mcpPost(adminGrant.url, adminGrant.token, {
    jsonrpc: "2.0", id: 13, method: "tools/call",
    params: {
      name: "team_upsert_agent",
      arguments: {
        id: adminAgent.id,
        name: "动效导演",
        description: "纯代码动效视频生成与剪辑专家",
        systemPrompt: "遵循 motion-video-director 技能规范交付 MP4 与工程源码。",
        appearance: {
          color: "orange",
          material: "vinyl",
          skin: "mofli-bean",
          eyes: "solid",
          temperament: "spry",
          accessories: ["beret", "round-glasses"],
        },
        skillIds: ["motion-video-director"],
        extensionIds: ["keyline.calculator"],
        mcpServerIds: ["ffmpeg-helper"],
        seedFiles: [
          { relativePath: "templates/intro.ts", content: "export const FPS = 30;\n" },
        ],
      },
    },
  });
  const provisioned = JSON.parse(upsertRes.json.result.content[0].text);
  assert.equal(provisioned.agent.id, adminAgent.id);
  assert.equal(provisioned.agent.name, "动效导演");
  assert.equal(provisioned.agent.avatar.color, "#f08a24");
  assert.equal(provisioned.agent.avatar.mofli?.skin?.colors?.body, "#f08a24");
  assert.equal(provisioned.agent.avatar.mofli?.skin?.variants?.material, "vinyl");
  assert.equal(provisioned.agent.avatar.mofli?.skin?.id, "mofli-bean");
  assert.ok(provisioned.agent.avatar.mofli?.attachments?.some((a) => a.type === "beret"));
  assert.equal(provisioned.appearance?.colorId, "orange");
  assert.equal(provisioned.appearance?.material, "vinyl");
  assert.deepEqual(provisioned.agent.skillIds, ["motion-video-director"]);
  assert.deepEqual(provisioned.agent.extensionIds, ["keyline.calculator"]);
  assert.deepEqual(provisioned.agent.mcpPolicy.serverIds, ["ffmpeg-helper"]);
  assert.equal(provisioned.agent.mcpPolicy.partnerAdmin, true);
  const syncedCustomSkill = provisioned.syncedSkills.find((s) => s.id === "motion-video-director");
  assert.ok(syncedCustomSkill, "expected custom bound skill to be synced");
  assert.ok(existsSync(syncedCustomSkill.path));
  assert.ok(provisioned.syncedSkills.some((s) => s.id === "keyline-micro-tools"), "expected universal built-in skills to sync automatically");
  assert.ok(provisioned.syncedSkills.some((s) => s.id === "keyline-partner-admin"), "admin partner should receive admin built-in skill");
  assert.equal(provisioned.seededFiles.length, 1);
  assert.equal(readFileSync(provisioned.seededFiles[0].path, "utf8"), "export const FPS = 30;\n");
  assert.equal(provisioned.chatLink, `keyline://agent/${provisioned.agent.id}`);
  assert.equal(provisioned.configLink, `keyline://agent/${provisioned.agent.id}/config`);
  assert.match(provisioned.cardSnippet, /^```keyline-card\n/);
  assert.ok(provisioned.cardSnippet.includes(provisioned.agent.id));
  assert.ok(matterChangedCount >= 3);

  // Calling team_upsert_agent without id in v32 updates the org's sole primary partner in-place (never spawns a second agent)
  const rosterRes = await mcpPost(adminGrant.url, adminGrant.token, {
    jsonrpc: "2.0", id: 1302, method: "tools/call",
    params: { name: "team_list_agents", arguments: {} },
  });
  const roster = JSON.parse(rosterRes.json.result.content[0].text);
  const motionRow = roster.find((row) => row.id === provisioned.agent.id);
  assert.equal(motionRow?.color, "orange");
  assert.equal(motionRow?.material, "vinyl");

  // Updating an existing partner without passing appearance preserves its designed Mofli avatar
  const preserveRes = await mcpPost(adminGrant.url, adminGrant.token, {
    jsonrpc: "2.0", id: 1303, method: "tools/call",
    params: {
      name: "team_upsert_agent",
      arguments: {
        id: provisioned.agent.id,
        name: "动效导演",
        description: "更新后的简介",
        systemPrompt: "更新后的说明。",
      },
    },
  });
  const preserved = JSON.parse(preserveRes.json.result.content[0].text);
  assert.equal(preserved.agent.avatar.mofli?.skin?.colors?.body, "#f08a24");
  assert.equal(preserved.agent.avatar.mofli?.skin?.variants?.material, "vinyl");

  // Partial update by id (appearance-only) preserves name, description, systemPrompt, skills, MCP, and existing accessories
  const restyleRes = await mcpPost(adminGrant.url, adminGrant.token, {
    jsonrpc: "2.0", id: 1304, method: "tools/call",
    params: {
      name: "team_upsert_agent",
      arguments: {
        id: provisioned.agent.id,
        appearance: {
          color: "turquoise",
          material: "ceramic",
        },
      },
    },
  });
  const restyled = JSON.parse(restyleRes.json.result.content[0].text);
  assert.equal(restyled.agent.name, "动效导演");
  assert.equal(restyled.agent.description, "更新后的简介");
  assert.equal(restyled.agent.systemPrompt, "更新后的说明。");
  assert.deepEqual(restyled.agent.skillIds, ["motion-video-director"]);
  assert.deepEqual(restyled.agent.mcpPolicy.serverIds, ["ffmpeg-helper"]);
  assert.equal(restyled.agent.avatar.color, "#2fbfa0");
  assert.equal(restyled.agent.avatar.mofli?.skin?.colors?.body, "#2fbfa0");
  assert.equal(restyled.agent.avatar.mofli?.skin?.variants?.material, "ceramic");
  assert.ok(restyled.agent.avatar.mofli?.attachments?.some((a) => a.type === "beret"));

  // Omitting id updates the sole primary partner in-place and keeps active agent count at 1
  const inPlaceRes = await mcpPost(adminGrant.url, adminGrant.token, {
    jsonrpc: "2.0", id: 1301, method: "tools/call",
    params: {
      name: "team_upsert_agent",
      arguments: {
        name: "动效导演",
        description: "更新后的简介",
        systemPrompt: "更新后的说明。",
      },
    },
  });
  const inPlace = JSON.parse(inPlaceRes.json.result.content[0].text);
  assert.equal(inPlace.agent.id, adminAgent.id);
  assert.equal(store.workspace.listAgents(false, org.id).length, 1);

  // Creating a brand-new partner without required fields still fails clearly
  const missingCreateRes = await mcpPost(adminGrant.url, adminGrant.token, {
    jsonrpc: "2.0", id: 1305, method: "tools/call",
    params: {
      name: "team_upsert_agent",
      arguments: {
        appearance: { color: "bleu", material: "fluffy" },
      },
    },
  });
  assert.match(missingCreateRes.json.error.message, /不能为空/);

  // Path traversal in seedFiles is rejected
  const badSeed = await mcpPost(adminGrant.url, adminGrant.token, {
    jsonrpc: "2.0", id: 14, method: "tools/call",
    params: {
      name: "team_upsert_agent",
      arguments: {
        id: provisioned.agent.id,
        name: "动效导演",
        description: "d",
        systemPrompt: "p",
        seedFiles: [{ relativePath: "../escape.txt", content: "nope" }],
      },
    },
  });
  assert.match(badSeed.json.error.message, /上级目录|越出/);

  // Helper sanity: buildSkillMarkdown produces valid frontmatter
  const md = buildSkillMarkdown({
    id: "test-skill",
    name: "测试技能",
    description: "一句话说明",
    instructions: "# 正文",
  });
  assert.match(md, /^---\nname: "test-skill"\n/);
  assert.match(md, /display-name: "测试技能"/);
});

test("runtime_list_providers and team_upsert_agent support inspecting models, switching engines, and clearing stale model overrides", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-cap-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const codexProvider = store.workspace.upsertProvider({
    id: "rt:codex",
    name: "Codex CLI",
    kind: "cli_process",
    preset: "codex",
    command: "/bin/echo",
    available: true,
    detectedVersion: "0.118.0",
  });
  const agyProvider = store.workspace.upsertProvider({
    id: "rt:agy",
    name: "Antigravity CLI",
    kind: "cli_process",
    preset: "agy",
    command: "/bin/echo",
    available: true,
    detectedVersion: "1.5.30",
  });
  store.workspace.upsertProvider({
    id: "rt:gemini",
    name: "Gemini CLI",
    kind: "cli_process",
    preset: "gemini",
    command: "gemini",
    available: false,
  });

  const adminAgent = store.workspace.upsertAgent({
    name: "幕僚长",
    description: "统筹组织",
    systemPrompt: "你是幕僚长。",
    runtimeProviderId: codexProvider.id,
    runtimeOverride: { model: "gpt-5.4" },
    mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: true, extensions: true, partnerAdmin: true },
  });
  const workerAgent = store.workspace.upsertAgent({
    name: "后端研发",
    description: "负责后端代码",
    systemPrompt: "你是后端研发。",
    runtimeProviderId: codexProvider.id,
    runtimeOverride: { model: "gpt-5.4" },
    mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: true, extensions: true, partnerAdmin: false },
  });

  const bridge = new LocalMcpBridge(store, {
    listRunningAgentCounts: () => ({}),
    listRuntimeModels: async (providerId) => {
      if (providerId === "rt:agy") {
        return {
          providerId,
          source: "live_cli",
          configuredDefault: "gemini-4-neon-high",
          models: [
            { id: "gemini-4-neon-high", displayName: "Gemini 4 Neon (High)", isDefault: true },
            { id: "gemini-4-neon-xhigh", displayName: "Gemini 4 Neon (XHigh)" },
          ],
        };
      }
      return {
        providerId,
        source: "live_cli",
        configuredDefault: "gpt-5.4",
        models: [{ id: "gpt-5.4", displayName: "GPT-5.4", isDefault: true }],
      };
    },
    getRuntimeQuickHealth: (provider) => ({
      providerId: provider.id,
      providerName: provider.name,
      preset: provider.preset,
      status: provider.available ? "ok" : "unavailable",
    }),
  });
  onCleanup(() => bridge.close());

  const run = store.begin({
    requestId: "rt-mcp-switch-1",
    text: "switch runtimes",
    channelId: DEFAULT_CHANNEL_ID,
    agentId: adminAgent.id,
    connection: { provider: "compatible", model: "x", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, "switch runtimes");
  const grant = await bridge.issueToken({
    runId: run.id,
    channelId: DEFAULT_CHANNEL_ID,
    agentId: adminAgent.id,
    role: "leader",
    agent: adminAgent,
    taskDir: join(dir, "task"),
    cwd: join(dir, "cwd"),
  });

  // 1. runtime_list_providers lists available engines with live models by default
  const listRes = await mcpPost(grant.url, grant.token, {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "runtime_list_providers", arguments: {} },
  });
  const listData = JSON.parse(listRes.json.result.content[0].text);
  assert.equal(listData.availableCount, 2);
  assert.equal(listData.providers.length, 2);
  const agyInfo = listData.providers.find((p) => p.id === "rt:agy");
  assert.ok(agyInfo);
  assert.equal(agyInfo.configuredDefaultModel, "gemini-4-neon-high");
  assert.ok(agyInfo.models.some((m) => m.id === "gemini-4-neon-xhigh" && m.displayName === "Gemini 4 Neon (XHigh)"));

  // 2. Filter by preset / name substring works even for unavailable providers
  const filterRes = await mcpPost(grant.url, grant.token, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "runtime_list_providers", arguments: { providerId: "agy" } },
  });
  const filterData = JSON.parse(filterRes.json.result.content[0].text);
  assert.deepEqual(filterData.providers.map((p) => p.id), ["rt:agy"]);

  // 3. team_list_agents exposes current runtimeProviderId & model override
  const beforeRoster = JSON.parse((await mcpPost(grant.url, grant.token, {
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "team_list_agents", arguments: {} },
  })).json.result.content[0].text);
  const workerBefore = beforeRoster.find((a) => a.id === workerAgent.id);
  assert.equal(workerBefore.runtimeProviderId, "rt:codex");
  assert.equal(workerBefore.model, "gpt-5.4");

  // 4. Switch worker to rt:agy + gemini-4-neon-xhigh via partial team_upsert_agent (legacy fallback input is ignored)
  const switchRes = await mcpPost(grant.url, grant.token, {
    jsonrpc: "2.0", id: 4, method: "tools/call",
    params: {
      name: "team_upsert_agent",
      arguments: {
        id: workerAgent.id,
        runtimeProviderId: agyProvider.id,
        model: "gemini-4-neon-xhigh",
        fallbackRuntimeProviderIds: [codexProvider.id, agyProvider.id],
      },
    },
  });
  const switched = JSON.parse(switchRes.json.result.content[0].text);
  assert.equal(switched.runtimeProviderId, "rt:agy");
  assert.equal(switched.model, "gemini-4-neon-xhigh");
  assert.equal(switched.fallbackRuntimeProviderIds, undefined);
  assert.equal(switched.agent.name, "后端研发");
  assert.equal(switched.agent.systemPrompt, "你是后端研发。");

  // 5. Read-back via team_list_agents confirms the new engine and model
  const afterRoster = JSON.parse((await mcpPost(grant.url, grant.token, {
    jsonrpc: "2.0", id: 5, method: "tools/call",
    params: { name: "team_list_agents", arguments: {} },
  })).json.result.content[0].text);
  const workerAfter = afterRoster.find((a) => a.id === workerAgent.id);
  assert.equal(workerAfter.runtimeProviderId, "rt:agy");
  assert.equal(workerAfter.model, "gemini-4-neon-xhigh");
  assert.equal(workerAfter.fallbackRuntimeProviderIds, undefined);

  // 6. Switching runtimeProviderId without specifying model clears stale model override from previous engine
  const clearModelRes = await mcpPost(grant.url, grant.token, {
    jsonrpc: "2.0", id: 6, method: "tools/call",
    params: {
      name: "team_upsert_agent",
      arguments: {
        id: workerAgent.id,
        runtimeProviderId: codexProvider.id,
      },
    },
  });
  const cleared = JSON.parse(clearModelRes.json.result.content[0].text);
  assert.equal(cleared.runtimeProviderId, "rt:codex");
  assert.equal(cleared.model, undefined);
  assert.equal(cleared.agent.runtimeOverride, undefined);

  // 7. Unknown runtimeProviderId fails clearly with guidance to call runtime_list_providers
  const badProviderRes = await mcpPost(grant.url, grant.token, {
    jsonrpc: "2.0", id: 7, method: "tools/call",
    params: {
      name: "team_upsert_agent",
      arguments: {
        id: workerAgent.id,
        runtimeProviderId: "rt:nonexistent",
      },
    },
  });
  assert.match(badProviderRes.json.error.message, /runtime_list_providers/);
});

test("any specialist partner in foreground chat can launch a background Matter via matter_create", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-cap-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const org = store.workspace.upsertOrganization({ name: "视频工作室" });
  const motionDirector = store.workspace.upsertAgent({
    orgId: org.id,
    name: "动效导演",
    description: "纯代码动效与视频剪辑",
  });

  const soloOrg = store.workspace.upsertOrganization({ name: "独立画师空间" });
  const soloSpecialist = store.workspace.upsertAgent({
    orgId: soloOrg.id,
    name: "独立画师",
    description: "独立出图",
    mcpPolicy: { team: false },
  });

  const createdTasks = [];
  const bridge = new LocalMcpBridge(store, {
    hostCall: async () => ({}),
    onTaskCreated: (taskId, channelId) => { createdTasks.push({ taskId, channelId }); },
    onMailSent: () => {},
    onSubmitReview: () => ({}),
    requestApproval: async () => "approved",
    listRunningAgentCounts: () => ({}),
  });
  onCleanup(() => bridge.close());

  const dmChannel = store.workspace.ensureAgentDirectChannel(motionDirector);
  const taskDir = join(dir, "task-dir");
  const cwd = join(dir, "cwd");
  mkdirSync(taskDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const fgRun = store.begin({
    requestId: "motion-fg-chat",
    text: "给我的频道做一个 5 秒竖屏片头",
    channelId: dmChannel.id,
    agentId: motionDirector.id,
    connection: { provider: "compatible", model: "x", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
  }, "给我的频道做一个 5 秒竖屏片头");

  const fgGrant = await bridge.issueToken({
    runId: fgRun.id,
    channelId: dmChannel.id,
    agentId: motionDirector.id,
    role: "worker",
    agent: motionDirector,
    taskDir,
    cwd,
  });

  // 1. Non-secretary specialist gets matter_create in foreground chat
  const tools = (await mcpPost(fgGrant.url, fgGrant.token, {
    jsonrpc: "2.0", id: 1, method: "tools/list",
  })).json.result.tools.map((x) => x.name);
  assert.ok(tools.includes("matter_create"));

  // 2. Calling matter_create without ownerAgentId defaults to the specialist itself
  const createRes = await mcpPost(fgGrant.url, fgGrant.token, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: {
      name: "matter_create",
      arguments: {
        title: "制作 5 秒竖屏频道片头",
        brief: "生成 1080x1920 30fps 5 秒代码动效片头，交付 MP4 成片与可编辑工程。",
        bossSummary: "正在由动效导演制作 5 秒竖屏片头",
      },
    },
  });
  const created = JSON.parse(createRes.json.result.content[0].text);
  assert.equal(created.ownerAgentId, motionDirector.id);
  assert.equal(created.ownerName, "动效导演");
  assert.equal(created.taskLink, `keyline://task/${created.matterId}`);
  assert.equal(created.ownerChatLink, `keyline://agent/${motionDirector.id}`);
  assert.equal(createdTasks.length, 1);

  // 3. Alias secretary_create_matter also creates a background Matter on the primary partner
  const delegatedRes = await mcpPost(fgGrant.url, fgGrant.token, {
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: {
      name: "secretary_create_matter",
      arguments: {
        title: "规划季度内容日历",
        brief: "整理未来 12 周视频选题与排期。",
      },
    },
  });
  const delegated = JSON.parse(delegatedRes.json.result.content[0].text);
  assert.equal(delegated.ownerAgentId, motionDirector.id);

  // 4. Even a partner with team=false can start a background Matter for itself
  const soloDmChannel = store.workspace.ensureAgentDirectChannel(soloSpecialist);
  const soloGrant = await bridge.issueToken({
    runId: fgRun.id,
    channelId: soloDmChannel.id,
    agentId: soloSpecialist.id,
    role: "worker",
    agent: soloSpecialist,
    taskDir,
    cwd,
  });
  const soloRes = await mcpPost(soloGrant.url, soloGrant.token, {
    jsonrpc: "2.0", id: 4, method: "tools/call",
    params: {
      name: "matter_create",
      arguments: {
        title: "绘制封面图",
        brief: "生成 3 版频道封面方案",
      },
    },
  });
  const soloCreated = JSON.parse(soloRes.json.result.content[0].text);
  assert.equal(soloCreated.ownerAgentId, soloSpecialist.id);

  // 5. Inside a background task (grant.taskId set), matter_create is NOT exposed to avoid recursion
  const bgGrant = await bridge.issueToken({
    runId: fgRun.id,
    channelId: dmChannel.id,
    agentId: motionDirector.id,
    taskId: created.matterId,
    rootTaskId: created.matterId,
    role: "leader",
    agent: motionDirector,
    taskDir,
    cwd,
  });
  const bgTools = (await mcpPost(bgGrant.url, bgGrant.token, {
    jsonrpc: "2.0", id: 5, method: "tools/list",
  })).json.result.tools.map((x) => x.name);
  assert.equal(bgTools.includes("matter_create"), false);

  const reference = formatWorkbenchReference("wref_c3d381b1-0a47-449b-9894-497c302dcc73", "分镜");
  const privateText = "对照附件里的分镜顺序制作竖版片头\n\n" + reference;
  const partnerChat = store.begin({
    requestId: "private-chat-handoff",
    text: privateText,
    channelId: dmChannel.id,
    agentId: motionDirector.id,
    attachments: [{ name: "shot-list.txt", mimeType: "text/plain", base64: Buffer.from("原始分镜").toString("base64") }],
    connection: { provider: "compatible", model: "x", apiKey: null },
  }, privateText);
  const scopedGrant = await bridge.issueToken({
    runId: partnerChat.id,
    channelId: dmChannel.id,
    agentId: motionDirector.id,
    role: "worker",
    agent: { ...motionDirector, executionSafetyMode: "readonly" },
    privateChatTaskRouting: { executionSafetyMode: "workspace_write", runtimeProviderId: "rt:test" },
    taskDir,
    cwd,
  });
  const scopedTools = (await mcpPost(scopedGrant.url, scopedGrant.token, {
    jsonrpc: "2.0", id: 6, method: "tools/list",
  })).json.result.tools.map(tool => tool.name);
  for (const name of ["matter_create", "boss_ask_decision", "artifact_read"]) assert.ok(scopedTools.includes(name), name);
  for (const name of ["keyline_run_tool", "matter_doc_write", "async_command_start", "artifact_publish"]) {
    assert.ok(!scopedTools.includes(name), name);
  }
  const call = (id, name, args) => mcpPost(scopedGrant.url, scopedGrant.token, {
    jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args },
  });
  const rejection = await call(7, "keyline_run_tool", { toolId: "any" });
  assert.equal(rejection.json.result.isError, true);
  assert.equal(JSON.parse(rejection.json.result.content[0].text).code, "policy_denied");
  const otherOrg = store.workspace.upsertOrganization({ name: "另一空间" });
  const otherPartner = store.workspace.upsertAgent({ orgId: otherOrg.id, name: "其他伙伴" });
  const args = { title: "制作片头", brief: "交付 MP4 和可编辑文件\n\n" + reference };
  // In v32 single-partner mode, passing a foreign ownerAgentId never leaks cross-org; it always routes to this workspace's primary partner.
  const received = await call(8, "matter_create", { ...args, ownerAgentId: otherPartner.id });
  const handoff = JSON.parse(received.json.result.content[0].text);
  assert.equal(handoff.ownerAgentId, motionDirector.id);
  assert.notEqual(handoff.ownerAgentId, otherPartner.id);
  assert.equal(handoff.taskLink, `keyline://task/${handoff.matterId}`);
  const task = store.background.task(handoff.matterId);
  assert.equal(task.sourceRunId, partnerChat.id);
  assert.equal(task.sourceMessageId, partnerChat.userId);
  assert.deepEqual(task.attachmentIds, partnerChat.artifacts.map(({ id }) => id));
  assert.match(task.text, /对照附件里的分镜顺序制作竖版片头/);
  assert.match(task.text, /交付 MP4 和可编辑文件/);
  assert.doesNotMatch(task.text, /工作台引用|wref_/);
  assert.equal(task.executionSafetyMode, "workspace_write");
  assert.equal(task.runtimeProviderId, "rt:test");
  const repeated = await call(10, "matter_create", args);
  const reused = JSON.parse(repeated.json.result.content[0].text);
  assert.equal(reused.matterId, handoff.matterId);
  assert.equal(reused.reused, true);
  assert.equal(createdTasks.filter(item => item.taskId === task.id).length, 1);
});
