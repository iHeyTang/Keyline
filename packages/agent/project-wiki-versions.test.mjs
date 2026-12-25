import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { buildMcpCatalogForGrant } from "./mcp/tool-catalog.ts";
import { normalizeCanonicalToolInvocation } from "./mcp/toolset-registry.ts";
import { handleWorkspaceMcpTool } from "./mcp/handlers-workspace.ts";
import { ensureProjectWikiScaffold, readProjectWikiFile, resolveProjectWikiRoot } from "./project-wiki.ts";
import { applyProjectWikiCuratorOperations, curateProjectWikiWithCompleter } from "./project-wiki-curator.ts";
import { AgentEngine } from "./engine.ts";
import { remoteWorkspaceArgs } from "./remote-workspace.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

function setupOrgAndProject(store) {
  const org = store.workspace.upsertOrganization({ name: "WikiVer Org" });
  const agent = store.workspace.upsertAgent({
    orgId: org.id,
    name: "架构师",
    description: "架构设计伙伴",
    mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: true },
  });
  const project = store.workspace.upsertProject({
    orgId: org.id,
    name: "Core App",
    description: "核心应用",
    defaultAgentId: agent.id,
  });
  const orgWsDir = store.orgWorkspaceRoot(project.orgId);
  const scaffold = ensureProjectWikiScaffold(orgWsDir, project);
  if (scaffold.createdAgents) {
    store.wikiVersions.recordInitialScaffold(orgWsDir, project);
  }
  return { org, agent, project, orgWsDir };
}

test("atomic revisions, external edit auto-baseline, optimistic lock, diff, trace, and rollbacks", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-wiki-ver-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const { agent, project, orgWsDir } = setupOrgAndProject(store);
  const { path: wikiRoot } = resolveProjectWikiRoot(orgWsDir, project);

  // v1 was recorded for initial AGENTS.md
  assert.equal(store.wikiVersions.getLatestProjectSeq(project.id), 1);

  // v2: User creates wiki/decisions.md (L3, locks H2 headings)
  const v2 = store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{
      op: "write_text",
      relativePath: "wiki/decisions.md",
      content: "# 关键决策\n\n## OAuth 回调\n- 使用 `/auth/v1/callback`\n\n## 数据库\n- 使用 SQLite WAL\n",
    }],
    provenance: { actorType: "user", reason: "初始化决策记录" },
  });
  assert.equal(v2.ok, true);
  assert.equal(v2.changed, true);
  assert.equal(v2.revision?.seq, 2);
  assert.equal(v2.revision?.trustLevel, 3);
  assert.deepEqual(store.wikiVersions.getFileHead(project.id, "wiki/decisions.md")?.lockedHeadings, ["OAuth 回调", "数据库"]);

  // Simulate an external editor (e.g., Obsidian) modifying wiki/decisions.md directly on disk
  writeFileSync(
    join(wikiRoot, "wiki/decisions.md"),
    "# 关键决策\n\n## OAuth 回调\n- 使用 `/auth/v1/callback`（桌面和 Web 共用）\n\n## 数据库\n- 使用 SQLite WAL\n",
    "utf8",
  );

  // v3 (auto external baseline) + v4 (agent update from matter_1)
  const v4 = store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{
      op: "write_text",
      relativePath: "wiki/decisions.md",
      content: "# 关键决策\n\n## OAuth 回调\n- 改为 `/auth/v2/callback`（支持 PKCE）\n\n## 数据库\n- 使用 SQLite WAL\n",
    }],
    provenance: {
      actorType: "agent",
      actorId: agent.id,
      matterId: "matter_1",
      reason: "OAuth 升级到 PKCE 回调路径",
    },
  });
  assert.equal(v4.ok, true);
  assert.equal(v4.externalBaselineRevision?.actorType, "external");
  assert.equal(v4.externalBaselineRevision?.seq, 3);
  assert.equal(v4.revision?.seq, 4);
  assert.equal(v4.revision?.matterId, "matter_1");
  assert.deepEqual(v4.revision?.changes[0]?.affectedHeadings, ["OAuth 回调"]);

  // Optimistic lock rejection when passing stale baseRevision=2
  const staleAttempt = store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{
      op: "write_text",
      relativePath: "wiki/decisions.md",
      content: "# stale overwrite",
      baseRevision: 2,
    }],
    provenance: { actorType: "agent", actorId: agent.id, matterId: "matter_2", reason: "过期写入" },
  });
  assert.equal(staleAttempt.ok, false);
  assert.equal(staleAttempt.conflict, true);
  assert.equal(staleAttempt.conflicts?.[0]?.currentSeq, 4);
  assert.match(staleAttempt.conflicts?.[0]?.diffSinceBase ?? "", /\/auth\/v2\/callback/);

  // Historical read at v2 and v3
  const atV2 = store.wikiVersions.readFileAtRevision(project.id, "wiki/decisions.md", 2);
  assert.equal(atV2.resolvedSeq, 2);
  assert.match(atV2.content ?? "", /\/auth\/v1\/callback/);
  assert.doesNotMatch(atV2.content ?? "", /PKCE/);

  const atV3 = store.wikiVersions.readFileAtRevision(project.id, "wiki/decisions.md", 3);
  assert.equal(atV3.resolvedSeq, 3);
  assert.match(atV3.content ?? "", /桌面和 Web 共用/);

  // Diff v2 -> v4
  const diff = store.wikiVersions.diffRevisions({
    orgWorkspaceDir: orgWsDir,
    project,
    relativePath: "wiki/decisions.md",
    fromRevision: 2,
    toRevision: 4,
  });
  assert.equal(diff.fromSeq, 2);
  assert.equal(diff.toSeq, 4);
  assert.match(diff.unified, /-\- 使用 `\/auth\/v1\/callback`/);
  assert.match(diff.unified, /\+- 改为 `\/auth\/v2\/callback`/);

  // Trace rule evolution across revisions
  const traceHits = store.wikiVersions.traceRule({
    projectId: project.id,
    query: "OAuth 回调",
    relativePath: "wiki/decisions.md",
  });
  assert.equal(traceHits.length, 3);
  assert.deepEqual(
    traceHits.map((h) => [h.seq, h.changeKind, h.actorType]),
    [
      [4, "modified", "agent"],
      [3, "modified", "external"],
      [2, "introduced", "user"],
    ],
  );
  assert.equal(traceHits[0]?.matterId, "matter_1");

  // Rename file and verify historical read still resolves pre-rename versions
  const v5 = store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "rename", fromPath: "wiki/decisions.md", toPath: "wiki/adr-decisions.md" }],
    provenance: { actorType: "user", reason: "规范命名" },
  });
  assert.equal(v5.revision?.seq, 5);
  const preRenameRead = store.wikiVersions.readFileAtRevision(project.id, "wiki/adr-decisions.md", 2);
  assert.equal(preRenameRead.resolvedSeq, 2);
  assert.match(preRenameRead.content ?? "", /\/auth\/v1\/callback/);

  // Rollback single file to v3
  const rb = store.wikiVersions.rollbackFile({
    orgWorkspaceDir: orgWsDir,
    project,
    relativePath: "wiki/adr-decisions.md",
    targetSeq: 3,
  });
  assert.equal(rb.ok, true);
  assert.equal(rb.revision?.actorType, "rollback");
  assert.equal(rb.revision?.rollbackOfSeq, 3);
  assert.match(readProjectWikiFile(orgWsDir, project, "wiki", "wiki/adr-decisions.md").content, /桌面和 Web 共用/);
});

