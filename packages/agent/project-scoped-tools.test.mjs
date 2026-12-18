import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { AgentStore } from "./store.ts";

async function callMcpTool(url, token, name, args = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const json = await res.json();
  assert.equal(json.error, undefined, `MCP error for ${name}: ${JSON.stringify(json.error)}`);
  assert.equal(json.result?.isError, undefined, `MCP tool error for ${name}: ${JSON.stringify(json.result)}`);
  return JSON.parse(json.result.content[0].text);
}

test("project-scoped tools & shortcuts persist projectId, reject builtin moves, and unlink safely on project delete", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-proj-scope-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  const org = engine.handle("organization_upsert", { name: "研发团队", mission: "交付" });
  const projA = engine.handle("project_upsert", { orgId: org.id, name: "superun", color: "#2563eb" });
  const projB = engine.handle("project_upsert", { orgId: org.id, name: "Keyline", color: "#16a34a" });

  // Create global vs project tools
  const globalTool = engine.handle("tool_upsert", {
    slug: "csv-cleaner",
    title: "CSV 清洗",
    sourceKind: "agent_authored",
  });
  assert.equal(globalTool.projectId, undefined);

  const superunTool = engine.handle("tool_upsert", {
    slug: "superun-branches",
    title: "superun 分支管理",
    sourceKind: "agent_authored",
    projectId: projA.id,
  });
  assert.equal(superunTool.projectId, projA.id);

  // The retired clipboard tool cannot be moved to a project
  assert.throws(
    () => engine.handle("tool_set_project", { id: "keyline.clipboard-history", projectId: projA.id }),
    /(?:找不到|未找到).*工具/,
  );

  // Move tool between projects and back to global
  const movedToB = engine.handle("tool_set_project", { id: superunTool.id, projectId: projB.id });
  assert.equal(movedToB.projectId, projB.id);
  assert.deepEqual(
    engine.handle("tools_list", { projectId: projB.id }).map((item) => item.id),
    [superunTool.id],
  );
  const movedBackToA = engine.handle("tool_set_project", { id: superunTool.id, projectId: projA.id });
  assert.equal(movedBackToA.projectId, projA.id);

  // Project-scoped quick actions
  const globalQa = engine.handle("quick_action_upsert", {
    title: "通用总结",
    kind: "agent_prompt",
    promptTemplate: "总结：{{input}}",
  });
  assert.equal(globalQa.projectId, undefined);

  const superunQa = engine.handle("quick_action_upsert", {
    title: "superun 建分支",
    kind: "agent_prompt",
    slashSlug: "sr-branch",
    promptTemplate: "按 superun 规范建分支：{{input}}",
    projectId: projA.id,
  });
  assert.equal(superunQa.projectId, projA.id);

  // Builtin quick action cannot be moved to a project
  assert.throws(
    () => engine.handle("quick_action_set_project", { id: "qa:translate", projectId: projA.id }),
    /内置快捷指令始终为全局通用/,
  );

  // Move shortcut to projB and back to projA
  const qaMovedB = engine.handle("quick_action_set_project", { id: superunQa.id, projectId: projB.id });
  assert.equal(qaMovedB.projectId, projB.id);
  engine.handle("quick_action_set_project", { id: superunQa.id, projectId: projA.id });

  // Deleting projA unlinks tools & quick actions back to global without deleting them
  const delRes = engine.handle("project_delete", { projectId: projA.id });
  assert.equal(delRes.deleted, true);
  assert.equal(delRes.unlinkedTools, 1);
  assert.equal(delRes.unlinkedQuickActions, 1);

  const preservedTool = store.workspace.findTool(superunTool.id);
  assert.ok(preservedTool);
  assert.equal(preservedTool.projectId, undefined);

  const preservedQa = store.workspace.listQuickActions().find((q) => q.id === superunQa.id);
  assert.ok(preservedQa);
  assert.equal(preservedQa.projectId, undefined);
});

