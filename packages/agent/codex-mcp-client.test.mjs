import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodexMcpMissingUrl, openCodexMcp } from "./plugins/codex-mcp-client.ts";

const url = "https://mcp.example.org/research";
const server = "research-1";
const tool = { name: "lookup", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } };
const row = {
  name: server, httpUrl: url, runtimeStatus: "connected", authStatus: "oAuth", pluginId: "research@demo",
  tools: { lookup: tool }, environmentId: "local", toolsError: null,
};
const page = { data: [row], nextCursor: null };
const refused = error => /Codex MCP/.test(error.message) && !/private/.test(error.message);

function mockServer(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline mcp session "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const command = join(dir, "app-server.cjs");
  writeFileSync(command, `#!/usr/bin/env node
    const {appendFileSync, readFileSync} = require("node:fs");
    const {join} = require("node:path");
    if (process.cwd() !== require("node:os").homedir() || process.argv.slice(2).join(" ") !== "app-server --listen stdio://") process.exit(1);
    function send(frame) { console.log(JSON.stringify(frame)); }
    let n = 0;
    require("node:readline").createInterface({input:process.stdin}).on("line", line => {
      const {id, method, params} = JSON.parse(line);
      appendFileSync(join(__dirname,"log"), line + "\\n");
      if (method === "initialize") {
        send({id, method:"item/commandExecution/requestApproval", params:{}});
        send({method:"testNotification"});
        send({id, result:{}});
      }
      if (method === "thread/start") send({id, result:{thread:{id:"temp",ephemeral:params.ephemeral}}});
      if (method === "mcpServerStatus/list") {
        const pages = JSON.parse(readFileSync(join(__dirname,"pages"),"utf8"));
        send({id,result:pages[Math.min(n++, pages.length-1)]});
      }
      if (method === "mcpServer/tool/call") {
        switch (params.arguments.test) {
          case "error": return send({id, error:{message:"private-rpc-error"}});
          case "invalid": return console.log("private-malformed-json");
          case "large": return process.stdout.write("x".repeat(4*1024*1024+1));
          case "exit": console.error("private-child-error"); return process.exit(1);
          case "hang": return;
          default: return send({id, result:{content:[{type:"text", text:"文档"}],structuredContent:{count:1}}});
        }
      }
    });
  `, { mode: 0o755 });
  const connect = async (...pages) => {
    writeFileSync(join(dir, "pages"), JSON.stringify(pages.length ? pages : [page]));
    const session = await openCodexMcp({ command, server, url, signal: AbortSignal.timeout(5_000) });
    t.after(() => session.close());
    return session;
  };
  return {
    command, connect,
    requests: () => readFileSync(join(dir, "log"), "utf8").trim().split("\n").map(line => JSON.parse(line)),
  };
}

test("Codex MCP uses an ephemeral read-only thread, rejects reverse requests and calls only the selected local registration", async t => {
  const { connect, requests } = mockServer(t);
  const session = await connect({ data: [{ ...row, runtimeStatus: "starting", tools: {} }] }, page);
  assert.deepEqual(session.tools, [tool]);
  const signal = AbortSignal.timeout(5_000);
  assert.deepEqual(await session.refresh(signal), [tool]);
  const args = { query: "设计" };
  assert.deepEqual(await session.call("lookup", args, signal), {
    content: [{ type: "text", text: "文档" }], structuredContent: { count: 1 },
  });
  session.close();
  await assert.rejects(session.call("lookup", {}, signal), refused);
  const frames = requests();
  assert.deepEqual(frames.map(x => x.method ?? x.error.code), [
    "initialize", -32601, "initialized", "thread/start", "mcpServerStatus/list", "mcpServerStatus/list",
    "mcpServerStatus/list", "mcpServer/tool/call",
  ]);
  assert.deepEqual(frames[3].params, { ephemeral: true, cwd: homedir(), approvalPolicy: "never", sandbox: "read-only" });
  for (const frame of frames.slice(4, -1)) {
    assert.deepEqual(frame.params, { threadId: "temp", serverName: server, detail: "toolsAndAuthOnly" });
  }
  assert.deepEqual(frames.at(-1).params, { threadId: "temp", environmentId: "local", server, tool: "lookup", arguments: args });
});

test("Codex MCP fails closed on missing, ambiguous, changed, unauthenticated or unhealthy registrations", async t => {
  const { command, connect, requests } = mockServer(t);
  for (const override of [
    { signal: AbortSignal.abort("private") }, { command: command + "-missing" }, { command: "codex" },
    { server: "bad\nname" }, { url: url + "?private" }, { url: "https://user:private@example.org/mcp" },
  ]) {
    await assert.rejects(openCodexMcp({ command, server, url, signal: AbortSignal.timeout(5_000), ...override }), refused);
  }
  for (const invalid of [
    { data: [] }, { data: [row, row] }, { ...page, nextCursor: "more" },
    ...[{ name: "other" }, { environmentId: "remote" }, { authStatus: "notLoggedIn" }, { httpUrl: url + "/" },
      { httpUrl: null }, { toolsError: "private" }, { tools: {} }, { tools: { different: tool } },
      { runtimeStatus: "failed" }].map(fields => ({ data: [{ ...row, ...fields }] })),
  ]) await assert.rejects(connect(invalid), refused);
  const signal = AbortSignal.timeout(5_000);
  const changed = await connect(page, { data: [{ ...row, pluginId: null }] });
  await assert.rejects(changed.refresh(signal), refused);
  await assert.rejects(changed.call("lookup", {}, signal), refused);
  const session = await connect();
  await assert.rejects(session.call("not-in-catalog", {}, signal), refused);
  assert.ok(!requests().some(frame => frame.method === "mcpServer/tool/call"));
});

test("only an otherwise valid initial response missing the full endpoint identifies a legacy client", async t => {
  const { connect, requests } = mockServer(t);
  const legacy = { ...row, httpUrl: undefined, httpOrigin: new URL(url).origin };
  const old = { data: [legacy] };
  await assert.rejects(connect(old), CodexMcpMissingUrl);
  const otherFailure = error => refused(error) && !(error instanceof CodexMcpMissingUrl);
  for (const change of [
    {httpUrl: null}, {httpUrl: url + "/other"}, {httpOrigin: "https://mcp.example.org.invalid"},
    {runtimeStatus: "failed"}, {authStatus: "notLoggedIn"}, {toolsError: "private"}, {tools: {}},
    {environmentId: "remote"}, {name: "other"},
  ]) await assert.rejects(connect({ data: [{...legacy, ...change}] }), otherFailure);
  const live = await connect(page, old);
  await assert.rejects(live.refresh(AbortSignal.timeout(5_000)), otherFailure);
  assert.ok(!requests().some(frame => frame.method === "mcpServer/tool/call"));
});

test("Codex MCP drops aborted, failed and oversized responses without logging details or replaying calls", async t => {
  const { connect, requests } = mockServer(t);
  const modes = ["error", "invalid", "large", "exit", "hang"];
  for (const mode of modes) {
    const session = await connect();
    await assert.rejects(session.call("lookup", { test: mode }, AbortSignal.timeout(mode === "hang" ? 150 : 5_000)), refused);
    await assert.rejects(session.call("lookup", {}, AbortSignal.timeout(5_000)), refused);
  }
  assert.deepEqual(requests().filter(frame => frame.method === "mcpServer/tool/call").map(frame => frame.params.arguments.test), modes);
});