test("matter rollback detects later conflicts and restores cleanly when unconflicted", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-wiki-ver-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const { agent, project, orgWsDir } = setupOrgAndProject(store);
  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/arch.md", content: "# Arch\n\n## Core\n- v1\n" }],
    provenance: { actorType: "user", reason: "init" },
  });

  // matter_bad modifies wiki/arch.md and creates wiki/bad.md
  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [
      { op: "write_text", relativePath: "wiki/arch.md", content: "# Arch\n\n## Core\n- wrong assumption\n" },
      { op: "write_text", relativePath: "wiki/bad.md", content: "# Bad Doc\n- hallucinated\n" },
    ],
    provenance: { actorType: "agent", actorId: agent.id, matterId: "matter_bad", reason: "错误结论" },
  });

  // Another later revision modifies wiki/arch.md -> should cause rollback conflict unless forced
  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/arch.md", content: "# Arch\n\n## Core\n- later edit\n" }],
    provenance: { actorType: "user", reason: "用户补充" },
  });

  const blocked = store.wikiVersions.rollbackMatter({
    orgWorkspaceDir: orgWsDir,
    project,
    matterId: "matter_bad",
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.conflicts.length, 1);
  assert.equal(blocked.conflicts[0]?.relativePath, "wiki/arch.md");

  // Force rollback restores wiki/arch.md to pre-matter state and deletes wiki/bad.md
  const forced = store.wikiVersions.rollbackMatter({
    orgWorkspaceDir: orgWsDir,
    project,
    matterId: "matter_bad",
    force: true,
  });
  assert.equal(forced.ok, true);
  assert.equal(forced.revision?.actorType, "rollback");
  assert.match(readProjectWikiFile(orgWsDir, project, "wiki", "wiki/arch.md").content, /- v1/);
  assert.throws(() => readProjectWikiFile(orgWsDir, project, "wiki", "wiki/bad.md"));
});

test("binary assets use meta_only blobs and curator commits atomically", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-wiki-ver-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const { project, orgWsDir } = setupOrgAndProject(store);
  const binSrc = join(dir, "sample.pdf");
  writeFileSync(binSrc, Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]));

  const savedAsset = store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "save_asset", sourceAbsolutePath: binSrc, relativePath: "files/specs/sample.pdf" }],
    provenance: { actorType: "user", reason: "归档规范 PDF" },
  });
  assert.equal(savedAsset.ok, true);
  assert.equal(savedAsset.savedFiles[0]?.relativePath, "files/specs/sample.pdf");
  const histAsset = store.wikiVersions.readFileAtRevision(project.id, "files/specs/sample.pdf", savedAsset.revision.seq);
  assert.equal(histAsset.isMetaOnly, true);
  assert.equal(histAsset.deleted, false);

  // Curator multi-operation pass commits 1 atomic revision including AGENTS.md link update
  const curated = applyProjectWikiCuratorOperations({
    orgWorkspaceDir: orgWsDir,
    project,
    operations: [
      {
        op: "upsert_section",
        relativePath: "wiki/runbook.md",
        pageTitle: "开发手册",
        sectionHeading: "构建命令",
        content: "- 运行 `npm run build` 验证构建",
      },
      {
        op: "append_bullets",
        relativePath: "wiki/runbook.md",
        sectionHeading: "常见问题",
        bullets: ["遇到锁超时检查 WAL"],
      },
    ],
    versionStore: store.wikiVersions,
    provenance: { matterId: "matter_curate_1", reason: "自动提炼构建规范" },
  });
  assert.equal(curated.changed, true);
  assert.equal(curated.revision?.actorType, "curator");
  assert.equal(curated.revision?.matterId, "matter_curate_1");
  const changedPaths = curated.revision?.changes.map((c) => c.relativePath).sort();
  assert.deepEqual(changedPaths, ["AGENTS.md", "wiki/runbook.md"]);
  assert.match(readFileSync(join(resolveProjectWikiRoot(orgWsDir, project).path, "AGENTS.md"), "utf8"), /wiki\/runbook\.md/);
});

