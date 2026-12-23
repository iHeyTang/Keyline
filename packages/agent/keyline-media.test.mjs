import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { KEYLINE_MEDIA_CAPABILITY, KeylineCloudService } from "./keyline-cloud.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { runPiHarness } from "./pi-harness.ts";
import { DEFAULT_CHANNEL_ID } from "./protocol.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

const toolName = "keyline_generate_image";
const prompt = "画一座日落时的灯塔";
const size = "2048x2048";
const args = { prompt, model: "seedream", size };
const serverUrl = "http://127.0.0.1:1";
const status = {
  supported: true, enabled: true, capability: "seedream-image-v1",
  model: "seedream", sizes: [size], defaultSize: size, costTokens: 100,
};
const user = { id: "media-user", email: "media-user@example.invalid" };
const deviceId = "media-device";
const tokens = { accessToken: "test-cloud-access", refreshToken: "test-cloud-refresh", expiresAt: Date.now() + 3_600_000 };
const png = PNG.sync.write(new PNG({ width: 2048, height: 2048 }));

async function fixture(t, opts = {}) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-media-");
  const store = new AgentStore(join(dir, "profile"));
  onCleanup(() => store.close());
  store.workspace.setWorkspaceSettingJson("keyline_cloud_state_v1", { serverUrl, user });
  const savedSecrets = new Map();
  let savedLogin = JSON.stringify({ ...tokens, serverUrl, userId: user.id, deviceId });
  const calls = [];
  const cloud = new KeylineCloudService({
    store,
    secrets: {
      get: async key => savedSecrets.get(key) ?? savedLogin,
      set: async (key, value) => savedSecrets.set(key, value),
      delete: async key => { savedSecrets.delete(key); savedLogin = null; },
    },
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      assert.equal(url.origin, serverUrl);
      if (url.pathname === "/v1/auth/logout" || url.pathname === "/v1/auth/me") return Response.json({ ok: true });
      if (url.pathname === "/v1/devices") return Response.json({ ok: true, devices: [] });
      assert.equal(request.headers.get("authorization"), "Bearer " + tokens.accessToken);
      assert.equal(request.redirect, "error");
      calls.push({
        path: url.pathname, method: request.method,
        key: request.headers.get("idempotency-key"),
        source: request.headers.get("x-keyline-media-source"),
        ...(request.method === "POST" ? { body: await request.json() } : {}),
      });
      if (url.pathname === "/v1/media/status") return Response.json(opts.status ?? status);
      if (url.pathname === "/v1/media/images") {
        await opts.afterSubmit?.(cloud);
        return Response.json(opts.receipt ?? {
          id: "seedream-test-result", model: "provider-seedream", size,
          contentType: "image/png", usage: { generatedImages: 1, chargedTokens: 100 },
        }, { status: opts.receiptStatus ?? 200 });
      }
      assert.equal(url.pathname, "/v1/media/images/seedream-test-result");
      if (opts.failDownload?.()) return Response.json({ error: "media_busy" }, { status: 503 });
      return new Response(opts.image ?? png, { headers: { "content-type": "image/png" } });
    },
  });
  onCleanup(() => cloud.close());
  await cloud.getValidAccessToken();
  cloud.applyServerCompatibility({ capabilities: opts.capabilities ?? [KEYLINE_MEDIA_CAPABILITY] });
  const bridge = new LocalMcpBridge(store, {
    mediaCloud: cloud,
    requestApproval: async () => "approved",
  });
  onCleanup(() => bridge.close());
  const agent = store.workspace.upsertAgent({
    name: "Seedream 仓库测试",
    executionSafetyMode: "workspace_write",
    mcpPolicy: { artifacts: true },
  });
  let runNumber = 0;
  async function issue(overrides = {}) {
    const run = store.begin({
      requestId: "seedream-run-" + ++runNumber, text: prompt,
      channelId: DEFAULT_CHANNEL_ID, agentId: agent.id,
      connection: { provider: "compatible", model: "fixture", apiKey: "test-only", baseUrl: serverUrl },
    }, prompt);
    const taskDir = join(dir, "run-" + runNumber);
    const outputsDir = join(taskDir, "outputs");
    mkdirSync(outputsDir, { recursive: true });
    const endpoint = await bridge.issueToken({
      agent, agentId: agent.id, channelId: DEFAULT_CHANNEL_ID,
      runId: run.id, taskId: run.id, rootTaskId: run.id, role: "member", externalTrustScope: "owner",
      cwd: taskDir, taskDir, outputsDir, mediaAccountId: cloud.getMediaAccountId(),
      ...overrides,
    });
    return { endpoint, runId: run.id, taskDir };
  }
  return { agent, calls, cloud, issue, store };
}

