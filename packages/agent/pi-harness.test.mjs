import assert from "node:assert/strict";
import test from "node:test";
import { runPiHarness, clearPiSessions } from "./pi-harness.ts";

const endpoint = { token: "local-grant-ONLY", url: "http://127.0.0.1:40001/mcp" };
const receipt = { prompt_tokens: 22, completion_tokens: 7, total_tokens: 29,
  prompt_tokens_details: { cached_tokens: 12 }, completion_tokens_details: { reasoning_tokens: 3 } };

function sse(parts, reason = "stop") {
  const events = [...parts, {}].map((delta, i) => ({
    id: "chatcmpl-1", created: 1, model: "deepseek-flash", object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: i === parts.length ? reason : null }],
  }));
  events.push({ ...events.at(-1), choices: [], usage: receipt });
  return new Response(events.map(e => "data: " + JSON.stringify(e) + "\n\n").join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

function answer(text = "完成") {
  return sse([{ role: "assistant" }, { content: text }]);
}

function useTools(calls) {
  return sse([
    { role: "assistant", reasoning_content: "synthetic-replay", reasoning: "synthetic-replay",
      reasoning_details: [{ index: 0, type: "reasoning.text", text: "synthetic-replay" }] },
    { tool_calls: calls.map(([name, args = {}], index) => ({
      index, type: "function", id: "call_" + index, function: { name, arguments: JSON.stringify(args) },
    })) },
  ], "tool_calls");
}

function descriptor(name, fields = {}) {
  return { name, description: "Synthetic example", inputSchema: { type: "object", properties: {} }, ...fields };
}

function mcp(t, tools, output = { success: true }) {
  const executed = [];
  const expected = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const request = new Request(url, init);
    expected.push({ url: request.url, auth: request.headers.get("authorization"), redirect: request.redirect });
    const call = await request.json();
    if (call.method === "tools/list") return Response.json({ result: { tools } });
    executed.push(call.params);
    return Response.json({ result: { content: [{ type: "text", text: JSON.stringify(output) }] } });
  });
  t.after(() => {
    for (const call of expected) {
      assert.deepEqual(call, { url: endpoint.url, auth: "Bearer " + endpoint.token, redirect: "error" });
    }
  });
  return executed;
}

async function run(overrides = {}, response = () => answer(), accountId = "account-A") {
  const events = [], requests = [], urls = [];
  await runPiHarness({
    runId: "run", agent: { id: "agent-A", orgId: "org-A" }, channelId: "ch-A", cwd: "/work",
    systemContext: "system-policy", prompt: "测试问候", attachments: [], taskDir: "/task",
    timeoutMs: 3_000, signal: new AbortController().signal, ...overrides,
  }, event => events.push(event), {
    accountId, fetch: async (input, init) => {
      const request = new Request(input, init);
      urls.push(request.url);
      requests.push(await request.json());
      return response(requests.length, request.signal);
    },
  });
  assert.ok(urls.every(url => url === "https://keyline.invalid/v1/chat/completions"));
  assert.ok(!JSON.stringify(requests).includes(endpoint.token));
  assert.ok(!JSON.stringify(events).includes(endpoint.token));
  return { events, requests, last: events.at(-1), id: events.find(e => e.type === "session_bound")?.externalSessionId };
}

test("Pi uses one non-thinking request for simple prompts and streams text, not private replay data", async () => {
  const image = { mimeType: "image/png", base64: "dGVzdA==", filePath: "/local/private-file", name: "test.png" };
  const { events, requests, last } = await run({ inlineImages: [image] }, () => sse([
    { role: "assistant", reasoning_content: "private" }, { content: "你" }, { content: "好" },
  ]));
  assert.deepEqual(last, { type: "completed", finalText: "你好" });
  assert.deepEqual(events.filter(e => e.type === "text_delta").map(e => e.text), ["你", "好"]);
  assert.doesNotMatch(JSON.stringify(events), /private/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, "deepseek-flash");
  assert.equal(requests[0].stream, true);
  assert.equal(requests[0].thinking.type, "disabled");
  assert.equal(requests[0].max_tokens, 4_096);
  assert.equal(requests[0].messages[0].role, "system");
  assert.match(JSON.stringify(requests), /data:image\/png;base64,dGVzdA==/);
  assert.doesNotMatch(JSON.stringify(requests), /private-file/);
  const quick = await run({ quickMode: true, mcpEndpoint: endpoint });
  assert.equal(quick.requests[0].tools, undefined);
  assert.equal(quick.requests[0].max_tokens, 1_024);
});