test("MCP project_wiki_write (patch + optimistic lock), project_wiki_read(revision), and project_wiki_history work end-to-end", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-wiki-ver-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const { agent, project } = setupOrgAndProject(store);
  const channel = store.workspace.ensureAgentDirectChannel(agent);
  const rootTask = store.createBackgroundTask({
    orgId: project.orgId,
    projectId: project.id,
    requestId: "req-mcp-wiki-1",
    title: "完善架构文档",
    text: "更新架构文档并追溯历史",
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
    runId: "run-1",
    channelId: channel.id,
    agentId: agent.id,
    role: "leader",
    agent,
    cwd: dir,
    taskDir: dir,
    taskId: rootTask.id,
    rootTaskId: rootTask.id,
    externalTrustScope: "owner",
    hotContext: { project: true, unlockedToolsets: [] },
  };

  // Verify project_wiki_history is hot-exposed inside a project task
  const catalog = buildMcpCatalogForGrant(grant, ctx);
  const exposedNames = new Set(catalog.exposedTools.map((tool) => tool.name));
  assert.ok(exposedNames.has("project_wiki_read"));
  assert.ok(exposedNames.has("project_wiki_write"));
  assert.ok(exposedNames.has("project_wiki_history"));

  async function callTool(name, args) {
    const normalized = normalizeCanonicalToolInvocation(grant, name, args);
    return handleWorkspaceMcpTool(ctx, grant, normalized.handlerToolName, normalized.handlerArgs);
  }

  // 1. Write initial doc via MCP
  const w1 = await callTool("project_wiki_write", {
    relativePath: "wiki/api.md",
    content: "# API 规范\n\n## 认证\n- 使用 Bearer Token\n",
    reason: "建立初始 API 认证规范",
  });
  assert.equal(w1.saved, true);
  assert.equal(w1.revision, 2);

  // 2. Patch a single section with baseRevision=2
  const w2 = await callTool("project_wiki_write", {
    relativePath: "wiki/api.md",
    mode: "upsert_section",
    sectionHeading: "认证",
    content: "- 使用 Short-lived JWT + Refresh Cookie",
    baseRevision: 2,
    reason: "升级认证方式为 JWT",
  });
  assert.equal(w2.saved, true);
  assert.equal(w2.revision, 3);

  // 3. Stale write with baseRevision=2 gets structured conflict instead of clobbering
  const wConflict = await callTool("project_wiki_write", {
    relativePath: "wiki/api.md",
    content: "# overwritten",
    baseRevision: 2,
    reason: "stale attempt",
  });
  assert.equal(wConflict.saved, false);
  assert.equal(wConflict.conflict, true);
  assert.equal(wConflict.conflicts[0].currentSeq, 3);

  // 4. Read historical v2 vs latest
  const oldDoc = await callTool("project_wiki_read", { relativePath: "wiki/api.md", revision: 2 });
  assert.match(oldDoc.content, /Bearer Token/);
  const latestDoc = await callTool("project_wiki_read", { relativePath: "wiki/api.md" });
  assert.equal(latestDoc.currentRevision, 3);
  assert.match(latestDoc.content, /Short-lived JWT/);

  // 5. History log, diff, trace via composite project_wiki_history
  const log = await callTool("project_wiki_history", { action: "log", relativePath: "wiki/api.md" });
  assert.equal(log.revisions.length, 2);
  assert.equal(log.revisions[0].matterId, rootTask.id);
  assert.equal(log.revisions[0].reason, "升级认证方式为 JWT");

  const diff = await callTool("project_wiki_history", {
    action: "diff",
    relativePath: "wiki/api.md",
    fromRevision: 2,
    toRevision: 3,
  });
  assert.match(diff.unified, /- 使用 Bearer Token/);
  assert.match(diff.unified, /\+- 使用 Short-lived JWT/);

  const trace = await callTool("project_wiki_history", {
    action: "trace",
    query: "认证",
    relativePath: "wiki/api.md",
  });
  assert.equal(trace.hits.length, 2);
  assert.equal(trace.hits[0].changeKind, "modified");
  assert.equal(trace.hits[1].changeKind, "introduced");
});

test("L1 curator cannot overwrite L3 locked headings and diverts to staged proposal, while appending new section succeeds", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-wiki-ver-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const { project, orgWsDir } = setupOrgAndProject(store);
  // User authors L3 doc with locked heading "认证红线"
  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{
      op: "write_text",
      relativePath: "wiki/decisions.md",
      content: "# 关键决策\n\n## 认证红线\n- 强制使用 PKCE，禁止隐式流\n",
    }],
    provenance: { actorType: "user", reason: "老板敲定认证红线" },
  });

  // L1 curator attempts to modify locked "认证红线" -> diverted to stageProposal
  const staged = [];
  const blockedPass = applyProjectWikiCuratorOperations({
    orgWorkspaceDir: orgWsDir,
    project,
    operations: [{
      op: "upsert_section",
      relativePath: "wiki/decisions.md",
      sectionHeading: "认证红线",
      content: "- 临时放宽为隐式流",
    }],
    versionStore: store.wikiVersions,
    provenance: { matterId: "matter_auto_1", reason: "自动提炼变更" },
    stageProposal: (p) => staged.push(p),
  });
  assert.equal(blockedPass.changed, false);
  assert.deepEqual(blockedPass.stagedPaths, ["wiki/decisions.md"]);
  assert.equal(staged.length, 1);
  assert.deepEqual(staged[0].conflictedHeadings, ["认证红线"]);
  assert.match(staged[0].unifiedDiff, /强制使用 PKCE/);
  // Disk remains untouched!
  assert.match(readProjectWikiFile(orgWsDir, project, "wiki", "wiki/decisions.md").content, /强制使用 PKCE/);

  // L1 curator appending a brand-new unlocked H2 section succeeds directly
  const safePass = applyProjectWikiCuratorOperations({
    orgWorkspaceDir: orgWsDir,
    project,
    operations: [{
      op: "upsert_section",
      relativePath: "wiki/decisions.md",
      sectionHeading: "日志约定",
      content: "- 结构化 JSON 输出到 stderr",
    }],
    versionStore: store.wikiVersions,
    provenance: { matterId: "matter_auto_2", reason: "补充日志约定" },
    stageProposal: (p) => staged.push(p),
  });
  assert.equal(safePass.changed, true);
  assert.equal(staged.length, 1);
  const finalContent = readProjectWikiFile(orgWsDir, project, "wiki", "wiki/decisions.md").content;
  assert.match(finalContent, /强制使用 PKCE/);
  assert.match(finalContent, /结构化 JSON 输出/);
});

