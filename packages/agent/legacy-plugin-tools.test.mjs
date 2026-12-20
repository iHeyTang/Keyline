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
    const call = (name, args = {}) => bridge.handleRpc(grant, "tools/call", { name, arguments: args });
    return { request, call, risk: request.resolvePluginToolRisk };
  }
  return { bridge, registry, approvals, calls, control, launch };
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
