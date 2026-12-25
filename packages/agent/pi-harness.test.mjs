import assert from "node:assert/strict";
import test from "node:test";
import { runPiHarness, clearPiSessions } from "./pi-harness.ts";
import { AI_ACCOUNT_LIMIT, AI_REQUEST_TOO_LARGE } from "./service-entitlements.ts";

const endpoint = { token: "local-grant-ONLY", url: "http://127.0.0.1:40001/mcp" };
const textModel = { id: "text-only", displayName: "Text Only", supportsImages: false, supportsReasoning: false };
const visionModel = { id: "vision", displayName: "Vision", supportsImages: true, supportsReasoning: true };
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

function useTools(calls, prefix = "call_") {
  return sse([
    { role: "assistant", reasoning_content: "synthetic-replay", reasoning: "synthetic-replay",
      reasoning_details: [{ index: 0, type: "reasoning.text", text: "synthetic-replay" }] },
    { tool_calls: calls.map(([name, args = {}], index) => ({
      index, type: "function", id: prefix + index, function: { name, arguments: JSON.stringify(args) },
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

async function run(overrides = {}, response = () => answer(), { accountId = "account-A", model } = {}) {
  const events = [], requests = [], urls = [];
  await runPiHarness({
    runId: "run", agent: { id: "agent-A", orgId: "org-A" }, channelId: "ch-A", cwd: "/work",
    systemContext: "system-policy", prompt: "测试问候", attachments: [], taskDir: "/task",
    timeoutMs: 3_000, signal: new AbortController().signal, ...overrides,
  }, event => events.push(event), {
    accountId, model, fetch: async (input, init) => {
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

test("Pi binds requests and usage to the selected model and isolates concurrent runs and recovery", async () => {
  const first = await run({ prompt: "model-private" }, () => answer("model-answer"), { model: textModel });
  const next = { prompt: "继续", resumeSessionId: first.id, resumeFallbackContext: "model-fallback" };
  const [same, switched] = await Promise.all([textModel, visionModel].map(model => run(next, undefined, { model })));
  for (const [result, model] of [[same, textModel], [switched, visionModel]]) {
    assert.equal(result.last.type, "completed");
    assert.equal(result.requests[0].model, model.id);
    assert.equal(result.events.find(e => e.type === "session_bound").model, model.id);
    assert.equal(result.events.find(e => e.type === "usage").usage.model, model.id);
  }
  assert.equal(same.id, first.id);
  assert.match(JSON.stringify(same.requests), /model-answer/);
  assert.notEqual(switched.id, first.id);
  assert.equal(switched.events.find(e => e.type === "session_resume_status").resumed, false);
  assert.doesNotMatch(JSON.stringify(switched.requests), /model-private|model-answer|model-fallback/);
});

test("Pi limits DeepSeek thinking and replay to compatible models across tool calls", async t => {
  mcp(t, [descriptor("demo")]);
  const opts = { mcpEndpoint: endpoint, prompt: "逐一对比", onPermissionRequest: async () => "approved" };
  const deepseek = { ...visionModel, id: "deepseek-test" };
  for (const model of [textModel, visionModel, deepseek, { ...textModel, id: "deepseek-text" }]) {
    const { requests, events, last } = await run(opts, n => n === 1 ? useTools([["demo"]]) : answer(), { model });
    assert.equal(last.type, "completed");
    assert.equal(requests.length, 2);
    for (const body of requests) {
      assert.equal(body.model, model.id);
      assert.equal(body.messages[0].role, "system");
      assert.equal(body.thinking?.type, model === deepseek ? "enabled" : undefined);
      assert.equal(body.reasoning_effort, model === visionModel ? "high" : undefined);
    }
    const prior = requests[1].messages.find(m => m.role === "assistant");
    assert.equal(prior.tool_calls[0].function.name, "demo");
    if (model === deepseek) assert.equal(prior.reasoning_content, "synthetic-replay");
    else assert.doesNotMatch(JSON.stringify(prior), /reasoning|thinking|synthetic-replay/);
    const usage = events.filter(e => e.type === "usage").at(-1).usage;
    assert.equal(usage.model, model.id);
    assert.equal(usage.inputTokens, 44);
  }
});

test("Pi stops text-only image requests and tool results, and rejects image steering", async t => {
  const { PNG } = await import("pngjs");
  const base64 = PNG.sync.write(new PNG({ width: 3, height: 2 })).toString("base64");
  const inlineImages = [{ mimeType: "image/png", base64, name: "test.png", filePath: "/test.png" }];
  const blocked = await run({ inlineImages }, undefined, { model: textModel });
  assert.equal(blocked.requests.length, 0);
  assert.equal(blocked.last.type, "failed");
  assert.match(blocked.last.error, /Text Only 不支持图片.*切换/);
  const allowed = await run({ inlineImages }, undefined, { model: visionModel });
  assert.ok(JSON.stringify(allowed.requests).includes(base64));
  let steer, imageAccepted, textAccepted;
  const steered = await run({ onSteerReady: fn => { steer = fn; } }, async n => {
    if (n === 1) {
      imageAccepted = await steer({ text: "看图", inlineImages });
      textAccepted = await steer({ text: "继续" });
    }
    return answer();
  }, { model: textModel });
  assert.equal(imageAccepted, false);
  assert.equal(textAccepted, true);
  assert.equal(steered.requests.length, 2);
  assert.ok(!JSON.stringify(steered.requests).includes(base64));

  const executed = mcp(t, [descriptor("view_image"), descriptor("second")], { base64 });
  const tool = await run({ mcpEndpoint: endpoint, onPermissionRequest: async () => "approved" },
    () => useTools([["view_image"], ["second"]]), { model: textModel });
  assert.deepEqual(executed.map(c => c.name), ["view_image"]);
  assert.equal(tool.requests.length, 1);
  assert.equal(tool.last.type, "failed");
  assert.match(tool.last.error, /Text Only 不支持图片.*切换/);
  assert.ok(!JSON.stringify(tool).includes(base64));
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

test("Pi returns user and policy denials to the model without hard-stopping while skipping the rest of the denied batch", async t => {
  const calls = mcp(t, [descriptor("demo"), descriptor("second")]);
  let approvals = 0;
  const rejected = await run({
    mcpEndpoint: endpoint,
    onPermissionRequest: async () => { approvals++; return { status: "rejected", note: "不要改这个目录" }; },
  }, n => n === 1 ? useTools([["demo"], ["second"]]) : answer("已根据你的拒绝调整为只读建议"));
  assert.equal(rejected.last.type, "completed");
  assert.equal(rejected.last.finalText, "已根据你的拒绝调整为只读建议");
  assert.equal(rejected.requests.length, 2);
  assert.equal(approvals, 1);
  assert.equal(calls.length, 0);
  const toolMsgs = rejected.requests[1].messages.filter(m => m.role === "tool").map(m => m.content);
  assert.equal(toolMsgs.length, 2);
  assert.match(toolMsgs[0], /用户已拒绝工具「demo」.*不要改这个目录/);
  assert.match(toolMsgs[1], /同批次前序工具未获授权，已跳过/);
  assert.deepEqual(
    rejected.events.filter(e => e.type === "tool_end").map(e => e.error),
    ["用户已拒绝该工具调用。", "前序工具未获授权，已跳过同批次后续调用。"],
  );
  assert.doesNotMatch(JSON.stringify(rejected.events), /不要改这个目录/);

  const readonly = await run({
    mcpEndpoint: endpoint, executionSafetyMode: "readonly",
    onPermissionRequest: async () => { approvals++; return "approved"; },
  }, n => n === 1
    ? useTools([["demo", { server: "keyline", toolName: "skill_read" }]])
    : answer("当前处于只读模式，直接给出文字分析"));
  assert.equal(readonly.last.type, "completed");
  assert.equal(readonly.requests.length, 2);
  assert.match(readonly.requests[1].messages.find(m => m.role === "tool").content, /只读安全模式（readonly）/);
  assert.equal(approvals, 1);
  assert.equal(calls.length, 0);

  // A stubborn model repeating the exact same policy-denied call is still bounded cleanly.
  const stubborn = await run({
    mcpEndpoint: endpoint, executionSafetyMode: "readonly",
  }, () => useTools([["demo", { server: "keyline", toolName: "skill_read" }]]));
  assert.equal(stubborn.last.type, "failed");
  assert.match(stubborn.last.error, /重复|过多/);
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

test("Pi returns host denial to the model without asking twice or executing later actions in the same batch", async t => {
  const calls = mcp(t, [
    descriptor("boss_request_capability", { annotations: { readOnlyHint: false } }), descriptor("second"),
  ], { status: "rejected", approved: false, message: "用户拒绝了扩展权限申请" });
  let approvals = 0;
  const result = await run({ mcpEndpoint: endpoint, onPermissionRequest: async () => { approvals++; return "approved"; } },
    n => n === 1 ? useTools([["boss_request_capability"], ["second"]]) : answer("未获扩展权限，已改用现有能力完成说明"));
  assert.equal(result.last.type, "completed");
  assert.equal(result.last.finalText, "未获扩展权限，已改用现有能力完成说明");
  assert.equal(result.requests.length, 2);
  assert.equal(approvals, 0);
  assert.equal(calls.length, 1);
  const toolMsgs = result.requests[1].messages.filter(m => m.role === "tool").map(m => m.content);
  assert.match(toolMsgs[0], /用户拒绝了扩展权限申请/);
  assert.match(toolMsgs[1], /同批次前序工具未获授权，已跳过/);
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
    const other = await run({ ...next, ...changes }, undefined, { accountId: account });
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

test("Pi distinguishes personal AI shortfalls from platform throttling without using error text", async () => {
  const rejection = { code:"AI_QUOTA_EXCEEDED", scope:"account", upgradeAvailable:true, message:"upstream-secret" };
  for (const [patch, expected] of [
    [{}, AI_ACCOUNT_LIMIT], [{upgradeAvailable:false}, AI_ACCOUNT_LIMIT],
    [{scope:"requests"}], [{scope:undefined}], [{code:"AI_BUSY"}], [{code:"UPSTREAM_ERROR"}],
  ]) {
    const result = await run({}, () => Response.json({ ...rejection, ...patch }, { status:429 }));
    assert.equal(result.last.type, "failed");
    assert.doesNotMatch(JSON.stringify(result.events), /upstream-secret/);
    assert.equal(result.requests.length, 1);
    if (expected) assert.equal(result.last.error, expected);
    else assert.ok(![AI_ACCOUNT_LIMIT, AI_REQUEST_TOO_LARGE].includes(result.last.error));
  }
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
  assert.match(result.events.find(e => e.type === "tool_end").error, /未提供此工具/);
  assert.equal(result.last.type, "failed");
  assert.match(result.last.error, /请求上限/);
  assert.equal(result.requests.length, 10);
});

test("Pi reports validation failures without storing the rejected arguments", async t => {
  const executed = mcp(t, [descriptor("project_write_file", {
    inputSchema: { type: "object", required: ["path"], properties: { path: { type: "string" } } },
    annotations: { readOnlyHint: false },
  })]);
  const { events } = await run({ mcpEndpoint: endpoint }, n => n === 1
    ? useTools([["project_write_file", { content: "private-rejected-file" }]]) : answer());
  assert.equal(executed.length, 0);
  assert.match(events.find(e => e.type === "tool_end").error, /参数校验未通过/);
  assert.doesNotMatch(JSON.stringify(events), /private-rejected-file|Received arguments/);
});

test("Pi keeps host command and mounted MCP errors distinct from transport success", async t => {
  const tools = ["shell", "external_mcp_call"].map(name => descriptor(name, { annotations: { readOnlyHint: false } }));
  mcp(t, tools, { ok: false, result: "private-tool-output" });
  const { events } = await run({ mcpEndpoint: endpoint }, n => n === 1
    ? useTools([["shell"], ["external_mcp_call"]]) : answer());
  assert.deepEqual(events.filter(e => e.type === "tool_end").map(e => e.status), ["failed", "failed"]);
  assert.doesNotMatch(JSON.stringify(events), /private-tool-output/);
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
    const rejected = await run(opts, n=> n===1 ? useTools([[name,args]]) : answer("只读模式已跳过写操作"));
    assert.equal(rejected.last.type,"completed");
    assert.equal(rejected.requests.length,2);
    assert.equal(rejected.events.find(e=>e.type==="tool_end")?.status,"failed");
    assert.match(rejected.requests[1].messages.find(m=>m.role==="tool").content,/只读安全模式（readonly）/);
  }
  assert.deepEqual(calls,[]);
  const listed = await run(opts, n=> n===1 ? useTools([["browser_tabs",{action:"list"}]]) : answer());
  assert.equal(listed.last.type,"completed");
  assert.equal(calls.length,1);
});

test("Pi passes a real browser screenshot into the next visual turn, then drops old pixels", async t => {
  const { AgentStore } = await import("./store.ts");
  const { LocalMcpBridge } = await import("./mcp-bridge.ts");
  const { seedTestTeam } = await import("./test-team-fixture.mjs");
  const { PNG } = await import("pngjs");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "keyline-pi-mcp-"));
  const store = new AgentStore(dir);
  seedTestTeam(store.workspace);
  const channelId = "channel:secretary", agent = store.workspace.getAgent("agent:coder");
  const { id: runId } = store.begin({ requestId: "web", channelId, agentId: agent.id, text: "截图", attachments: [] }, "截图");
  const png = new PNG({width: 10, height: 12});
  png.data.fill(238);
  const bytes = PNG.sync.write(png);
  const bridge = new LocalMcpBridge(store, {
    browser: { screenshot: async () => ({ tabId: "t", mimeType: "image/png", base64: bytes.toString("base64") }) },
  });
  t.after(async () => { await bridge.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const grant = await bridge.issueToken({runId, agentId: agent.id, channelId, agent, cwd: dir, taskDir: dir, role: "leader",
    externalTrustScope: "owner", hotContext: {browser:true}, piAttachmentIds: []});
  const r = await run({runId,agent,channelId,cwd:dir,taskDir:dir,mcpEndpoint:grant,prompt:"浏览器截图，生成图文报告 Word"},
    n => {
      if (n === 1) return useTools([["browser_screenshot"]]);
      if (n === 2) return useTools([["create_document",{format:"docx",title:"页面审查",sections:[
        {heading:"截图",text:"已取得画面",imageArtifactId:store.runArtifacts(runId)[0].id}]}]]);
      return answer("已生成 Word。");
    });
  assert.equal(r.last.type, "completed", JSON.stringify(r.events));
  assert.equal(r.requests.length, 3);
  const b64 = bytes.toString("base64");
  assert.ok(JSON.stringify(r.requests[1]).includes("data:image/png;base64," + b64));
  assert.ok(!JSON.stringify(r.requests[1].messages.filter(m=>m.role==="tool")).includes(b64));
  assert.ok(!JSON.stringify(r.requests[2]).includes(b64));
  assert.match(r.requests[2].messages.at(-1).content, /"savedAndChecked":true/);
  assert.match(r.requests[2].messages.at(-1).content, /"images":1/);
  const files = store.runArtifacts(runId);
  assert.equal(files[1].name, "页面审查.docx");
  assert.ok(!JSON.stringify(r.events).includes(b64));
  assert.ok(!JSON.stringify(r.requests).includes(grant.token));
});

test("Pi follows a missing delivery receipt once and only carries verified IDs across the same scope", async t => {
  const annotations = {readOnlyHint:false};
  const calls = mcp(t, [descriptor("create_document", {annotations}), descriptor("read_document",{annotations:{readOnlyHint:true}})],
    {savedAndChecked:true,artifact:{id:"check-1234",name:"报表.xlsx"}});
  const opts = {prompt:"生成 Excel 表格",mcpEndpoint:endpoint};
  const a = await run(opts,n=>n===2?useTools([["create_document"]]):answer("已生成 Excel 表格"));
  assert.equal(a.last.type,"completed");
  assert.equal(a.requests.length,3);
  assert.equal(calls.length,1);
  const ids = [];
  const next = { ...opts, prompt:"修改刚才的文件",resumeSessionId:a.id,includePiDeliveries:items=>ids.push(...items) };
  const other = await run(next, undefined, { accountId: "account-B" });
  assert.doesNotMatch(JSON.stringify(other.requests),/check-1234/);
  assert.equal(ids.length,0);
  const b = await run(next);
  assert.deepEqual(ids,["check-1234"]);
  assert.match(JSON.stringify(b.requests),/check-1234/);
  const c = await run(opts,()=>answer("已生成 Excel 表格"));
  assert.equal(c.last.type,"failed");
  assert.equal(c.requests.length,2);
  assert.match(c.last.error,/校验回执/);
  assert.equal(calls.length,1);
});

test("Pi can revisit a page after each change, without lifting duplicate write or polling limits", async t => {
  const tools = [descriptor("browser_snapshot",{annotations:{readOnlyHint:true}}), descriptor("browser_navigate",{
    annotations:{readOnlyHint:false},inputSchema:{type:"object",properties:{url:{type:"string"}}},
  })];
  const executed = mcp(t,tools,{ok:true});
  const opts = {prompt:"网页逐一对比并生成报告",mcpEndpoint:endpoint};
  const r=await run(opts,n=>n>11?answer():n%2?useTools([["browser_snapshot"]])
    :useTools([["browser_navigate",{url:"https://example.test/"+n}]]));
  assert.equal(r.last.type,"completed");
  assert.equal(r.requests.length,12);
  assert.equal(executed.length,11);
  assert.equal(r.requests[0].thinking.type,"enabled");
  assert.equal(r.requests[0].max_tokens,8192);
  const loop=await run(opts,()=>useTools([["browser_snapshot"]]));
  assert.equal(loop.last.type,"failed");
  assert.equal(executed.length,13);
});

test("Pi trims large schemas on tabular tasks while keeping explicit tool discovery", async t => {
  const { workspaceTools } = await import("./pi-workspace.ts");
  const tools = [...workspaceTools, ...["keyline_toolset_help","keyline_toolset_exec","keyline_toolset_read"].map(n=>descriptor(n))];
  mcp(t,tools.map(tool=>({...tool,annotations:{readOnlyHint:false}})));
  const r = await run({mcpEndpoint:endpoint, prompt:"筛选并汇总为订单.xlsx",attachments:[{id:"orders",name:"订单.csv"}]});
  const names=r.requests[0].tools.map(tool=>tool.function.name);
  assert.deepEqual(names,["analyze_data","keyline_find_tools"]);
  assert.doesNotMatch(r.requests[0].messages[0].content, /日期精度|网页先读快照/);
  assert.ok(Buffer.byteLength(JSON.stringify(r.requests[0].tools)) < Buffer.byteLength(JSON.stringify(tools)) * 0.65);
});

test("Pi exposes the granted desk handoff schema up front for reports only when instructed", async t => {
  const tools = ["create_document", "matter_create", ...Array.from({ length: 8 }, (_, n) => "other_" + n)];
  mcp(t, tools.map(name => descriptor(name, { annotations: { readOnlyHint: false } })));
  const opts = { mcpEndpoint: endpoint, prompt: "制作汇报.pptx", piForegroundDesk: true };
  const available = async params => (await run(params)).requests[0].tools.some(tool => tool.function.name === "matter_create");
  assert.equal(await available(opts), true);
  assert.equal(await available({ ...opts, piForegroundDesk: false, systemContext: "调用 matter_create" }), false);
  assert.equal(await available({ ...opts, prompt: "看图识别" }), false);
  assert.equal(await available({ ...opts, privateChatTaskRouting: true, prompt: "把售后流程自动跑起来" }), true);
});

test("Pi ends a verified foreground handoff without duplicating work in the batch or a paid follow-up", async t => {
  const receipt = { matterId: "task-1", ownerAgentId: "agent-A", ownerName: "小舟", matterPhase: "planning", taskLink: "keyline://task/task-1" };
  const tools = ["matter_create", "create_document"].map(name => descriptor(name, { annotations: {readOnlyHint:false} }));
  const calls = mcp(t, tools, receipt);
  const opts = { mcpEndpoint: endpoint, prompt: "制作汇报.pptx", piForegroundDesk: true };
  const draft = await run(opts, n => n === 1 ? useTools([["matter_create"],["create_document"]]) : answer("错误的重复执行"));
  assert.equal(draft.requests.length, 1);
  assert.deepEqual(calls.map(c => c.name), ["matter_create"]);
  assert.equal(draft.last.type, "completed");
  assert.match(draft.last.finalText, /已启动后台任务，由小舟负责/);
  assert.match(draft.last.finalText, /\[打开任务\]\(keyline:\/\/task\/task-1\)/);
  assert.doesNotMatch(draft.last.finalText, /已生成|已交付/);
  const next = await run({ ...opts, resumeSessionId: draft.id, prompt: "刚才的任务" });
  const history = next.requests[0].messages.find(m => m.role === "assistant");
  assert.ok(JSON.stringify(history).includes(draft.last.finalText));
  assert.ok(!history.tool_calls?.length);

  const continueRun = overrides => run({ ...opts, ...overrides }, n => n === 1 ? useTools([["matter_create"]]) : answer("继续处理中"));
  const bg = await continueRun({ sessionTaskScope: "scope" });
  assert.equal(bg.last.finalText, "继续处理中");
  receipt.matterId = "";
  const invalid = await continueRun({});
  assert.equal(invalid.requests.length, 2);
  assert.equal(invalid.last.finalText, "继续处理中");
});

test("Pi keeps inline documents grounded and defers the reader only when source files are absent", async t => {
  const tools = [descriptor("create_document", { annotations: { readOnlyHint: false } }),
    descriptor("read_document", { annotations: { readOnlyHint: true } })];
  mcp(t, tools, { savedAndChecked: true, artifact: { id: "doc1", name: "概要.docx" } });
  const opts = { mcpEndpoint: endpoint, prompt: "将以下内容整理成 Word 纪要，检查保存结果。三月已开工。" };
  const names = request => request.tools.map(tool => tool.function.name);
  const draft = await run(opts, n => n === 1 ? useTools([["create_document"]]) : answer());
  const first = draft.requests[0];
  assert.deepEqual(names(first), ["create_document", "keyline_find_tools"]);
  assert.match(first.messages[0].content, /保留日期精度/);
  assert.match(first.messages[0].content, /区分进展与待办/);
  assert.doesNotMatch(first.messages[0].content, /网页先读快照/);
  const discovery = await run(opts, n => n === 1 ? useTools([["keyline_find_tools", { query: "read_document" }]]) : answer());
  assert.ok(names(discovery.requests[1]).includes("read_document"));
  for (const extra of [
    { prompt: opts.prompt + "保存后回读正文" },
    { attachments: [{ id: "input", name: "记录.docx" }] },
    { resumeSessionId: draft.id, includePiDeliveries: ids => assert.deepEqual(ids, ["doc1"]) },
  ]) {
    const next = await run({ ...opts, ...extra });
    assert.ok(names(next.requests[0]).includes("read_document"));
  }
});

test("Pi allows bounded scrolling, records rejected browser actions and deduplicates direct versus gateway writes", async t => {
  const actions = ["browser_scroll","browser_click","keyline_toolset_exec"];
  const executed = mcp(t,actions.map(name=>descriptor(name,{
    annotations:{readOnlyHint:false},inputSchema:{type:"object",properties:{
      direction:{type:"string"},tool:{type:"string"},input:{type:"object"},ref:{type:"string"},
    }},
  })),{ok:false,error:"ref expired"});
  const opts={mcpEndpoint:endpoint,prompt:"网页下翻"};
  const r=await run(opts,n=>n<4?useTools([["browser_scroll",{direction:"down"}]]):answer());
  assert.equal(r.last.type,"completed");
  assert.equal(executed.length,3);
  assert.equal(r.events.find(e=>e.type==="tool_end").status,"failed");
  const duplicate=await run(opts,()=>useTools([["browser_click",{ref:"e3"}],
    ["keyline_toolset_exec",{tool:"browser_click",input:{ref:"e3"}}]]));
  assert.equal(duplicate.last.type,"failed");
  assert.equal(executed.length,4);
});

test("Pi scopes file reads to granted IDs, blocks exports in readonly and checks grants after asynchronous work", async () => {
  const {handlePiWorkspace, workspaceAccess} = await import("./pi-workspace.ts");
  const binary=Buffer.from("region,n\n北,2\n");
  const grant={runId:"run",piAttachmentIds:["current"],agent:{mcpPolicy:{artifacts:true},executionSafetyMode:"readonly"}};
  let reads=0, checks=0;
  const ctx={assertActiveGrant(){checks++;},store:{
    artifact:()=>({name:"a.csv",size:binary.length,mimeType:"text/csv"}),runArtifacts:()=>[],
    readArtifactBytes(){reads++;return binary;},
  }};
  assert.equal(workspaceAccess(grant,"create_document"),false);
  assert.equal(workspaceAccess({...grant,externalTrustScope:"trusted_external"},"read_document"),false);
  await assert.rejects(handlePiWorkspace(ctx,grant,"analyze_data",{id:"current",export:"xlsx"}),/未授权/);
  await assert.rejects(handlePiWorkspace(ctx,grant,"read_document",{id:"another"}),/仅可/);
  assert.equal(reads,0);
  const result=await handlePiWorkspace(ctx,grant,"analyze_data",{id:"current"});
  assert.equal(result.total,1);
  assert.equal(reads,1);
  assert.ok(checks>=3);
  grant.agent.executionSafetyMode="workspace_write";
  let active=true;
  const pending=handlePiWorkspace({...ctx,assertActiveGrant(){if(!active)throw Error("revoked")}},grant,
    "create_document",{format:"xlsx",title:"测试",sections:[{rows:[["测试"],[100]]}]});
  active=false;
  await assert.rejects(pending,/revoked/);
});

test("Pi supports cropped vision without returning base64 as text", async () => {
  const { PNG } = await import("pngjs");
  const { preview } = await import("./pi-vision.ts");
  const { unpackToolResult } = await import("./pi-tool-result.ts");
  const png = new PNG({width:300,height:220});
  png.data.fill(255);
  const bytes=PNG.sync.write(png);
  assert.throws(()=>preview(bytes,{x:298,y:10,width:100,height:20}),/裁剪/);
  const out=preview(bytes,{x:150,y:20,width:100,height:60});
  assert.equal(out.mimeType,"image/jpeg");
  assert.deepEqual(out.original,{width:300,height:220});
  const payload=await unpackToolResult("view_image",{content:[{type:"text",text:JSON.stringify(out)}]});
  assert.doesNotMatch(payload.text,/base64/);
  assert.equal(payload.images.length,1);
  assert.equal(payload.images[0].data,out.base64);
});

test("Pi exposes the host-managed project, shell and mounted MCP tools without forwarding host authorization", async t => {
  const names = ["shell", "external_mcp_list", "external_mcp_call", "project_list_files", "project_read_file", "project_write_file"];
  const calls = mcp(t, names.map(name => descriptor(name, { annotations: { readOnlyHint: false } })));
  const result = await run({
    prompt: "用 MCP 和 Shell 修复代码", mcpEndpoint: endpoint,
    onPermissionRequest: async () => { throw new Error("unexpected second approval"); },
  }, n => n === 1 ? useTools(names.map(name => [name])) : answer());
  assert.deepEqual(calls.map(c => c.name).sort(), names.sort());
  assert.equal(result.last.type, "completed");
});

test("Pi reaches a real host command and scoped code-edit tools from model tool calls", async t => {
  const { LocalMcpBridge } = await import("./mcp-bridge.ts");
  const { AsyncCommandManager } = await import("./async-command-manager.ts");
  const { mkdirSync, mkdtempSync, realpathSync, rmSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keyline-pi-command-")));
  const cwd = join(root, "project");
  mkdirSync(cwd);
  const agent = { id: "agent-A", orgId: "org-A", mcpPolicy: { artifacts: true }, executionSafetyMode: "workspace_write" };
  const manager = new AsyncCommandManager({ logDir: join(root, "logs") });
  const approvals = [];
  const bridge = new LocalMcpBridge({
    workspace: { findAgent: () => agent }, connectors: {
      listPartnerConnectors: () => [], listBindingsForAgent: () => [], listChannelLinksForAgent: () => [], listEndpoints: () => [],
    },
  }, {
    asyncCommands: manager, canEditPiProject: (taskId, dir) => taskId === "fix" && dir === cwd,
    requestApproval: async request => { approvals.push(request); return "approved"; },
  });
  t.after(async () => {
    await bridge.close();
    manager.close();
    rmSync(root, { recursive: true, force: true });
  });
  const grant = await bridge.issueToken({
    agent, agentId: agent.id, channelId: "ch-A", runId: "run", taskId: "fix", cwd, taskDir: cwd, role: "member",
    externalTrustScope: "owner", piProjectEdit: true, piHostMode: "automation",
  });
  const { requests, last } = await run({
    agent, cwd, mcpEndpoint: grant, prompt: "用 project_write_file 修复代码，使用 shell 检查",
  }, n => n === 1 ? useTools([["project_write_file", { path: "demo.js", content: "console.log('host-verified')" }]])
    : n === 2 ? useTools([["shell", { command: "node demo.js" }]]) : answer());
  assert.equal(last.type, "completed");
  assert.equal(readFileSync(join(cwd, "demo.js"), "utf8"), "console.log('host-verified')");
  assert.equal(approvals.length, 1);
  assert.match(requests.at(-1).messages.at(-1).content, /host-verified/);
  assert.ok(!JSON.stringify(requests).includes(grant.token));
});

test("Issue follow-up goes through the Pi harness and runtime reviewer while automatic wakeups stay gated", async t => {
  const { AgentEngine } = await import("./engine.ts");
  const { AgentStore } = await import("./store.ts");
  const { keylineProvider } = await import("./keyline-ai.ts");
  const { SYSTEM_ASSISTANT_SETTING_KEY } = await import("./system-assistant.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { setTimeout: delay } = await import("node:timers/promises");
  const dir = mkdtempSync(join(tmpdir(), "keyline-pi-followup-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => { engine.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const ws = store.workspace;
  const orgId = ws.upsertOrganization({ name: "Issue tests" }).id;
  ws.setActiveOrganizationId(orgId);
  ws.setWorkspaceSettingJson(SYSTEM_ASSISTANT_SETTING_KEY, { autoGenerateTitle: false, autoCurateOverview: false });
  const provider = ws.upsertProvider(keylineProvider(true));
  const owner = ws.upsertAgent({ orgId, name: "Issue owner", runtimeProviderId: provider.id, executionSafetyMode: "auto_approve" });
  const approvals = [], reviews = [], outputs = [];
  const candidates = [{ provider, agent: owner }];
  let available = true;
  engine.getHealthyQuickExternalRuntimes = () => ({ candidates, healthy: available ? candidates : [] });
  engine.completeQuickExternalTextDetailed = async (system, prompt) => {
    reviews.push(prompt);
    return { text: JSON.stringify({
      decision: "allow", riskLevel: "low", reason: "只打印本机测试标识。",
      whatItDoes: "运行本地 Node 命令。", impact: "仅输出文本。", checkFocus: "无写入。",
    }) };
  };
  engine.orchestrator.requestApprovalDecision = async input => {
    approvals.push(input);
    return { status: "rejected", chosenOptionId: "decline" };
  };
  let command = "pwd", switchToManual = false;
  engine.keylineAI.run = async (launch, emit) => {
    let attempt = 0;
    await runPiHarness(launch, emit, { accountId: "pi-followup", fetch: async (input, init) => {
      const request = await new Request(input, init).json();
      if (!attempt && !request.tools?.some(t => t.function.name === "shell")) {
        return useTools([["keyline_find_tools", { query: "shell" }]], "discover_");
      }
      if (!attempt++) return useTools([["shell", { command }]]);
      outputs.push(request.messages.at(-1).content);
      if (switchToManual && attempt === 2) {
        await engine.handleDesktopRpc("matter_set_safety_mode", { taskId: task.id, executionSafetyMode: "approve_high_risk" });
        return useTools([["shell", { command: "pwd" }]], "manual_");
      }
      return answer();
    } });
  };
  async function finished(id) {
    for (let i = 0; i < 500; i++) {
      const task = store.background.task(id);
      if (task.status !== "running" && task.status !== "queued") return task;
      await delay(10);
    }
    assert.fail("Pi turn did not finish: " + store.background.task(id).status);
  }
  const { task } = await engine.handle("matter_create", {
    orgId, requestId: "sflow:flow:issue:10", text: "核对代码目录", title: "Issue 10", ownerAgentId: owner.id,
  });
  await finished(task.id);
  assert.equal(approvals.length, 1, "no automatic approval of a machine-initiated shell");
  assert.equal(reviews.length, 0);
  async function followup(instruction) {
    await engine.handleDesktopRpc("matter_instruct", { taskId: task.id, instruction });
    return finished(store.background.listFollowupsForMatter(task.id).at(-1).id);
  }
  command = 'node -e "console.log(123456)"';
  const fastTurn = await followup("运行本地快速验证命令");
  assert.equal(fastTurn.status, "completed", fastTurn.error);
  assert.equal(approvals.length, 1);
  assert.equal(reviews.length, 0);
  assert.match(outputs.at(-1), /123456/);
  assert.ok(store.audit.list({ category: "approval" }).some(event =>
    event.action === "auto_approve_fast_allow" && event.outcome === "allowed" && event.runId === fastTurn.runId));

  // Commands touching an authorized ephemeral secret route through the runtime AI reviewer with user intent
  const ephPath = join(dir, "pi-test.secret");
  engine.recordAuthorizedEphemeralSecrets(`matter:${task.id}`, { token: ephPath }, "测试凭据", 600);
  command = `node -e "console.log(123456)" -- "${ephPath}"`;
  const next = await followup("运行命令验证本地输出");
  assert.equal(next.status, "completed", next.error);
  assert.equal(approvals.length, 1);
  assert.equal(reviews.length, 1);
  assert.match(reviews[0], /运行命令验证本地输出/);
  assert.match(outputs.at(-1), /123456/);
  assert.ok(store.audit.list({ category: "approval" }).some(event =>
    event.action === "auto_approve_ai_review" && event.outcome === "allowed" && event.runId === next.runId));
  available = false;
  command = `node -e "console.log(654321)" -- "${ephPath}"`;
  await followup("运行另一条命令");
  assert.equal(approvals.length, 2, "an unavailable reviewer cannot approve arbitrary unsandboxed commands");
  assert.equal(approvals.at(-1).detail.source, "runtime_permission");
  assert.equal(approvals.at(-1).detail.command, command);
  assert.equal(reviews.length, 1);
  available = true;
  switchToManual = true;
  command = `node -e "console.log(789012)" -- "${ephPath}"`;
  await followup("再次运行命令");
  assert.equal(reviews.length, 2);
  assert.equal(approvals.length, 3);
  assert.equal(approvals.at(-1).detail.command, "pwd", "the next command must honor the in-turn picker change");
  assert.equal(ws.getAgent(owner.id).executionSafetyMode, "auto_approve", "task override leaves partner default intact");
});