test("project-scoped micro-tools receive ctx.project, KEYLINE_PROJECT_* env vars, and exec cwd:'project'", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-proj-ctx-"));
  const repoDir = join(dir, "superun-repo");
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, "README.md"), "# superun repo\n", "utf8");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  const org = engine.handle("organization_upsert", { name: "研发团队", mission: "交付" });
  const proj = engine.handle("project_upsert", {
    orgId: org.id,
    name: "superun",
    defaultCwd: repoDir,
    color: "#2563eb",
  });

  // Author a multi-file package that reads ctx.project, reads repo README, and executes a script with cwd: "project"
  const pkgSrc = join(dir, "branch-probe-src");
  mkdirSync(join(pkgSrc, "scripts"), { recursive: true });
  writeFileSync(
    join(pkgSrc, "manifest.json"),
    JSON.stringify({
      schemaVersion: 2,
      slug: "superun-probe",
      title: "superun 探针",
      description: "验证项目上下文注入",
      version: "1.0.0",
      entry: "command.mjs",
      ui: "schema",
      permissions: ["fs:read", "process:exec"],
      exec: {
        scripts: ["scripts/where.mjs"],
        timeoutMs: 10000,
      },
      inputSchema: { type: "object", properties: {} },
      outputSchema: { type: "object" },
    }, null, 2),
    "utf8",
  );
  writeFileSync(
    join(pkgSrc, "scripts/where.mjs"),
    `console.log(JSON.stringify({ cwd: process.cwd(), envProjId: process.env.KEYLINE_PROJECT_ID, envProjCwd: process.env.KEYLINE_PROJECT_CWD }));\n`,
    "utf8",
  );
  writeFileSync(
    join(pkgSrc, "command.mjs"),
    [
      `import { readFileSync } from "node:fs";`,
      `import { join } from "node:path";`,
      `export default async function run(_input, ctx) {`,
      `  const readme = readFileSync(join(ctx.project.defaultCwd, "README.md"), "utf8").trim();`,
      `  const execRes = await ctx.exec("scripts/where.mjs", [], { cwd: "project" });`,
      `  return {`,
      `    output: {`,
      `      projectId: ctx.project.id,`,
      `      projectName: ctx.project.name,`,
      `      envProjId: process.env.KEYLINE_PROJECT_ID,`,
      `      readme,`,
      `      execExit: execRes.exitCode,`,
      `      execInfo: JSON.parse(execRes.stdout.trim()),`,
      `    },`,
      `  };`,
      `}`,
    ].join("\n"),
    "utf8",
  );

  const imported = engine.handle("tool_import_package", {
    sourceDir: pkgSrc,
    projectId: proj.id,
  });
  assert.equal(imported.projectId, proj.id);

  const ran = await engine.handle("tool_run", {
    toolId: imported.id,
    input: {},
    actor: "human",
  });
  const expectedRealRepo = realpathSync(repoDir);
  assert.equal(ran.output.projectId, proj.id);
  assert.equal(ran.output.projectName, "superun");
  assert.equal(ran.output.envProjId, proj.id);
  assert.equal(ran.output.readme, "# superun repo");
  assert.equal(ran.output.execExit, 0);
  assert.equal(ran.output.execInfo.cwd, expectedRealRepo);
  assert.equal(ran.output.execInfo.envProjId, proj.id);
  assert.equal(ran.output.execInfo.envProjCwd, repoDir);
});

