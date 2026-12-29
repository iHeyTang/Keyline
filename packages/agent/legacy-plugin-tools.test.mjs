import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { KeylinePluginRegistry, packKeylinePluginDir } from "./plugins/plugin-registry.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { PiTools } from "./pi-harness-tools.ts";
import { classifyAcpPermissionRequest } from "./runtime-adapter.ts";
import { classifyPluginTool } from "./runtime-permissions.ts";

const read = "workspace_report";
const write = "workspace_mutate";
const slug = "workspace-fixture";

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "legacy-grant-"));
  const pkg = join(dir, "pkg");
  mkdirSync(pkg);
  writeFileSync(join(pkg, "manifest.json"), JSON.stringify({
    schemaVersion: 1, kind: "plugin", slug, name: "Workspace", version: "1.0.0", tagline: "Fixture",
    runtime: { mode: "daemon", transport: "stdio", entry: "plugin.mjs", permissions: [] },
    contributes: { agentTools: [
      { name: read, description: "workspace report", riskLevel: "read" },
      { name: write, description: "workspace change", riskLevel: "write" },
      { name: "undeclared_operation" },
    ] },
  }));
  writeFileSync(join(pkg, "plugin.mjs"), "// Test intercepts dispatch");
  const store = new AgentStore(join(dir, "store"));
  const registry = new KeylinePluginRegistry({ dataDir: join(dir, "plugins") });
  const approvals = [], calls = [];
  const control = { decide: async () => "approved" };
  const bridge = new LocalMcpBridge(store, {
    listPluginAgentTools: () => registry.listPluginAgentTools(),
    callPluginAgentTool: async (id, name, args, context) => {
      calls.push({ id, name, args, context });
      return { ok: true };
    },
    requestApproval: async card => { approvals.push(card); return control.decide(); },
  });
  t.after(async () => {
    await bridge.close();
    await registry.stopAll();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const archiveBuffer = packKeylinePluginDir(pkg).archive;
  await registry.importPlugin({ archiveBuffer, enable: true });
  const agent = store.workspace.listAgents()[0];
  let n = 0;
  async function launch(mode = "readonly", externalTrustScope = "owner") {
    const request = {
      runId: "run-" + ++n, channelId: "chat", agentId: agent.id, rootTaskId: "scope-A",
      role: "worker", agent: { ...agent, executionSafetyMode: mode }, taskDir: dir, cwd: dir,
      externalTrustScope, attachments: [], prompt: read,
    };
    request.mcpEndpoint = await bridge.issueToken(request);
    request.resolvePluginToolRisk = name => bridge.resolvePluginToolRisk(request.runId, name);
    const grant = bridge.grants.get(request.mcpEndpoint.token);
    const call = async (name, args = {}) => {
      const result = await bridge.handleRpc(grant, "tools/call", { name, arguments: args });
      if (result.isError) throw new Error(JSON.parse(result.content[0].text).error);
      return result;
    };
    return { request, call, risk: request.resolvePluginToolRisk };
  }
  return { store, bridge, registry, approvals, calls, control, launch };
}

test("legacy reads require owner approval in MCP and all adapters share the live classification", async t => {
  const { approvals, calls, control, launch } = await fixture(t);
  const { request, call, risk } = await launch();
  assert.equal(risk(read), "read");
  assert.equal(risk(write), undefined);
  assert.equal(risk("undeclared_operation"), undefined);
  assert.equal(classifyPluginTool(read, "readonly", risk).decision, "allow");
  const acp = server_name => classifyAcpPermissionRequest("Plugin action", {
    toolCall: { kind: "other", _meta: { "gemini-cli": { mcp: { server_name, tool_name: read } } } },
  }, "readonly", request.cwd, risk);
  assert.equal(acp("keyline").decision, "allow");
  assert.notEqual(acp("different").decision, "allow");
  await assert.rejects(call(write), /无权/);
  await assert.rejects((await launch("readonly", "peer")).call(read), /无权/);
  control.decide = async () => "rejected";
  await assert.rejects(call(read), /取消/);
  assert.equal(calls.length, 0);
  control.decide = async () => "approved";
  const tools = new PiTools(request, new AbortController().signal, {});
  await tools.load();
  const tool = tools.current().find(item => item.name === read);
  for (let i = 0; i < 2; i++) {
    assert.equal(await tools.before(read, {}), undefined);
    await tool.execute("test-" + i, {});
  }
  assert.equal(calls.length, 2);
  assert.equal(approvals.length, 2, "one denial and one approval for repeated reads");
  assert.equal(calls[0].context.cwd, request.cwd);
  assert.equal(calls[0].context.rootTaskId, "scope-A");
  await call(read, { rootTaskId: "scope-B" });
  assert.equal(calls[2].context.rootTaskId, "scope-A");
  assert.equal(approvals.length, 3, "new arguments require a fresh approval");
  const writable = await launch("workspace_write");
  await writable.call(write);
  await writable.call(write);
  assert.equal(approvals.length, 5, "never reuse a legacy write approval");
});

test("legacy plugin authorization cannot survive a disable/re-enable or revoked run", async t => {
  const { approvals, calls, bridge, registry, control, launch } = await fixture(t);
  const { request, call, risk } = await launch();
  await call(read);
  await registry.togglePlugin(slug, false);
  assert.equal(risk(read), undefined);
  await registry.togglePlugin(slug, true);
  control.decide = async () => {
    await registry.togglePlugin(slug, false);
    await registry.togglePlugin(slug, true);
    return "approved";
  };
  await assert.rejects(call(read), /变化/);
  assert.equal(approvals.length, 2);
  control.decide = async () => { bridge.revokeRun(request.runId); return "approved"; };
  await assert.rejects(call(read), /撤销/);
  assert.equal(calls.length, 1);
  assert.equal(risk(read), undefined);
});

test("legacy extension policy is enforced on discovery, pending decisions and previously approved reads", async t => {
  const { approvals, bridge, calls, control, launch } = await fixture(t);
  const { request, call, risk } = await launch();
  const change = (extensions, extensionIds) => bridge.refreshRunGrantAgent(request.runId, {
    ...request.agent, extensionIds, mcpPolicy: { ...request.agent.mcpPolicy, extensions },
  });
  await call(read);
  change(false, ["*"]);
  assert.equal(risk(read), undefined);
  await assert.rejects(call(read), /无权/);
  change(true, []);
  await assert.rejects(call(read), /无权/);
  change(true, [slug]);
  await call(read);
  assert.equal(approvals.length, 2);
  control.decide = async () => {
    change(false, []);
    change(true, [slug]);
    return "approved";
  };
  await assert.rejects(call(read, { value: 1 }), /变化/);
  assert.equal(calls.length, 2);
});

test("published workspace tools stay scoped without imposing their argument conventions on other extensions", async t => {
  const { scopeLegacyWorkspaceTool } = await import("./plugins/legacy-workspace-scope.ts");
  const tmp = mkdtempSync(join(tmpdir(), "legacy-workspace-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const a = join(tmp, "a"), b = join(tmp, "b");
  mkdirSync(a);
  mkdirSync(b);
  const { symlinkSync } = await import("node:fs");
  symlinkSync(b, join(a, "link"));
  const scope = { cwd: a, taskId: "task" };
  const legacy = (name, input = {}) => scopeLegacyWorkspaceTool("keyline-worktree-env", name, input, scope);
  for (const rootDir of [b, join(a, "link")]) {
    for (const name of ["worktree_list_repos", "worktree_create_group", "worktree_remove_group"]) {
      assert.throws(() => legacy(name, { rootDir }), /工作区/);
    }
    assert.throws(() => legacy("worktree_env_status", { cwd: rootDir }), /工作区/);
  }
  assert.throws(() => legacy("worktree_remove_group", { rootDir: a, groupDir: b }), /工作区/);
  assert.deepEqual(legacy("worktree_list_repos").result({ leases: [{cwd:a},{cwd:b}] }), {leases:[{cwd:a}]});
  assert.equal(scopeLegacyWorkspaceTool("custom", "worktree_list_repos", { rootDir: b }, scope).args.rootDir, b);
  const list = scopeLegacyWorkspaceTool("keyline-terminal", "terminal_list_panes", {}, scope);
  assert.equal(list.args.workspaceKey, "task");
  assert.deepEqual(list.result({panes:[{workspaceKey:"other"}]}).panes, []);
  const screen = scopeLegacyWorkspaceTool("keyline-terminal", "terminal_read_screen", {paneId:"p"}, scope);
  assert.throws(() => screen.result({pane:{paneId:"p",workspaceKey:"other"}}), /工作区/);
  assert.throws(() => screen.result({pane:{paneId:"q",workspaceKey:"task"}}), /工作区/);
});

test("a settings change invalidates v1 access in a live run without waiting for a profile refresh", async t => {
  const { store, launch, approvals, calls } = await fixture(t);
  const { call, request, risk } = await launch();
  await call(read);
  const ts = Date.now() + 10;
  store.workspace.setAgentExtensions(request.agentId, [], ts);
  await assert.rejects(call(read), /无权/);
  assert.equal(calls.length, 1);
  assert.equal(risk(read), undefined);
  store.workspace.setAgentExtensions(request.agentId, ["*"], ts + 1);
  await call(read);
  assert.equal(approvals.length, 2);
});
