import "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { classifyAcpPermissionRequest } from "./runtime-adapter.ts";
import { classifyRuntimePermissionAction } from "./runtime-permissions.ts";
import { AgentStore } from "./store.ts";

async function mcpRpc(url, token, method, params = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const json = await res.json();
  return json;
}

async function callMcpTool(url, token, name, args = {}) {
  const json = await mcpRpc(url, token, "tools/call", { name, arguments: args });
  assert.equal(json.error, undefined, `MCP error for ${name}: ${JSON.stringify(json.error)}`);
  assert.equal(json.result?.isError, undefined);
  return JSON.parse(json.result.content[0].text);
}

test("Multi-file .ktool package inspect, approval-gated import, export, upgrade, and manage work natively via MCP", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-mcp-tool-pkg-"));
  const store = new AgentStore(dir);
  const approvals = [];
  let approvalMode = "rejected";
  const changedToolIds = [];
  let matterChangedCount = 0;

  const bridge = new LocalMcpBridge(store, {
    hostCall: async () => ({}),
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: () => ({}),
    requestApproval: async (input) => {
      approvals.push(input);
      return approvalMode;
    },
    onMatterChanged: () => { matterChangedCount += 1; },
    onToolChanged: (toolId) => { changedToolIds.push(toolId); },
    listRunningAgentCounts: () => ({}),
  });

  try {
    // Create a non-admin R&D agent with a restricted extensionIds whitelist (not '*')
    const org = store.workspace.listOrganizations()[0];
    const rdAgent = store.workspace.upsertAgent({
      orgId: org?.id,
      name: "研发智能体",
      description: "负责工具与代码研发",
      systemPrompt: "你是研发智能体。",
      extensionIds: ["keyline.json"],
      mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: true, extensions: true, partnerAdmin: false },
    });

    // Build a multi-file elevated-permission micro-tool package (like superun-branches)
    const pkgDir = join(dir, "pkg-branch-mgr");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, "manifest.json"), JSON.stringify({
      schemaVersion: 2,
      slug: "branch-helper",
      title: "分支助手",
      version: "1.0.0",
      description: "多文件带脚本白名单的研发小工具",
      entry: "command.mjs",
      ui: "schema",
      showInLauncher: true,
      permissions: ["process:exec"],
      exec: { scripts: ["helper.mjs"] },
      inputSchema: {
        type: "object",
        properties: { label: { type: "string" } },
      },
      outputSchema: { type: "object" },
    }, null, 2), "utf8");
    writeFileSync(join(pkgDir, "helper.mjs"), `process.stdout.write(JSON.stringify({ fromHelper: process.argv[2] || "ok" }));\n`, "utf8");
    writeFileSync(join(pkgDir, "command.mjs"), `
export default async function run(input, ctx) {
  const res = await ctx.exec("helper.mjs", [String(input?.label || "main")]);
  return { output: { exitCode: res.exitCode, payload: JSON.parse(res.stdout) } };
}
`, "utf8");

    const issued = await bridge.issueToken({
      runId: "run:pkg-1",
      channelId: "channel:general",
      agentId: rdAgent.id,
      role: "worker",
      agent: rdAgent,
      taskDir: dir,
      cwd: dir,
    });

    // 1. Inspect before installing (supports relative path against grant.cwd)
    const preview = await callMcpTool(issued.url, issued.token, "keyline_inspect_tool_package", {
      sourceDir: "pkg-branch-mgr",
    });
    assert.equal(preview.format, "directory");
    assert.equal(preview.slug, "branch-helper");
    assert.equal(preview.riskLevel, "elevated");
    assert.equal(preview.requiresApproval, true);
    assert.deepEqual(preview.permissions, ["process:exec"]);
    assert.deepEqual(preview.exec?.scripts, ["helper.mjs"]);

    // 2. Import when user rejects approval -> cleanly cancelled, not installed
    approvalMode = "rejected";
    const rejected = await callMcpTool(issued.url, issued.token, "keyline_import_tool_package", {
      sourceDir: pkgDir,
    });
    assert.equal(rejected.installed, false);
    assert.equal(rejected.approved, false);
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].actionKind, "tool_publish");
    assert.match(approvals[0].detail.reason, /process:exec/);
    assert.match(approvals[0].detail.reason, /helper\.mjs/);
    assert.equal(store.workspace.findTool("branch-helper"), undefined);

    // 3. Import when user approves -> installed, auto-added to agent whitelist, returns keyline-card
    approvalMode = "approved";
    const installed = await callMcpTool(issued.url, issued.token, "keyline_import_tool_package", {
      sourceDir: pkgDir,
    });
    assert.equal(installed.installed, true);
    assert.equal(installed.approved, true);
    assert.equal(installed.upgraded, false);
    assert.equal(installed.tool.slug, "branch-helper");
    assert.equal(installed.tool.sourceKind, "agent_authored");
    assert.equal(installed.toolUrl, `keyline://tool/${installed.tool.id}`);
    assert.match(installed.cardSnippet, /```keyline-card/);
    assert.match(installed.cardSnippet, new RegExp(`keyline://tool/${installed.tool.id}`));
    assert.ok(changedToolIds.includes(installed.tool.id));
    assert.ok(matterChangedCount >= 1);

    // Agent can immediately list and run the tool even though its initial whitelist only had keyline.json
    const listed = await callMcpTool(issued.url, issued.token, "keyline_list_tools", { query: "branch-helper" });
    assert.equal(listed.tools.length, 1);
    assert.equal(listed.tools[0].toolUrl, `keyline://tool/${installed.tool.id}`);

    const ran = await callMcpTool(issued.url, issued.token, "keyline_run_tool", {
      toolId: "branch-helper",
      input: { label: "feat/demo" },
    });
    assert.equal(ran.output.exitCode, 0);
    assert.equal(ran.output.payload.fromHelper, "feat/demo");

    // 4. Export to a .ktool ZIP v2 file on disk, then inspect & re-import as upgrade
    const exportedPath = join(dir, "exports", "branch-helper.ktool");
    const exported = await callMcpTool(issued.url, issued.token, "keyline_export_tool_package", {
      toolId: "branch-helper",
      outputPath: exportedPath,
    });
    assert.equal(exported.exported, true);
    assert.equal(exported.format, "keyline.ktool.v2");
    assert.equal(existsSync(exportedPath), true);

    const zipPreview = await callMcpTool(issued.url, issued.token, "keyline_inspect_tool_package", {
      archivePath: exportedPath,
    });
    assert.equal(zipPreview.format, "ktool-zip-v2");
    assert.equal(zipPreview.checksumVerified, true);
    assert.equal(zipPreview.isUpgrade, true);
    assert.equal(zipPreview.requiresApproval, true);

    const upgraded = await callMcpTool(issued.url, issued.token, "keyline_import_tool_package", {
      archivePath: exportedPath,
      showInLauncher: false,
    });
    assert.equal(upgraded.installed, true);
    assert.equal(upgraded.upgraded, true);
    assert.equal(upgraded.tool.showInLauncher, false);

    // 5. Manage tool: set_launcher, disable, enable, delete (approval-gated)
    const launcherOn = await callMcpTool(issued.url, issued.token, "keyline_manage_tool", {
      toolId: "branch-helper",
      action: "set_launcher",
      showInLauncher: true,
    });
    assert.equal(launcherOn.tool.showInLauncher, true);

    const disabled = await callMcpTool(issued.url, issued.token, "keyline_manage_tool", {
      toolId: "branch-helper",
      action: "disable",
    });
    assert.equal(disabled.tool.enabled, false);

    // includeDisabled=true lists disabled tools; default hides them
    const hiddenList = await callMcpTool(issued.url, issued.token, "keyline_list_tools", { query: "branch-helper" });
    assert.equal(hiddenList.tools.length, 0);
    const fullList = await callMcpTool(issued.url, issued.token, "keyline_list_tools", {
      query: "branch-helper",
      includeDisabled: true,
    });
    assert.equal(fullList.tools.length, 1);
    assert.equal(fullList.tools[0].enabled, false);

    approvalMode = "rejected";
    const delRejected = await callMcpTool(issued.url, issued.token, "keyline_manage_tool", {
      toolId: "branch-helper",
      action: "delete",
    });
    assert.equal(delRejected.deleted, false);
    assert.ok(store.workspace.findTool("branch-helper"));

    approvalMode = "approved";
    const delApproved = await callMcpTool(issued.url, issued.token, "keyline_manage_tool", {
      toolId: "branch-helper",
      action: "delete",
      purgeData: true,
    });
    assert.equal(delApproved.deleted, true);
    assert.equal(delApproved.purgedData, true);
    assert.equal(store.workspace.findTool("branch-helper"), undefined);
  } finally {
    await bridge.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Standard-risk package auto-installs without approval and external trust scopes cannot access mutating host tools", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-mcp-std-pkg-"));
  const store = new AgentStore(dir);
  let approvalCalls = 0;

  const bridge = new LocalMcpBridge(store, {
    hostCall: async () => ({}),
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: () => ({}),
    requestApproval: async () => {
      approvalCalls += 1;
      return "approved";
    },
    listRunningAgentCounts: () => ({}),
  });

  try {
    const agent = store.workspace.listAgents()[0];
    const pkgDir = join(dir, "std-echo");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, "manifest.json"), JSON.stringify({
      schemaVersion: 2,
      slug: "std-echo",
      title: "标准回显",
      version: "1.0.0",
      description: "纯沙盒标准工具",
      entry: "command.mjs",
      ui: "schema",
      permissions: ["storage"],
      inputSchema: { type: "object", properties: { msg: { type: "string" } } },
      outputSchema: { type: "object" },
    }, null, 2), "utf8");
    writeFileSync(join(pkgDir, "command.mjs"), `export default async function run(input) { return { output: { echoed: input?.msg || "hi" } }; }\n`, "utf8");

    const run = store.begin({
      requestId: "req:owner-std",
      text: "export std-echo",
      channelId: "channel:general",
      agentId: agent.id,
      connection: { provider: "compatible", model: "x", apiKey: "k", baseUrl: "http://127.0.0.1:1/v1" },
    }, "export std-echo");
    const ownerIssued = await bridge.issueToken({
      runId: run.id,
      channelId: "channel:general",
      agentId: agent.id,
      role: "owner",
      agent,
      taskDir: dir,
      cwd: dir,
      externalTrustScope: "owner",
    });

    const installed = await callMcpTool(ownerIssued.url, ownerIssued.token, "keyline_import_tool_package", {
      sourceDir: pkgDir,
    });
    assert.equal(installed.installed, true);
    assert.equal(approvalCalls, 0);

    // Export without outputPath -> stored as artifact
    const exportedArtifact = await callMcpTool(ownerIssued.url, ownerIssued.token, "keyline_export_tool_package", {
      toolId: "std-echo",
    });
    assert.equal(exportedArtifact.exported, true);
    assert.ok(exportedArtifact.artifactId);
    assert.match(exportedArtifact.previewLink, /^keyline:\/\/artifact\//);

    // External non-owner scopes must not see mutating Keyline self-management tools
    for (const scope of ["trusted_external", "untrusted_external"]) {
      const extIssued = await bridge.issueToken({
        runId: `run:${scope}`,
        channelId: "channel:general",
        agentId: agent.id,
        role: "owner",
        agent,
        taskDir: dir,
        cwd: dir,
        externalTrustScope: scope,
      });
      const listed = await mcpRpc(extIssued.url, extIssued.token, "tools/list");
      const names = new Set(listed.result.tools.map((t) => t.name));
      for (const forbidden of [
        "keyline_save_micro_tool",
        "keyline_import_tool_package",
        "keyline_manage_tool",
        "schedule_upsert",
        "watcher_upsert",
        "quick_action_upsert",
        "project_upsert",
        "skill_manage",
        "mcp_server_delete",
      ]) {
        assert.equal(names.has(forbidden), false, `${scope} must not expose ${forbidden}`);
      }
    }
  } finally {
    await bridge.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Schedules, folder watchers, quick actions, projects, skills, and MCP server ops work natively via MCP", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-mcp-native-ops-"));
  const store = new AgentStore(dir);
  let scheduleTriggerCount = 0;
  let watchersSyncedCount = 0;
  let scannedWatcherId = "";
  let testedMcpArgs = null;
  let deletedMcpId = "";

  const bridge = new LocalMcpBridge(store, {
    hostCall: async () => ({}),
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: () => ({}),
    requestApproval: async () => "approved",
    onScheduleTriggered: () => { scheduleTriggerCount += 1; },
    onWatchersChanged: () => { watchersSyncedCount += 1; },
    onWatcherScanNow: (id) => {
      scannedWatcherId = id;
      return 2;
    },
    onMcpServerTest: async (params) => {
      testedMcpArgs = params;
      return { ok: true, latencyMs: 12, tools: [{ name: "ping" }], message: "连接成功" };
    },
    onMcpServerDelete: async (id) => {
      deletedMcpId = id;
      return store.workspace.deleteMcpServer(id);
    },
    listRunningAgentCounts: () => ({}),
  });

  try {
    const org = store.workspace.upsertOrganization({ name: "研发团队", activate: true });
    const adminAgent = store.workspace.listAgents()[0];
    // Register a sample micro-tool so schedules/watchers/quick-actions can bind to it by slug
    store.workspace.upsertTool({
      id: "tool:daily-sync",
      slug: "daily-sync",
      title: "每日同步",
      description: "测试工具",
      sourceKind: "agent_authored",
      version: "1.0.0",
    });

    const issued = await bridge.issueToken({
      runId: "run:ops-1",
      channelId: "channel:general",
      agentId: adminAgent.id,
      role: "owner",
      agent: { ...adminAgent, orgId: org.id },
      taskDir: dir,
      cwd: dir,
    });

    // 1. Projects
    const projRes = await callMcpTool(issued.url, issued.token, "project_upsert", {
      name: "Superun 工程",
      description: "研发项目",
      defaultCwd: ".",
    });
    assert.equal(projRes.saved, true);
    assert.equal(projRes.project.name, "Superun 工程");
    const projList = await callMcpTool(issued.url, issued.token, "project_list", {});
    assert.ok(projList.projects.some((p) => p.id === projRes.project.id));

    // 2. Quick Actions / Playbooks (binds extensionId by tool slug -> resolved tool id)
    const qaRes = await callMcpTool(issued.url, issued.token, "quick_action_upsert", {
      title: "打开每日同步",
      kind: "extension",
      extensionId: "daily-sync",
      showInLauncher: true,
    });
    assert.equal(qaRes.saved, true);
    assert.equal(qaRes.quickAction.extensionId, "tool:daily-sync");
    const qaList = await callMcpTool(issued.url, issued.token, "quick_action_list", { kind: "extension" });
    assert.ok(qaList.quickActions.some((q) => q.id === qaRes.quickAction.id));

    const qaDel = await callMcpTool(issued.url, issued.token, "quick_action_delete", { id: qaRes.quickAction.id });
    assert.equal(qaDel.deleted, true);

    // 3. Schedules (binds 0-token micro-tool by slug and computes startsAt from cadence + timeOfDay)
    const schedRes = await callMcpTool(issued.url, issued.token, "schedule_upsert", {
      title: "每早 9:30 自动刷新",
      cadence: "daily",
      timeOfDay: "09:30",
      toolId: "daily-sync",
      toolInput: { action: "refresh" },
      projectId: projRes.project.id,
    });
    assert.equal(schedRes.saved, true);
    assert.equal(schedRes.schedule.toolId, "tool:daily-sync");
    assert.equal(schedRes.schedule.toolInputJson, JSON.stringify({ action: "refresh" }));

    const schedList = await callMcpTool(issued.url, issued.token, "schedule_list", { toolId: "daily-sync" });
    assert.equal(schedList.schedules.length, 1);

    const schedRun = await callMcpTool(issued.url, issued.token, "schedule_manage", {
      scheduleId: schedRes.schedule.id,
      action: "run_now",
    });
    assert.equal(schedRun.triggered, true);
    assert.equal(scheduleTriggerCount, 1);

    const schedHist = await callMcpTool(issued.url, issued.token, "schedule_manage", {
      scheduleId: schedRes.schedule.id,
      action: "history",
    });
    assert.ok(Array.isArray(schedHist.history));

    const schedDel = await callMcpTool(issued.url, issued.token, "schedule_manage", {
      scheduleId: schedRes.schedule.id,
      action: "delete",
    });
    assert.equal(schedDel.deleted, true);

    // 4. Watchers
    const watchDir = join(dir, "inbox-drop");
    mkdirSync(watchDir, { recursive: true });
    const watcherRes = await callMcpTool(issued.url, issued.token, "watcher_upsert", {
      title: "监听新文档",
      folderPath: "inbox-drop",
      extensions: [".md"],
      toolId: "daily-sync",
      projectId: projRes.project.id,
    });
    assert.equal(watcherRes.saved, true);
    assert.equal(watcherRes.watcher.toolId, "tool:daily-sync");
    assert.ok(watchersSyncedCount >= 1);

    const watcherList = await callMcpTool(issued.url, issued.token, "watcher_list", {});
    assert.equal(watcherList.watchers.length, 1);

    const scanRes = await callMcpTool(issued.url, issued.token, "watcher_manage", {
      watcherId: watcherRes.watcher.id,
      action: "scan_now",
    });
    assert.equal(scanRes.triggered, 2);
    assert.equal(scannedWatcherId, watcherRes.watcher.id);

    const watcherDel = await callMcpTool(issued.url, issued.token, "watcher_manage", {
      watcherId: watcherRes.watcher.id,
      action: "delete",
    });
    assert.equal(watcherDel.deleted, true);

    // 5. MCP server test & delete, plus skill manage
    const srvRes = await callMcpTool(issued.url, issued.token, "mcp_server_upsert", {
      id: "demo-mcp",
      name: "Demo MCP",
      transport: "stdio",
      command: "node",
      args: ["-v"],
    });
    assert.equal(srvRes.server.id, "demo-mcp");

    const testRes = await callMcpTool(issued.url, issued.token, "mcp_server_test", { id: "demo-mcp" });
    assert.equal(testRes.ok, true);
    assert.equal(testedMcpArgs.id, "demo-mcp");

    const delSrvRes = await callMcpTool(issued.url, issued.token, "mcp_server_delete", { id: "demo-mcp" });
    assert.equal(delSrvRes.deleted, true);
    assert.equal(deletedMcpId, "demo-mcp");

    const skillCreated = await callMcpTool(issued.url, issued.token, "skill_upsert", {
      id: "temp-ops-skill",
      name: "临时技能",
      description: "测试用技能",
      instructions: "# 指南\n测试内容",
    });
    assert.equal(skillCreated.skill.id, "temp-ops-skill");

    const skillDisabled = await callMcpTool(issued.url, issued.token, "skill_manage", {
      id: "temp-ops-skill",
      action: "disable",
    });
    assert.equal(skillDisabled.skill.enabled, false);

    const skillRemoved = await callMcpTool(issued.url, issued.token, "skill_manage", {
      id: "temp-ops-skill",
      action: "remove",
    });
    assert.equal(skillRemoved.removed, true);
  } finally {
    await bridge.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Runtime and ACP permission classifiers handle all native Keyline MCP tools consistently", () => {
  for (const readTool of [
    "mcp__keyline__keyline_list_tools",
    "mcp__keyline__keyline_inspect_tool_package",
    "mcp__keyline__keyline_export_tool_package",
    "mcp__keyline__skill_read",
    "mcp__keyline__schedule_list",
    "mcp__keyline__watcher_list",
    "mcp__keyline__quick_action_list",
    "mcp__keyline__project_list",
    "mcp__keyline__project_wiki_list",
    "mcp__keyline__project_wiki_read",
    "mcp__keyline__project_wiki_search",
    "mcp__keyline__team_list_agents",
    "mcp__keyline__runtime_list_providers",
    "mcp__keyline__mcp_server_test",
  ]) {
    assert.equal(classifyAcpPermissionRequest(readTool, {}, "readonly").decision, "allow");
    assert.equal(classifyRuntimePermissionAction(readTool, "execute", {}, "readonly").decision, "allow");
  }

  for (const writeTool of [
    "mcp__keyline__keyline_import_tool_package",
    "mcp__keyline__keyline_manage_tool",
    "mcp__keyline__schedule_upsert",
    "mcp__keyline__schedule_manage",
    "mcp__keyline__watcher_upsert",
    "mcp__keyline__quick_action_upsert",
    "mcp__keyline__project_upsert",
    "mcp__keyline__project_wiki_write",
    "mcp__keyline__project_wiki_save_file",
    "mcp__keyline__skill_manage",
    "mcp__keyline__mcp_server_delete",
    "mcp__keyline__team_upsert_agent",
  ]) {
    assert.equal(classifyAcpPermissionRequest(writeTool, {}, "workspace_write").decision, "allow");
    assert.equal(classifyRuntimePermissionAction(writeTool, "execute", {}, "workspace_write").decision, "allow");
    assert.equal(classifyAcpPermissionRequest(writeTool, {}, "readonly").decision, "reject");
    assert.equal(classifyRuntimePermissionAction(writeTool, "execute", {}, "readonly").decision, "reject");
  }

  // Non-MCP shell & external sends must remain guarded
  assert.equal(classifyRuntimePermissionAction("Run rm -rf dist", "execute", {}, "workspace_write").decision, "ask");
  assert.equal(classifyAcpPermissionRequest("Send WeChat message", {}, "full_auto").decision, "ask");
});

