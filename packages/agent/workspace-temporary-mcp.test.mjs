import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

async function fixture(t) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-disposable-mcp-");
  const workspace = join(dir, "project");
  const tests = join(workspace, "Tests");
  mkdirSync(tests, { recursive: true });
  const store = new AgentStore(join(dir, "state"));
  const approvals = [];
  const commands = [];
  const bridge = new LocalMcpBridge(store, {
    requestApproval: async (approval) => {
      approvals.push(approval);
      return "approved";
    },
    asyncCommands: {
      start(input) {
        commands.push(input.command);
        return { command: input.command };
      },
    },
  });
  onCleanup(async () => {
    await bridge.close();
    store.close();
  });
  const agent = store.workspace.listAgents()[0];
  const issue = (overrides = {}) => bridge.issueToken({
    runId: "qa-run", channelId: "chat", agentId: agent.id,
    agent: { ...agent, executionSafetyMode: "auto_approve" }, role: "worker",
    cwd: workspace, taskDir: dir, workspaceTemporaryFiles: true, ...overrides,
  });
  const rpc = async (endpoint, method, params) => {
    const response = await fetch(endpoint.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + endpoint.token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    assert.equal(response.status, 200);
    const { result, error } = await response.json();
    if (error) throw new Error(error.message);
    return result;
  };
  const call = async (endpoint, name, args) => {
    const result = await rpc(endpoint, "tools/call", { name, arguments: args });
    return JSON.parse(result.content[0].text);
  };
  return { issue, rpc, call, tests, bridge, approvals, commands, agent };
}

test("the local MCP grant cleans only its own disposable source and in-place output", async (t) => {
  const { issue, rpc, call, tests, bridge, approvals, agent } = await fixture(t);
  const endpoint = await issue();
  const descriptor = (await rpc(endpoint, "tools/list")).tools.find(tool => tool.name === "workspace_cleanup_temp_file");
  assert.equal(descriptor?.annotations.readOnlyHint, false);

  const existing = join(tests, "SnapshotTests.swift");
  writeFileSync(existing, "// existing source\n");
  const source = await call(endpoint, "workspace_create_temp_file", {
    directory: "Tests", filename: "SnapshotTests.swift", content: "// generated screenshot fixture\n",
  });
  assert.notEqual(source.path, existing);
  assert.equal(readFileSync(source.path, "utf8"), "// generated screenshot fixture\n");
  const otherGrant = await issue();
  assert.equal((await call(otherGrant, "workspace_cleanup_temp_file", { id: source.id })).removed, false);
  assert.equal((await call(endpoint, "workspace_cleanup_temp_file", { id: source.id })).removed, true);
  assert.equal(existsSync(source.path), false);
  assert.equal(readFileSync(existing, "utf8"), "// existing source\n");

  const output = await call(endpoint, "workspace_create_temp_file", { directory: "Tests", filename: "disposable.log" });
  writeFileSync(output.path, "test output written in place");
  assert.equal((await call(endpoint, "workspace_cleanup_temp_file", { id: output.id })).removed, true);

  const revoked = await call(endpoint, "workspace_create_temp_file", { directory: "Tests", filename: "retained.txt", content: "keep" });
  bridge.revokeToken(endpoint.token);
  assert.equal((await call(otherGrant, "workspace_cleanup_temp_file", { id: revoked.id })).removed, false);
  assert.equal(readFileSync(revoked.path, "utf8"), "keep");
  const readonly = await issue({ agent: { ...agent, executionSafetyMode: "readonly" } });
  const readonlyTools = (await rpc(readonly, "tools/list")).tools;
  assert.equal(readonlyTools.some(tool => tool.name === "workspace_cleanup_temp_file" || tool.name === "workspace_create_temp_file"), false);
  assert.deepEqual(approvals, []);
});

test("a mixed Xcode QA command with unsafe deletion is returned for splitting, while safe single-file cleanup passes directly", async (t) => {
  const { issue, call, approvals, commands } = await fixture(t);
  const endpoint = await issue();
  const qa = "xcodegen generate && xcodebuild test";
  const unsafeDeletion = "rm -rf src";
  await assert.rejects(call(endpoint, "async_command_start", { command: `${qa}\n${unsafeDeletion}` }), /截图|测试/);
  assert.deepEqual(approvals, []);
  assert.deepEqual(commands, []);

  // Safe single-file workspace removal mixed with QA passes straight through in auto_approve
  const safeMixed = `${qa}\nrm -f Tests/TempSnapshot.swift`;
  assert.equal((await call(endpoint, "async_command_start", { command: safeMixed })).ok, true);
  assert.equal(approvals.length, 0);

  assert.equal((await call(endpoint, "async_command_start", { command: qa })).ok, true);
  assert.equal(approvals.length, 0);
  assert.equal((await call(endpoint, "async_command_start", { command: unsafeDeletion })).ok, true);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].detail.command, unsafeDeletion);
  assert.match(approvals[0].detail.interceptionReason, /超出已授权|递归删除|独占创建/);
  assert.deepEqual(commands, [safeMixed, qa, unsafeDeletion]);
});