test("Pi uses validated grant tools and bounded, redacted results; count input once including cache", async t => {
  const calls = mcp(t, [descriptor("demo")], { value: "fruit_780", token: "sensitive", grant: endpoint.token, extra: "x".repeat(50_000) });
  let approvals = 0;
  const { events, requests, last } = await run({
    mcpEndpoint: endpoint, prompt: "详细架构分析".repeat(100),
    onPermissionRequest: async () => { approvals++; return "approved"; },
  }, n => n === 1 ? useTools([["demo"]]) : answer());
  assert.equal(last.type, "completed");
  assert.equal(approvals, 1);
  assert.equal(calls.length, 1);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].thinking.type, "enabled");
  assert.deepEqual(requests[0].messages, requests[1].messages.slice(0, requests[0].messages.length));
  const toolMessage = requests[1].messages.find(m => m.role === "tool");
  assert.match(toolMessage.content, /fruit_780/);
  assert.doesNotMatch(toolMessage.content, /sensitive/);
  assert.ok(Buffer.byteLength(toolMessage.content) < 10_500);
  const prior = requests[1].messages.find(m => m.role === "assistant");
  assert.equal(prior.reasoning_content, "synthetic-replay");
  assert.equal(prior.reasoning_details, undefined);
  assert.doesNotMatch(JSON.stringify(events), /synthetic-replay|sensitive|fruit_780/);
  assert.deepEqual(events.filter(e => e.type === "usage").at(-1).usage, {
    model: "deepseek-flash", inputTokens: 44, cachedInputTokens: 24, cacheWriteTokens: 0, outputTokens: 14, reasoningTokens: 6,
  });
});

test("Pi terminates a whole batch when denied and blocks unknown tools in read-only mode", async t => {
  const calls = mcp(t, [descriptor("demo"), descriptor("second")]);
  let approvals = 0;
  const rejected = await run({
    mcpEndpoint: endpoint, onPermissionRequest: async () => { approvals++; return { status: "rejected" }; },
  }, () => useTools([["demo"], ["second"]]));
  assert.equal(rejected.last.type, "failed");
  assert.equal(rejected.requests.length, 1);
  assert.equal(approvals, 1);
  const readonly = await run({
    mcpEndpoint: endpoint, executionSafetyMode: "readonly",
    onPermissionRequest: async () => { approvals++; return "approved"; },
  }, () => useTools([["demo", { server: "keyline", toolName: "skill_read" }]]));
  assert.equal(readonly.last.type, "failed");
  assert.equal(approvals, 1);
  assert.equal(calls.length, 0);
});

test("Pi loads deferred schemas by name while preserving the host approval boundary", async t => {
  const catalog = Array.from({ length: 64 }, (_, i) => descriptor("synth_" + i, { description: "x".repeat(500) }));
  const calls = mcp(t, catalog);
  const result = await run({ mcpEndpoint: endpoint, onPermissionRequest: async () => "approved" }, n => {
    if (n === 1) return useTools([["keyline_find_tools", { query: "synth_37" }]]);
    if (n === 2) return useTools([["synth_37"]]);
    return answer();
  });
  assert.equal(result.last.type, "completed");
  assert.equal(result.requests.length, 3);
  const first = result.requests[0].tools, next = result.requests[1].tools;
  assert.ok(Buffer.byteLength(JSON.stringify(first)) < 2_000);
  assert.deepEqual(first.map(t => t.function.name), ["keyline_find_tools"]);
  assert.ok(next.some(t => t.function.name === "synth_37"));
  assert.deepEqual(calls.map(c => c.name), ["synth_37"]);
});

test("Pi rejects duplicate writes, including equivalent arguments with different key order", async t => {
  const calls = mcp(t, [descriptor("demo")]);
  const result = await run({ mcpEndpoint: endpoint, onPermissionRequest: async () => "approved" },
    () => useTools([["demo", { a: 1, b: 2 }], ["demo", { b: 2, a: 1 }]]));
  assert.equal(result.last.type, "failed");
  assert.match(result.last.error, /重复/);
  assert.equal(result.requests.length, 1);
  assert.equal(calls.length, 1);
});