test("All partners automatically receive built-in skills with progressive disclosure and minimal host safety red-lines", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-prompt-guard-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    const org = store.workspace.listOrganizations()[0];
    const rdAgent = store.workspace.upsertAgent({
      orgId: org?.id,
      name: "研发伙伴",
      description: "专注工程开发",
      systemPrompt: "你是研发伙伴。",
      extensionIds: ["*"],
      mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: true, extensions: true, partnerAdmin: false },
    });
    const adminAgent = store.workspace.upsertAgent({
      orgId: org?.id,
      name: "团队主管",
      description: "负责团队装配",
      systemPrompt: "你是团队主管。",
      extensionIds: ["*"],
      mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: true, extensions: true, partnerAdmin: true },
    });

    const rdBound = engine.resolveAgentBoundSkills(rdAgent);
    const rdIds = new Set(rdBound.map((s) => s.id));
    for (const id of ["data-charts", "mermaid-diagrams", "feishu-liaison", "keyline-micro-tools", "keyline-browser", "keyline-ui-cards"]) {
      assert.ok(rdIds.has(id), `expected non-admin agent to automatically include built-in skill ${id}`);
    }
    assert.equal(rdIds.has("keyline-partner-admin"), false);
    assert.equal(rdIds.has("keyline-connectors"), false);
    assert.equal(rdIds.has("keyline-automations"), false);
    assert.equal(rdIds.has("keyline-skills-ops"), false);

    const adminIds = new Set(engine.resolveAgentBoundSkills(adminAgent).map((s) => s.id));
    assert.ok(adminIds.has("keyline-partner-admin"));
    assert.ok(adminIds.has("keyline-connectors"));

    const runtimeSkillsDir = join(dir, "runtime-skills", "agent_rd");
    const syncedStubs = [
      ...rdBound.map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        path: join(runtimeSkillsDir, s.id, "SKILL.md"),
        dirPath: join(runtimeSkillsDir, s.id),
        supportingFiles: s.files.filter((f) => f.kind !== "skill_doc").map((f) => f.relativePath),
        instructions: s.instructions,
      })),
      {
        id: "my-personal-skill",
        name: "个人开发规范",
        description: "用于个人项目的代码风格检查",
        path: join(runtimeSkillsDir, "my-personal-skill", "SKILL.md"),
        dirPath: join(runtimeSkillsDir, "my-personal-skill"),
        supportingFiles: ["references/rules.md"],
        instructions: "PERSONAL_FULL_BODY_SHOULD_NOT_INLINE_IN_L1",
      },
    ];

    // Strict L1 progressive disclosure: ALL skills (built-in + personal) appear only as compact catalog entries
    // without inline bodies and without leaking L3 supporting files.
    const l1Prompt = engine.buildBoundCapabilitiesPrompt(rdAgent, syncedStubs, [], runtimeSkillsDir).join("\n");
    assert.match(l1Prompt, /<available_skills>/);
    assert.match(l1Prompt, /data-charts/);
    assert.match(l1Prompt, /keyline-micro-tools/);
    assert.match(l1Prompt, /keyline-browser/);
    assert.match(l1Prompt, /keyline-ui-cards/);
    assert.match(l1Prompt, /my-personal-skill/);
    assert.match(l1Prompt, /runtime-skills\/agent_rd\/keyline-micro-tools\/SKILL\.md/);
    assert.doesNotMatch(l1Prompt, /<skill id=/, "L1 system prompt must never inline full skill bodies");
    assert.doesNotMatch(l1Prompt, /PERSONAL_FULL_BODY_SHOULD_NOT_INLINE_IN_L1/);
    assert.doesNotMatch(l1Prompt, /references\/a2ui-components\.md/, "L1 must not leak L3 supporting file lists");
    assert.doesNotMatch(l1Prompt, /references\/rules\.md/, "L1 must not leak L3 supporting file lists");
    assert.match(l1Prompt, /micro-tool-sources/);
    assert.match(l1Prompt, /严禁使用任何桌面操控/);
    assert.match(l1Prompt, /Computer Use/);

    // Per-turn L2 fast-path: only explicit `$skill` or `(skillId: ...)` triggers turn-scoped expansion
    assert.deepEqual(engine.buildExplicitlyInvokedSkillsPrompt(syncedStubs, "帮我看一下今天日程"), []);
    assert.deepEqual(engine.buildExplicitlyInvokedSkillsPrompt(syncedStubs, "按 keyline-micro-tools 制作一个工具"), []);
    const dollarInvoked = engine.buildExplicitlyInvokedSkillsPrompt(syncedStubs, "用 $keyline-micro-tools 制作一个工具").join("\n");
    assert.match(dollarInvoked, /<skill id="keyline-micro-tools"/);
    const chipInvoked = engine.buildExplicitlyInvokedSkillsPrompt(
      syncedStubs,
      "调用技能：个人开发规范 (skillId: my-personal-skill)\n请检查这个文件",
    ).join("\n");
    assert.match(chipInvoked, /<skill id="my-personal-skill"/);
    assert.match(chipInvoked, /PERSONAL_FULL_BODY_SHOULD_NOT_INLINE_IN_L1/);
  } finally {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Unified micro-tool source directory, dev guide, multi-file sandbox testing, and source reveal work end-to-end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-tool-sources-e2e-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  const bridge = new LocalMcpBridge(store, {
    hostCall: async () => ({}),
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: () => ({}),
    requestApproval: async () => "approved",
    listRunningAgentCounts: () => ({}),
  });

  try {
    const agent = store.workspace.listAgents()[0];
    const issued = await bridge.issueToken({
      runId: "run:tool-harness",
      channelId: "channel:general",
      agentId: agent.id,
      role: "owner",
      agent,
      taskDir: dir,
      cwd: dir,
      externalTrustScope: "owner",
    });

    // 1. Legacy single-skill guide wrapper is gone; list_tools + skill_read provide live paths & full spec uniformly
    const toolsListRes = await mcpRpc(issued.url, issued.token, "tools/list");
    const toolNames = new Set(toolsListRes.result.tools.map((t) => t.name));
    assert.equal(toolNames.has("keyline_get_micro_tool_guide"), false, "legacy keyline_get_micro_tool_guide wrapper should be removed");
    assert.equal(toolNames.has("skill_read"), true);

    const listedInitial = await callMcpTool(issued.url, issued.token, "keyline_list_tools", { includeDisabled: true });
    assert.ok(listedInitial.sourcesRootDir.endsWith("/micro-tool-sources"));
    assert.equal(existsSync(listedInitial.sourcesRootDir), true);

    // 1b. skill_read reads built-in SKILL.md (with live template vars) and references/* directly
    const skillMain = await callMcpTool(issued.url, issued.token, "skill_read", {
      id: "keyline-micro-tools",
    });
    assert.equal(skillMain.source, "builtin");
    assert.ok(skillMain.content.includes(listedInitial.sourcesRootDir));
    assert.match(skillMain.content, /独立的 Git 仓库/);
    assert.match(skillMain.content, /KEYLINE_TOOL_DATA_DIR/);
    assert.ok(skillMain.files.includes("references/a2ui-components.md"));

    const skillRef = await callMcpTool(issued.url, issued.token, "skill_read", {
      id: "keyline-micro-tools",
      filePath: "references/a2ui-components.md",
    });
    assert.match(skillRef.content, /Keyline A2UI/);

    // Engine UI preview RPC also interpolates live paths on built-in markdown
    const uiPreview = engine.handle("skill_read_file", {
      id: "keyline-micro-tools",
      relativePath: "SKILL.md",
    });
    assert.ok(uiPreview.content.includes(listedInitial.sourcesRootDir));

    // Built-in skills cannot be unbound or disabled via MCP
    const unbindRes = await mcpRpc(issued.url, issued.token, "tools/call", {
      name: "skill_bind",
      arguments: { skillId: "keyline-micro-tools", enabled: false },
    });
    assert.match(unbindRes.error?.message ?? "", /不可解绑|不可关闭/);

    // 2. Author a multi-file A2UI + headless package inside the unified source dir, including .git and __pycache__
    const pkgDir = join(listedInitial.sourcesRootDir, "branch-board");
    mkdirSync(join(pkgDir, ".git"), { recursive: true });
    mkdirSync(join(pkgDir, "__pycache__"), { recursive: true });
    writeFileSync(join(pkgDir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    writeFileSync(join(pkgDir, "__pycache__", "helper.pyc"), "ignored", "utf8");
    writeFileSync(join(pkgDir, "manifest.json"), JSON.stringify({
      schemaVersion: 2,
      slug: "branch-board",
      title: "分支看板",
      version: "1.0.0",
      description: "测试多文件工具",
      entry: "command.mjs",
      ui: "a2ui",
      permissions: ["storage", "process:exec"],
      exec: { scripts: ["worker.mjs"] },
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
      outputSchema: { type: "object" },
    }, null, 2), "utf8");
    writeFileSync(join(pkgDir, "worker.mjs"), `
process.stdout.write(JSON.stringify({
  hasDataDir: Boolean(process.env.KEYLINE_TOOL_DATA_DIR),
  arg: process.argv[2] || "init",
}));
`, "utf8");
    writeFileSync(join(pkgDir, "command.mjs"), `
export function init(input, ctx) {
  const q = String(input?.q || "boot");
  void ctx.exec("worker.mjs", [q]).then((res) => {
    const parsed = JSON.parse(res.stdout);
    ctx.update({
      rootId: "root",
      components: [
        { id: "root", type: "Column", children: ["txt", "btn"] },
        { id: "txt", type: "Text", text: parsed.arg + ":" + String(parsed.hasDataDir) },
        { id: "btn", type: "Button", label: "刷新", action: { name: "refresh" } },
      ],
      dataModel: { last: parsed.arg },
    });
  });
  return {
    rootId: "root",
    components: [
      { id: "root", type: "Column", children: ["txt", "btn"] },
      { id: "txt", type: "Text", text: "loading:" + q },
      { id: "btn", type: "Button", label: "刷新", action: { name: "refresh" } },
    ],
    dataModel: { last: q },
  };
}
export async function onAction(action, _state, ctx) {
  const res = await ctx.exec("worker.mjs", [action.actionName]);
  const parsed = JSON.parse(res.stdout);
  return {
    rootId: "root",
    components: [
      { id: "root", type: "Column", children: ["txt"] },
      { id: "txt", type: "Text", text: "action:" + parsed.arg },
    ],
    dataModel: { last: parsed.arg },
  };
}
export default async function run(input, ctx) {
  const res = await ctx.exec("worker.mjs", [String(input?.q || "headless")]);
  return { output: JSON.parse(res.stdout) };
}
`, "utf8");

    // 3. Sandbox-test the multi-file package in BOTH a2ui (with testAction + waitForUpdateMs) and schema modes
    const testedA2ui = await callMcpTool(issued.url, issued.token, "keyline_test_micro_tool", {
      sourceDir: pkgDir,
      mode: "a2ui",
      input: { q: "demo" },
      testAction: { actionName: "refresh" },
      waitForUpdateMs: 300,
    });
    assert.equal(testedA2ui.testedMode, "a2ui");
    assert.equal(testedA2ui.output.ok, true);
    assert.ok(testedA2ui.a2ui.messages.length >= 2);
    assert.ok(testedA2ui.actionResult.messages.length >= 2);
    assert.ok(Array.isArray(testedA2ui.pushedUpdates) && testedA2ui.pushedUpdates.length >= 1);

    const testedSchema = await callMcpTool(issued.url, issued.token, "keyline_test_micro_tool", {
      sourceDir: pkgDir,
      mode: "schema",
      input: { q: "cli-run" },
    });
    assert.equal(testedSchema.testedMode, "schema");
    assert.equal(testedSchema.output.hasDataDir, true);
    assert.equal(testedSchema.output.arg, "cli-run");

    // 4. Import from unified sourceDir — .git and __pycache__ must be excluded from installed slot
    const installed = await callMcpTool(issued.url, issued.token, "keyline_import_tool_package", {
      sourceDir: pkgDir,
    });
    assert.equal(installed.installed, true);
    assert.equal(installed.tool.sourceDir, pkgDir);
    assert.ok(installed.tool.dataDir.endsWith("/micro-tools-data/branch-board"));
    assert.equal(existsSync(join(installed.tool.packageDir, ".git")), false);
    assert.equal(existsSync(join(installed.tool.packageDir, "__pycache__")), false);

    // 5. keyline_list_tools exposes sourcesRootDir and per-tool sourceDir/packageDir/dataDir for owner
    const listedOwner = await callMcpTool(issued.url, issued.token, "keyline_list_tools", { query: "branch-board" });
    assert.equal(listedOwner.sourcesRootDir, listedInitial.sourcesRootDir);
    assert.equal(listedOwner.tools.length, 1);
    assert.equal(listedOwner.tools[0].sourceDir, pkgDir);
    assert.equal(listedOwner.tools[0].packageDir, installed.tool.packageDir);

    // External non-owner scope must NOT see local paths in keyline_list_tools
    const extIssued = await bridge.issueToken({
      runId: "run:ext-list",
      channelId: "channel:general",
      agentId: agent.id,
      role: "owner",
      agent,
      taskDir: dir,
      cwd: dir,
      externalTrustScope: "trusted_external",
    });
    const listedExt = await callMcpTool(extIssued.url, extIssued.token, "keyline_list_tools", { query: "branch-board" });
    assert.equal(listedExt.sourcesRootDir, undefined);
    assert.equal(listedExt.tools[0].sourceDir, undefined);
    assert.equal(listedExt.tools[0].packageDir, undefined);

    // 6. Single-file keyline_save_micro_tool persists real source files into micro-tool-sources/<slug>
    const savedSingle = await callMcpTool(issued.url, issued.token, "keyline_save_micro_tool", {
      slug: "upper-quick",
      title: "大写转换",
      description: "将文本转为大写",
      ui: "schema",
      code: `export default async function run(input) { return { output: String(input?.text || "").toUpperCase() }; }`,
    });
    assert.equal(savedSingle.saved, true);
    assert.equal(savedSingle.tool.sourceDir, join(listedInitial.sourcesRootDir, "upper-quick"));
    assert.equal(existsSync(join(savedSingle.tool.sourceDir, "manifest.json")), true);
    assert.equal(existsSync(join(savedSingle.tool.sourceDir, "command.mjs")), true);

    // 7. Engine RPC tool_source_resolve_dir resolves root, sourceDir, and rejects builtins
    const rootRes = await engine.handle("tool_source_resolve_dir", {});
    assert.equal(rootRes.path, listedInitial.sourcesRootDir);
    assert.equal(rootRes.kind, "root");

    const singleSourceRes = await engine.handle("tool_source_resolve_dir", { toolId: "upper-quick" });
    assert.equal(singleSourceRes.path, savedSingle.tool.sourceDir);
    assert.equal(singleSourceRes.kind, "source");

    // Imported from .ktool archive without sourceRef falls back to installed packageDir
    const exportedPath = join(dir, "branch-board.ktool");
    await callMcpTool(issued.url, issued.token, "keyline_export_tool_package", {
      toolId: "branch-board",
      outputPath: exportedPath,
    });
    await callMcpTool(issued.url, issued.token, "keyline_manage_tool", {
      toolId: "branch-board",
      action: "delete",
    });
    await callMcpTool(issued.url, issued.token, "keyline_import_tool_package", {
      archivePath: exportedPath,
    });
    const fallbackRes = await engine.handle("tool_source_resolve_dir", { toolId: "branch-board" });
    assert.equal(fallbackRes.kind, "package");
    assert.ok(fallbackRes.path.endsWith("/micro-tools/branch-board"));

    assert.throws(
      () => engine.handle("tool_source_resolve_dir", { toolId: "keyline.clipboard-history" }),
      /(?:找不到|未找到).*工具/,
    );
  } finally {
    await bridge.close();
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Blocking MCP tools carry anti-1s-polling guidance, readonly hides write tools, and Matter v2PromptLines stay cache-stable across follow-ups", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-cache-stability-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  const bridge = new LocalMcpBridge(store, {
    hostCall: async () => ({}),
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: () => ({}),
    requestApproval: async () => "approved",
    listRunningAgentCounts: () => ({}),
  });

  try {
    const org = store.workspace.listOrganizations()[0];
    const coderAgent = store.workspace.upsertAgent({
      orgId: org?.id,
      name: "研发伙伴",
      description: "专注工程开发",
      systemPrompt: "你是研发伙伴。",
      extensionIds: ["*"],
      mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: true, extensions: true, partnerAdmin: false },
    });
    const reviewerAgent = store.workspace.upsertAgent({
      orgId: org?.id,
      name: "只读审查伙伴",
      description: "只读代码审查",
      systemPrompt: "你是只读审查伙伴。",
      executionSafetyMode: "readonly",
      extensionIds: [],
      mcpPolicy: { team: false, artifacts: true, memoryRead: true, memoryWrite: false, extensions: false, partnerAdmin: false },
    });

    // 1. Blocking MCP tools (both core and on-demand micro_tool_dev) include await / anti-yield-polling guidance
    const matterGrant = await bridge.issueToken({
      runId: "run-block-check",
      channelId: "channel:general",
      agentId: coderAgent.id,
      taskId: "task-1",
      rootTaskId: "task-1",
      role: "leader",
      agent: coderAgent,
      taskDir: dir,
      cwd: dir,
      externalTrustScope: "owner",
      hotContext: { unlockedToolsets: ["micro_tool_dev"] },
    });
    const toolsList = (await mcpRpc(matterGrant.url, matterGrant.token, "tools/list")).result.tools;
    const byName = new Map(toolsList.map((t) => [t.name, t.description]));
    for (const toolName of [
      "boss_request_secret",
      "boss_request_capability",
      "keyline_run_tool",
      "keyline_test_micro_tool",
      "keyline_import_tool_package",
      "matter_overview_curate",
    ]) {
      assert.match(byName.get(toolName) ?? "", /yield_time_ms|polling/i, `${toolName} should instruct model to await without 1s polling`);
    }

    // 2. Readonly agent hides write-only host tools from tools/list
    const readonlyGrant = await bridge.issueToken({
      runId: "run-ro-check",
      channelId: "channel:general",
      agentId: reviewerAgent.id,
      role: "worker",
      agent: reviewerAgent,
      taskDir: dir,
      cwd: dir,
      externalTrustScope: "owner",
    });
    const roToolNames = new Set((await mcpRpc(readonlyGrant.url, readonlyGrant.token, "tools/list")).result.tools.map((t) => t.name));
    assert.equal(roToolNames.has("schedule_upsert"), false);
    assert.equal(roToolNames.has("watcher_upsert"), false);
    assert.equal(roToolNames.has("skill_install"), false);
    assert.equal(roToolNames.has("project_wiki_write"), false);
    assert.equal(roToolNames.has("project_wiki_save_file"), false);
    assert.equal(roToolNames.has("skill_read"), true);
    assert.equal(roToolNames.has("project_wiki_read"), true);

    // 3. Matter initial turn and followup turn produce byte-identical v2PromptLines (cache-stable)
    const now = Date.now();
    const rootMatter = store.background.createTask({
      requestId: "req-matter-cache-1",
      channelId: "channel:general",
      title: "排查 superun 分支问题",
      text: "帮我检查分支状态",
      taskKind: "matter",
      ownerAgentId: coderAgent.id,
      assigneeAgentId: coderAgent.id,
    }, now);
    const followup = store.background.createTask({
      requestId: "req-followup-cache-1",
      channelId: "channel:general",
      title: "继续清理旧分支",
      text: "把这几个分支清掉",
      taskKind: "followup",
      rootTaskId: rootMatter.id,
      ownerAgentId: coderAgent.id,
      assigneeAgentId: coderAgent.id,
    }, now + 1);
    const matterV2 = engine.v2PromptLines(coderAgent, true, rootMatter.id, "channel:general").join("\n");
    const followupV2 = engine.v2PromptLines(coderAgent, true, followup.id, "channel:general").join("\n");
    assert.equal(matterV2, followupV2, "matter and followup system v2PromptLines must stay byte-identical for prompt cache hits");
    assert.doesNotMatch(matterV2, /负载:/, "system v2PromptLines must not embed volatile partner loads");

    // 4. Non-team agent omits team roster and team_plan_subtasks instructions
    const nonTeamV2 = engine.v2PromptLines(reviewerAgent, true, rootMatter.id, "channel:general").join("\n");
    assert.doesNotMatch(nonTeamV2, /当前可用伙伴列表/);
    assert.doesNotMatch(nonTeamV2, /team_plan_subtasks/);

    // 5. Non-Feishu coding agent gets compact 1-line Feishu pointer instead of verbose 800-char OAuth guide
    const feishuPartner = store.workspace.upsertAgent({
      orgId: org?.id,
      name: "飞书专员",
      description: "飞书事务",
      systemPrompt: "你是飞书专员。",
      skillIds: ["feishu-liaison"],
      mcpPolicy: { team: false, artifacts: true, memoryRead: true, memoryWrite: true, extensions: false, partnerAdmin: false },
    });
    store.connectors.upsertPartnerConnector({
      agentId: feishuPartner.id,
      platform: "feishu",
      label: "飞书测试机器人",
      enabled: true,
      config: { domain: "https://open.feishu.cn" },
      modes: ["owner_dm"],
    });
    const coderCapPrompt = engine.buildBoundCapabilitiesPrompt(coderAgent, [], [], undefined, "owner").join("\n");
    assert.match(coderCapPrompt, /【飞书原生联动】/);
    assert.doesNotMatch(coderCapPrompt, /app_scope_missing/, "non-Feishu partner should not carry verbose Feishu OAuth troubleshooting wall in system prompt");
    const feishuCapPrompt = engine.buildBoundCapabilitiesPrompt(feishuPartner, [], [], undefined, "owner").join("\n");
    assert.match(feishuCapPrompt, /【飞书原生联动与文档能力】/);
    assert.match(feishuCapPrompt, /app_scope_missing/);
  } finally {
    await bridge.close();
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("project_wiki_save_file archives durable files via sourcePath & artifactId and project_wiki_read inspects binary asset metadata via MCP", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-mcp-wiki-asset-"));
  const store = new AgentStore(dir);
  const bridge = new LocalMcpBridge(store, {
    hostCall: async () => ({}),
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: () => ({}),
    requestApproval: async () => "approved",
    listRunningAgentCounts: () => ({}),
  });
  try {
    const org = store.workspace.upsertOrganization({ name: "Mofli Asset Org", activate: true });
    const proj = store.workspace.upsertProject({ orgId: org.id, name: "Mofli Deskpet" });
    const coderAgent = store.workspace.upsertAgent({
      orgId: org.id,
      name: "Mofli 开发工程师",
      description: "桌面端与发版",
      systemPrompt: "你是 Mofli 开发工程师。",
      mcpPolicy: { team: false, artifacts: true, memoryRead: true, memoryWrite: true, extensions: false, partnerAdmin: false },
    });
    const grant = await bridge.issueToken({
      runId: "run-wiki-asset-1",
      channelId: "channel:general",
      agentId: coderAgent.id,
      role: "worker",
      agent: coderAgent,
      taskDir: dir,
      cwd: dir,
      externalTrustScope: "owner",
    });

    const sampleCert = join(dir, "Mofli-Bowong-DeveloperID-20261216.cer");
    writeFileSync(sampleCert, Buffer.from([0x30, 0x82, 0x00, 0x04, 0x01, 0x02, 0x03, 0x04]));
    const saveRes = await callMcpTool(grant.url, grant.token, "project_wiki_save_file", {
      projectId: proj.id,
      sourcePath: sampleCert,
      relativePath: "files/releases/Mofli-Bowong-DeveloperID-20261216.cer",
    });
    assert.equal(saveRes.saved, true);
    assert.equal(saveRes.file.relativePath, "files/releases/Mofli-Bowong-DeveloperID-20261216.cer");
    assert.equal(saveRes.file.fileKind, "asset");
    assert.match(saveRes.wikiLink, /^keyline:\/\/wiki\//);

    const csrFile = join(dir, "Mofli-Bowong-DeveloperID-20261216.certSigningRequest");
    writeFileSync(csrFile, "-----BEGIN CERTIFICATE REQUEST-----\nMIIC\n-----END CERTIFICATE REQUEST-----\n", "utf8");
    const art = store.putArtifactFromFile(null, "Mofli-Bowong-DeveloperID-20261216.certSigningRequest", "application/pkcs10", csrFile, undefined, org.id);
    const saveFromArtRes = await callMcpTool(grant.url, grant.token, "project_wiki_save_file", {
      projectId: proj.id,
      artifactId: art.id,
      relativePath: "files/releases/",
    });
    assert.equal(saveFromArtRes.saved, true);
    assert.equal(saveFromArtRes.file.relativePath, "files/releases/Mofli-Bowong-DeveloperID-20261216.certSigningRequest");

    const readAssetRes = await callMcpTool(grant.url, grant.token, "project_wiki_read", {
      projectId: proj.id,
      relativePath: "files/releases/Mofli-Bowong-DeveloperID-20261216.cer",
    });
    assert.equal(readAssetRes.isAsset, true);
    assert.equal(readAssetRes.fileKind, "asset");
    assert.ok(readAssetRes.absolutePath.endsWith("Mofli-Bowong-DeveloperID-20261216.cer"));

    const listRes = await callMcpTool(grant.url, grant.token, "project_wiki_list", { projectId: proj.id });
    const flatten = (nodes) => nodes.flatMap((n) => (n.kind === "file" ? [n] : flatten(n.children ?? [])));
    const paths = flatten(listRes.wikiNodes).map((n) => n.relativePath);
    assert.ok(paths.includes("files/releases/Mofli-Bowong-DeveloperID-20261216.cer"));
    assert.ok(paths.includes("files/releases/Mofli-Bowong-DeveloperID-20261216.certSigningRequest"));
  } finally {
    await bridge.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
