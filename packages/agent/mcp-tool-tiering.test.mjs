import "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { buildMcpCatalogForGrant } from "./mcp/tool-catalog.ts";
import {
  detectMcpHotContext,
  formatToolTypeScriptSignature,
  normalizeCanonicalToolInvocation,
  validateGatewayToolInput,
} from "./mcp/toolset-registry.ts";
import { classifyRuntimePermissionAction } from "./runtime-permissions.ts";

function makeTempDir(t, prefix = "keyline-mcp-tiering-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function rpc(url, token, method, params = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return res.json();
}

function createBridge(store, overrides = {}) {
  return new LocalMcpBridge(store, {
    hostCall: async () => ({}),
    onTaskCreated: () => {},
    onMailSent: () => {},
    onSubmitReview: () => ({}),
    requestApproval: async () => "approved",
    listRunningAgentCounts: () => ({}),
    browser: {
      listTabs: () => [],
      open: async () => ({ tabId: "tab-1", url: "https://example.com", title: "Example", isNewTab: true }),
      switchTab: async () => ({ ok: true, tabId: "tab-1" }),
      closeTab: async () => ({ ok: true }),
    },
    asyncCommands: {
      start: () => ({ jobId: "job-1", status: "running", logPath: "/tmp/job-1.log" }),
      status: () => ({ jobs: [] }),
      cancel: () => ({ cancelled: true }),
    },
    onFeishuDocRead: async (params) => ({ ok: true, ...params }),
    onFeishuDocSearch: async (params) => ({ ok: true, ...params }),
    onFeishuWikiList: async (params) => ({ ok: true, ...params }),
    onFeishuDriveList: async (params) => ({ ok: true, ...params }),
    onFeishuWorkspaceStatus: async () => ({ ok: true, cli: { configuredForThisApp: true } }),
    onFeishuOAuthBegin: async () => ({ ok: true, sessionId: "fs-oauth-1" }),
    onFeishuOAuthPoll: async (params) => ({ ok: true, status: "pending", ...params }),
    onFeishuBridgeSync: async (params) => ({ ok: true, ...params }),
    onGitHubStatus: async () => ({ ok: true, connections: [] }),
    onGitHubRepoList: async () => ({ ok: true, repos: [] }),
    onGitHubIssueList: async (params) => ({ ok: true, mode: "list", ...params }),
    onGitHubIssueSearch: async (params) => ({ ok: true, mode: "search", ...params }),
    onGitHubIssueRead: async (params) => ({ ok: true, ...params }),
    onGitHubPrRead: async (params) => ({ ok: true, ...params }),
    onGitHubIssueComment: async (params) => ({ ok: true, ...params }),
    onGitHubIssueCreate: async (params) => ({ ok: true, ...params }),
    onConnectorQrBegin: async (params) => ({ ok: true, sessionId: "qr-1", ...params }),
    onConnectorQrPoll: async (params) => ({ ok: true, status: "pending", ...params }),
    onConnectorUpsert: async (params) => ({ ok: true, mode: "upsert", ...params }),
    onConnectorUpdateBinding: async (params) => ({ ok: true, mode: "update_binding", ...params }),
    onSetExternalReplyMode: () => {},
    onExecuteGroupRelay: async () => ({ ok: true }),
    ...overrides,
  });
}