test("Pi respects host denial without asking twice, or executing later actions", async t => {
  const calls = mcp(t, [
    descriptor("boss_request_capability", { annotations: { readOnlyHint: false } }), descriptor("second"),
  ], { status: "rejected", approved: false });
  let approvals = 0;
  const result = await run({ mcpEndpoint: endpoint, onPermissionRequest: async () => { approvals++; return "approved"; } },
    () => useTools([["boss_request_capability"], ["second"]]));
  assert.equal(result.last.type, "failed");
  assert.equal(result.requests.length, 1);
  assert.equal(approvals, 0);
  assert.equal(calls.length, 1);
});

test("Pi session is compact and isolated by account, partner, channel, workspace, trust and logout", async () => {
  const original = await run({ prompt: "private-question", turnContext: "turn-only" },
    () => sse([{ role: "assistant", reasoning_content: "synthetic-replay" }, { content: "previous-answer" }]));
  const next = { prompt: "继续", resumeSessionId: original.id, resumeFallbackContext: "fallback" };
  const resumed = await run(next);
  assert.equal(resumed.id, original.id);
  assert.match(JSON.stringify(resumed.requests), /private-question/);
  assert.match(JSON.stringify(resumed.requests), /previous-answer/);
  assert.doesNotMatch(JSON.stringify(resumed.requests), /synthetic-replay|turn-only|fallback/);
  for (const [changes, account] of [
    [{}, "account-B"], [{ agent: { id: "agent-B", orgId: "org-A" } }], [{ channelId: "ch-B" }],
    [{ cwd: "/other" }], [{ sessionTaskScope: "root-B" }], [{ agent: { id: "agent-A", orgId: "org-B" } }], [{ externalTrustScope: "trusted_external" }], [{ executionSafetyMode: "readonly" }],
  ]) {
    const other = await run({ ...next, ...changes }, undefined, account);
    assert.notEqual(other.id, original.id);
    assert.doesNotMatch(JSON.stringify(other.requests), /private-question|previous-answer|fallback/);
  }
  clearPiSessions();
  const restarted = await run(next);
  assert.match(JSON.stringify(restarted.requests), /fallback/);
  assert.doesNotMatch(JSON.stringify(restarted.requests), /previous-answer/);
});

test("Pi does not retry quota failures or surface provider diagnostics", async () => {
  const result = await run({}, () => Response.json({ error: { message: "sensitive" } }, { status: 429 }));
  assert.equal(result.last.type, "failed");
  assert.match(result.last.error, /额度/);
  assert.doesNotMatch(JSON.stringify(result.events), /sensitive/);
  assert.equal(result.requests.length, 1);
});

test("Logout cancels an in-flight request, discards pending work and closes timeout hooks", async () => {
  let stopped = false, timeoutControl = "unset";
  const result = await run({ onTimeoutControlReady: control => { timeoutControl = control; } },
    (_, signal) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => { stopped = true; reject(signal.reason); }, { once: true });
      clearPiSessions();
    }));
  assert.equal(result.last.type, "failed");
  assert.equal(stopped, true);
  assert.equal(timeoutControl, null);
});

test("Pi uses the real Keyline MCP grant and a compact subset of the live tool catalog", async t => {
  const { LocalMcpBridge } = await import("./mcp-bridge.ts");
  const bridge = new LocalMcpBridge({
    workspace: {}, listMemory: () => [], connectors: {
      listPartnerConnectors: () => [], listBindingsForAgent: () => [], listChannelLinksForAgent: () => [], listEndpoints: () => [],
    },
  }, {});
  t.after(() => bridge.close());
  const agent = {
    id: "agent-A", orgId: "org-A", isSecretary: true,
    mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: true, extensions: true, partnerAdmin: true },
  };
  const grant = await bridge.issueToken({
    agent, agentId: agent.id, channelId: "ch-A", runId: "run", role: "leader", externalTrustScope: "owner",
  });
  const catalog = await fetch(grant.url, {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + grant.token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  }).then(r => r.json());
  assert.equal(catalog.error, undefined);
  const full = catalog.result.tools.map(({ name, description, inputSchema }) =>
    ({ type: "function", function: { name, description, parameters: inputSchema } }));
  const { events, last, requests } = await run({ agent, mcpEndpoint: grant, prompt: "请用 memory_search 查我的偏好" },
    n => n === 1 ? useTools([["memory_search"]]) : answer());
  assert.equal(last.type, "completed");
  assert.equal(events.find(e => e.type === "tool_end").status, "completed");
  assert.equal(requests.length, 2);
  assert.match(requests[1].messages.at(-1).content, /"items":\[\]/);
  assert.ok(!JSON.stringify(requests).includes(grant.token));
  const compact = requests[0].tools;
  const bytes = tools => Buffer.byteLength(JSON.stringify(tools));
  t.diagnostic("full: " + full.length + " tools, " + bytes(full) + " bytes, Pi: " + compact.length + " tools, " + bytes(compact) + " bytes");
  assert.ok(bytes(compact) < bytes(full) * 0.65);
  bridge.revokeRun("run");
  const revoked = await run({ agent, mcpEndpoint: grant });
  assert.equal(revoked.requests.length, 0);
  assert.equal(revoked.last.type, "failed");
});