test("auditWikiHealth surfaces broken links, duplicate headings, and L3 stats; export/import revision log is idempotent", (t) => {
  const fixtureA = createTemporaryDirectory(t, "keyline-wiki-audit-a-");
  const storeA = new AgentStore(fixtureA.dir);
  fixtureA.onCleanup(() => storeA.close());
  const fixtureB = createTemporaryDirectory(t, "keyline-wiki-audit-b-");
  const storeB = new AgentStore(fixtureB.dir);
  fixtureB.onCleanup(() => storeB.close());

  const { project: projA, orgWsDir: wsA } = setupOrgAndProject(storeA);
  const { project: projB } = setupOrgAndProject(storeB);

  storeA.wikiVersions.applyChangeset({
    orgWorkspaceDir: wsA,
    project: projA,
    mutations: [
      {
        op: "write_text",
        relativePath: "wiki/a.md",
        content: "# 文档 A\n\n## 部署流程\n- 参见 [[wiki/missing-doc.md|缺失文档]]\n",
      },
      {
        op: "write_text",
        relativePath: "wiki/b.md",
        content: "# 文档 B\n\n## 部署流程\n- 另一套部署说明\n",
      },
    ],
    provenance: { actorType: "user", reason: "初始化 A/B" },
  });

  const audit = storeA.wikiVersions.auditWikiHealth(wsA, projA);
  assert.equal(audit.brokenLinks.length, 1);
  assert.equal(audit.brokenLinks[0]?.targetRef, "wiki/missing-doc.md");
  assert.equal(audit.duplicateHeadings.length, 1);
  assert.equal(audit.duplicateHeadings[0]?.heading, "部署流程");
  assert.ok(audit.lockedL3Docs >= 2);
  assert.ok(audit.recommendations.length >= 2);

  // Portable revision log export/import idempotency
  const exported = storeA.wikiVersions.exportRevisionLog(projA.id, 50);
  assert.ok(exported.length >= 2);
  const firstImport = storeB.wikiVersions.importRevisionLog(projB.id, exported);
  assert.equal(firstImport.importedRevisions, exported.length);
  assert.equal(firstImport.skippedExisting, 0);
  const secondImport = storeB.wikiVersions.importRevisionLog(projB.id, exported);
  assert.equal(secondImport.importedRevisions, 0);
  assert.equal(secondImport.skippedExisting, exported.length);
});

test("first-time external baseline is L1 (unlocked), while subsequent external edits lock only touched headings", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-wiki-ver-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const { project, orgWsDir } = setupOrgAndProject(store);
  const { path: wikiRoot } = resolveProjectWikiRoot(orgWsDir, project);
  mkdirSync(join(wikiRoot, "wiki"), { recursive: true });
  writeFileSync(
    join(wikiRoot, "wiki/legacy-arch.md"),
    "# 架构总览\n\n## 核心模块\n- 初版模块说明\n\n## 接口约定\n- 统一使用 JSON-RPC\n",
    "utf8",
  );

  const initialRev = store.wikiVersions.ensureExternalBaseline(orgWsDir, project, ["wiki/legacy-arch.md"]);
  assert.equal(initialRev?.actorType, "external");
  assert.equal(initialRev?.trustLevel, 1);
  const headAfterInit = store.wikiVersions.getFileHead(project.id, "wiki/legacy-arch.md");
  assert.equal(headAfterInit?.trustLevel, 1);
  assert.deepEqual(headAfterInit?.lockedHeadings, []);

  // L1 curator can directly update an initially discovered pre-existing doc without approval
  const staged = [];
  const directPass = applyProjectWikiCuratorOperations({
    orgWorkspaceDir: orgWsDir,
    project,
    operations: [{
      op: "upsert_section",
      relativePath: "wiki/legacy-arch.md",
      sectionHeading: "核心模块",
      content: "- 核心引擎位于 `packages/agent/engine.ts`",
    }],
    versionStore: store.wikiVersions,
    provenance: { matterId: "matter_legacy_1", reason: "补充模块路径" },
    stageProposal: (p) => staged.push(p),
  });
  assert.equal(directPass.changed, true);
  assert.equal(staged.length, 0);

  // Subsequent external edit in Obsidian modifying ONLY "接口约定" elevates only that section to L3
  writeFileSync(
    join(wikiRoot, "wiki/legacy-arch.md"),
    readProjectWikiFile(orgWsDir, project, "wiki", "wiki/legacy-arch.md").content.replace(
      "统一使用 JSON-RPC",
      "统一使用 JSON-RPC（强白名单校验）",
    ),
    "utf8",
  );
  const externalEditRev = store.wikiVersions.ensureExternalBaseline(orgWsDir, project, ["wiki/legacy-arch.md"]);
  assert.equal(externalEditRev?.trustLevel, 3);
  const headAfterExternalEdit = store.wikiVersions.getFileHead(project.id, "wiki/legacy-arch.md");
  assert.equal(headAfterExternalEdit?.trustLevel, 3);
  assert.deepEqual(headAfterExternalEdit?.lockedHeadings, ["接口约定"]);

  // Renaming an L1 file must keep it at L1 instead of promoting it to L3
  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/draft-notes.md", content: "# Draft\n\n## Notes\n- hello\n" }],
    provenance: { actorType: "curator", trustLevel: 1, reason: "auto draft" },
  });
  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "rename", fromPath: "wiki/draft-notes.md", toPath: "wiki/renamed-notes.md" }],
    provenance: { actorType: "user", trustLevel: 3, reason: "重命名" },
  });
  const renamedHead = store.wikiVersions.getFileHead(project.id, "wiki/renamed-notes.md");
  assert.equal(renamedHead?.trustLevel, 1);
  assert.deepEqual(renamedHead?.lockedHeadings, []);
});

