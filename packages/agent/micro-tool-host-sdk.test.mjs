import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { handleToolsAndSkillsMcpTool } from "./mcp/handlers-tools-skills.ts";
import {
  hasElevatedMicroToolPermissions,
  isElevatedMicroToolPermission,
  MICRO_TOOL_ALLOWED_PERMISSIONS,
  MICRO_TOOL_HOST_API_SPECS,
  MICRO_TOOL_PERMISSION_LABELS,
} from "./micro-tool-host-api.ts";
import { inspectMicroToolImport } from "./micro-tool-runner.ts";
import { requiresToolImportApproval } from "./mcp/types.ts";
import { AgentStore } from "./store.ts";

process.env.KEYLINE_DISABLE_CLI_BRIDGE = "1";

function createTestMatter(store, { orgId, projectId, channelId, agentId, title, text, completed = false }) {
  return store.createBackgroundTask({
    requestId: `req:${Math.random().toString(36).slice(2)}`,
    title,
    text,
    channelId,
    orgId,
    projectId,
    creatorAgentId: agentId,
    assigneeAgentId: agentId,
    ownerAgentId: agentId,
    taskKind: "matter",
    status: completed ? "completed" : "running",
    matterPhase: completed ? "completed" : "running",
  });
}

test("Micro-tool Host SDK permission metadata, risk classification, and red-line boundaries are consistent", () => {
  for (const perm of MICRO_TOOL_ALLOWED_PERMISSIONS) {
    assert.ok(
      typeof MICRO_TOOL_PERMISSION_LABELS[perm] === "string" && MICRO_TOOL_PERMISSION_LABELS[perm].length > 0,
      `missing Chinese label for permission ${perm}`,
    );
  }

  // Read permissions are standard; write & cross-tool permissions are elevated
  assert.equal(isElevatedMicroToolPermission("keyline:tasks:read"), false);
  assert.equal(isElevatedMicroToolPermission("keyline:projects:read"), false);
  assert.equal(isElevatedMicroToolPermission("keyline:workspace:read"), false);
  assert.equal(isElevatedMicroToolPermission("keyline:automations:read"), false);
  assert.equal(isElevatedMicroToolPermission("keyline:connectors:read"), false);

  assert.equal(isElevatedMicroToolPermission("keyline:tasks:write"), true);
  assert.equal(isElevatedMicroToolPermission("keyline:projects:write"), true);
  assert.equal(isElevatedMicroToolPermission("keyline:memory:write"), true);
  assert.equal(isElevatedMicroToolPermission("keyline:automations:write"), true);
  assert.equal(isElevatedMicroToolPermission("keyline:connectors:write"), true);
  assert.equal(isElevatedMicroToolPermission("keyline:tools:call"), true);
  assert.equal(hasElevatedMicroToolPermissions(["storage", "keyline:tasks:read"]), false);
  assert.equal(hasElevatedMicroToolPermissions(["storage", "keyline:tasks:write"]), true);

  // Security red-lines & disabled silent task creation must NEVER be registered in the Host API catalog
  const registeredMethods = new Set(MICRO_TOOL_HOST_API_SPECS.map((s) => s.method));
  for (const forbidden of [
    "keyline.tasks.create",
    "keyline.approval_resolve",
    "keyline.matter_delete",
    "keyline.project_delete",
    "keyline.organization_delete",
    "keyline.os_sandbox_settings_update",
    "keyline.workspace_backup_export",
    "keyline.audit_trail_clear",
    "keyline.agent_set_extensions",
  ]) {
    assert.equal(registeredMethods.has(forbidden), false, `forbidden method ${forbidden} must not be exposed`);
  }

  // Package inspection properly marks read-only host SDK tools as standard and write tools as elevated
  const dir = mkdtempSync(join(tmpdir(), "keyline-host-sdk-inspect-"));
  try {
    const readDir = join(dir, "reader");
    mkdirSync(readDir, { recursive: true });
    writeFileSync(join(readDir, "manifest.json"), JSON.stringify({
      schemaVersion: 2,
      slug: "task-picker-reader",
      title: "任务检索面板",
      version: "1.0.0",
      entry: "command.mjs",
      permissions: ["storage", "keyline:tasks:read", "keyline:projects:read"],
    }), "utf8");
    writeFileSync(join(readDir, "command.mjs"), "export default async function run() { return { output: {} }; }\n", "utf8");
    const readPreview = inspectMicroToolImport({ kind: "directory", sourceDir: readDir }, []);
    assert.equal(readPreview.riskLevel, "standard");
    assert.equal(requiresToolImportApproval(readPreview, undefined, "agent:a"), false);

    const writeDir = join(dir, "writer");
    mkdirSync(writeDir, { recursive: true });
    writeFileSync(join(writeDir, "manifest.json"), JSON.stringify({
      schemaVersion: 2,
      slug: "task-dispatcher",
      title: "任务派发台",
      version: "1.0.0",
      entry: "command.mjs",
      permissions: ["storage", "keyline:tasks:read", "keyline:tasks:write"],
    }), "utf8");
    writeFileSync(join(writeDir, "command.mjs"), "export default async function run() { return { output: {} }; }\n", "utf8");
    const writePreview = inspectMicroToolImport({ kind: "directory", sourceDir: writeDir }, []);
    assert.equal(writePreview.riskLevel, "elevated");
    assert.equal(requiresToolImportApproval(writePreview, undefined, "agent:a"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Real sandboxed micro-tools access ctx.keyline.* end-to-end with project scoping, writes, cross-tool calls, and audit logging", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-host-sdk-e2e-"));
  const store = new AgentStore(join(dir, "agent-data"));
  const emittedEvents = [];
  const engine = new AgentEngine(
    store,
    async () => ({}),
    () => {},
    (event, payload) => { emittedEvents.push({ event, payload }); },
  );

  try {
    const org = engine.handle("organization_upsert", { name: "研发团队", mission: "高效交付" });
    const orgId = org.id;
    const agents = store.workspace.listAgents(false, orgId);
    const leadAgent = agents[0] ?? engine.handle("agent_upsert", {
      orgId,
      name: "飞书事务助理",
      role: "assistant",
      title: "事务助理",
    });
    assert.ok(leadAgent, "workspace must have an agent");
    const channels = store.workspace.listChannels(false, orgId);
    const channelId = channels[0]?.id ?? "channel:general";

    // Seed two projects + tasks + wiki + memory
    const projSuperun = await engine.handle("project_upsert", {
      orgId,
      name: "superun",
      description: "飞书事务与研发协作项目",
    });
    const projOther = await engine.handle("project_upsert", {
      orgId,
      name: "other-proj",
      description: "无关项目",
    });

    const taskFeishu = createTestMatter(store, {
      orgId,
      projectId: projSuperun.id,
      channelId,
      agentId: leadAgent.id,
      title: "飞书待办台账同步方案",
      text: "梳理 superun 飞书事务台账任务关联流程",
    });
    const taskRelease = createTestMatter(store, {
      orgId,
      projectId: projSuperun.id,
      channelId,
      agentId: leadAgent.id,
      title: "superun 发版检查清单",
      text: "确认生产发布前所有检查项",
      completed: true,
    });
    createTestMatter(store, {
      orgId,
      projectId: projOther.id,
      channelId,
      agentId: leadAgent.id,
      title: "飞书无关项目任务",
      text: "属于 other-proj 的任务",
    });

    await engine.handle("project_wiki_write", {
      projectId: projSuperun.id,
      relativePath: "wiki/overview.md",
      content: "# superun 架构概览\n\n这里记录飞书台账联调规范。",
    });
    await engine.handle("memory_update", {
      scope: "project:superun",
      key: "release_day",
      value: "每周四下午",
    });

    // 1. Register a helper tool for cross-tool calling
    const helperDir = join(dir, "helper-upper");
    mkdirSync(helperDir, { recursive: true });
    writeFileSync(join(helperDir, "manifest.json"), JSON.stringify({
      schemaVersion: 2,
      slug: "helper-upper",
      title: "大写助手",
      version: "1.0.0",
      entry: "command.mjs",
      permissions: [],
    }), "utf8");
    writeFileSync(join(helperDir, "command.mjs"), `
export default async function run(input) {
  return { output: { upper: String(input.text ?? "").toUpperCase() } };
}
`, "utf8");
    const helperTool = await engine.handle("tool_import_package", { sourceDir: helperDir });

    // 2. A tool with read permissions can explicitly select the target of a query.
    const ledgerDir = join(dir, "ledger-panel");
    mkdirSync(ledgerDir, { recursive: true });
    writeFileSync(join(ledgerDir, "manifest.json"), JSON.stringify({
      schemaVersion: 2,
      slug: "ledger-panel",
      title: "我的待办台账",
      version: "1.7.0",
      entry: "command.mjs",
      ui: "a2ui",
      permissions: ["storage", "keyline:tasks:read", "keyline:projects:read", "keyline:workspace:read"],
    }), "utf8");
    writeFileSync(join(ledgerDir, "command.mjs"), `
export function init(_input, ctx) {
  return {
    rootId: "root",
    components: [{ id: "root", type: "Text", text: "台账就绪：" + (ctx.project?.name ?? "无项目") }],
    dataModel: { projectName: ctx.project?.name ?? null, tasks: [] },
  };
}

export async function onAction(action, _state, ctx) {
  if (action.actionName === "search_tasks") {
    const query = String(action.context?.query ?? "");
    const caps = await ctx.keyline.capabilities();
    const projectId = action.context.projectId;
    const scoped = await ctx.keyline.tasks.list({ query, projectId });
    const all = await ctx.keyline.tasks.list({ allProjects: true, query });
    const detail = scoped.tasks[0] ? await ctx.keyline.tasks.get(scoped.tasks[0].id) : null;
    const wiki = await ctx.keyline.wiki.read({ relativePath: "wiki/overview.md", projectId });
    const wikiHits = await ctx.keyline.wiki.search({ query: "联调规范", projectId });
    const mem = await ctx.keyline.memory.search("周四");
    const agents = await ctx.keyline.agents.list();
    return {
      dataModel: {
        caps,
        scoped,
        all,
        detail,
        wikiContent: wiki?.content ?? "",
        wikiHits,
        mem,
        agentCount: agents.agents.length,
      },
      effects: scoped.tasks[0] ? [{ type: "open_url", url: scoped.tasks[0].link }] : [],
    };
  }
  if (action.actionName === "try_forbidden_write") {
    try {
      await ctx.keyline.tasks.rename({ taskId: "${taskFeishu.id}", title: "越权改名" });
      return { dataModel: { blocked: false } };
    } catch (err) {
      return { dataModel: { blocked: true, error: String(err?.message ?? err) } };
    }
  }
  if (action.actionName === "try_redline_rpc") {
    try {
      await ctx.keyline.call("approval_resolve", { id: "x", decision: "approved" });
      return { dataModel: { blocked: false } };
    } catch (err) {
      return { dataModel: { blocked: true, error: String(err?.message ?? err) } };
    }
  }
  return { dataModel: {} };
}
`, "utf8");
    const ledgerTool = await engine.handle("tool_import_package", {
      sourceDir: ledgerDir,
    });

    const initRes = await engine.handle("tool_a2ui_init", {
      toolId: ledgerTool.id,
      projectId: projSuperun.id,
      input: {},
    });
    assert.equal(ledgerTool.projectId, undefined);
    assert.ok(initRes.sessionId);

    // Search tasks scoped to superun project
    const searchRes = await engine.handle("tool_a2ui_action", {
      sessionId: initRes.sessionId,
      action: {
        surfaceId: ledgerTool.slug,
        actionName: "search_tasks",
        sourceComponentId: "search_input",
        context: { query: "飞书", projectId: projSuperun.id },
        dataModel: {},
      },
    });
    const dmMsg = searchRes.messages.find((m) => "updateDataModel" in m);
    assert.ok(dmMsg, "action should return updateDataModel");
    const dm = dmMsg.updateDataModel.value;

    // Scoped query only sees superun's task, NOT other-proj's task
    assert.equal(dm.scoped.projectId, projSuperun.id);
    assert.equal(dm.scoped.tasks.length, 1);
    assert.equal(dm.scoped.tasks[0].id, taskFeishu.id);
    assert.equal(dm.scoped.tasks[0].title, "飞书待办台账同步方案");
    assert.equal(dm.scoped.tasks[0].projectName, "superun");
    assert.equal(dm.scoped.tasks[0].ownerAgentName, leadAgent.name);
    assert.equal(dm.scoped.tasks[0].link, `keyline://task/${taskFeishu.id}`);

    // allProjects: true sees both
    assert.equal(dm.all.tasks.length, 2);

    // open_url effect carries keyline://task/<id>
    assert.deepEqual(searchRes.effects, [{ type: "open_url", url: `keyline://task/${taskFeishu.id}` }]);

    // Task detail, wiki read/search, memory search, agents list, capabilities introspection
    assert.equal(dm.detail.id, taskFeishu.id);
    assert.match(dm.wikiContent, /飞书台账联调规范/);
    assert.ok(dm.wikiHits.hits.length >= 1);
    assert.equal(dm.mem.items.length, 1);
    assert.equal(dm.mem.items[0].key, "release_day");
    assert.ok(dm.agentCount >= 1);
    assert.equal(dm.caps.readOnlyMode, false);
    assert.ok(!dm.caps.project);
    assert.ok(dm.caps.methods.some((m) => m.method === "keyline.tasks.list"));
    assert.equal(dm.caps.methods.some((m) => m.method === "keyline.tasks.rename"), false);

    // Undeclared write permission is blocked cleanly and audited
    const forbiddenWriteRes = await engine.handle("tool_a2ui_action", {
      sessionId: initRes.sessionId,
      action: {
        surfaceId: ledgerTool.slug,
        actionName: "try_forbidden_write",
        sourceComponentId: "btn",
        context: {},
        dataModel: {},
      },
    });
    const fwDm = forbiddenWriteRes.messages.find((m) => "updateDataModel" in m).updateDataModel.value;
    assert.equal(fwDm.blocked, true);
    assert.match(fwDm.error, /keyline:tasks:write/);

    // Red-line RPC method is rejected
    const redlineRes = await engine.handle("tool_a2ui_action", {
      sessionId: initRes.sessionId,
      action: {
        surfaceId: ledgerTool.slug,
        actionName: "try_redline_rpc",
        sourceComponentId: "btn",
        context: {},
        dataModel: {},
      },
    });
    const rlDm = redlineRes.messages.find((m) => "updateDataModel" in m).updateDataModel.value;
    assert.equal(rlDm.blocked, true);
    assert.match(rlDm.error, /不支持的 Keyline 本体方法/);

    await engine.handle("tool_a2ui_close", { sessionId: initRes.sessionId });

    // 3. Elevated tool with write + cross-tool call works and logs audit trail
    const writerDir = join(dir, "ops-writer");
    mkdirSync(writerDir, { recursive: true });
    writeFileSync(join(writerDir, "manifest.json"), JSON.stringify({
      schemaVersion: 2,
      slug: "ops-writer",
      title: "项目操作助手",
      version: "1.0.0",
      entry: "command.mjs",
      permissions: [
        "keyline:tasks:read",
        "keyline:tasks:write",
        "keyline:projects:write",
        "keyline:memory:write",
        "keyline:tools:call",
      ],
    }), "utf8");
    writeFileSync(join(writerDir, "command.mjs"), `
export default async function run(input, ctx) {
  const renamed = await ctx.keyline.tasks.rename(input.taskId, "superun 发版检查清单（已确认）");
  const disp = await ctx.keyline.tasks.setDisposition(input.taskId, "waiting", { reason: "等待灰度放量" });
  const wiki = await ctx.keyline.wiki.write("wiki/ledger-sync.md", "# 台账同步日志\\n\\n已完成。", { projectId: input.projectId });
  const mem = await ctx.keyline.memory.update({ scope: "project:superun", key: "owner", value: "飞书事务助理" });
  const helper = await ctx.keyline.tools.run("helper-upper", { text: "superun" });
  let selfBlocked = false;
  try {
    await ctx.keyline.tools.run("ops-writer", { taskId: input.taskId });
  } catch (err) {
    selfBlocked = /循环调用/.test(String(err?.message ?? err));
  }
  let silentCreateBlocked = false;
  let silentCreateHint = "";
  try {
    await ctx.keyline.call("tasks.create", { text: "不应静默创建" });
  } catch (err) {
    silentCreateHint = String(err?.message ?? err);
    silentCreateBlocked = silentCreateHint.includes("open_new_task") && silentCreateHint.includes("keyline://task/new");
  }
  return {
    output: {
      renamed,
      disp,
      wikiPath: wiki?.relativePath,
      memKey: mem?.key,
      helper: helper?.output,
      selfBlocked,
      silentCreateBlocked,
      hasCreateHelper: typeof ctx.keyline.tasks.create === "function",
    },
  };
}
`, "utf8");
    const writerTool = await engine.handle("tool_import_package", {
      sourceDir: writerDir,
    });

    const runRes = await engine.handle("tool_run", {
      toolId: writerTool.id,
      input: { taskId: taskRelease.id, projectId: projSuperun.id },
    });
    assert.equal(runRes.output.renamed.title, "superun 发版检查清单（已确认）");
    assert.equal(runRes.output.disp.disposition, "waiting");
    assert.equal(runRes.output.memKey, "owner");
    assert.deepEqual(runRes.output.helper, { upper: "SUPERUN" });
    assert.equal(runRes.output.selfBlocked, true);
    assert.equal(runRes.output.silentCreateBlocked, true);
    assert.equal(runRes.output.hasCreateHelper, false);
    assert.ok(helperTool.id);

    // Verify audit trail recorded both allowed writes and earlier denials
    const audits = store.audit.list({ limit: 50 });
    assert.ok(audits.some((e) => e.actorType === "micro_tool" && e.target === "keyline.tasks.rename" && e.outcome === "allowed"));
    assert.ok(audits.some((e) => e.actorType === "micro_tool" && e.target === "keyline.tasks.rename" && e.outcome === "denied"));
    assert.ok(audits.some((e) => e.actorType === "micro_tool" && e.target === "keyline.tools.run" && e.outcome === "allowed"));

    // 4. Read-only test sandbox (micro_tool_test) allows live reads but blocks writes
    const testRes = await engine.handle("micro_tool_test", {
      slug: "draft-host-test",
      title: "试跑主机测试",
      permissions: ["keyline:tasks:read", "keyline:tasks:write"],
      input: { projectId: projSuperun.id },
      code: `
export default async function run(_input, ctx) {
  const caps = await ctx.keyline.capabilities();
  const listed = await ctx.keyline.tasks.list({ projectId: _input.projectId });
  let writeBlockedMsg = "";
  try {
    await ctx.keyline.tasks.rename("${taskFeishu.id}", "试跑不应修改真实数据");
  } catch (err) {
    writeBlockedMsg = String(err?.message ?? err);
  }
  return { output: { readOnlyMode: caps.readOnlyMode, taskCount: listed.tasks.length, writeBlockedMsg } };
}
`,
    });
    assert.equal(testRes.output.readOnlyMode, true);
    assert.equal(testRes.output.taskCount, 2);
    assert.match(testRes.output.writeBlockedMsg, /沙盒试跑模式仅开放只读本体接口/);
    // Confirm original task title was NOT mutated by sandbox test
    assert.equal(store.background.task(taskFeishu.id).title, "飞书待办台账同步方案");
  } finally {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP keyline_test_micro_tool provides live read-only Host SDK and keyline_save_micro_tool requires approval for elevated permissions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-host-sdk-mcp-"));
  const store = new AgentStore(join(dir, "agent-data"));
  const approvalRequests = [];
  let nextApprovalDecision = "rejected";

  const engine = new AgentEngine(store, async () => ({}), () => {});
  const org = engine.handle("organization_upsert", { name: "研发团队", mission: "交付" });
  const orgId = org.id;
  const leadAgent = store.workspace.listAgents(false, orgId)[0] ?? engine.handle("agent_upsert", {
    orgId,
    name: "飞书事务助理",
    role: "assistant",
    title: "事务助理",
  });
  store.workspace.setAgentExtensions(leadAgent.id, ["*"]);
  const channelId = store.workspace.listChannels(false, orgId)[0]?.id ?? "channel:general";
  const proj = store.workspace.upsertProject({ orgId, name: "superun" });
  const task = createTestMatter(store, {
    orgId,
    projectId: proj.id,
    channelId,
    agentId: leadAgent.id,
    title: "飞书联调测试任务",
    text: "测试 MCP 沙盒试跑直接读取项目任务",
  });

  const mcpCtx = {
    store,
    callbacks: {
      hostCall: async () => ({}),
      onTaskCreated: () => {},
      onMailSent: () => {},
      onSubmitReview: () => ({}),
      requestApproval: async (input) => {
        approvalRequests.push(input);
        return nextApprovalDecision;
      },
      listRunningAgentCounts: () => ({}),
      microToolHostBridge: engine.microToolHostBridge,
      microToolTestHostBridge: engine.microToolTestHostBridge,
    },
    skillTemplateVars: () => ({}),
    syncPartnerSkills: () => ({ synced: 0, skillsDir: dir }),
    refreshRunGrantAgent: () => {},
  };

  try {
    const grant = {
      token: "test-token",
      runId: "run-1",
      channelId,
      agentId: leadAgent.id,
      rootTaskId: task.id,
      role: "leader",
      agent: store.workspace.getAgent(leadAgent.id),
      taskDir: dir,
      cwd: dir,
    };

    const callMcp = (name, args) => handleToolsAndSkillsMcpTool(mcpCtx, grant, name, args);

    // 1. keyline_test_micro_tool reads real superun project tasks in sandbox
    const tested = await callMcp("keyline_test_micro_tool", {
      slug: "mcp-task-reader",
      title: "MCP 任务检索",
      permissions: ["keyline:tasks:read"],
      input: {},
      code: `
export default async function run(_input, ctx) {
  const res = await ctx.keyline.tasks.list({ query: "飞书联调" });
  return { output: res };
}
`,
    });
    assert.equal(tested.output.tasks.length, 1);
    assert.equal(tested.output.tasks[0].id, task.id);
    assert.equal(tested.output.tasks[0].link, `keyline://task/${task.id}`);

    // 2. keyline_save_micro_tool with read-only host permission saves without approval
    const savedRead = await callMcp("keyline_save_micro_tool", {
      slug: "mcp-task-reader",
      title: "MCP 任务检索",
      permissions: ["keyline:tasks:read"],
      code: "export default async function run(_input, ctx) { return { output: await ctx.keyline.tasks.list({}) }; }\n",
    });
    assert.equal(savedRead.saved, true);
    assert.equal(approvalRequests.length, 0);

    // 3. keyline_save_micro_tool with elevated keyline:tasks:write triggers approval; rejected cancels save
    nextApprovalDecision = "rejected";
    const rejectedWrite = await callMcp("keyline_save_micro_tool", {
      slug: "mcp-task-writer",
      title: "MCP 任务写入",
      permissions: ["keyline:tasks:write"],
      code: "export default async function run() { return { output: {} }; }\n",
    });
    assert.equal(rejectedWrite.saved, false);
    assert.equal(rejectedWrite.approved, false);
    assert.equal(approvalRequests.length, 1);
    assert.equal(approvalRequests[0].actionKind, "tool_publish");
    assert.equal(store.workspace.listTools().some((t) => t.slug === "mcp-task-writer"), false);

    // 4. Approving allows saving the elevated tool
    nextApprovalDecision = "approved";
    const approvedWrite = await callMcp("keyline_save_micro_tool", {
      slug: "mcp-task-writer",
      title: "MCP 任务写入",
      permissions: ["keyline:tasks:write"],
      code: "export default async function run() { return { output: {} }; }\n",
    });
    assert.equal(approvedWrite.saved, true);
    assert.equal(approvalRequests.length, 2);
    assert.equal(store.workspace.listTools().some((t) => t.slug === "mcp-task-writer"), true);
  } finally {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