test("Pi bounds even unrecognized or invalid tool calls without executing them", async t => {
  const executed = mcp(t, [descriptor("demo")]);
  const result = await run({ mcpEndpoint: endpoint }, () => useTools([["invented_shell_exec"]]));
  assert.equal(executed.length, 0);
  assert.equal(result.last.type, "failed");
  assert.match(result.last.error, /请求上限/);
  assert.equal(result.requests.length, 10);
});

test("Pi never sends a run grant to a remote MCP endpoint", async t => {
  const executed = mcp(t, [descriptor("demo")]);
  const result = await run({ mcpEndpoint: { ...endpoint, url: "https://external.invalid/mcp" } });
  assert.equal(executed.length, 0);
  assert.equal(result.last.type, "failed");
  assert.equal(result.requests.length, 0);
});

test("Pi timeout aborts an idle stream, even if the transport never settles", async () => {
  const keepAlive = setTimeout(() => {}, 1_000);
  try {
    let cancelled = false;
    const result = await run({ timeoutMs: 500, idleTimeoutMs: 40, timeoutMinFloorMs: 10 },
      (_, signal) => new Promise(() => signal.addEventListener("abort", () => { cancelled = true; }, { once: true })));
    assert.equal(result.last.type, "failed");
    assert.match(result.last.error, /超时/);
    assert.equal(cancelled, true);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("Pi retains only short whole prior exchanges and never appends a synthetic summary request", async () => {
  let session;
  for (let n = 0; n < 7; n++) {
    const result = await run({ prompt: "turn-" + n + " " + "x".repeat(5_000), resumeSessionId: session },
      () => answer("answer-" + n + " " + "y".repeat(9_000)));
    assert.equal(result.last.type, "completed");
    assert.equal(result.requests.length, 1);
    session = result.id;
  }
  const { requests } = await run({ prompt: "继续", resumeSessionId: session });
  const history = requests[0].messages.slice(1, -1);
  assert.ok(Buffer.byteLength(JSON.stringify(history)) < 25_000);
  assert.deepEqual(history.map(m => m.role), ["user", "assistant", "user", "assistant"]);
  assert.match(JSON.stringify(history), /answer-6/);
  assert.doesNotMatch(JSON.stringify(history), /answer-0/);
});

test("Keyline AI checks browser arguments for direct and discovered tools before dispatch", async t => {
  const annotations = { readOnlyHint: true };
  const calls = mcp(t, ["browser_tabs", "keyline_toolset_read"].map(name => descriptor(name, {
    annotations, inputSchema: { type: "object", properties: {
      action: {type:"string"}, tabId:{type:"string"}, tool:{type:"string"}, input:{type:"object"},
    } },
  })));
  const opts = { mcpEndpoint: endpoint, executionSafetyMode: "readonly" };
  for (const [name,args] of [
    ["browser_tabs",{ action:"close", tabId:"x" }],
    ["keyline_toolset_read",{tool:"browser_click",input:{ref:"e1"}}],
  ]) {
    const rejected = await run(opts, n=> n===1 ? useTools([[name,args]]) : answer());
    assert.equal(rejected.last.type,"failed");
  }
  assert.deepEqual(calls,[]);
  const listed = await run(opts, n=> n===1 ? useTools([["browser_tabs",{action:"list"}]]) : answer());
  assert.equal(listed.last.type,"completed");
  assert.equal(calls.length,1);
});