async function rpc(endpoint, method, params = {}) {
  const response = await fetch(endpoint.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + endpoint.token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal(response.status, 200);
  const { error, result } = await response.json();
  if (error) throw new Error(error.message);
  if (result.isError) throw new Error(result.content[0].text);
  return result;
}

async function call(endpoint, input = args) {
  const result = await rpc(endpoint, "tools/call", { name: toolName, arguments: input });
  return JSON.parse(result.content[0].text);
}

function chatResponse(delta, finishReason) {
  const frame = (delta, finish_reason) => ({
    id: "fixture-chat",
    created: 1,
    model: "deepseek-flash",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason }],
  });
  return new Response(
    [frame({ role: "assistant", ...delta }, null), frame({}, finishReason)]
      .map(chunk => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

function assertArtifact(store, runId) {
  const [artifact, extra] = store.runArtifacts(runId);
  assert.ok(artifact);
  assert.equal(extra, undefined);
  assert.equal(artifact.mimeType, "image/png");
  const file = readFileSync(store.resolveArtifactBlobPath(artifact.id).path);
  assert.deepEqual(file, png);
  const { width, height } = PNG.sync.read(file);
  assert.deepEqual([width, height], [2048, 2048]);
  return artifact;
}

test("managed MCP and Keyline Pi share Seedream transport and reuse a request on retry", async t => {
  let downloads = 0;
  const { agent, calls, issue, store } = await fixture(t, { failDownload: () => ++downloads === 2 });
  const mcp = await issue({ mediaSource: "codex" });
  const { tools } = await rpc(mcp.endpoint, "tools/list");
  const descriptor = tools.find(tool => tool.name === toolName);
  assert.ok(descriptor, "managed Codex can discover the native media tool over the run MCP endpoint");
  assert.equal(descriptor.annotations.readOnlyHint, false);
  const receipt = await call(mcp.endpoint);
  const first = assertArtifact(store, mcp.runId);
  assert.equal(receipt.model, "provider-seedream");
  assert.equal(receipt.matchesRequestedSize, true);
  assert.equal(receipt.previewLink, "keyline://artifact/" + first.id);
  assert.deepEqual(receipt.usage, { generatedImages: 1, chargedTokens: 100 });

  const pi = await issue({ piHostMode: "local", mediaSource: "keyline-ai" });
  const events = [];
  let modelCalls = 0;
  let hasInitialMediaTool = false;
  await runPiHarness({
    runId: pi.runId, agent, channelId: DEFAULT_CHANNEL_ID, cwd: pi.taskDir, taskDir: pi.taskDir,
    systemContext: "测试可用的原生媒体工具。", prompt: "生成一张 2048×2048 的图片。",
    attachments: [], mcpEndpoint: pi.endpoint, timeoutMs: 10_000, signal: t.signal,
  }, event => events.push(event), {
    accountId: "pi-media-test",
    fetch: async (input, init) => {
      const body = await new Request(input, init).json();
      assert.ok(!JSON.stringify(body).includes(tokens.accessToken), "Cloud credential stays in the media host");
      assert.ok(!JSON.stringify(body).includes(pi.endpoint.token), "run credential stays in the Pi MCP client");
      modelCalls++;
      if (modelCalls <= 2) {
        if (modelCalls === 1) hasInitialMediaTool = body.tools.some(tool => tool.function.name === toolName);
        if (modelCalls === 2) {
          assert.match(JSON.stringify(body.messages.filter(message => message.role === "tool")), /重试|正忙/);
          assert.deepEqual(store.runArtifacts(pi.runId), []);
        }
        return chatResponse({ tool_calls: [{
          index: 0, type: "function", id: "call-seedream-" + modelCalls,
          function: { name: toolName, arguments: JSON.stringify(args) },
        }] }, "tool_calls");
      }
      assert.ok(body.messages.some(message => message.role === "tool" &&
        JSON.stringify(message.content).includes(assertArtifact(store, pi.runId).id)));
      return chatResponse({ content: "图片已生成。" }, "stop");
    },
  });
  assert.equal(hasInitialMediaTool, true, "Chinese image intent exposes the tool on the first model request");
  assert.equal(modelCalls, 3, JSON.stringify(events.at(-1)));
  assert.equal(events.at(-1)?.type, "completed", JSON.stringify(events.at(-1)));
  const second = assertArtifact(store, pi.runId);
  assert.notEqual(first.id, second.id);

  const submissions = calls.filter(({ method }) => method === "POST");
  assert.deepEqual(submissions.map(({ body }) => body), [args, args, args]);
  assert.deepEqual(submissions.map(({ source }) => source), ["codex", "keyline-ai", "keyline-ai"]);
  assert.ok(submissions.every(({ key }) => key));
  assert.notEqual(submissions[0].key, submissions[1].key);
  assert.equal(submissions[1].key, submissions[2].key);
  assert.equal(calls.filter(({ path }) => path.endsWith("/seedream-test-result")).length, 3);
  assert.equal((await call(pi.endpoint)).artifact.id, second.id);
  assert.equal(calls.filter(({ method }) => method === "POST").length, 3);
});

test("ineligible grants cannot list or invoke Seedream, even on a signed-in host", async t => {
  const { agent, calls, issue } = await fixture(t);
  for (const overrides of [
    { mediaAccountId: undefined },
    { externalTrustScope: "guest" },
    { agent: { ...agent, executionSafetyMode: "readonly" } },
    { agent: { ...agent, mcpPolicy: { ...agent.mcpPolicy, artifacts: false } } },
  ]) {
    const { endpoint } = await issue(overrides);
    assert.ok(!(await rpc(endpoint, "tools/list")).tools.some(tool => tool.name === toolName));
    await assert.rejects(call(endpoint));
  }
  assert.deepEqual(calls, []);
});

test("old Cloud capability and unsupported size do not submit or publish an image", async t => {
  const old = await fixture(t, { capabilities: ["ai.chat.v1"] });
  const noMedia = await old.issue();
  assert.ok(!(await rpc(noMedia.endpoint, "tools/list")).tools.some(tool => tool.name === toolName));
  await assert.rejects(call(noMedia.endpoint));
  assert.deepEqual(old.calls, []);

  const current = await fixture(t);
  const { endpoint, runId } = await current.issue();
  await assert.rejects(call(endpoint, { ...args, size: "1024x1024" }), /2048|尺寸|规格|size/i);
  assert.ok(!current.calls.some(({ method }) => method === "POST"));
  assert.deepEqual(current.store.runArtifacts(runId), []);

  const disabled = await fixture(t, { status: { ...status, enabled: false } });
  const disabledGrant = await disabled.issue();
  await assert.rejects(call(disabledGrant.endpoint), /不可用/);
  assert.ok(!disabled.calls.some(({ method }) => method === "POST"));
});

test("media receipt cannot download or register an artifact after logout during submission", async t => {
  const { calls, issue, store } = await fixture(t, { afterSubmit: cloud => cloud.logout() });
  const { endpoint, runId } = await issue();
  await assert.rejects(call(endpoint), /登录|account|sign|会话/i);
  const history = calls.map(({ method, path }) => method + " " + path);
  assert.equal(history.filter(item => item === "POST /v1/media/images").length, 1);
  assert.ok(!history.some(item => item.endsWith("/seedream-test-result")));
  assert.deepEqual(store.runArtifacts(runId), []);
  assert.ok(!(await rpc(endpoint, "tools/list")).tools.some(tool => tool.name === toolName));
});

test("unexpected output dimensions cannot be reported as an exact-size success", async t => {
  const image = PNG.sync.write(new PNG({ width: 1024, height: 1024 }));
  const { calls, issue, store } = await fixture(t, { image });
  const { endpoint, runId } = await issue();
  await assert.rejects(call(endpoint), /图片内容与生成回执不符/);
  assert.equal(calls.filter(({ method }) => method === "POST").length, 1);
  assert.deepEqual(store.runArtifacts(runId), []);

  const mismatch = await fixture(t, { image, receiptStatus: 422, receipt: {
    id: "seedream-test-result", error: "invalid_media_output", model: "provider-seedream",
    size: "1024x1024", contentType: "image/png", usage: { generatedImages: 1, chargedTokens: 100 },
  } });
  const mismatchedGrant = await mismatch.issue();
  const result = await call(mismatchedGrant.endpoint);
  assert.equal(result.matchesRequestedSize, false);
  assert.equal(result.requestedSize, size);
  assert.equal(result.size, "1024x1024");
  const [artifact] = mismatch.store.runArtifacts(mismatchedGrant.runId);
  assert.equal(artifact.id, result.artifact.id);
  assert.deepEqual(readFileSync(mismatch.store.resolveArtifactBlobPath(artifact.id).path), image);
});
