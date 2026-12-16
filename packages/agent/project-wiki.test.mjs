import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AgentEngine } from "./engine.ts";
import { buildProjectContextPromptSection, extractProjectSummaryFromAgentsFile } from "./project-wiki.ts";
import { AgentStore } from "./store.ts";

describe("project core container: AGENTS.md + local-first Wiki", () => {
  it("scaffolds managed AGENTS.md & wiki/ without polluting bound repo defaultCwd and overlays repo AGENTS.md", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keyline-proj-wiki-"));
    const repoDir = join(dir, "superun-repo");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "AGENTS.md"), "# superun 仓库原生规范\n\n禁止直接推送 main 分支。\n", "utf8");

    const store = new AgentStore(dir);
    const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
    try {
      const org = store.workspace.upsertOrganization({ name: "研发团队", activate: true });
      const proj = await engine.handle("project_upsert", {
        orgId: org.id,
        name: "superun",
        description: "公司核心业务系统",
        instructions: "接口变更必须同步更新 OpenAPI 文档。",
        defaultCwd: repoDir,
      });

      assert.equal(proj.slug, "superun");

      const tree = await engine.handle("project_wiki_tree", { projectId: proj.id });
      assert.equal(tree.agentsFileExists, true);
      assert.equal(tree.isCustomWikiDir, false);
      assert.ok(tree.repoAgentsFile, "Should detect repo native AGENTS.md");
      assert.equal(tree.repoAgentsFile.rootKey, "repo");

      // Repo must stay 100% unpolluted (no wiki/ directory created inside repoDir)
      assert.deepEqual(readdirSync(repoDir), ["AGENTS.md"]);

      // Legacy instructions migrated into managed AGENTS.md
      const agentsDoc = await engine.handle("project_wiki_read", {
        projectId: proj.id,
        rootKey: "wiki",
        relativePath: "AGENTS.md",
      });
      assert.equal(agentsDoc.readonly, false);
      assert.match(agentsDoc.content, /superun/);
      assert.match(agentsDoc.content, /接口变更必须同步更新 OpenAPI 文档/);

      // Repo native AGENTS.md readable as read-only
      const repoAgentsDoc = await engine.handle("project_wiki_read", {
        projectId: proj.id,
        rootKey: "repo",
        relativePath: "AGENTS.md",
      });
      assert.equal(repoAgentsDoc.readonly, true);
      assert.match(repoAgentsDoc.content, /禁止直接推送 main 分支/);

      // Empty project Wiki still instructs agents that project_wiki_write is available
      const emptyWikiPrompt = buildProjectContextPromptSection({
        orgWorkspaceDir: store.orgWorkspaceRoot(org.id),
        project: proj,
      });
      assert.match(emptyWikiPrompt, /project_wiki_write/);

      // Write Wiki doc, rename, mkdir, and verify path traversal rejection
      const archDoc = await engine.handle("project_wiki_write", {
        projectId: proj.id,
        relativePath: "wiki/architecture.md",
        content: "# superun 架构设计\n\n使用微服务与事件总线解耦支付链路。\n",
      });
      assert.equal(archDoc.title, "superun 架构设计");

      await engine.handle("project_wiki_mkdir", {
        projectId: proj.id,
        relativePath: "wiki/decisions",
      });
      await engine.handle("project_wiki_write", {
        projectId: proj.id,
        relativePath: "wiki/decisions/001-auth.md",
        content: "# 鉴权方案\n\n采用短期 JWT + Refresh Token。\n",
      });

      // Security: reject traversal and AGENTS.md deletion/rename
      await assert.rejects(
        async () => engine.handle("project_wiki_read", { projectId: proj.id, relativePath: "../secret.txt" }),
        /不允许的目录段/,
      );
      await assert.rejects(
        async () => engine.handle("project_wiki_delete", { projectId: proj.id, relativePath: "AGENTS.md" }),
        /不支持删除/,
      );
      await assert.rejects(
        async () => engine.handle("project_wiki_rename", { projectId: proj.id, fromPath: "AGENTS.md", toPath: "OTHER.md" }),
        /不能重命名/,
      );

      // Prompt context builder merges repo AGENTS.md + project AGENTS.md + progressive Wiki index
      const promptSection = buildProjectContextPromptSection({
        orgWorkspaceDir: store.orgWorkspaceRoot(org.id),
        project: proj,
      });
      assert.match(promptSection, /仓库原生 AGENTS\.md/);
      assert.match(promptSection, /禁止直接推送 main 分支/);
      assert.match(promptSection, /项目常驻规范 AGENTS\.md/);
      assert.match(promptSection, /wiki\/architecture\.md/);
      assert.match(promptSection, /superun 架构设计/);

      // SQLite FTS5 hybrid search finds Chinese and English hits in project Wiki
      const zhSearch = store.workspaceFulltextSearch("事件总线解耦", org.id, 8);
      assert.ok(
        zhSearch.wiki.some((h) => h.projectId === proj.id && h.relativePath === "wiki/architecture.md"),
        "Expected Chinese Wiki hit in workspaceFulltextSearch",
      );
      const enSearch = store.workspaceFulltextSearch("Refresh Token", org.id, 8);
      assert.ok(
        enSearch.wiki.some((h) => h.projectId === proj.id && h.relativePath === "wiki/decisions/001-auth.md"),
        "Expected English Wiki hit in workspaceFulltextSearch",
      );

      // Rename & delete work cleanly
      const renamed = await engine.handle("project_wiki_rename", {
        projectId: proj.id,
        fromPath: "wiki/decisions/001-auth.md",
        toPath: "wiki/decisions/001-jwt-auth.md",
      });
      assert.equal(renamed.toPath, "wiki/decisions/001-jwt-auth.md");

      const deleted = await engine.handle("project_wiki_delete", {
        projectId: proj.id,
        relativePath: "wiki/decisions/001-jwt-auth.md",
      });
      assert.equal(deleted.deleted, true);
    } finally {
      await engine.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("promotes MatterDocument to project Wiki idempotently, updates AGENTS.md index, and supports project reordering", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keyline-proj-promote-"));
    const customWikiDir = join(dir, "custom-keyline-docs");
    mkdirSync(customWikiDir, { recursive: true });

    const store = new AgentStore(dir);
    const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
    try {
      const org = store.workspace.upsertOrganization({ name: "Keyline 工作室", activate: true });
      const p1 = await engine.handle("project_upsert", {
        orgId: org.id,
        name: "Keyline",
        wikiDir: customWikiDir,
      });
      const p2 = await engine.handle("project_upsert", {
        orgId: org.id,
        name: "superun",
      });

      // Reorder projects: put superun before Keyline
      const reordered = await engine.handle("projects_reorder", {
        orgId: org.id,
        projectIds: [p2.id, p1.id],
      });
      assert.deepEqual(
        reordered.filter((p) => !p.archived).map((p) => p.id),
        [p2.id, p1.id],
      );

      // Promote a MatterDocument into Keyline's custom wikiDir
      const matterDoc = store.workspace.upsertDocument({
        orgId: org.id,
        docKey: "sidebar-plan",
        title: "一级侧边栏项目化方案",
        kind: "spec",
        content: "# 一级侧边栏项目化方案\n\n项目成为核心容器，隔离目录与规范。\n",
        authorType: "agent",
      });

      const firstPromote = await engine.handle("project_wiki_promote_doc", {
        projectId: p1.id,
        documentId: matterDoc.id,
      });
      assert.equal(firstPromote.updatedExisting, false);
      assert.equal(existsSync(firstPromote.document.absolutePath), true);
      assert.ok(firstPromote.document.absolutePath.startsWith(realpathSync(customWikiDir)));

      const agentsText = readFileSync(join(customWikiDir, "AGENTS.md"), "utf8");
      assert.ok(agentsText.includes(firstPromote.document.relativePath), "AGENTS.md should index promoted Wiki doc");

      // Re-promoting updated MatterDocument updates the same Wiki file instead of duplicating
      store.workspace.upsertDocument({
        id: matterDoc.id,
        orgId: org.id,
        docKey: "sidebar-plan",
        title: "一级侧边栏项目化方案",
        kind: "spec",
        content: "# 一级侧边栏项目化方案\n\n第二版：补充双链与 FTS5 检索。\n",
        authorType: "agent",
      });
      const secondPromote = await engine.handle("project_wiki_promote_doc", {
        projectId: p1.id,
        documentId: matterDoc.id,
      });
      assert.equal(secondPromote.updatedExisting, true);
      assert.equal(secondPromote.document.relativePath, firstPromote.document.relativePath);
      assert.match(secondPromote.document.content, /第二版：补充双链与 FTS5 检索/);
    } finally {
      await engine.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("derives live project summary from AGENTS.md and launches AI project bootstrap task via RPC", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keyline-proj-bootstrap-"));
    const repoDir = join(dir, "superun");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "README.md"), "# superun\n\n企业级多渠道业务引擎。\n", "utf8");

    const store = new AgentStore(dir);
    const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
    try {
      const org = store.workspace.upsertOrganization({ name: "核心研发", activate: true });
      const secretary = store.workspace.upsertAgent({
        orgId: org.id,
        name: "总秘书",
        roleTitle: "Chief of Staff",
        isSecretary: true,
      });
      store.workspace.upsertAgent({
        orgId: org.id,
        name: "架构师",
        roleTitle: "Architect",
      });

      const proj = await engine.handle("project_upsert", {
        orgId: org.id,
        name: "superun",
        defaultCwd: repoDir,
      });

      // Untouched placeholder scaffold yields empty summary (not boilerplate text)
      assert.equal(extractProjectSummaryFromAgentsFile(store.orgWorkspaceRoot(org.id), proj), "");

      // Writing AGENTS.md frontmatter updates live summary in projects_list immediately
      await engine.handle("project_wiki_write", {
        projectId: proj.id,
        relativePath: "AGENTS.md",
        content: "---\ndescription: \"公司核心支付与多渠道运营平台\"\n---\n\n# superun\n\n详细架构见 wiki/overview.md。\n",
      });
      assert.equal(
        extractProjectSummaryFromAgentsFile(store.orgWorkspaceRoot(org.id), proj),
        "公司核心支付与多渠道运营平台",
      );
      const listed = await engine.handle("projects_list", { orgId: org.id });
      const listedProj = listed.find((p) => p.id === proj.id);
      assert.equal(listedProj?.summary, "公司核心支付与多渠道运营平台");

      // Launch AI bootstrap task without explicit defaultAgentId -> routed to secretary to survey team & assign lead
      const bootstrapMatter = await engine.handle("project_bootstrap_task", { projectId: proj.id });
      assert.equal(bootstrapMatter.task.projectId, proj.id);
      assert.equal(bootstrapMatter.ownerAgentId, secretary.id);
      assert.match(bootstrapMatter.task.title, /初始化项目「superun」/);
      assert.match(bootstrapMatter.task.text, /project_wiki_write/);
      assert.match(bootstrapMatter.task.text, /team_list_agents/);
      assert.match(bootstrapMatter.task.text, /project_upsert/);
      assert.match(bootstrapMatter.task.text, /严禁修改或往原工作目录写入任何文件/);
    } finally {
      await engine.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("archives non-text/binary project files into Library, lists them in tree & FTS, streams bytes, and includes curation guidance", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keyline-proj-assets-"));
    const downloadsDir = join(dir, "downloads");
    mkdirSync(downloadsDir, { recursive: true });
    const cerBytes = Buffer.from([0x30, 0x82, 0x01, 0x0a, 0x02, 0x82, 0x01, 0x01, 0x00, 0xde, 0xad, 0xbe, 0xef]);
    const cerSource = join(downloadsDir, "Mofli-Bowong-DeveloperID-20261216.cer");
    writeFileSync(cerSource, cerBytes);
    const csrContent = "-----BEGIN CERTIFICATE REQUEST-----\nMIICljCCAX4CAQAwUTE=\n-----END CERTIFICATE REQUEST-----\n";
    const csrSource = join(downloadsDir, "Mofli-Bowong-DeveloperID-20261216.certSigningRequest");
    writeFileSync(csrSource, csrContent, "utf8");

    const store = new AgentStore(dir);
    const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
    try {
      const org = store.workspace.upsertOrganization({ name: "Mofli 团队", activate: true });
      const proj = await engine.handle("project_upsert", {
        orgId: org.id,
        name: "Mofli Deskpet",
      });

      // 1. Archive binary .cer directly from local sourcePath into wiki/releases/
      const savedCer = await engine.handle("project_wiki_save_file", {
        projectId: proj.id,
        sourcePath: cerSource,
        relativePath: "wiki/releases/Mofli-Bowong-DeveloperID-20261216.cer",
      });
      assert.equal(savedCer.fileKind, "asset");
      assert.equal(savedCer.mimeType, "application/pkix-cert");
      assert.equal(savedCer.relativePath, "wiki/releases/Mofli-Bowong-DeveloperID-20261216.cer");
      assert.equal(savedCer.wikiLink, `keyline://wiki/${encodeURIComponent(proj.id)}/wiki/releases/Mofli-Bowong-DeveloperID-20261216.cer`);
      assert.deepEqual(readFileSync(savedCer.absolutePath), cerBytes);

      // 2. Archive CSR from a stored Keyline artifactId into default files/ directory
      const art = store.putArtifactFromFile(null, "Mofli-Bowong-DeveloperID-20261216.certSigningRequest", "application/pkcs10", csrSource, undefined, org.id);
      const savedCsr = await engine.handle("project_wiki_save_file", {
        projectId: proj.id,
        artifactId: art.id,
      });
      assert.equal(savedCsr.fileKind, "asset");
      assert.equal(savedCsr.relativePath, "files/Mofli-Bowong-DeveloperID-20261216.certSigningRequest");
      assert.equal(readFileSync(savedCsr.absolutePath, "utf8"), csrContent);

      // 3. Tree exposes BOTH wiki/releases/*.cer and files/*.certSigningRequest (no longer filtered out!)
      const tree = await engine.handle("project_wiki_tree", { projectId: proj.id });
      const flatten = (nodes) => nodes.flatMap((n) => (n.kind === "file" ? [n] : flatten(n.children ?? [])));
      const allFiles = flatten(tree.wikiNodes);
      const cerNode = allFiles.find((n) => n.relativePath === "wiki/releases/Mofli-Bowong-DeveloperID-20261216.cer");
      const csrNode = allFiles.find((n) => n.relativePath === "files/Mofli-Bowong-DeveloperID-20261216.certSigningRequest");
      assert.ok(cerNode, "Binary .cer must appear in project_wiki_tree");
      assert.equal(cerNode.fileKind, "asset");
      assert.equal(cerNode.mimeType, "application/pkix-cert");
      assert.ok(csrNode, "CSR file in files/ must appear in project_wiki_tree");
      assert.equal(csrNode.fileKind, "asset");

      // 4. Text-only project_wiki_read refuses binary assets cleanly, while workspace_file_read streams exact bytes
      await assert.rejects(
        async () => engine.handle("project_wiki_read", {
          projectId: proj.id,
          rootKey: "wiki",
          relativePath: "wiki/releases/Mofli-Bowong-DeveloperID-20261216.cer",
        }),
        /非文本附件/,
      );
      const chunk = await engine.handle("workspace_file_read", {
        scope: "project",
        projectId: proj.id,
        rootKey: "wiki",
        relativePath: "wiki/releases/Mofli-Bowong-DeveloperID-20261216.cer",
        offset: 0,
        length: 1024,
      });
      assert.deepEqual(Buffer.from(chunk.base64, "base64"), cerBytes);

      // 5. Fulltext search finds archived binary files by filename
      const searchHits = store.workspaceFulltextSearch("DeveloperID", org.id, 10);
      assert.ok(
        searchHits.wiki.some((h) => h.relativePath === "wiki/releases/Mofli-Bowong-DeveloperID-20261216.cer"),
        "Archived .cer file must be searchable in workspaceFulltextSearch",
      );

      // 6. Prompt context indexes archived assets AND teaches autonomous Artifact-vs-Library judgment
      const promptSection = buildProjectContextPromptSection({
        orgWorkspaceDir: store.orgWorkspaceRoot(org.id),
        project: proj,
      });
      assert.match(promptSection, /wiki\/releases\/Mofli-Bowong-DeveloperID-20261216\.cer/);
      assert.match(promptSection, /files\/Mofli-Bowong-DeveloperID-20261216\.certSigningRequest/);
      assert.match(promptSection, /project_wiki_save_file/);
      assert.match(promptSection, /产物 vs 项目资料库自主沉淀准则/);

      // 7. Security: cannot overwrite AGENTS.md or traverse outside library root
      await assert.rejects(
        async () => engine.handle("project_wiki_save_file", {
          projectId: proj.id,
          sourcePath: csrSource,
          relativePath: "AGENTS.md",
        }),
        /AGENTS\.md/,
      );
      await assert.rejects(
        async () => engine.handle("project_wiki_save_file", {
          projectId: proj.id,
          sourcePath: csrSource,
          relativePath: "../escape.csr",
        }),
        /不允许的目录段/,
      );
    } finally {
      await engine.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