test("L3 allows purely additive appends on locked sections and headerless docs while blocking rewrites/deletes", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-wiki-ver-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());

  const { project, orgWsDir } = setupOrgAndProject(store);
  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [
      {
        op: "write_text",
        relativePath: "wiki/decisions.md",
        content: "# 关键决策\n\n## 认证红线\n- 强制使用 PKCE，禁止隐式流\n",
      },
      {
        op: "write_text",
        relativePath: "wiki/principles.md",
        content: "# 核心原则\n\n- 永不记录明文密钥\n",
      },
    ],
    provenance: { actorType: "user", reason: "老板手写规范" },
  });

  // 1) Purely additive append_bullets into a locked L3 heading passes directly without staging
  const staged = [];
  const appendPass = applyProjectWikiCuratorOperations({
    orgWorkspaceDir: orgWsDir,
    project,
    operations: [{
      op: "append_bullets",
      relativePath: "wiki/decisions.md",
      sectionHeading: "认证红线",
      bullets: ["刷新 Token 须做轮换"],
    }],
    versionStore: store.wikiVersions,
    provenance: { matterId: "matter_append_1", reason: "补充刷新令牌约定" },
    stageProposal: (p) => staged.push(p),
  });
  assert.equal(appendPass.changed, true);
  assert.equal(staged.length, 0);
  const decisionsContent = readProjectWikiFile(orgWsDir, project, "wiki", "wiki/decisions.md").content;
  assert.match(decisionsContent, /强制使用 PKCE，禁止隐式流/);
  assert.match(decisionsContent, /刷新 Token 须做轮换/);

  // 2) Rewriting or deleting existing lines in that locked L3 heading is still blocked and staged
  const rewritePass = applyProjectWikiCuratorOperations({
    orgWorkspaceDir: orgWsDir,
    project,
    operations: [{
      op: "upsert_section",
      relativePath: "wiki/decisions.md",
      sectionHeading: "认证红线",
      content: "- 临时允许隐式流",
    }],
    versionStore: store.wikiVersions,
    provenance: { matterId: "matter_rewrite_1", reason: "改写认证规则" },
    stageProposal: (p) => staged.push(p),
  });
  assert.equal(rewritePass.changed, false);
  assert.equal(staged.length, 1);
  assert.deepEqual(staged[0].conflictedHeadings, ["认证红线"]);

  // 3) Headerless L3 markdown doc: appending a brand-new H2 section passes directly
  const headerlessAppend = applyProjectWikiCuratorOperations({
    orgWorkspaceDir: orgWsDir,
    project,
    operations: [{
      op: "upsert_section",
      relativePath: "wiki/principles.md",
      sectionHeading: "日志规范",
      content: "- 仅输出脱敏后的结构化日志",
    }],
    versionStore: store.wikiVersions,
    provenance: { matterId: "matter_append_2", reason: "补充日志规范" },
    stageProposal: (p) => staged.push(p),
  });
  assert.equal(headerlessAppend.changed, true);
  assert.equal(staged.length, 1);
  assert.match(readProjectWikiFile(orgWsDir, project, "wiki", "wiki/principles.md").content, /永不记录明文密钥/);
  assert.match(readProjectWikiFile(orgWsDir, project, "wiki", "wiki/principles.md").content, /## 日志规范/);

  // 4) Headerless L3 markdown doc: overwriting existing body still conflicts
  const headerlessOverwriteConflicts = store.wikiVersions.detectTrustProtectionConflicts({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{
      op: "write_text",
      relativePath: "wiki/principles.md",
      content: "# 核心原则\n\n- 可以临时打印密钥方便调试\n",
    }],
    trustLevel: 1,
  });
  assert.equal(headerlessOverwriteConflicts.length, 1);
});

