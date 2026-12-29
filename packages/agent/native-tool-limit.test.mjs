import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AsyncCommandManager } from "./async-command-manager.ts";
import { allowedInRehearsal } from "./dev-issue-rehearsal.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { AgentStore } from "./store.ts";

const denied = /未授权该工具或参数/;
const version = { command: "git --version" };

function setup(t, allowsNativeTool = allowedInRehearsal) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keyline-native-limit-")));
  const cwd = join(root, "project");
  mkdirSync(cwd);
  const store = new AgentStore(join(root, "agent.sqlite"));
  const manager = new AsyncCommandManager({ logDir: join(root, "logs"), onJobFinished() {} });
  const approvals = [], pluginCalls = [];
  const bridge = new LocalMcpBridge(store, {
    allowsNativeTool: allowsNativeTool ?? undefined,
    asyncCommands: manager,
    canEditPiProject: (taskId, dir) => taskId === "fix" && dir === cwd,
    requestApproval: async input => { approvals.push(input); return "rejected"; },
    listPluginAgentTools: () => [{
      pluginSlug: "sample", pluginName: "Sample", capability: true,
      tool: { name: "sample_read", riskLevel: "read", description: "Read sample" },
    }],
    callPluginAgentTool: async (...args) => { pluginCalls.push(args); return {}; },
  });
  t.after(async () => {
    await bridge.close();
    manager.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const agent = store.workspace.upsertAgent({
    orgId: store.workspace.listOrganizations()[0]?.id, name: "Pi", description: "Tool limits",
    systemPrompt: "Pi", executionSafetyMode: "workspace_write",
  });
  let next = 0;
  async function issue(extra = {}) {
    const { url, token } = await bridge.issueToken({
      runId: "test-" + ++next, channelId: "channel:general", role: "member", taskDir: cwd, cwd,
      agentId: agent.id, agent, externalTrustScope: "owner", piHostMode: "local", ...extra,
    });
    async function rpc(method, params) {
      const response = await fetch(url, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const { error, result } = await response.json();
      if (error) throw new Error(error.message);
      return result;
    }
    return {
      names: async () => (await rpc("tools/list")).tools.map(t => t.name).sort(),
      call: async (name, args = {}) => {
        const result = await rpc("tools/call", { name, arguments: args });
        const payload = JSON.parse(result.content[0].text);
        if (result.isError) throw new Error(payload.error);
        return payload;
      },
    };
  }
  return { issue, agent, manager, approvals, pluginCalls, cwd };
}

test("a native limit rejects hidden direct calls, aliases and gateways before dispatch", async t => {
  const { issue, approvals, pluginCalls, manager } = setup(t);
  const { names, call } = await issue();
  // Direct calls must be checked even if the client never requests the catalog.
  await assert.rejects(call("async_command_start", version), denied);
  assert.deepEqual(await names(), ["shell"]);
  await assert.rejects(call("sample_read"), denied);
  await assert.rejects(call("skill_read"), denied);
  await assert.rejects(call("skill_list"), denied);
  await assert.rejects(call("keyline_toolset_help"), denied);
  await assert.rejects(call("keyline_toolset_read", { tool: "skill_list", input: {} }), denied);
  await assert.rejects(call("keyline_toolset_exec", { tool: "async_command_start", input: version }), denied);
  await assert.rejects(call("shell", { command: "pwd" }), denied);
  await assert.rejects(call("shell", { ...version, cwd: "." }), denied);
  await assert.rejects(call("shell"), denied);
  assert.deepEqual(pluginCalls, []);
  assert.deepEqual(manager.listJobs(), []);
  const { job } = await call("shell", version);
  assert.equal(job.exitCode, 0);
  assert.match(job.tailOutput, /git version \d+/);
  assert.equal(manager.listJobs().length, 1);
  assert.deepEqual(approvals, []);
});

test("an allow-all limit cannot grant shell or project edits to a readonly run", async t => {
  const { issue, agent, manager } = setup(t, () => true);
  const { names, call } = await issue({
    agent: { ...agent, executionSafetyMode: "readonly" },
    piHostMode: "automation", piProjectEdit: true, taskId: "fix",
  });
  const visible = await names();
  for (const [name, args] of [
    ["shell", version], ["async_command_start", version],
    ["project_write_file", { path: "cart.cjs", content: "changed" }], ["sample_read", {}],
  ]) {
    assert.ok(!visible.includes(name), name);
    await assert.rejects(call(name, args), denied);
  }
  assert.deepEqual(manager.listJobs(), []);
});

test("automation scope limits tools and paths separately for classification and repair", async t => {
  const { issue, cwd } = setup(t);
  const classify = await issue({ piHostMode: "automation", taskId: "classify" });
  const fix = await issue({ piHostMode: "automation", piProjectEdit: true, taskId: "fix" });
  writeFileSync(join(cwd, "cart.cjs"), "before");
  writeFileSync(join(cwd, "check.cjs"), "unchanged");
  assert.deepEqual(await classify.names(), []);
  await assert.rejects(classify.call("shell", version), denied);
  assert.deepEqual(await fix.names(), ["project_list_files", "project_read_file", "project_write_file"]);
  await assert.rejects(fix.call("shell", version), denied);
  await assert.rejects(fix.call("project_list_files", { path: "other" }), denied);
  await assert.rejects(fix.call("project_read_file", { path: "other.cjs" }), denied);
  const check = await fix.call("project_read_file", { path: "check.cjs" });
  await assert.rejects(fix.call("project_write_file", { path: "check.cjs", content: "bad", expectedHash: check.hash }), denied);
  const { hash } = await fix.call("project_read_file", { path: "cart.cjs" });
  await assert.rejects(fix.call("project_write_file", { path: "cart.cjs", content: "x".repeat(4097), expectedHash: hash }), denied);
  await fix.call("project_write_file", { path: "cart.cjs", content: "after", expectedHash: hash });
  assert.equal(readFileSync(join(cwd, "cart.cjs"), "utf8"), "after");
  assert.equal(readFileSync(join(cwd, "check.cjs"), "utf8"), "unchanged");
});

test("private chat can query only the local read-only PR service", () => {
  const grant = { piHostMode: "local" };
  const call = { server: "local-review", tool: "pull_status", input: {} };
  assert.ok(allowedInRehearsal(grant, "external_mcp_list", { server: call.server }));
  assert.ok(allowedInRehearsal(grant, "external_mcp_call", call));
  assert.ok(!allowedInRehearsal(grant, "external_mcp_list", { server: "other" }));
  for (const extra of [{ server: "other" }, { tool: "merge" }, { input: { url: "https://github.invalid" } }]) {
    assert.ok(!allowedInRehearsal(grant, "external_mcp_call", { ...call, ...extra }));
  }
  assert.ok(!allowedInRehearsal({ ...grant, taskId: "fix", piProjectEdit: true }, "external_mcp_call", call));
});


test("built-in repository delivery permits only worktree file tools without the rehearsal callback", async t => {
  const { issue, cwd, manager, approvals, pluginCalls } = setup(t, null);
  const classify = await issue({ piHostMode: "automation", taskId: "classify", nativeToolAllowlist: [] });
  assert.deepEqual(await classify.names(), []);
  await assert.rejects(classify.call("shell", version), denied);
  const fix = await issue({
    piHostMode: "automation", taskId: "fix", piProjectEdit: true,
    nativeToolAllowlist: ["project_list_files", "project_read_file", "project_write_file"],
  });
  assert.deepEqual(await fix.names(), ["project_list_files", "project_read_file", "project_write_file"]);
  for (const [name, args] of [
    ["shell", version], ["async_command_start", version], ["external_mcp_list", {}],
    ["sample_read", {}], ["keyline_toolset_exec", { tool: "async_command_start", input: version }],
  ]) await assert.rejects(fix.call(name, args), denied);
  writeFileSync(join(cwd, "cart.cjs"), "before");
  const { hash } = await fix.call("project_read_file", { path: "cart.cjs" });
  await fix.call("project_write_file", { path: "cart.cjs", content: "after", expectedHash: hash });
  assert.equal(readFileSync(join(cwd, "cart.cjs"), "utf8"), "after");
  assert.deepEqual(manager.listJobs(), []);
  assert.deepEqual(approvals, []);
  assert.deepEqual(pluginCalls, []);
});
