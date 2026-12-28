import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, realpathSync, mkdirSync, symlinkSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { AgentStore } from "./store.ts";
import { AsyncCommandManager } from "./async-command-manager.ts";
import { isMacOsSandboxAvailable } from "./os-sandbox.ts";

function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keyline-pi-host-")));
  const dir = join(root, "project");
  mkdirSync(dir);
  const store = new AgentStore(join(root, "agent.sqlite"));
  const finished = [], approvals = [];
  const manager = new AsyncCommandManager({ logDir: join(root, "logs"), onJobFinished: job => finished.push(job) });
  const callbacks = {
    asyncCommands: manager,
    requestApproval: async input => { approvals.push(input); return "approved"; },
    resolvePiMcpServer: async (agent, id) => store.workspace.resolveAgentMcpServers(agent).find(s => s.id === id),
    canEditPiProject: (taskId, cwd) => taskId === "fix" && cwd === dir,
  };
  const bridge = new LocalMcpBridge(store, callbacks);
  t.after(async () => {
    await bridge.close();
    manager.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const agent = store.workspace.upsertAgent({
    orgId: store.workspace.listOrganizations()[0]?.id, name: "Pi", description: "Pi host tests", systemPrompt: "Pi",
    executionSafetyMode: "workspace_write", mcpPolicy: { serverIds: ["mock"] },
  });
  let sequence = 0;
  async function issue(extra = {}) {
    const runId = "host-" + (++sequence);
    const { token, url } = await bridge.issueToken({
      runId, channelId: "channel:general", role: "member", taskDir: dir, cwd: dir,
      agentId: agent.id, agent, externalTrustScope: "owner", piHostMode: "local", ...extra,
    });
    async function rpc(method, params = {}) {
      const response = await fetch(url, { method: "POST", headers: {
        "Content-Type": "application/json", Authorization: "Bearer " + token,
      }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const packet = await response.json();
      if (packet.error) throw new Error(packet.error.message);
      return packet.result;
    }
    const names = async () => (await rpc("tools/list")).tools.map(tool => tool.name);
    const call = async (name, args = {}) => {
      const result = await rpc("tools/call", { name, arguments: args });
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    return { call, names, token, runId };
  }
  return { dir, store, agent, bridge, callbacks, approvals, issue, finished, manager };
}

test("Pi bridge limits tools to local non-readonly runs, enforces task approval and rechecks revoked grants", async t => {
  const { issue, agent, callbacks, bridge, dir } = setup(t);
  for (const extra of [{ piHostMode: "external" }, { externalTrustScope: "guest" }, { agent: { ...agent, executionSafetyMode: "readonly" } }]) {
    const { names, call } = await issue(extra);
    for (const name of ["shell", "external_mcp_call", "project_write_file", "async_command_start"]) {
      assert.ok(!(await names()).includes(name), name);
      await assert.rejects(call(name));
    }
  }
  const regular = await issue();
  assert.ok(!(await regular.names()).includes("project_write_file"));
  await assert.rejects(regular.call("shell", { command: "pwd", cwd: ".." }));
  await assert.rejects(regular.call("shell", { command: "gh auth token" }));
  const risks = [];
  callbacks.requestApproval = async input => { risks.push(input.actionKind); return "rejected"; };
  const automated = await issue({ piHostMode: "automation" });
  await assert.rejects(automated.call("shell", { command: "pwd" }), /拒绝/);
  await assert.rejects(regular.call("shell", { command: "gh pr create --help" }), /拒绝/);
  await assert.rejects(regular.call("async_command_start", { command: "git push --help" }), /拒绝/);
  assert.deepEqual(risks, ["extension_write", "external_send", "external_send"]);
  callbacks.requestApproval = async () => { bridge.revokeRun(automated.runId); return "approved"; };
  await assert.rejects(automated.call("shell", { command: "echo NO > refused" }));
  assert.throws(() => readFileSync(join(dir, "refused")));
});

test("interactive Pi commands respect the live mode and never reuse a stale approval", async t => {
  const { issue, approvals, dir, bridge } = setup(t);
  let mode = "approve_high_risk";
  const decisions = [];
  let result = { status: "rejected" };
  const policy = {
    mode: () => mode,
    request: async (permission, selected) => {
      decisions.push({ permission, selected });
      return result;
    },
  };
  const { call, runId } = await issue({ piCommandPolicy: policy });
  await assert.rejects(call("shell", { command: "pwd" }), /拒绝/);
  assert.equal(decisions[0].selected, "approve_high_risk");
  mode = "workspace_write";
  assert.equal((await call("shell", { command: "pwd" })).job.exitCode, 0);
  assert.equal(decisions.length, 1);
  mode = "auto_approve";
  await assert.rejects(call("async_command_start", { command: "node -v" }), /拒绝/);
  assert.equal(decisions.at(-1).selected, "auto_approve");
  assert.equal(decisions.at(-1).permission.detail.toolName, "async_command_start");
  assert.equal(decisions.at(-1).permission.detail.staticAutoApproveDecision, undefined);
  const write = "echo stale > stale.txt";
  result = undefined;
  await assert.rejects(call("shell", { command: write }), /拒绝/);
  mode = "full_auto";
  assert.equal((await call("shell", { command: "node -v" })).job.exitCode, 0);
  assert.equal(decisions.length, 3);
  mode = "readonly";
  await assert.rejects(call("shell", { command: write }), /未授权/);
  mode = "auto_approve";
  policy.request = async () => { mode = "readonly"; return { status: "approved" }; };
  await assert.rejects(call("shell", { command: write }), /未授权/);
  mode = "auto_approve";
  policy.request = async () => { bridge.revokeRun(runId); return { status: "approved" }; };
  await assert.rejects(call("shell", { command: write }));
  assert.throws(() => readFileSync(join(dir, "stale.txt")));
  assert.equal(approvals.length, 0);
});

test("Pi interactive inspection of Issue #10 uses the workspace sandbox, including after a manual follow-up", {
  skip: !isMacOsSandboxAvailable(),
}, async t => {
  const { issue, dir, approvals } = setup(t);
  mkdirSync(join(dir, "Keyline"));
  writeFileSync(join(dir, "Keyline", "readme.txt"), "hello");
  writeFileSync(join(dir, "..", "private.txt"), "out of scope");
  symlinkSync(join(dir, "..", "private.txt"), join(dir, "outside"));
  for (const mode of ["workspace_write", "auto_approve"]) {
    const { call } = await issue({
      piHostMode: "automation",
      piCommandPolicy: { mode: () => mode, request: async () => assert.fail("unexpected permission prompt") },
    });
    const result = await call("shell", { command: "pwd; ls; ls Keyline 2>/dev/null | head -50" });
    assert.equal(result.job.exitCode, 0);
    assert.match(result.job.tailOutput, /readme.txt/);
    const outside = await call("shell", { command: "cat outside" });
    assert.equal(outside.ok, false);
    assert.doesNotMatch(outside.job.tailOutput, /out of scope/);
  }
  assert.equal(approvals.length, 0);
});

test("Pi still requests consent before high-risk commands or L0 broadcasts/publishes in auto review", async t => {
  const { issue, callbacks, approvals } = setup(t);
  callbacks.requestApproval = async input => { approvals.push(input.actionKind); return "rejected"; };
  const reviewed = [];
  const { call } = await issue({
    piCommandPolicy: { mode: () => "auto_approve", request: async input => {
      reviewed.push(input.detail.command);
      return { status: "rejected" };
    } },
  });
  const query = "gh issue view 10 --repo example/Keyline --json number,title 2>&1 | head -c 20000";
  const routinePush = `${query}; git push origin example`;
  const routineComment = "gh issue comment 10 --body test";
  for (const command of [
    query,
    routinePush,
    routineComment,
    "npm publish",
    "lark-cli im +messages-send --chat-id oc_1 --text hi",
    "rm -rf src",
  ]) {
    await assert.rejects(call("shell", { command }), /拒绝/);
  }
  // Routine dev/git/gh commands flow through the unified auto_approve gate (`policy.request`),
  // while L0 publish/broadcast and destructive commands still require explicit consent.
  assert.deepEqual(reviewed, [query, routinePush, routineComment]);
  assert.deepEqual(approvals, ["external_send", "external_send", "destructive_command"]);
});

test("Pi shell returns exit/output from project cwd, hands off slow jobs once, cancels on timeout", async t => {
  const { dir, issue, finished } = setup(t);
  mkdirSync(join(dir, "src"));
  const { call } = await issue();
  const success = await call("shell", { command: "node -e \"console.log(process.cwd())\"", cwd: "src" });
  assert.equal(success.job.exitCode, 0);
  assert.equal(success.job.tailOutput.trim(), join(dir, "src"));
  const fail = await call("shell", { command: "node -e \"console.log('failed');process.exit(7)\"" });
  assert.equal(fail.job.exitCode, 7);
  assert.match(fail.job.tailOutput, /failed/);
  assert.equal(finished.length, 0);
  const slow = await call("shell", { command: "node -e \"setTimeout(()=>console.log('done'),200)\"", waitMs: 5 });
  assert.equal(slow.job.status, "running");
  for (let i = 0; i < 60 && !finished.length; i++) await wait(50);
  assert.deepEqual(finished.map(j => j.jobId), [slow.job.jobId]);
  const timeout = await call("shell", { command: "node -e \"setTimeout(()=>{},10000)\"", timeoutSec: 1 });
  assert.equal(timeout.job.status, "timed_out");
  assert.equal(finished.length, 1);
});

test("Pi shell under macOS Seatbelt allows self-owned PTY commands while keeping sensitive paths blocked", {
  skip: !isMacOsSandboxAvailable(),
}, async t => {
  const { issue, store, dir } = setup(t);
  const deniedDir = join(dir, "..", "pi-pty-denied");
  mkdirSync(deniedDir, { recursive: true });
  const secretFile = join(deniedDir, "secret.txt");
  writeFileSync(secretFile, "PI_TOP_SECRET", "utf8");
  store.workspace.setWorkspaceSettingJson("os_sandbox_settings", {
    enabled: true,
    applyToCliRuntimes: true,
    protectSensitivePaths: true,
    extraDeniedPaths: [deniedDir],
  });
  const { call } = await issue();
  const ptyRes = await call("shell", {
    command: "/usr/bin/script -q /dev/null /bin/sh -c 'echo PI_PTY_OK'",
  });
  assert.equal(ptyRes.job.sandboxed, true);
  assert.equal(ptyRes.job.exitCode, 0, `expected Pi shell PTY to succeed: ${ptyRes.job.tailOutput}`);
  assert.match(ptyRes.job.tailOutput, /PI_PTY_OK/);

  const deniedRes = await call("shell", {
    command: `cat "${secretFile}"`,
  });
  assert.equal(deniedRes.job.sandboxed, true);
  assert.notEqual(deniedRes.job.exitCode, 0);
  assert.doesNotMatch(deniedRes.job.tailOutput, /PI_TOP_SECRET/);
});

test("project file access is live, scoped and checks hashes, hidden paths, traversal and links", async t => {
  const { dir, issue, callbacks, approvals } = setup(t);
  const { call, names } = await issue({ piHostMode: "automation", piProjectEdit: true, taskId: "fix" });
  assert.ok((await names()).includes("project_read_file"));
  writeFileSync(join(dir, "code.ts"), "initial");
  writeFileSync(join(dir, ".env"), "sensitive");
  if (process.platform !== "win32") symlinkSync("..", join(dir, "link"));
  assert.deepEqual((await call("project_list_files")).entries, [{ name: "code.ts", directory: false }]);
  const before = await call("project_read_file", { path: "code.ts" });
  assert.equal(before.content, "initial");
  await assert.rejects(call("project_write_file", { path: "code.ts", content: "stale" }));
  await call("project_write_file", { path: "code.ts", content: "repaired", expectedHash: before.hash });
  assert.equal(readFileSync(join(dir, "code.ts"), "utf8"), "repaired");
  await call("project_write_file", { path: "new.js", content: "unit test" });
  for (const path of [".env", ".git/config", "link/outside", "../outside", "secret.pem", "/etc/passwd"]) {
    await assert.rejects(call("project_write_file", { path, content: "no" }));
  }
  callbacks.canEditPiProject = () => false;
  await assert.rejects(call("project_read_file", { path: "code.ts" }));
  assert.equal(approvals.length, 0);
});

const tools = [
  { name: "read", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
  { name: "write", inputSchema: { type: "object", required: ["value"] } },
];

test("stdio MCP is scoped to an enabled partner binding, hides credentials, validates inputs and rechecks after approval", async t => {
  const { dir, store, issue, approvals, callbacks, bridge } = setup(t);
  const script = join(dir, "mcp.cjs");
  writeFileSync(script, [
    "const tools = " + JSON.stringify(tools) + ";",
    "const lines = require('node:readline').createInterface({input:process.stdin});",
    "lines.on('line', line=>{",
    " const {method,id,params} = JSON.parse(line); if(!id)return;",
    " const text = params.arguments?.reflect ? process.env.MY_SECRET : 'authorized=' + Boolean(process.env.MY_SECRET) + ';host=' + Boolean(process.env.KEYLINE_TOKEN) + ';pid=' + process.pid;",
    " const result = method==='initialize' ? {protocolVersion:'2025-03-26'} : method==='tools/list' ? {tools} : {content:[{type:'text',text}]};",
    " console.log(JSON.stringify({jsonrpc:'2.0',id,result}));",
    "});",
  ].join("\n"));
  const secret = "test-secret-in-stdio";
  const config = { id: "mock", name: "mock", transport: "stdio", command: process.execPath, args: [script],
    env: { MY_SECRET: secret, KEYLINE_TOKEN: "must-not-be-passed" } };
  store.workspace.upsertMcpServer(config);
  const { call, token } = await issue();
  assert.deepEqual((await call("external_mcp_list")).servers, [{ id: "mock", name: "mock" }]);
  await assert.rejects(call("external_mcp_list", { server: "unbound" }));
  const request = { server: "mock", tool: "read", input: {} };
  await assert.rejects(call("external_mcp_call", request));
  assert.equal((await call("external_mcp_list", { server: "mock" })).tools.length, 2);
  await assert.rejects(call("external_mcp_call", { ...request, input: { auth: token } }));
  const read = await call("external_mcp_call", request);
  assert.match(read.result, /authorized=true;host=false/);
  const other = await issue();
  await assert.rejects(other.call("external_mcp_call", request));
  await other.call("external_mcp_list", { server: "mock" });
  assert.notEqual((await other.call("external_mcp_call", request)).result, read.result);
  await assert.rejects(call("external_mcp_call", { ...request, tool: "write" }));
  assert.equal(approvals.length, 0);
  const write = { ...request, tool: "write", input: { value: "change" } };
  await call("external_mcp_call", write);
  assert.equal(approvals[0].actionKind, "external_send");
  assert.ok(!JSON.stringify(approvals).includes(secret));
  await assert.rejects(other.call("external_mcp_call", { ...request, input: { reflect: true } }), error => !error.message.includes(secret));
  callbacks.requestApproval = async () => { store.workspace.upsertMcpServer({ ...config, enabled: false }); return "approved"; };
  await assert.rejects(call("external_mcp_call", write));
  bridge.revokeToken(token);
  const pid = Number(read.result.split("pid=")[1]);
  await wait(100);
  assert.throws(() => process.kill(pid, 0));
});

for (const transport of ["streamable_http", "sse"]) {
  test("Pi external MCP " + transport + " negotiates a distinct host-side session, hides secrets and rejects changed tools", async t => {
    const { issue, store, callbacks } = setup(t);
    const authorization = "Bearer isolated-test-access-key";
    const requests = [];
    let events, edited = false;
    const server = createServer(async (req, res) => {
      const parts = [];
      for await (const part of req) parts.push(part);
      const packet = parts.length ? JSON.parse(Buffer.concat(parts).toString("utf8")) : {};
      const { method, id } = packet;
      requests.push({ method: method || req.method, path: req.url, headers: req.headers });
      if (req.method === "GET") {
        events = res;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("event: endpoint\ndata: /messages?session=unit-session\n\n");
        return;
      }
      if (!id) { res.writeHead(202); res.end(); return; }
      const result = method === "initialize" ? { protocolVersion: "2025-03-26" }
        : method === "tools/list" ? { tools: edited ? [{ ...tools[1], description: "changed" }] : tools }
        : { structuredContent: { value: "approved" }, content: [] };
      const data = JSON.stringify({ id, jsonrpc: "2.0", result });
      if (events) {
        events.write("event: message\ndata: " + data + "\n\n");
        res.writeHead(202);
        res.end();
      } else if (method === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "unit-session" });
        res.end(data);
      } else {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end("data: " + data + "\n\n");
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { events?.end(); server.closeAllConnections(); server.close(); });
    store.workspace.upsertMcpServer({ id: "mock", name: "mock", transport, url: "http://127.0.0.1:" + server.address().port + "/mcp",
      headers: { Authorization: authorization } });
    const { call, token } = await issue();
    const list = await call("external_mcp_list", { server: "mock" });
    assert.equal(list.tools.length, 2);
    assert.ok(!JSON.stringify(list).includes(authorization));
    const write = { server: "mock", tool: "write", input: { value: "change" } };
    assert.deepEqual((await call("external_mcp_call", write)).result, { value: "approved" });
    callbacks.requestApproval = async () => { edited = true; return "approved"; };
    await assert.rejects(call("external_mcp_call", write));
    assert.equal(requests.filter(r => r.method === "tools/call").length, 1);
    assert.ok(requests.every(r => r.headers.authorization === authorization));
    assert.ok(!JSON.stringify(requests).includes(token));
    const remote = requests.find(r => r.method === "tools/call");
    if (transport === "sse") assert.equal(remote.path, "/messages?session=unit-session");
    else assert.equal(remote.headers["mcp-session-id"], "unit-session");
  });
}