test("setFileProtection unlocks headings/docs, proposal approval stays L2, and curator prompt surfaces locked headings", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-wiki-ver-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  onCleanup(() => engine.close());

  const { project, orgWsDir } = setupOrgAndProject(store);
  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{
      op: "write_text",
      relativePath: "wiki/decisions.md",
      content: "# 关键决策\n\n## 认证红线\n- 强制 PKCE\n\n## 缓存策略\n- Redis TTL 60s\n",
    }],
    provenance: { actorType: "user", reason: "初始化" },
  });

  // Unlock one section via RPC -> stays L3 with only remaining heading locked
  const partialUnlock = await engine.handle("project_wiki_set_protection", {
    projectId: project.id,
    relativePath: "wiki/decisions.md",
    protected: true,
    lockedHeadings: ["认证红线"],
  });
  assert.equal(partialUnlock.protected, true);
  assert.equal(partialUnlock.trustLevel, 3);
  assert.deepEqual(partialUnlock.lockedHeadings, ["认证红线"]);

  // Curator prompt includes locked heading hints and pure owner decision commits at L2 (not L3)
  let capturedPrompt = "";
  const curated = await curateProjectWikiWithCompleter(
    async (_sys, usr) => {
      capturedPrompt = usr;
      return JSON.stringify({
        skip: false,
        reason: "记录数据库拍板",
        operations: [{
          op: "upsert_section",
          relativePath: "wiki/storage.md",
          sectionHeading: "存储选型",
          content: "- 采用 SQLite WAL",
        }],
      });
    },
    {
      orgWorkspaceDir: orgWsDir,
      project,
      evidence: [{
        kind: "decision",
        matterId: "matter_dec_1",
        matterTitle: "存储选型",
        at: Date.now(),
        headline: "采用 SQLite WAL",
        body: "拍板使用 SQLite WAL",
      }],
      versionStore: store.wikiVersions,
    },
  );
  assert.equal(curated.ok, true);
  assert.match(capturedPrompt, /已保护小节/);
  assert.match(capturedPrompt, /认证红线/);
  assert.equal(curated.revision?.trustLevel, 2);
  assert.equal(store.wikiVersions.getFileHead(project.id, "wiki/storage.md")?.trustLevel, 2);
  assert.deepEqual(store.wikiVersions.getFileHead(project.id, "wiki/storage.md")?.lockedHeadings, []);

  // Approving a staged wiki proposal commits at L2 and does not lock brand-new headings
  const stagedAct = store.stagedActions.create({
    orgId: project.orgId,
    matterId: "matter_prop_1",
    actionType: "project_wiki_write",
    title: "资料库修订提案：wiki/decisions.md",
    summary: "更新认证与新增排障说明",
    params: {
      projectId: project.id,
      relativePath: "wiki/decisions.md",
      content: "# 关键决策\n\n## 认证红线\n- 强制 PKCE + 状态校验\n\n## 缓存策略\n- Redis TTL 60s\n\n## 排障说明\n- 检查时钟偏移\n",
      reason: "更新认证与新增排障说明",
      source: "wiki_trust_guard",
    },
  });
  const resolved = await engine.handle("project_wiki_resolve_proposal", {
    actionId: stagedAct.id,
    decision: "approve",
  });
  assert.equal(resolved.ok, true);
  const headAfterApprove = store.wikiVersions.getFileHead(project.id, "wiki/decisions.md");
  assert.equal(headAfterApprove?.trustLevel, 3);
  assert.deepEqual(headAfterApprove?.lockedHeadings, ["认证红线"]);
  const latestRev = store.wikiVersions.getRevision(project.id, headAfterApprove.latestSeq);
  assert.equal(latestRev?.trustLevel, 2);

  // Unlocking the entire doc drops trustLevel to L2 and allows L1 edits freely
  const unlocked = await engine.handle("project_wiki_set_protection", {
    projectId: project.id,
    relativePath: "wiki/decisions.md",
    protected: false,
  });
  assert.equal(unlocked.protected, false);
  assert.equal(unlocked.trustLevel, 2);
  assert.deepEqual(unlocked.lockedHeadings, []);
  assert.deepEqual(
    store.wikiVersions.detectTrustProtectionConflicts({
      orgWorkspaceDir: orgWsDir,
      project,
      mutations: [{
        op: "write_text",
        relativePath: "wiki/decisions.md",
        content: "# 关键决策\n\n## 认证红线\n- 任意改写\n",
      }],
      trustLevel: 1,
    }),
    [],
  );

  // Re-enabling protection locks current H2 headings at L3 again
  const relocked = await engine.handle("project_wiki_set_protection", {
    projectId: project.id,
    relativePath: "wiki/decisions.md",
    protected: true,
  });
  assert.equal(relocked.protected, true);
  assert.equal(relocked.trustLevel, 3);
  assert.deepEqual(relocked.lockedHeadings, ["认证红线", "缓存策略", "排障说明"]);
});

test("initialize migrates legacy false-L3 initial external baselines and approval loops while preserving manual edits", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-wiki-ver-");
  let store = new AgentStore(dir);
  let unregisterStore = onCleanup(() => store.close());

  const { project, orgWsDir } = setupOrgAndProject(store);
  const db = store.db;

  // Simulate three files created under the legacy buggy behavior:
  // 1) wiki/old-unmodified.md: legacy external initial baseline recorded at L3
  const r1 = store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/old-unmodified.md", content: "# Old\n\n## 旧小节\n- 内容\n" }],
    provenance: { actorType: "external", trustLevel: 3, reason: "检测到外部编辑器或本地直接变更（自动补记基线）" },
  });
  assert.equal(r1.revision?.trustLevel, 3);
  assert.deepEqual(store.wikiVersions.getFileHead(project.id, "wiki/old-unmodified.md")?.lockedHeadings, ["旧小节"]);

  // 2) wiki/old-approved-loop.md: legacy external initial baseline (L3) + approved wiki_trust_guard proposal (old L3)
  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/old-approved-loop.md", content: "# Loop\n\n## 决策\n- v1\n" }],
    provenance: { actorType: "external", trustLevel: 3, reason: "检测到外部编辑器或本地直接变更（自动补记基线）" },
  });
  const legacyStaged = store.stagedActions.create({
    orgId: project.orgId,
    matterId: "matter_old_loop",
    actionType: "project_wiki_write",
    title: "资料库修订提案：wiki/old-approved-loop.md",
    summary: "自动维护补充决策",
    params: {
      projectId: project.id,
      relativePath: "wiki/old-approved-loop.md",
      content: "# Loop\n\n## 决策\n- v2\n",
      reason: "自动维护补充决策",
      source: "wiki_trust_guard",
    },
  });
  db.prepare("UPDATE staged_actions SET status = 'executed' WHERE id = ?").run(legacyStaged.id);
  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/old-approved-loop.md", content: "# Loop\n\n## 决策\n- v2\n" }],
    provenance: { actorType: "user", trustLevel: 3, matterId: "matter_old_loop", reason: "自动维护补充决策" },
  });

  // 3) wiki/old-hand-edited.md: legacy external initial baseline (L3) + genuine manual UI edit of ONLY "## 二"
  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/old-hand-edited.md", content: "# Hand\n\n## 一\n- auto\n\n## 二\n- auto\n" }],
    provenance: { actorType: "external", trustLevel: 3, reason: "检测到外部编辑器或本地直接变更（自动补记基线）" },
  });
  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/old-hand-edited.md", content: "# Hand\n\n## 一\n- auto\n\n## 二\n- 老板亲手改写\n" }],
    provenance: { actorType: "user", trustLevel: 3, reason: "手动编辑 wiki/old-hand-edited.md" },
  });

  // Rewind to pre-v11 (user_version = 10), close, and reopen AgentStore so MigrationRunner
  // runs the legacy wiki trust migration cleanly inside its managed transaction.
  store.db.exec("PRAGMA user_version = 10;");
  store.close();
  unregisterStore();
  store = new AgentStore(dir);
  unregisterStore = onCleanup(() => store.close());

  const headA = store.wikiVersions.getFileHead(project.id, "wiki/old-unmodified.md");
  assert.equal(headA?.trustLevel, 1);
  assert.deepEqual(headA?.lockedHeadings, []);

  const headB = store.wikiVersions.getFileHead(project.id, "wiki/old-approved-loop.md");
  assert.equal(headB?.trustLevel, 2);
  assert.deepEqual(headB?.lockedHeadings, []);

  const headC = store.wikiVersions.getFileHead(project.id, "wiki/old-hand-edited.md");
  assert.equal(headC?.trustLevel, 3);
  assert.deepEqual(headC?.lockedHeadings, ["二"]);

  // Reopening a second time at v11 is a zero-migration idempotent no-op.
  store.close();
  unregisterStore();
  store = new AgentStore(dir);
  unregisterStore = onCleanup(() => store.close());
  assert.deepEqual(store.migrationReport.appliedVersions, []);
  assert.equal(store.wikiVersions.getFileHead(project.id, "wiki/old-unmodified.md")?.trustLevel, 1);
  assert.equal(store.wikiVersions.getFileHead(project.id, "wiki/old-approved-loop.md")?.trustLevel, 2);
  assert.deepEqual(store.wikiVersions.getFileHead(project.id, "wiki/old-hand-edited.md")?.lockedHeadings, ["二"]);
});

