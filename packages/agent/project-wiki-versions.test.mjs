import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { buildMcpCatalogForGrant } from "./mcp/tool-catalog.ts";
import { normalizeCanonicalToolInvocation } from "./mcp/toolset-registry.ts";
import { handleWorkspaceMcpTool } from "./mcp/handlers-workspace.ts";
import { ensureProjectWikiScaffold, readProjectWikiFile, resolveProjectWikiRoot } from "./project-wiki.ts";
import { applyProjectWikiCuratorOperations } from "./project-wiki-curator.ts";

function makeTempDir(t, prefix = "keyline-wiki-ver-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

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
  const dir = makeTempDir(t);
  const store = new AgentStore(dir);
  t.after(() => store.close());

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
  const dir = makeTempDir(t);
  const store = new AgentStore(dir);
  t.after(() => store.close());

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
  const dir = makeTempDir(t);
  const store = new AgentStore(dir);
  t.after(() => store.close());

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
  const dir = makeTempDir(t);
  const store = new AgentStore(dir);
  t.after(() => store.close());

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
  const dir = makeTempDir(t);
  const store = new AgentStore(dir);
  t.after(() => store.close());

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
  const dirA = makeTempDir(t, "keyline-wiki-audit-a-");
  const dirB = makeTempDir(t, "keyline-wiki-audit-b-");
  const storeA = new AgentStore(dirA);
  const storeB = new AgentStore(dirB);
  t.after(() => { storeA.close(); storeB.close(); });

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