test("3-tier MCP catalog enforces strict tool-count and schema-size guardrails across all scenarios", async (t) => {
  const dir = makeTempDir(t);
  const store = new AgentStore(dir);
  t.after(() => store.close());

  const org = store.workspace.upsertOrganization({ name: "Tiering Test Org" });
  const chief = store.workspace.upsertAgent({
    orgId: org.id,
    name: "大管家",
    description: "首席管理员伙伴",
    isSecretary: true,
    extensionIds: ["*"],
    mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: true, extensions: true, partnerAdmin: true },
  });
  const specialist = store.workspace.upsertAgent({
    orgId: org.id,
    name: "研发工程师",
    description: "普通专业伙伴",
    extensionIds: ["*"],
    mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: true, extensions: true, partnerAdmin: false },
  });
  const readonlyReviewer = store.workspace.upsertAgent({
    orgId: org.id,
    name: "只读审查员",
    description: "只读模式伙伴",
    executionSafetyMode: "readonly",
    extensionIds: ["*"],
    mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: false, extensions: true, partnerAdmin: false },
  });

  // Connect both Feishu and GitHub endpoints to stress-test maximum connected state
  const feishuRec = store.connectors.upsertPartnerConnector({ agentId: chief.id, platform: "feishu", label: "飞书机器人", enabled: true });
  // Each IM account has one active partner. A second binding requires an explicit transfer.
  assert.throws(() => store.connectors.upsertPartnerConnector({ agentId:specialist.id, endpointId:feishuRec.endpoint.id, platform:"feishu", label:"飞书机器人", enabled:true }),/转绑/);
  const feishuEp = store.connectors.upsertPartnerConnector({ agentId:specialist.id, platform:"feishu", label:"飞书项目机器人", enabled:true }).endpoint;
  store.connectors.upsertEndpoint({ platform: "github", label: "GitHub 账号", enabled: true });

  const bridge = createBridge(store);
  t.after(() => bridge.close());

  // 1. Chief partner normal foreground chat (even with Feishu + GitHub connected!)
  const chiefChat = await bridge.issueToken({
    runId: "run-chief-chat",
    channelId: "ch-chat",
    agentId: chief.id,
    role: "leader",
    agent: chief,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const abort = new AbortController();
  assert.equal(await chiefChat.waitForCatalog(abort.signal, 5), false);
  const loaded = chiefChat.waitForCatalog(abort.signal);
  const chiefChatTools = (await rpc(chiefChat.url, chiefChat.token, "tools/list")).result.tools;
  assert.equal(await loaded, true);
  assert.equal(await chiefChat.waitForCatalog(abort.signal, 5), true);
  abort.abort();
  assert.equal(await chiefChat.waitForCatalog(abort.signal, 5), false);
  const chiefChatBytes = Buffer.byteLength(JSON.stringify(chiefChatTools), "utf8");
  assert.ok(chiefChatTools.length <= 28, `chief normal chat exposed ${chiefChatTools.length} tools (expected <= 28)`);
  assert.ok(chiefChatBytes <= 22_000, `chief normal chat schema is ${chiefChatBytes} bytes (expected <= 22000)`);
  assert.equal(new Set(chiefChatTools.map((x) => x.name)).size, chiefChatTools.length, "tool names must be unique");

  // 2. Specialist normal foreground chat
  const specChat = await bridge.issueToken({
    runId: "run-spec-chat",
    channelId: "ch-chat",
    agentId: specialist.id,
    role: "worker",
    agent: specialist,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const specChatTools = (await rpc(specChat.url, specChat.token, "tools/list")).result.tools;
  const specChatBytes = Buffer.byteLength(JSON.stringify(specChatTools), "utf8");
  assert.ok(specChatTools.length <= 28, `specialist normal chat exposed ${specChatTools.length} tools (expected <= 28)`);
  assert.ok(specChatBytes <= 22_000, `specialist normal chat schema is ${specChatBytes} bytes (expected <= 22000)`);

  // 3. Matter default (no external hot-mount)
  const chiefMatter = await bridge.issueToken({
    runId: "run-chief-matter",
    channelId: "ch-matter",
    agentId: chief.id,
    taskId: "matter-1",
    rootTaskId: "matter-1",
    role: "leader",
    agent: chief,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const chiefMatterTools = (await rpc(chiefMatter.url, chiefMatter.token, "tools/list")).result.tools;
  const chiefMatterBytes = Buffer.byteLength(JSON.stringify(chiefMatterTools), "utf8");
  assert.ok(chiefMatterTools.length <= 36, `default Matter exposed ${chiefMatterTools.length} tools (expected <= 36)`);
  assert.ok(chiefMatterBytes <= 28_000, `default Matter schema is ${chiefMatterBytes} bytes (expected <= 28000)`);
  const chiefMatterNames = new Set(chiefMatterTools.map((x) => x.name));
  assert.ok(chiefMatterNames.has("team_handoff"));
  const handoff = chiefMatterTools.find((tool) => tool.name === "team_handoff");
  assert.match(handoff.description, /revision.*only for authorized fixes/);
  const contextGuide = handoff.inputSchema.properties.contextMode.description;
  assert.match(contextGuide, /own Matter session by default, including rechecks/);
  assert.match(contextGuide, /clean only for an explicitly requested fresh session/);
  const verify = chiefMatterTools.find((tool) => tool.name === "independent_verify");
  assert.match(verify.description, /explicit fresh assessment.*reviewerAgentId/);
  assert.doesNotMatch(verify.description, /unpolluted/);
  assert.ok(chiefMatterNames.has("matter_overview_curate"));
  assert.equal(chiefMatterNames.has("matter_create"), false);

  // 4. Extreme hot-mount (Matter + Feishu + GitHub + Browser + Project all hot-mounted!)
  const extremeMatter = await bridge.issueToken({
    runId: "run-extreme",
    channelId: "ch-matter",
    agentId: chief.id,
    taskId: "matter-2",
    rootTaskId: "matter-2",
    role: "leader",
    agent: chief,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
    hotContext: { browser: true, feishu: true, github: true, project: true },
  });
  const extremeTools = (await rpc(extremeMatter.url, extremeMatter.token, "tools/list")).result.tools;
  const extremeBytes = Buffer.byteLength(JSON.stringify(extremeTools), "utf8");
  assert.ok(extremeTools.length <= 58, `extreme hot-mounted Matter exposed ${extremeTools.length} tools (expected <= 58, well below 128 cap)`);
  assert.ok(extremeBytes <= 42_000, `extreme hot-mounted schema is ${extremeBytes} bytes (expected <= 42000)`);
  const extremeNames = new Set(extremeTools.map((x) => x.name));
  assert.ok(extremeNames.has("browser_open"));
  assert.ok(extremeNames.has("feishu_doc_read"));
  assert.ok(extremeNames.has("github_pr_read"));
  assert.ok(extremeNames.has("project_wiki_write"));

  // 5. Readonly mode hides keyline_toolset_exec & write tools while preserving keyline_toolset_help + keyline_toolset_read
  const roGrant = await bridge.issueToken({
    runId: "run-ro",
    channelId: "ch-ro",
    agentId: readonlyReviewer.id,
    role: "worker",
    agent: readonlyReviewer,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const roTools = (await rpc(roGrant.url, roGrant.token, "tools/list")).result.tools;
  const roNames = new Set(roTools.map((x) => x.name));
  assert.ok(roTools.length <= 24, `readonly chat exposed ${roTools.length} tools (expected <= 24)`);
  assert.ok(roNames.has("keyline_toolset_help"));
  assert.ok(roNames.has("keyline_toolset_read"));
  assert.equal(roNames.has("keyline_toolset_exec"), false);
  assert.equal(roNames.has("async_command_start"), false);

  // 6. External group chat stays ultra-lean and strictly bot-scoped
  const extGrant = await bridge.issueToken({
    runId: "run-ext",
    channelId: "ext:feishu:grp",
    agentId: specialist.id,
    role: "worker",
    agent: specialist,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "trusted_external",
    externalLink: {
      id: "link-1",
      channelId: "ext:feishu:grp",
      agentId: specialist.id,
      endpointId: feishuEp.id,
      platform: "feishu",
      sourceKind: "group",
      externalChatId: "oc_1",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    externalInboundMessageId: "om_1",
    externalSupportsThreads: true,
    sameGroupPeers: [{ agentId: chief.id, name: chief.name, slug: chief.slug, canRelayInGroup: true }],
  });
  const extTools = (await rpc(extGrant.url, extGrant.token, "tools/list")).result.tools;
  assert.ok(extTools.length <= 24, `external group exposed ${extTools.length} tools (expected <= 24)`);
  const extNames = new Set(extTools.map((x) => x.name));
  assert.ok(extNames.has("feishu_doc_read"));
  assert.ok(extNames.has("external_group_set_reply_mode"));
  assert.ok(extNames.has("external_group_relay"));
  assert.equal(extNames.has("memory_write"), false);
  // External colleague chat MUST reject all owner-only write tools even through keyline_toolset_exec
  for (const forbidden of ["schedule_upsert", "project_upsert", "keyline_save_micro_tool", "skill_install", "feishu_bridge_sync"]) {
    const blocked = await rpc(extGrant.url, extGrant.token, "tools/call", {
      name: "keyline_toolset_exec",
      arguments: { tool: forbidden, input: {} },
    });
    assert.match(blocked.error?.message ?? "", /无权调用/, `external chat must reject ${forbidden} via gateway`);
  }
});

test("Zero-restart gateway (help / read / exec) dispatches on-demand tools, enforces readonly & auth, and provides didYouMean validation", async (t) => {
  const dir = makeTempDir(t);
  const store = new AgentStore(dir);
  t.after(() => store.close());

  const org = store.workspace.upsertOrganization({ name: "Gateway Test Org" });
  const worker = store.workspace.upsertAgent({
    orgId: org.id,
    name: "普通伙伴",
    description: "普通伙伴",
    extensionIds: ["*"],
    mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: true, extensions: true, partnerAdmin: false },
  });
  const readonlyAgent = store.workspace.upsertAgent({
    orgId: org.id,
    name: "只读伙伴",
    description: "只读",
    executionSafetyMode: "readonly",
    extensionIds: ["*"],
    mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: false, extensions: true, partnerAdmin: false },
  });

  const unlockedEvents = [];
  const bridge = createBridge(store, {
    onToolsetUnlocked: (ev) => unlockedEvents.push(ev),
  });
  t.after(() => bridge.close());

  const grant = await bridge.issueToken({
    runId: "run-gw-1",
    channelId: "ch-1",
    agentId: worker.id,
    role: "leader",
    agent: worker,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });

  // 1. keyline_toolset_help returns compact TS signatures & triggers unlock callback
  const helpRes = await rpc(grant.url, grant.token, "tools/call", {
    name: "keyline_toolset_help",
    arguments: { toolset: "automation" },
  });
  const helpPayload = JSON.parse(helpRes.result.content[0].text);
  assert.equal(helpPayload.toolset, "automation");
  assert.ok(helpPayload.tools.some((x) => x.name === "schedule_upsert" && x.mode === "exec" && x.signature.includes("cadence:")));
  assert.ok(helpPayload.tools.some((x) => x.name === "schedule_list" && x.mode === "read"));
  assert.equal(unlockedEvents.length, 1);
  assert.equal(unlockedEvents[0].toolset, "automation");

  // 2. Unauthorized toolset gives actionable boss_request_capability hint
  const deniedHelp = await rpc(grant.url, grant.token, "tools/call", {
    name: "keyline_toolset_help",
    arguments: { toolset: "connectors" },
  });
  assert.match(deniedHelp.error.message, /partner_admin/);
  assert.match(deniedHelp.error.message, /boss_request_capability/);

  // 3. keyline_toolset_read invokes read-only on-demand tools cleanly
  const listProjects = await rpc(grant.url, grant.token, "tools/call", {
    name: "keyline_toolset_read",
    arguments: { tool: "project_list", input: {} },
  });
  assert.ok(Array.isArray(JSON.parse(listProjects.result.content[0].text).projects));

  // 4. keyline_toolset_read rejects write tools (including browser_tabs close)
  const badReadWrite = await rpc(grant.url, grant.token, "tools/call", {
    name: "keyline_toolset_read",
    arguments: { tool: "project_upsert", input: { name: "Demo" } },
  });
  assert.match(badReadWrite.error.message, /keyline_toolset_exec/);

  const badBrowserClose = await rpc(grant.url, grant.token, "tools/call", {
    name: "keyline_toolset_read",
    arguments: { tool: "browser_tabs", input: { action: "close" } },
  });
  assert.match(badBrowserClose.error.message, /keyline_toolset_exec/);

  // 5. keyline_toolset_exec returns didYouMean self-healing error on misspelled/missing fields
  const typoExec = await rpc(grant.url, grant.token, "tools/call", {
    name: "keyline_toolset_exec",
    arguments: { tool: "schedule_upsert", input: { title: "早报", cadnce: "daily" } },
  });
  assert.match(typoExec.error.message, /缺少必填字段 \[cadence\]/);
  assert.match(typoExec.error.message, /did you mean "cadence"/);

  // 6. keyline_toolset_exec executes valid write tools natively
  const createdProject = await rpc(grant.url, grant.token, "tools/call", {
    name: "keyline_toolset_exec",
    arguments: { tool: "project_upsert", input: { name: "Gateway Project" } },
  });
  assert.equal(JSON.parse(createdProject.result.content[0].text).project.name, "Gateway Project");

  // 7. Readonly agent can call keyline_toolset_read, NEVER keyline_toolset_exec
  const roGrant = await bridge.issueToken({
    runId: "run-gw-ro",
    channelId: "ch-1",
    agentId: readonlyAgent.id,
    role: "worker",
    agent: readonlyAgent,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const roReadOk = await rpc(roGrant.url, roGrant.token, "tools/call", {
    name: "keyline_toolset_read",
    arguments: { tool: "schedule_list", input: {} },
  });
  assert.ok(roReadOk.result?.content?.[0]?.text);
  const roExecDenied = await rpc(roGrant.url, roGrant.token, "tools/call", {
    name: "keyline_toolset_exec",
    arguments: { tool: "project_upsert", input: { name: "Blocked" } },
  });
  assert.match(roExecDenied.error.message, /无权调用|只读/);
});

test("Isomorphic canonical tools and legacy aliases normalize cleanly without breaking compatibility", () => {
  // 1. boss_ask_decision routes by Matter vs foreground context
  assert.equal(
    normalizeCanonicalToolInvocation({ rootTaskId: "m-1" }, "boss_ask_decision", { title: "T", summary: "S" }).handlerToolName,
    "team_escalate_to_boss",
  );
  assert.equal(
    normalizeCanonicalToolInvocation({}, "boss_ask_decision", { title: "T", summary: "S" }).handlerToolName,
    "boss_ask_decision",
  );

  // 2. team_subtask_recover
  const retryNorm = normalizeCanonicalToolInvocation({}, "team_subtask_recover", { taskId: "t1", action: "retry", feedback: "fix" });
  assert.equal(retryNorm.handlerToolName, "team_retry_subtask");
  assert.equal(retryNorm.handlerArgs.feedback, "fix");
  const skipNorm = normalizeCanonicalToolInvocation({}, "team_subtask_recover", { taskId: "t1", action: "skip", reason: "done" });
  assert.equal(skipNorm.handlerToolName, "team_skip_subtask");
  assert.equal(skipNorm.handlerArgs.reason, "done");

  // 3. artifact_list(scope=shared)
  assert.equal(normalizeCanonicalToolInvocation({}, "artifact_list", { scope: "shared" }).handlerToolName, "shared_workspace_list");
  assert.equal(normalizeCanonicalToolInvocation({}, "artifact_list", {}).handlerToolName, "artifact_list");

  // 4. matter_doc_read (list vs read)
  assert.equal(normalizeCanonicalToolInvocation({}, "matter_doc_read", {}).handlerToolName, "matter_doc_list");
  assert.equal(normalizeCanonicalToolInvocation({}, "matter_doc_read", { docKey: "plan" }).handlerToolName, "matter_doc_read");

  // 5. memory_write (save vs forget)
  assert.equal(normalizeCanonicalToolInvocation({}, "memory_write", { action: "save", key: "k", value: "v" }).handlerToolName, "memory_propose");
  assert.equal(normalizeCanonicalToolInvocation({}, "memory_write", { action: "forget", key: "k" }).handlerToolName, "memory_forget");

  // 6. project_wiki_list (list vs query search) & project_wiki_write (text vs binary file)
  assert.equal(normalizeCanonicalToolInvocation({}, "project_wiki_list", {}).handlerToolName, "project_wiki_list");
  assert.equal(normalizeCanonicalToolInvocation({}, "project_wiki_list", { query: "arch" }).handlerToolName, "project_wiki_search");
  assert.equal(normalizeCanonicalToolInvocation({}, "project_wiki_write", { relativePath: "a.md", content: "hi" }).handlerToolName, "project_wiki_write");
  assert.equal(normalizeCanonicalToolInvocation({}, "project_wiki_write", { relativePath: "a.pdf", sourcePath: "/tmp/a.pdf" }).handlerToolName, "project_wiki_save_file");

  // 7. skill_read (list vs read)
  assert.equal(normalizeCanonicalToolInvocation({}, "skill_read", {}).handlerToolName, "skill_list");
  assert.equal(normalizeCanonicalToolInvocation({}, "skill_read", { id: "keyline-browser" }).handlerToolName, "skill_read");

  // 8. browser_tabs
  assert.equal(normalizeCanonicalToolInvocation({}, "browser_tabs", { action: "list" }).handlerToolName, "browser_list_tabs");
  assert.equal(normalizeCanonicalToolInvocation({}, "browser_tabs", { action: "switch", tabId: "t1" }).handlerToolName, "browser_switch_tab");
  assert.equal(normalizeCanonicalToolInvocation({}, "browser_tabs", { action: "close", tabId: "t1" }).handlerToolName, "browser_close");

  // 9. feishu_oauth & connector_qr & connector_upsert & github_issue_list
  assert.equal(normalizeCanonicalToolInvocation({}, "feishu_oauth", { action: "begin" }).handlerToolName, "feishu_oauth_begin");
  assert.equal(normalizeCanonicalToolInvocation({}, "feishu_oauth", { action: "poll", sessionId: "s1" }).handlerToolName, "feishu_oauth_poll");
  assert.equal(normalizeCanonicalToolInvocation({}, "connector_qr", { action: "begin", platform: "wechat" }).handlerToolName, "connector_qr_begin");
  assert.equal(normalizeCanonicalToolInvocation({}, "connector_qr", { action: "poll", sessionId: "s1", agentId: "a1" }).handlerToolName, "connector_qr_poll");
  assert.equal(normalizeCanonicalToolInvocation({}, "connector_upsert", { bindingId: "b1", enabled: false }).handlerToolName, "connector_update_binding");
  assert.equal(normalizeCanonicalToolInvocation({}, "connector_upsert", { agentId: "a1", platform: "wecom" }).handlerToolName, "connector_upsert");
  assert.equal(normalizeCanonicalToolInvocation({}, "github_issue_list", { repo: "o/r" }).handlerToolName, "github_issue_list");
  assert.equal(normalizeCanonicalToolInvocation({}, "github_issue_list", { query: "crash" }).handlerToolName, "github_issue_search");

  // TS signature & validator helpers
  const sampleTool = {
    name: "demo",
    description: "demo",
    inputSchema: {
      type: "object",
      properties: { mode: { type: "string", enum: ["a", "b"] }, count: { type: "integer" } },
      required: ["mode"],
      additionalProperties: false,
    },
  };
  assert.equal(formatToolTypeScriptSignature(sampleTool), 'demo({ mode: "a" | "b"; count?: number })');
  assert.match(validateGatewayToolInput(sampleTool, { mde: "a" }) ?? "", /did you mean "mode"/);
  assert.equal(validateGatewayToolInput(sampleTool, { mode: "a" }), undefined);
});

test("detectMcpHotContext promotes browser/feishu/github/project/skills only when relevant", () => {
  assert.deepEqual(detectMcpHotContext({ promptText: "帮我总结这段会议纪要" }), {});
  assert.deepEqual(detectMcpHotContext({ promptText: "打开 https://docs.example.com/guide 看下接口" }), { browser: true });
  for (const host of ["feishu.cn", "larksuite.com", "larkoffice.com"]) {
    assert.deepEqual(detectMcpHotContext({ promptText: `读一下 https://acme.${host}/docx/abc123` }), { feishu: true, browser: true });
  }
  assert.deepEqual(detectMcpHotContext({ promptText: "飞书多维表格" }), { feishu: true });
  assert.deepEqual(detectMcpHotContext({ explicitSkillIds: ["feishu-liaison"] }), { feishu: true, unlockedToolsets: ["feishu"] });
  assert.deepEqual(detectMcpHotContext({ promptText: "https://project.example/path?source=github.com" }), { browser: true });
  assert.deepEqual(detectMcpHotContext({ promptText: "查下 https://github.com/org/repo/pull/42 的 diff" }), { github: true });
  assert.deepEqual(
    detectMcpHotContext({ promptText: "继续", hasActiveBrowserTabs: true, hasProject: true, explicitSkillIds: ["keyline-micro-tools"] }),
    { browser: true, project: true, unlockedToolsets: ["micro_tool_dev"] },
  );
});

test("Runtime permission classifier allows gateway read/help without false external_send prompts and blocks exec in readonly", () => {
  // Even when input payload mentions "feishu" or "mail", read/help gateway must be allowed cleanly
  assert.equal(
    classifyRuntimePermissionAction("mcp__keyline__keyline_toolset_help", "mcp", { toolset: "feishu" }, "workspace_write").decision,
    "allow",
  );
  assert.equal(
    classifyRuntimePermissionAction("mcp__keyline__keyline_toolset_read", "mcp", { tool: "apple_mail_search", input: { query: "invoice" } }, "readonly").decision,
    "allow",
  );
  assert.equal(
    classifyRuntimePermissionAction("mcp__keyline__keyline_toolset_exec", "mcp", { tool: "schedule_upsert" }, "workspace_write").decision,
    "allow",
  );
  assert.equal(
    classifyRuntimePermissionAction("mcp__keyline__keyline_toolset_exec", "mcp", { tool: "schedule_upsert" }, "readonly").decision,
    "reject",
  );
  assert.equal(
    classifyRuntimePermissionAction("mcp__keyline__memory_write", "mcp", { action: "save", key: "k", value: "v" }, "readonly").decision,
    "reject",
  );
  assert.equal(
    classifyRuntimePermissionAction("mcp__keyline__boss_ask_decision", "mcp", { title: "t", summary: "s" }, "readonly").decision,
    "allow",
  );
});

test("sidebar wording promotes the browser tools without tying presentation to a vendor", () => {
  for (const promptText of ["在内置浏览器展示这个项目", "用内部浏览器", "查看画布", "侧栏浏览器里看看"]) {
    assert.equal(detectMcpHotContext({ promptText }).browser, true);
  }
  assert.equal(detectMcpHotContext({ promptText: "查询生成任务进度" }).browser, undefined);
});