test("scoped rollbackMatter(seqs) reverts only the specified revisions and enforces expectedCurrentSeqs on force", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-wiki-scoped-rb-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const { project, orgWsDir } = setupOrgAndProject(store);

  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/decisions.md", content: "# Decisions\n\n- base\n" }],
    provenance: { actorType: "user", reason: "init" },
  });

  const revDecisions = store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/decisions.md", content: "# Decisions\n\n- base\n- agent rule\n" }],
    provenance: { actorType: "agent", matterId: "matter-scoped-1", taskId: "t-1", runId: "r-1", reason: "explicit write" },
  });
  const revProposal = store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/proposal.md", content: "# Proposal\n\n- curator proposal\n" }],
    provenance: { actorType: "user", matterId: "matter-scoped-1", reason: "approved proposal" },
  });

  // Scoped rollback of ONLY revProposal leaves wiki/decisions.md untouched
  const rb1 = store.wikiVersions.rollbackMatter({
    orgWorkspaceDir: orgWsDir,
    project,
    matterId: "matter-scoped-1",
    seqs: [revProposal.revision.seq],
    force: false,
  });
  assert.equal(rb1.ok, true);
  assert.deepEqual(rb1.rolledBackPaths, ["wiki/proposal.md"]);
  assert.equal(store.wikiVersions.getFileHead(project.id, "wiki/proposal.md")?.deleted, true);
  const decisionsAfter = readProjectWikiFile(orgWsDir, project, "wiki", "wiki/decisions.md");
  assert.match(decisionsAfter.content, /agent rule/);

  // Another matter edits decisions.md, creating a conflict on revDecisions
  const laterEdit = store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/decisions.md", content: "# Decisions\n\n- base\n- agent rule\n- other matter\n" }],
    provenance: { actorType: "agent", matterId: "matter-other", reason: "later edit" },
  });

  const preflight = store.wikiVersions.rollbackMatter({
    orgWorkspaceDir: orgWsDir,
    project,
    matterId: "matter-scoped-1",
    seqs: [revDecisions.revision.seq],
    force: false,
  });
  assert.equal(preflight.ok, false);
  assert.equal(preflight.conflicts.length, 1);
  assert.equal(preflight.conflicts[0].currentSeq, laterEdit.revision.seq);

  // Force with stale expectedCurrentSeqs is rejected safely
  const staleForce = store.wikiVersions.rollbackMatter({
    orgWorkspaceDir: orgWsDir,
    project,
    matterId: "matter-scoped-1",
    seqs: [revDecisions.revision.seq],
    expectedCurrentSeqs: { "wiki/decisions.md": laterEdit.revision.seq - 1 },
    force: true,
  });
  assert.equal(staleForce.ok, false);
  assert.match(readProjectWikiFile(orgWsDir, project, "wiki", "wiki/decisions.md").content, /other matter/);

  // Force with matching expectedCurrentSeqs succeeds cleanly
  const matchedForce = store.wikiVersions.rollbackMatter({
    orgWorkspaceDir: orgWsDir,
    project,
    matterId: "matter-scoped-1",
    seqs: [revDecisions.revision.seq],
    expectedCurrentSeqs: { "wiki/decisions.md": laterEdit.revision.seq },
    force: true,
  });
  assert.equal(matchedForce.ok, true);
  assert.deepEqual(matchedForce.rolledBackPaths, ["wiki/decisions.md"]);
  assert.doesNotMatch(readProjectWikiFile(orgWsDir, project, "wiki", "wiki/decisions.md").content, /agent rule/);
});