test("MCP keyline_list_tools filters by current task project and hides archived/other projects by default", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-mcp-proj-tools-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new AgentStore(dir);
  const bridge = new LocalMcpBridge(store, {
    hostCall: async () => ({}),
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: () => ({}),
    requestApproval: async () => "approved",
    onMatterChanged: () => {},
    onToolChanged: () => {},
    listRunningAgentCounts: () => ({}),
  });
  t.after(async () => {
    await bridge.close();
    store.close();
  });

  const org = store.workspace.upsertOrganization({ name: "研发团队", mission: "交付" });
  const agent = store.workspace.upsertAgent({
    orgId: org.id,
    name: "全能研发",
    description: "研发伙伴",
    systemPrompt: "你是研发伙伴。",
    extensionIds: ["*"],
    mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: true, extensions: true, partnerAdmin: true },
  });
  const channel = store.workspace.listChannels(false, org.id)[0]
    ?? store.workspace.upsertChannel({ orgId: org.id, kind: "direct", title: "全能研发", primaryAgentId: agent.id });
  const projA = store.workspace.upsertProject({ orgId: org.id, name: "superun", color: "#2563eb" });
  const projB = store.workspace.upsertProject({ orgId: org.id, name: "Keyline", color: "#16a34a" });
  const projArchived = store.workspace.upsertProject({ orgId: org.id, name: "已归档项目", color: "#6b7280", archived: true });

  store.workspace.upsertTool({ slug: "global-helper", title: "通用工具", sourceKind: "agent_authored" });
  store.workspace.upsertTool({ slug: "superun-branch", title: "superun 分支", sourceKind: "agent_authored", projectId: projA.id });
  store.workspace.upsertTool({ slug: "keyline-tool", title: "Keyline 工具", sourceKind: "agent_authored", projectId: projB.id });
  store.workspace.upsertTool({ slug: "archived-tool", title: "旧项目工具", sourceKind: "agent_authored", projectId: projArchived.id });

  const taskInProjA = store.background.createTask({
    orgId: org.id,
    projectId: projA.id,
    requestId: "req:proj-a",
    channelId: channel.id,
    assigneeAgentId: agent.id,
    title: "处理 superun 分支",
    text: "整理 superun 分支",
    taskKind: "matter",
  }, Date.now());

  // Grant inside Project A task
  const grantA = await bridge.issueToken({
    agent,
    agentId: agent.id,
    role: "worker",
    channelId: channel.id,
    taskId: taskInProjA.id,
    rootTaskId: taskInProjA.id,
    runId: "run:a",
    taskDir: dir,
    cwd: dir,
  });

  const listA = await callMcpTool(grantA.url, grantA.token, "keyline_list_tools", {});
  const slugsA = listA.tools.map((tool) => tool.slug);
  assert.equal(listA.currentProjectId, projA.id);
  assert.ok(slugsA.includes("global-helper"));
  assert.ok(slugsA.includes("superun-branch"));
  assert.ok(!slugsA.includes("keyline-tool"));
  assert.ok(!slugsA.includes("archived-tool"));

  // Explicit includeAllProjects returns all projects
  const listAll = await callMcpTool(grantA.url, grantA.token, "keyline_list_tools", { includeAllProjects: true });
  const slugsAll = listAll.tools.map((tool) => tool.slug);
  assert.ok(slugsAll.includes("superun-branch"));
  assert.ok(slugsAll.includes("keyline-tool"));
  assert.ok(slugsAll.includes("archived-tool"));

  // Grant outside any project sees only global tools
  const grantGlobal = await bridge.issueToken({
    agent,
    agentId: agent.id,
    role: "worker",
    channelId: channel.id,
    runId: "run:global",
    taskDir: dir,
    cwd: dir,
  });
  const listGlobal = await callMcpTool(grantGlobal.url, grantGlobal.token, "keyline_list_tools", {});
  const slugsGlobal = listGlobal.tools.map((tool) => tool.slug);
  assert.ok(slugsGlobal.includes("global-helper"));
  assert.ok(!slugsGlobal.includes("superun-branch"));
  assert.ok(!slugsGlobal.includes("keyline-tool"));

  // MCP keyline_save_micro_tool with projectId & keyline_manage_tool set_project
  const savedMcp = await callMcpTool(grantA.url, grantA.token, "keyline_save_micro_tool", {
    slug: "superun-tagger",
    title: "superun 标签助手",
    code: "export default async function run(input) { return { output: { ok: true, input } }; }",
    projectId: projA.id,
  });
  assert.equal(savedMcp.tool.projectId, projA.id);

  const movedMcp = await callMcpTool(grantA.url, grantA.token, "keyline_manage_tool", {
    toolId: "superun-tagger",
    action: "set_project",
    projectId: "",
  });
  assert.equal(movedMcp.tool.projectId, undefined);

  // MCP quick_action_upsert & quick_action_list with projectId
  const qaSaved = await callMcpTool(grantA.url, grantA.token, "quick_action_upsert", {
    title: "superun 发版检查",
    kind: "agent_prompt",
    promptTemplate: "检查发版清单",
    projectId: projA.id,
  });
  assert.equal(qaSaved.quickAction.projectId, projA.id);

  const qaListProjA = await callMcpTool(grantA.url, grantA.token, "quick_action_list", { projectId: projA.id });
  assert.deepEqual(qaListProjA.quickActions.map((q) => q.id), [qaSaved.quickAction.id]);
});

