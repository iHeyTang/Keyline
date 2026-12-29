import assert from "node:assert/strict";
import test from "node:test";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { buildMcpCatalogForGrant } from "./mcp/tool-catalog.ts";
import { detectMcpHotContext } from "./mcp/toolset-registry.ts";
import { DEFAULT_MCP_POLICY } from "./workspace-store-mappers.ts";

const context = {
  store: {
    connectors: { listBindingsForAgent: () => [], listChannelLinksForAgent: () => [] },
    snapshot: () => ({ runs: [], messages: [] }),
  },
  callbacks: {
    onSetExternalReplyMode() {}, onExecuteGroupRelay() {},
    browser: {}, asyncCommands: {}, asyncWakeups: {},
  },
};
const detect = (promptText, extras) => detectMcpHotContext({ promptText, hasAdditionalContext: false, ...extras });
const base = {
  runId: "run", channelId: "chat", agentId: "agent", role: "worker",
  agent: { id: "agent", mcpPolicy: DEFAULT_MCP_POLICY, skillIds: [], executionSafetyMode: "approve_high_risk" },
  taskDir: ".", cwd: ".",
};
const direct = {
  ...base, privateChatTaskRouting: {}, workspaceInspection: true,
  agent: { ...base.agent, executionSafetyMode: "readonly" },
};
const group = {
  ...base, externalTrustScope: "trusted_external", externalLink: { sourceKind: "group", platform: "feishu" },
  externalInboundMessageId: "msg", externalSupportsThreads: true,
};
const catalog = (grant, prompt = "你好") => buildMcpCatalogForGrant({
  hotContext: detect(prompt, { externalPlatform: grant.externalLink?.platform }), ...grant,
}, context);

test("only standalone greetings opt in; replies, approvals and short tasks retain the normal catalog", () => {
  for (const greeting of ["你好！", "  Hi ", "hello", "早上好。", "在吗？"]) {
    assert.equal(detect(greeting).standaloneGreeting, true);
  }
  for (const text of ["好", "OK", "继续", "同意", "Hi, help", "你好\n发文件", "请切换话题", "看截图", "你好 $tool"]) {
    assert.ok(!detect(text).standaloneGreeting);
  }
  assert.ok(!detectMcpHotContext({ promptText: "hi" }).standaloneGreeting);
  for (const extras of [
    { hasAdditionalContext: true }, { hasProject: true }, { projectContextUrls: ["https://example.org"] },
    { hasActiveBrowserTabs: true }, { explicitSkillIds: ["custom"] }, { extraUnlockedToolsets: ["connectors"] },
  ]) assert.ok(!detect("你好", extras).standaloneGreeting);

  for (const overrides of [
    { rootTaskId: "matter" }, { taskId: "task" }, { externalInboundInThread: true },
    { relayContext: { remainingHops: 1 } }, { agent: { ...base.agent, skillIds: ["bound"] } },
    { externalLink: { sourceKind: "feed" } }, { unlockedToolsets: new Set(["team_advanced"]) },
    { nativeToolAllowlist: ["artifact_read"] }, { piHostMode: "external" }, { piAttachmentIds: ["attachment"] },
  ]) {
    const grant = { ...group, ...overrides };
    assert.deepEqual(catalog(grant).exposedTools, catalog(grant, "继续").exposedTools);
  }
});

test("greetings preserve grant permissions, approval tools, external routing and readonly restrictions", () => {
  for (const grant of [
    direct, group, { ...group, sameGroupPeers: [{ canRelayInGroup: true }] },
    { ...base, externalLink: { sourceKind: "owner_dm" } },
    { ...group, agent: { ...base.agent, mcpPolicy: { team: false, artifacts: false, extensions: false } } },
  ]) {
    const compact = catalog(grant);
    const full = catalog(grant, "继续");
    assert.deepEqual([...compact.authorizedTools.keys()], [...full.authorizedTools.keys()]);
    const deferred = compact.onDemandToolsets.get("chat_tools");
    assert.ok(deferred?.length);
    const visible = new Map(compact.exposedTools.map(t => [t.name, t]));
    for (const tool of full.exposedTools) {
      if (!visible.has(tool.name)) assert.ok(deferred.some(t => t.name === tool.name));
      if (/^(boss_|external_group_|matter_create)/.test(tool.name)) assert.deepEqual(visible.get(tool.name), tool);
    }
    if (grant === direct || grant === group) {
      assert.ok(Buffer.byteLength(JSON.stringify(compact.exposedTools)) < Buffer.byteLength(JSON.stringify(full.exposedTools)) / 2);
    }
    if (grant === direct) assert.equal(visible.has("keyline_toolset_exec"), false);
    if (!grant.agent.mcpPolicy.artifacts) assert.ok(!deferred.some(tool => tool.name === "artifact_read"));
  }
});

test("live MCP returns a compact greeting, dispatches via the existing gateway, and restores discovery on help", async t => {
  const replyModes = [];
  const bridge = new LocalMcpBridge(context.store, {
    ...context.callbacks,
    onSetExternalReplyMode: ({ mode }) => replyModes.push(mode),
    listPluginAgentTools: () => [{
      capability: true, pluginName: "Test", pluginSlug: "test",
      tool: { name: "test_plugin_read", description: "test", riskLevel: "read" },
    }],
  });
  t.after(() => bridge.close());
  const session = async (grant, promptText) => {
    const { url, token } = await bridge.issueToken({ ...grant, hotContext: detect(promptText) });
    const rpc = async (method, params) => {
      const response = await fetch(url, {
        method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const { result, error } = await response.json();
      if (error) throw new Error(error.message);
      return result;
    };
    return {
      names: async () => (await rpc("tools/list")).tools.map(t => t.name),
      call: async (name, args) => {
        const result = await rpc("tools/call", { name, arguments: args });
        const payload = JSON.parse(result.content[0].text);
        if (result.isError) throw new Error(payload.error);
        return payload;
      },
    };
  };
  const cold = await session(direct, "你好");
  assert.ok(!(await cold.names()).includes("test_plugin_read"));
  assert.ok(!(await cold.names()).includes("artifact_list"));
  assert.deepEqual(await cold.call("keyline_toolset_read", { tool: "artifact_list" }), { artifacts: [] });
  await assert.rejects(cold.call("keyline_toolset_exec", { tool: "memory_write" }), /无权/);
  await assert.rejects(cold.call("keyline_toolset_read", { tool: "memory_write" }), /无权/);
  const args = { toolset: "chat_tools", tool: "artifact_list" };
  for (let i = 0; i < 2; i++) {
    assert.equal((await cold.call("keyline_toolset_help", args)).tools[0].name, "artifact_list");
  }
  const followup = await session(direct, "继续");
  assert.deepEqual(await cold.names(), await followup.names());
  assert.ok((await followup.names()).includes("test_plugin_read"));
  const chat = await session(group, "hello");
  const reply = await chat.call("external_group_set_reply_mode", { mode: "reply_in_thread" });
  assert.equal(reply.mode, "reply_in_thread");
  assert.deepEqual(replyModes, ["reply_in_thread"]);
  await chat.call("keyline_toolset_help", args);
  assert.ok(!(await chat.names()).includes("test_plugin_read"));
});