test("rollbackMatter detects interleaved edits by another matter on the same file and blocks non-force revert", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-wiki-interleaved-rb-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const { project, orgWsDir } = setupOrgAndProject(store);

  // Baseline v2
  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/shared.md", content: "# Shared\n\n- base\n" }],
    provenance: { actorType: "user", reason: "init" },
  });

  // Matter A writes v3, Matter B writes v4 in between, Matter A writes v5
  const revA1 = store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/shared.md", content: "# Shared\n\n- base\n- A1\n" }],
    provenance: { actorType: "agent", matterId: "matter-A", taskId: "t-a", runId: "r-a", reason: "A step 1" },
  });
  const revB = store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/shared.md", content: "# Shared\n\n- base\n- A1\n- B-interleaved\n" }],
    provenance: { actorType: "agent", matterId: "matter-B", taskId: "t-b", runId: "r-b", reason: "B interleaved edit" },
  });
  const revA2 = store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/shared.md", content: "# Shared\n\n- base\n- A1\n- B-interleaved\n- A2\n" }],
    provenance: { actorType: "agent", matterId: "matter-A", taskId: "t-a", runId: "r-a", reason: "A step 2" },
  });

  // Scoped non-force rollback of Matter A's [v3, v5] MUST detect Matter B's interleaved v4 and refuse to touch disk
  const blockedScoped = store.wikiVersions.rollbackMatter({
    orgWorkspaceDir: orgWsDir,
    project,
    matterId: "matter-A",
    seqs: [revA1.revision.seq, revA2.revision.seq],
    force: false,
  });
  assert.equal(blockedScoped.ok, false);
  assert.equal(blockedScoped.conflicts.length, 1);
  assert.equal(blockedScoped.conflicts[0]?.relativePath, "wiki/shared.md");
  assert.equal(blockedScoped.conflicts[0]?.currentSeq, revA2.revision.seq);
  assert.equal(blockedScoped.conflicts[0]?.laterMatterId, "matter-B");
  assert.match(readProjectWikiFile(orgWsDir, project, "wiki", "wiki/shared.md").content, /B-interleaved/);
  assert.match(readProjectWikiFile(orgWsDir, project, "wiki", "wiki/shared.md").content, /A2/);

  // Unscoped non-force rollback of Matter A must ALSO catch interleaved v4
  const blockedWhole = store.wikiVersions.rollbackMatter({
    orgWorkspaceDir: orgWsDir,
    project,
    matterId: "matter-A",
    force: false,
  });
  assert.equal(blockedWhole.ok, false);
  assert.equal(blockedWhole.conflicts.length, 1);
  assert.equal(blockedWhole.conflicts[0]?.laterMatterId, "matter-B");

  // Force with mismatched expectedCurrentSeqs is rejected safely
  const staleForce = store.wikiVersions.rollbackMatter({
    orgWorkspaceDir: orgWsDir,
    project,
    matterId: "matter-A",
    seqs: [revA1.revision.seq, revA2.revision.seq],
    expectedCurrentSeqs: { "wiki/shared.md": revB.revision.seq },
    force: true,
  });
  assert.equal(staleForce.ok, false);
  assert.match(readProjectWikiFile(orgWsDir, project, "wiki", "wiki/shared.md").content, /B-interleaved/);

  // Force with exact matched expectedCurrentSeqs succeeds
  const matchedForce = store.wikiVersions.rollbackMatter({
    orgWorkspaceDir: orgWsDir,
    project,
    matterId: "matter-A",
    seqs: [revA1.revision.seq, revA2.revision.seq],
    expectedCurrentSeqs: { "wiki/shared.md": revA2.revision.seq },
    force: true,
  });
  assert.equal(matchedForce.ok, true);
  assert.deepEqual(matchedForce.rolledBackPaths, ["wiki/shared.md"]);
  assert.doesNotMatch(readProjectWikiFile(orgWsDir, project, "wiki", "wiki/shared.md").content, /B-interleaved/);
  assert.doesNotMatch(readProjectWikiFile(orgWsDir, project, "wiki", "wiki/shared.md").content, /A1/);
});

test("dedicated project_wiki_rollback_revisions RPC enforces seqs, passes remote allowlist, and fails closed on old desktops", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-wiki-rpc-compat-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  onCleanup(() => engine.close());
  const { project, orgWsDir } = setupOrgAndProject(store);

  const revDocA = store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/doc-a.md", content: "# Doc A\n\n- keep me\n" }],
    provenance: { actorType: "agent", matterId: "matter-compat", taskId: "t-1", runId: "r-1", reason: "write doc A" },
  });
  const revDocB = store.wikiVersions.applyChangeset({
    orgWorkspaceDir: orgWsDir,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/doc-b.md", content: "# Doc B\n\n- revert me\n" }],
    provenance: { actorType: "curator", matterId: "matter-compat", reason: "write doc B" },
  });

  // Remote workspace allowlist accepts the dedicated RPC and forwards seqs + expectedCurrentSeqs
  const forwarded = remoteWorkspaceArgs("project_wiki_rollback_revisions", {
    projectId: project.id,
    matterId: "matter-compat",
    seqs: [revDocB.revision.seq],
    expectedCurrentSeqs: { "wiki/doc-b.md": revDocB.revision.seq },
    force: false,
    targetDeviceId: "dev_host",
  });
  assert.deepEqual(forwarded, {
    projectId: project.id,
    matterId: "matter-compat",
    seqs: [revDocB.revision.seq],
    expectedCurrentSeqs: { "wiki/doc-b.md": revDocB.revision.seq },
    force: false,
  });

  // Missing or empty seqs is rejected explicitly instead of reverting the whole matter
  await assert.rejects(
    async () => await engine.handle("project_wiki_rollback_revisions", {
      projectId: project.id,
      matterId: "matter-compat",
      seqs: [],
      force: false,
    }),
    /seqs/,
  );

  // Simulate an old desktop (pre-project_wiki_rollback_revisions, e.g. dev 41c18fb9):
  // the dedicated RPC fails closed without touching either document
  const legacyDesktopAllowlist = new Set(["project_wiki_rollback", "project_wiki_rollback_matter"]);
  const invokeOldDesktop = (method) => {
    if (!legacyDesktopAllowlist.has(method)) {
      throw new Error("无法远程执行此操作。");
    }
    return store.wikiVersions.rollbackMatter({ orgWorkspaceDir: orgWsDir, project, matterId: "matter-compat" });
  };
  assert.throws(() => invokeOldDesktop("project_wiki_rollback_revisions"), /无法远程执行此操作/);
  assert.match(readProjectWikiFile(orgWsDir, project, "wiki", "wiki/doc-a.md").content, /keep me/);
  assert.match(readProjectWikiFile(orgWsDir, project, "wiki", "wiki/doc-b.md").content, /revert me/);

  // New desktop handles project_wiki_rollback_revisions and reverts ONLY doc-b, preserving doc-a
  const res = await engine.handle("project_wiki_rollback_revisions", {
    projectId: project.id,
    matterId: "matter-compat",
    seqs: [revDocB.revision.seq],
    force: false,
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.rolledBackPaths, ["wiki/doc-b.md"]);
  assert.equal(store.wikiVersions.getFileHead(project.id, "wiki/doc-b.md")?.deleted, true);
  assert.match(readProjectWikiFile(orgWsDir, project, "wiki", "wiki/doc-a.md").content, /keep me/);
  assert.equal(revDocA.revision.seq > 0, true);
});