test("project_bound micro-tools isolate ctx.dataDir/ctx.storage per project and support tool_set_scope & context rules", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-proj-bound-"));
  const repoA = join(dir, "repo-alpha");
  const repoB = join(dir, "repo-beta");
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  const org = engine.handle("organization_upsert", { name: "研发团队", mission: "交付" });
  const projA = engine.handle("project_upsert", {
    orgId: org.id,
    name: "Alpha",
    defaultCwd: repoA,
    contextUrls: ["github.com/acme/alpha", "feishu.cn/base/alpha"],
    color: "#2563eb",
  });
  const projB = engine.handle("project_upsert", {
    orgId: org.id,
    name: "Beta",
    defaultCwd: repoB,
    color: "#16a34a",
  });
  assert.deepEqual(projA.contextUrls, ["github.com/acme/alpha", "feishu.cn/base/alpha"]);

  // Verify quick_action matchApps & matchUrlPatterns persistence
  const scopedQa = engine.handle("quick_action_upsert", {
    title: "飞书纪要",
    kind: "agent_prompt",
    promptTemplate: "整理纪要：{{input}}",
    matchApps: ["飞书", "Lark"],
    matchUrlPatterns: ["feishu.cn"],
  });
  assert.deepEqual(scopedQa.matchApps, ["飞书", "Lark"]);
  assert.deepEqual(scopedQa.matchUrlPatterns, ["feishu.cn"]);

  // Publish a project_bound tool that stores per-project state via ctx.storage
  const published = engine.handle("micro_tool_publish", {
    slug: "shared-notes",
    title: "多项目备忘",
    description: "按项目隔离存储",
    scopeMode: "project_bound",
    permissions: ["storage"],
    inputSchema: { type: "object", properties: { note: { type: "string" } } },
    code: [
      `export default async function run(input, ctx) {`,
      `  const prev = await ctx.storage.get("notes", []);`,
      `  const next = input.note ? [...prev, input.note] : prev;`,
      `  if (input.note) await ctx.storage.set("notes", next);`,
      `  return { output: { projectId: ctx.project?.id ?? null, projectName: ctx.project?.name ?? null, dataDir: ctx.dataDir, notes: next } };`,
      `}`,
    ].join("\n"),
  });
  assert.equal(published.scopeMode, "project_bound");
  assert.equal(published.projectId, undefined);

  // Run in Project A and Project B -> each receives its own ctx.project and isolated dataDir/storage!
  const runA1 = await engine.handle("tool_run", {
    toolId: published.id,
    projectId: projA.id,
    input: { note: "alpha-task-1" },
    actor: "human",
  });
  const runB1 = await engine.handle("tool_run", {
    toolId: published.id,
    projectId: projB.id,
    input: { note: "beta-task-1" },
    actor: "human",
  });
  const runA2 = await engine.handle("tool_run", {
    toolId: published.id,
    projectId: projA.id,
    input: {},
    actor: "human",
  });

  assert.equal(runA1.output.projectId, projA.id);
  assert.equal(runB1.output.projectId, projB.id);
  assert.notEqual(runA1.output.dataDir, runB1.output.dataDir);
  assert.deepEqual(runA2.output.notes, ["alpha-task-1"]);
  assert.deepEqual(runB1.output.notes, ["beta-task-1"]);

  // Per-project data info & clear only clears Project A, leaving Project B intact
  const infoA = engine.handle("tool_data_info", { toolId: published.id, projectId: projA.id });
  const infoB = engine.handle("tool_data_info", { toolId: published.id, projectId: projB.id });
  assert.ok(infoA.fileCount >= 1);
  assert.ok(infoB.fileCount >= 1);
  assert.notEqual(infoA.dataDir, infoB.dataDir);

  engine.handle("tool_data_clear", { toolId: published.id, projectId: projA.id });
  const afterClearA = engine.handle("tool_data_info", { toolId: published.id, projectId: projA.id });
  const afterClearB = engine.handle("tool_data_info", { toolId: published.id, projectId: projB.id });
  assert.equal(afterClearA.fileCount, 0);
  assert.ok(afterClearB.fileCount >= 1);

  // tool_set_scope switches cleanly between project_bound, project, and global
  const boundToA = engine.handle("tool_set_scope", { id: published.id, scopeMode: "project", projectId: projA.id });
  assert.equal(boundToA.scopeMode, "project");
  assert.equal(boundToA.projectId, projA.id);

  const backToGlobal = engine.handle("tool_set_scope", { id: published.id, scopeMode: "global" });
  assert.equal(backToGlobal.scopeMode, "global");
  assert.equal(backToGlobal.projectId, undefined);
});
