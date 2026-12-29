import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import {
  KEYLINE_MEDIA_AUDIO_CAPABILITY,
  KEYLINE_MEDIA_CAPABILITY,
  KEYLINE_MEDIA_CATALOG_CAPABILITY,
  KEYLINE_MEDIA_VIDEO_CAPABILITY,
  KeylineCloudService,
} from "./keyline-cloud.ts";
import { buildRunExecutionTrace, classifyToolExecution, summarizeExecutionTrace, summarizeToolCallLabel } from "./execution-trace.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import {
  buildMediaRoutingPrompt,
  formatArtifactProvenanceTag,
  formatArtifactProvenanceTooltip,
  parseMediaCatalogSnapshot,
} from "./media-provenance.ts";
import { runPiHarness } from "./pi-harness.ts";
import { DEFAULT_CHANNEL_ID } from "./protocol.ts";
import { KEYLINE_RUNTIME, RUNTIME_ENGINE_CATALOG } from "./runtime-catalog.ts";
import { resolveMediaSourceForRuntime } from "./runtime-host-profile.ts";
import { classifyKeylineNativeMcpPermission } from "./runtime-permissions.ts";
import { readEntitlements } from "./service-entitlements.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import { formatArtifactDetails } from "../../src/panels/artifact-preview-model.ts";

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

function makeMinimalWebp(width, height) {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  buf[24] = wMinus1 & 0xff;
  buf[25] = (wMinus1 >> 8) & 0xff;
  buf[26] = (wMinus1 >> 16) & 0xff;
  buf[27] = hMinus1 & 0xff;
  buf[28] = (hMinus1 >> 8) & 0xff;
  buf[29] = (hMinus1 >> 16) & 0xff;
  return buf;
}

function makeMinimalMp4(tag = "desktop-video") {
  const payload = Buffer.from(tag, "utf8");
  const ftyp = Buffer.from([
    0x00, 0x00, 0x00, 0x18,
    0x66, 0x74, 0x79, 0x70,
    0x69, 0x73, 0x6f, 0x6d,
    0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d,
    0x6d, 0x70, 0x34, 0x31,
  ]);
  const mdatHeader = Buffer.alloc(8);
  mdatHeader.writeUInt32BE(8 + payload.length, 0);
  mdatHeader.write("mdat", 4, "ascii");
  return Buffer.concat([ftyp, mdatHeader, payload]);
}

test("multi-model image catalog validates parameters pre-billing and delivers WebP & Nano Banana 3 artifacts", async t => {
  const webp = makeMinimalWebp(1536, 1024);
  const nanoPng = PNG.sync.write(new PNG({ width: 1920, height: 1080 }));
  const catalogStatus = {
    supported: true,
    enabled: true,
    capability: KEYLINE_MEDIA_CAPABILITY,
    capabilities: [KEYLINE_MEDIA_CAPABILITY, KEYLINE_MEDIA_CATALOG_CAPABILITY],
    model: "seedream",
    sizes: ["2048x2048"],
    defaultSize: "2048x2048",
    costTokens: 230_000,
    images: {
      enabled: true,
      defaultModel: "seedream-5.5",
      models: [
        {
          id: "seedream-5.5",
          aliases: ["seedream"],
          displayName: "Seedream 5.5",
          kind: "image",
          sizeMode: "exact_pixels",
          sizes: ["2048x2048"],
          defaultSize: "2048x2048",
          outputFormats: ["image/png", "image/jpeg"],
          maxPromptLength: 4000,
        },
        {
          id: "gpt-image-2.6",
          aliases: [],
          displayName: "GPT Image 2.6",
          kind: "image",
          sizeMode: "exact_pixels",
          sizes: ["1024x1024", "1536x1024"],
          defaultSize: "1024x1024",
          qualities: ["low", "medium", "high", "auto"],
          defaultQuality: "auto",
          backgrounds: ["auto", "opaque", "transparent"],
          defaultBackground: "auto",
          outputFormats: ["image/png", "image/jpeg", "image/webp"],
          defaultOutputFormat: "image/png",
          maxPromptLength: 4000,
        },
        {
          id: "nano-banana-3",
          aliases: [],
          displayName: "Nano Banana 3",
          kind: "image",
          sizeMode: "aspect_resolution",
          aspectRatios: ["1:1", "16:9"],
          defaultAspectRatio: "1:1",
          resolutions: ["1K", "2K", "4K"],
          defaultResolution: "1K",
          backgrounds: ["auto", "opaque", "transparent"],
          defaultBackground: "auto",
          outputFormats: ["image/png", "image/jpeg"],
          defaultOutputFormat: "image/png",
          maxPromptLength: 4000,
        },
      ],
    },
    videos: { enabled: false, defaultModel: null, models: [] },
  };

  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-media-multi-");
  const store = new AgentStore(join(dir, "profile"));
  onCleanup(() => store.close());
  store.workspace.setWorkspaceSettingJson("keyline_cloud_state_v1", { serverUrl, user });
  let savedLogin = JSON.stringify({ ...tokens, serverUrl, userId: user.id, deviceId });
  const calls = [];
  let seq = 0;
  const cloud = new KeylineCloudService({
    store,
    secrets: {
      get: async () => savedLogin,
      set: async (_, v) => { savedLogin = v; },
      delete: async () => { savedLogin = null; },
    },
    fetchImpl: async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/v1/media/status") return Response.json(catalogStatus);
      if (url.pathname === "/v1/media/images") {
        const body = await req.json();
        calls.push({ path: url.pathname, body });
        seq++;
        if (body.model === "gpt-image-2.6") {
          return Response.json({
            id: "img-webp-" + seq, model: "gpt-image-2.6", size: "1536x1024",
            contentType: "image/webp", usage: { generatedImages: 1, chargedTokens: 255_000 },
          });
        }
        return Response.json({
          id: "img-nano-" + seq, model: "nano-banana-3", size: "1920x1080",
          contentType: "image/png", usage: { generatedImages: 1, chargedTokens: 610_000 },
        });
      }
      if (url.pathname.includes("img-webp-")) {
        return new Response(webp, { headers: { "content-type": "image/webp" } });
      }
      return new Response(nanoPng, { headers: { "content-type": "image/png" } });
    },
  });
  onCleanup(() => cloud.close());
  await cloud.getValidAccessToken();
  cloud.applyServerCompatibility({ capabilities: [KEYLINE_MEDIA_CAPABILITY, KEYLINE_MEDIA_CATALOG_CAPABILITY] });
  const bridge = new LocalMcpBridge(store, { mediaCloud: cloud, requestApproval: async () => "approved" });
  onCleanup(() => bridge.close());
  const agent = store.workspace.upsertAgent({
    name: "Multi-model Test",
    executionSafetyMode: "workspace_write",
    mcpPolicy: { artifacts: true },
  });
  const run = store.begin({
    requestId: "multi-img-run", text: prompt, channelId: DEFAULT_CHANNEL_ID, agentId: agent.id,
    connection: { provider: "compatible", model: "fixture", apiKey: "test-only", baseUrl: serverUrl },
  }, prompt);
  const taskDir = join(dir, "run-1");
  mkdirSync(join(taskDir, "outputs"), { recursive: true });
  const endpoint = await bridge.issueToken({
    agent, agentId: agent.id, channelId: DEFAULT_CHANNEL_ID, runId: run.id, taskId: run.id, rootTaskId: run.id,
    role: "member", externalTrustScope: "owner", cwd: taskDir, taskDir, outputsDir: join(taskDir, "outputs"),
    mediaAccountId: cloud.getMediaAccountId(), mediaSource: "keyline-ai",
  });

  // Video tools must NOT be exposed when server lacks media.video.v1
  const listed = (await rpc(endpoint, "tools/list")).tools.map(tool => tool.name);
  assert.ok(listed.includes("keyline_generate_image"));
  assert.equal(listed.includes("keyline_generate_video"), false);

  // Unknown model and invalid parameter combinations must fail before POSTing
  await assert.rejects(call(endpoint, { prompt, model: "midjourney" }), /未启用模型/);
  await assert.rejects(call(endpoint, { prompt, model: "gpt-image-2.6", background: "transparent", outputFormat: "image/jpeg" }), /透明背景/);
  await assert.rejects(call(endpoint, { prompt, model: "nano-banana-3", size: "1024x1024" }), /比例与分辨率/);
  await assert.rejects(call(endpoint, { prompt, model: "seedream-5.5", aspectRatio: "16:9" }), /精确像素/);
  assert.equal(calls.length, 0);

  // WebP from GPT Image 2.6
  const webpResult = await call(endpoint, {
    prompt: "WebP banner", model: "gpt-image-2.6", size: "1536x1024", quality: "high", outputFormat: "image/webp",
  });
  assert.equal(webpResult.model, "gpt-image-2.6");
  assert.equal(webpResult.size, "1536x1024");
  assert.equal(webpResult.artifact.mimeType, "image/webp");
  assert.deepEqual(readFileSync(store.resolveArtifactBlobPath(webpResult.artifact.id).path), webp);

  // Transparent 2K 16:9 PNG from Nano Banana 3
  const nanoResult = await call(endpoint, {
    prompt: "Brass compass", model: "nano-banana-3", aspectRatio: "16:9", resolution: "2K", background: "transparent",
  });
  assert.equal(nanoResult.model, "nano-banana-3");
  assert.equal(nanoResult.size, "1920x1080");
  assert.equal(nanoResult.matchesRequestedSize, true);
  assert.equal(nanoResult.artifact.mimeType, "image/png");
  assert.deepEqual(readFileSync(store.resolveArtifactBlobPath(nanoResult.artifact.id).path), nanoPng);
});

test("async video tool persists job across restart without duplicate submission and isolates accounts", async t => {
  const mp4 = makeMinimalMp4("restart-recovered-mp4");
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-video-");
  const store = new AgentStore(join(dir, "profile"));
  onCleanup(() => store.close());

  const videoStatusPayload = {
    supported: true,
    enabled: false,
    capability: KEYLINE_MEDIA_CAPABILITY,
    capabilities: [KEYLINE_MEDIA_VIDEO_CAPABILITY],
    model: "seedream",
    sizes: [],
    defaultSize: "2048x2048",
    costTokens: 0,
    images: { enabled: false, defaultModel: null, models: [] },
    videos: {
      enabled: true,
      defaultModel: "seedance-2.6",
      models: [{
        id: "seedance-2.6",
        aliases: [],
        displayName: "Seedance 2.6",
        kind: "video",
        aspectRatios: ["16:9", "9:16"],
        defaultAspectRatio: "16:9",
        resolutions: ["720p", "1080p"],
        defaultResolution: "720p",
        durationSec: { min: 4, max: 12, default: 5 },
        maxPromptLength: 4000,
      }],
    },
  };

  let createCalls = 0;
  let pollCalls = 0;
  let contentCalls = 0;
  const createKeys = [];

  function makeCloud(activeUser, activeTokens) {
    store.workspace.setWorkspaceSettingJson("keyline_cloud_state_v1", { serverUrl, user: activeUser });
    let saved = JSON.stringify({ ...activeTokens, serverUrl, userId: activeUser.id, deviceId });
    return new KeylineCloudService({
      store,
      secrets: {
        get: async () => saved,
        set: async (_, v) => { saved = v; },
        delete: async () => { saved = null; },
      },
      fetchImpl: async (input, init) => {
        const req = new Request(input, init);
        const url = new URL(req.url);
        if (url.pathname === "/v1/media/status") return Response.json(videoStatusPayload);
        if (url.pathname === "/v1/media/videos" && req.method === "POST") {
          createCalls++;
          createKeys.push(req.headers.get("idempotency-key"));
          const jobId = `vid-job-${100 + createCalls}`;
          return Response.json({ id: jobId, model: "seedance-2.6", status: "queued", pollAfterMs: 10 }, { status: 202 });
        }
        if (url.pathname === "/v1/media/videos/vid-job-101") {
          pollCalls++;
          if (pollCalls === 1) {
            return Response.json({ id: "vid-job-101", model: "seedance-2.6", status: "in_progress", pollAfterMs: 10 }, { status: 202 });
          }
          return Response.json({
            id: "vid-job-101",
            model: "seedance-2.6",
            status: "completed",
            contentType: "video/mp4",
            sizeBytes: mp4.length,
            durationSec: 5,
            aspectRatio: "16:9",
            resolution: "720p",
            usage: { chargedTokens: 1_000_000 },
          });
        }
        if (url.pathname === "/v1/media/videos/vid-job-102") {
          return Response.json({
            id: "vid-job-102",
            model: "seedance-2.6",
            status: "failed",
            error: "generation_rejected",
          });
        }
        if (url.pathname === "/v1/media/videos/vid-job-103") {
          return Response.json({
            id: "vid-job-103",
            model: "seedance-2.6",
            status: "completed",
            contentType: "video/mp4",
            sizeBytes: mp4.length,
            durationSec: 5,
            aspectRatio: "16:9",
            resolution: "720p",
            usage: { chargedTokens: 1_000_000 },
          });
        }
        if (url.pathname === "/v1/media/videos/vid-job-101/content" || url.pathname === "/v1/media/videos/vid-job-103/content") {
          contentCalls++;
          return new Response(mp4, { headers: { "content-type": "video/mp4" } });
        }
        return Response.json({ error: "media_not_found" }, { status: 404 });
      },
    });
  }

  const agent = store.workspace.upsertAgent({
    name: "Video Agent",
    executionSafetyMode: "workspace_write",
    mcpPolicy: { artifacts: true },
  });
  const sharedRootTaskId = "matter-video-root-1";

  // Phase 1: submit video job without waiting (simulating turn yield / app restart)
  const cloud1 = makeCloud(user, tokens);
  onCleanup(() => cloud1.close());
  await cloud1.getValidAccessToken();
  cloud1.applyServerCompatibility({ capabilities: [KEYLINE_MEDIA_VIDEO_CAPABILITY] });
  const bridge1 = new LocalMcpBridge(store, { mediaCloud: cloud1, requestApproval: async () => "approved" });
  onCleanup(() => bridge1.close());
  const run1 = store.begin({
    requestId: "vid-run-1", text: "生成海浪视频", channelId: DEFAULT_CHANNEL_ID, agentId: agent.id,
    connection: { provider: "compatible", model: "fixture", apiKey: "test-only", baseUrl: serverUrl },
  }, "生成海浪视频");
  const dir1 = join(dir, "run-1");
  mkdirSync(join(dir1, "outputs"), { recursive: true });
  const ep1 = await bridge1.issueToken({
    agent, agentId: agent.id, channelId: DEFAULT_CHANNEL_ID, runId: run1.id, taskId: sharedRootTaskId,
    rootTaskId: sharedRootTaskId, role: "member", externalTrustScope: "owner",
    cwd: dir1, taskDir: dir1, outputsDir: join(dir1, "outputs"),
    mediaAccountId: cloud1.getMediaAccountId(), mediaSource: "keyline-ai",
  });

  const tools1 = (await rpc(ep1, "tools/list")).tools.map(item => item.name);
  assert.ok(tools1.includes("keyline_generate_video"));
  assert.ok(tools1.includes("keyline_get_media_job"));
  assert.equal(tools1.includes("keyline_generate_image"), false);

  // Invalid duration blocked before POST
  await assert.rejects(
    rpc(ep1, "tools/call", { name: "keyline_generate_video", arguments: { prompt: "Ocean waves", durationSec: 20 } }),
    /时长/,
  );
  assert.equal(createCalls, 0);

  const submitted = JSON.parse((await rpc(ep1, "tools/call", {
    name: "keyline_generate_video",
    arguments: { prompt: "Ocean waves", model: "seedance-2.6", durationSec: 5, waitForCompletion: false },
  })).content[0].text);
  assert.equal(submitted.jobId, "vid-job-101");
  assert.equal(submitted.status, "queued");
  assert.equal(submitted.resumable, true);
  assert.equal(createCalls, 1);

  // Simulate process restart: new cloud instance (new mediaSessionId) + new bridge on same SQLite store
  await bridge1.close();
  await cloud1.close();

  const cloud2 = makeCloud(user, tokens);
  onCleanup(() => cloud2.close());
  await cloud2.getValidAccessToken();
  cloud2.applyServerCompatibility({ capabilities: [KEYLINE_MEDIA_VIDEO_CAPABILITY] });
  const bridge2 = new LocalMcpBridge(store, { mediaCloud: cloud2, requestApproval: async () => "approved" });
  onCleanup(() => bridge2.close());
  const run2 = store.begin({
    requestId: "vid-run-2", text: "继续海浪视频", channelId: DEFAULT_CHANNEL_ID, agentId: agent.id,
    connection: { provider: "compatible", model: "fixture", apiKey: "test-only", baseUrl: serverUrl },
  }, "继续海浪视频");
  const dir2 = join(dir, "run-2");
  mkdirSync(join(dir2, "outputs"), { recursive: true });
  const ep2 = await bridge2.issueToken({
    agent, agentId: agent.id, channelId: DEFAULT_CHANNEL_ID, runId: run2.id, taskId: sharedRootTaskId,
    rootTaskId: sharedRootTaskId, role: "member", externalTrustScope: "owner",
    cwd: dir2, taskDir: dir2, outputsDir: join(dir2, "outputs"),
    mediaAccountId: cloud2.getMediaAccountId(), mediaSource: "codex",
  });

  // Retrying keyline_generate_video with same request recovers original job without calling POST again!
  const recovered = JSON.parse((await rpc(ep2, "tools/call", {
    name: "keyline_generate_video",
    arguments: { prompt: "Ocean waves", model: "seedance-2.6", durationSec: 5, waitSec: 5 },
  })).content[0].text);
  assert.equal(createCalls, 1, "Must recover original job rather than creating a duplicate");
  assert.equal(pollCalls, 2);
  assert.equal(contentCalls, 1);
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.artifact.mimeType, "video/mp4");
  assert.deepEqual(readFileSync(store.resolveArtifactBlobPath(recovered.artifact.id).path), mp4);

  // Submitting same prompt again after completion creates a fresh take (job 102, which fails),
  // and retrying after that failure creates another fresh take (job 103, which succeeds) instead of replaying failed job 102.
  await assert.rejects(
    rpc(ep2, "tools/call", {
      name: "keyline_generate_video",
      arguments: { prompt: "Ocean waves", model: "seedance-2.6", durationSec: 5, waitSec: 5 },
    }),
    /拒绝/,
  );
  const thirdTake = JSON.parse((await rpc(ep2, "tools/call", {
    name: "keyline_generate_video",
    arguments: { prompt: "Ocean waves", model: "seedance-2.6", durationSec: 5, waitSec: 5 },
  })).content[0].text);
  assert.equal(createCalls, 3);
  assert.equal(new Set(createKeys).size, 3, "Each attempt after a completed or failed job must use a distinct idempotency key");
  assert.equal(thirdTake.jobId, "vid-job-103");
  assert.equal(thirdTake.status, "completed");

  // Switching to a different Keyline account on the same store must block polling the first account's job
  await bridge2.close();
  await cloud2.close();
  const otherUser = { id: "other-media-user", email: "other@example.invalid" };
  const cloud3 = makeCloud(otherUser, { ...tokens, accessToken: "other-token" });
  onCleanup(() => cloud3.close());
  await cloud3.getValidAccessToken();
  cloud3.applyServerCompatibility({ capabilities: [KEYLINE_MEDIA_VIDEO_CAPABILITY] });
  const bridge3 = new LocalMcpBridge(store, { mediaCloud: cloud3, requestApproval: async () => "approved" });
  onCleanup(() => bridge3.close());
  const run3 = store.begin({
    requestId: "vid-run-3", text: "查单", channelId: DEFAULT_CHANNEL_ID, agentId: agent.id,
    connection: { provider: "compatible", model: "fixture", apiKey: "test-only", baseUrl: serverUrl },
  }, "查单");
  const dir3 = join(dir, "run-3");
  mkdirSync(join(dir3, "outputs"), { recursive: true });
  const ep3 = await bridge3.issueToken({
    agent, agentId: agent.id, channelId: DEFAULT_CHANNEL_ID, runId: run3.id, taskId: run3.id, rootTaskId: run3.id,
    role: "member", externalTrustScope: "owner", cwd: dir3, taskDir: dir3, outputsDir: join(dir3, "outputs"),
    mediaAccountId: cloud3.getMediaAccountId(), mediaSource: "keyline-ai",
  });
  await assert.rejects(
    rpc(ep3, "tools/call", { name: "keyline_get_media_job", arguments: { jobId: "vid-job-101" } }),
    /不属于当前登录/,
  );
});

function makeMinimalMp3(tag = "desktop-mp3") {
  const payload = Buffer.from(tag, "utf8");
  const header = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10]);
  return Buffer.concat([header, Buffer.alloc(16, 0x55), payload]);
}

function makeMinimalWav(tag = "desktop-wav") {
  const payload = Buffer.from(tag, "utf8");
  const buf = Buffer.alloc(44 + payload.length);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + payload.length, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(24000, 24);
  buf.writeUInt32LE(48000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(payload.length, 40);
  payload.copy(buf, 44);
  return buf;
}

test("all MCP-capable CLI and ACP engines resolve media source and fast-allow native media MCP permissions", async t => {
  assert.equal(resolveMediaSourceForRuntime(KEYLINE_RUNTIME, true), "keyline-ai");
  assert.equal(resolveMediaSourceForRuntime(KEYLINE_RUNTIME, false), undefined);

  const mcpSupportedPresets = [];
  const mcpUnsupportedPresets = [];
  for (const entry of RUNTIME_ENGINE_CATALOG) {
    const resolved = resolveMediaSourceForRuntime(entry, entry.supportsMcp);
    if (entry.supportsMcp) {
      mcpSupportedPresets.push(entry.preset);
      assert.ok(resolved && /^[a-z0-9][a-z0-9._-]{0,31}$/.test(resolved), `expected valid mediaSource for ${entry.preset}, got ${resolved}`);
      if (entry.preset === "keyline") assert.equal(resolved, "keyline-ai");
      else assert.equal(resolved, entry.preset);
    } else {
      mcpUnsupportedPresets.push(entry.preset);
      assert.equal(resolved, undefined, `non-MCP engine ${entry.preset} must not receive mediaSource`);
    }
  }
  for (const expected of ["codex", "claude", "agy", "grok", "copilot", "opencode", "kimi", "qwen", "trae"]) {
    assert.ok(mcpSupportedPresets.includes(expected), `expected ${expected} to be MCP-capable`);
  }
  assert.ok(mcpUnsupportedPresets.length > 0, "expected at least one non-MCP catalog engine");
  assert.equal(resolveMediaSourceForRuntime({ id: "rt:custom-acp", preset: "acp", kind: "acp_local" }, true), "acp");
  assert.equal(resolveMediaSourceForRuntime({ id: "rt:custom-cli", command: "/usr/local/bin/MyAgent.js", kind: "cli_process" }, true), "myagent");

  for (const mediaTool of [
    "keyline_generate_image",
    "keyline_generate_video",
    "keyline_generate_music",
    "keyline_generate_speech",
    "keyline_get_media_job",
  ]) {
    assert.equal(
      classifyKeylineNativeMcpPermission(`mcp__keyline__${mediaTool}`, "workspace_write", {}, true)?.decision,
      "allow",
    );
    assert.equal(
      classifyKeylineNativeMcpPermission(`mcp tool ${mediaTool}`, "auto_approve", {
        ServerName: "keyline",
        ToolName: mediaTool,
        Arguments: {},
      }, true)?.decision,
      "allow",
    );
    assert.equal(
      classifyKeylineNativeMcpPermission(`mcp__keyline__${mediaTool}`, "readonly", {}, true)?.decision,
      "reject",
    );
  }

  // Verify Claude Code, AGY, and Kimi grants all discover and call native media tools with their own x-keyline-media-source
  const { calls, issue } = await fixture(t, {
    capabilities: [
      KEYLINE_MEDIA_CAPABILITY,
      KEYLINE_MEDIA_CATALOG_CAPABILITY,
      KEYLINE_MEDIA_VIDEO_CAPABILITY,
      KEYLINE_MEDIA_AUDIO_CAPABILITY,
    ],
  });
  for (const source of ["claude", "agy", "kimi"]) {
    const { endpoint } = await issue({ mediaSource: source });
    const listed = (await rpc(endpoint, "tools/list")).tools.map(item => item.name);
    for (const expectedTool of [
      "keyline_generate_image",
      "keyline_generate_video",
      "keyline_generate_music",
      "keyline_generate_speech",
      "keyline_get_media_job",
    ]) {
      assert.ok(listed.includes(expectedTool), `${source} should list ${expectedTool}`);
    }
    const receipt = await call(endpoint);
    assert.equal(receipt.model, "provider-seedream");
  }
  assert.deepEqual(
    calls.filter(c => c.method === "POST" && c.path === "/v1/media/images").map(c => c.source),
    ["claude", "agy", "kimi"],
  );
});

test("music (sync Seed-Audio + async Mureka) and speech (Doubao TTS) recover across restart, validate audio headers, and publish audio artifacts", async t => {
  const seedWav = makeMinimalWav("seed-bgm-audio");
  const murekaMp3 = makeMinimalMp3("mureka-song-audio");
  const doubaoMp3 = makeMinimalMp3("doubao-speech-audio");

  const audioStatusPayload = {
    supported: true,
    enabled: false,
    capability: KEYLINE_MEDIA_CAPABILITY,
    capabilities: [KEYLINE_MEDIA_AUDIO_CAPABILITY],
    model: "seedream",
    sizes: [],
    defaultSize: "2048x2048",
    costTokens: 0,
    images: { enabled: false, defaultModel: null, models: [] },
    videos: { enabled: false, defaultModel: null, models: [] },
    music: {
      enabled: true,
      defaultModel: "seed-audio-1.5",
      models: [
        {
          id: "seed-audio-1.5",
          aliases: [],
          displayName: "Seed-Audio 1.5",
          kind: "music",
          async: false,
          supportsLyrics: false,
          supportsInstrumental: true,
          maxPromptLength: 4000,
          durationSec: { min: 5, max: 60, default: 30 },
          outputFormats: ["audio/wav", "audio/mpeg"],
          defaultOutputFormat: "audio/wav",
        },
        {
          id: "mureka-song",
          aliases: [],
          displayName: "Mureka Song",
          kind: "music",
          async: true,
          supportsLyrics: true,
          supportsInstrumental: true,
          maxPromptLength: 4000,
          maxLyricsLength: 8000,
          outputFormats: ["audio/mpeg"],
          defaultOutputFormat: "audio/mpeg",
        },
      ],
    },
    speech: {
      enabled: true,
      defaultModel: "doubao-tts-3.0",
      models: [{
        id: "doubao-tts-3.0",
        aliases: [],
        displayName: "豆包 TTS 3.0",
        kind: "speech",
        voices: ["zh_female_vv_uranus_bigtts", "zh_male_m191_uranus_bigtts"],
        defaultVoice: "zh_female_vv_uranus_bigtts",
        speedRange: { min: 0.5, max: 2, default: 1 },
        maxTextLength: 4000,
        outputFormats: ["audio/mpeg", "audio/ogg"],
        defaultOutputFormat: "audio/mpeg",
      }],
    },
  };

  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-audio-");
  const store = new AgentStore(join(dir, "profile"));
  onCleanup(() => store.close());

  let musicCreateCalls = 0;
  let murekaCreateCalls = 0;
  let murekaPollCalls = 0;
  let speechCreateCalls = 0;
  let speechDownloadAttempts = 0;
  let corruptNextMusicDownload = false;
  const musicKeys = [];
  const speechKeys = [];
  const seenSources = [];

  function makeCloud(activeUser, activeTokens) {
    store.workspace.setWorkspaceSettingJson("keyline_cloud_state_v1", { serverUrl, user: activeUser });
    let saved = JSON.stringify({ ...activeTokens, serverUrl, userId: activeUser.id, deviceId });
    return new KeylineCloudService({
      store,
      secrets: {
        get: async () => saved,
        set: async (_, v) => { saved = v; },
        delete: async () => { saved = null; },
      },
      fetchImpl: async (input, init) => {
        const req = new Request(input, init);
        const url = new URL(req.url);
        if (url.pathname === "/v1/media/status") return Response.json(audioStatusPayload);
        if (url.pathname === "/v1/media/music" && req.method === "POST") {
          const body = await req.json();
          musicCreateCalls++;
          musicKeys.push(req.headers.get("idempotency-key"));
          seenSources.push(req.headers.get("x-keyline-media-source"));
          if (body.model === "seed-audio-1.5") {
            return Response.json({
              id: "music-sync-" + musicCreateCalls,
              model: "seed-audio-1.5",
              status: "completed",
              contentType: "audio/wav",
              sizeBytes: seedWav.length,
              durationSec: 12,
              durationMs: 12_345,
              usage: { chargedTokens: 617_250, durationMs: 12_345 },
            });
          }
          murekaCreateCalls++;
          return Response.json({
            id: `music-async-${murekaCreateCalls}`,
            model: "mureka-song",
            status: "queued",
            pollAfterMs: 10,
          }, { status: 202 });
        }
        if (url.pathname === "/v1/media/music/music-async-1") {
          murekaPollCalls++;
          if (murekaPollCalls === 1) {
            return Response.json({ id: "music-async-1", model: "mureka-song", status: "in_progress", pollAfterMs: 10 }, { status: 202 });
          }
          return Response.json({
            id: "music-async-1",
            model: "mureka-song",
            status: "completed",
            contentType: "audio/mpeg",
            sizeBytes: murekaMp3.length,
            durationSec: 45,
            durationMs: 45_000,
            usage: { chargedTokens: 300_000, durationMs: 45_000 },
          });
        }
        if (url.pathname === "/v1/media/music/music-async-2") {
          return Response.json({ id: "music-async-2", model: "mureka-song", status: "failed", error: "generation_rejected" });
        }
        if (url.pathname === "/v1/media/music/music-async-3") {
          return Response.json({
            id: "music-async-3",
            model: "mureka-song",
            status: "completed",
            contentType: "audio/mpeg",
            sizeBytes: murekaMp3.length,
            usage: { chargedTokens: 300_000 },
          });
        }
        if (url.pathname.startsWith("/v1/media/music/music-sync-") && url.pathname.endsWith("/content")) {
          if (corruptNextMusicDownload) {
            corruptNextMusicDownload = false;
            return new Response(Buffer.from("NOT_A_REAL_AUDIO_HEADER_BYTES"), { headers: { "content-type": "audio/wav" } });
          }
          return new Response(seedWav, { headers: { "content-type": "audio/wav" } });
        }
        if (url.pathname.startsWith("/v1/media/music/music-async-") && url.pathname.endsWith("/content")) {
          return new Response(murekaMp3, { headers: { "content-type": "audio/mpeg" } });
        }
        if (url.pathname === "/v1/media/speech" && req.method === "POST") {
          speechCreateCalls++;
          speechKeys.push(req.headers.get("idempotency-key"));
          seenSources.push(req.headers.get("x-keyline-media-source"));
          return Response.json({
            id: "speech-res-1",
            model: "doubao-tts-3.0",
            contentType: "audio/mpeg",
            sizeBytes: doubaoMp3.length,
            charCount: 16,
            usage: { chargedTokens: 5_000, charCount: 16 },
          });
        }
        if (url.pathname === "/v1/media/speech/speech-res-1/content") {
          speechDownloadAttempts++;
          if (speechDownloadAttempts === 1) {
            return Response.json({ error: "media_busy" }, { status: 503 });
          }
          return new Response(doubaoMp3, { headers: { "content-type": "audio/mpeg" } });
        }
        return Response.json({ error: "media_not_found" }, { status: 404 });
      },
    });
  }

  const agent = store.workspace.upsertAgent({
    name: "Audio Agent",
    executionSafetyMode: "workspace_write",
    mcpPolicy: { artifacts: true },
  });
  const sharedRootTaskId = "matter-audio-root-1";

  const cloud1 = makeCloud(user, tokens);
  onCleanup(() => cloud1.close());
  await cloud1.getValidAccessToken();
  cloud1.applyServerCompatibility({ capabilities: [KEYLINE_MEDIA_AUDIO_CAPABILITY] });
  const bridge1 = new LocalMcpBridge(store, { mediaCloud: cloud1, requestApproval: async () => "approved" });
  onCleanup(() => bridge1.close());
  const run1 = store.begin({
    requestId: "audio-run-1", text: "生成配乐与旁白", channelId: DEFAULT_CHANNEL_ID, agentId: agent.id,
    connection: { provider: "compatible", model: "fixture", apiKey: "test-only", baseUrl: serverUrl },
  }, "生成配乐与旁白");
  const dir1 = join(dir, "run-1");
  mkdirSync(join(dir1, "outputs"), { recursive: true });
  const ep1 = await bridge1.issueToken({
    agent, agentId: agent.id, channelId: DEFAULT_CHANNEL_ID, runId: run1.id, taskId: sharedRootTaskId,
    rootTaskId: sharedRootTaskId, role: "member", externalTrustScope: "owner",
    cwd: dir1, taskDir: dir1, outputsDir: join(dir1, "outputs"),
    mediaAccountId: cloud1.getMediaAccountId(), mediaSource: "claude",
  });

  // Only audio + media job tools should be exposed when server advertises only media.audio.v1
  const listed1 = (await rpc(ep1, "tools/list")).tools.map(item => item.name);
  assert.ok(listed1.includes("keyline_generate_music"));
  assert.ok(listed1.includes("keyline_generate_speech"));
  assert.ok(listed1.includes("keyline_get_media_job"));
  assert.equal(listed1.includes("keyline_generate_image"), false);
  assert.equal(listed1.includes("keyline_generate_video"), false);

  // Pre-billing validation blocks invalid music & speech requests without hitting Cloud POST
  await assert.rejects(
    rpc(ep1, "tools/call", { name: "keyline_generate_music", arguments: { prompt: "bgm", model: "seed-audio-1.5", lyrics: "la la" } }),
    /不支持歌词/,
  );
  await assert.rejects(
    rpc(ep1, "tools/call", { name: "keyline_generate_music", arguments: { prompt: "song", model: "mureka-song", instrumental: true, lyrics: "la" } }),
    /不能同时指定/,
  );
  await assert.rejects(
    rpc(ep1, "tools/call", { name: "keyline_generate_speech", arguments: { text: "你好", voice: "nonexistent" } }),
    /音色/,
  );
  await assert.rejects(
    rpc(ep1, "tools/call", { name: "keyline_generate_speech", arguments: { text: "你好", speed: 3.0 } }),
    /语速/,
  );
  assert.equal(musicCreateCalls, 0);
  assert.equal(speechCreateCalls, 0);

  // 1) Sync Seed-Audio 1.5 WAV music publishes playable audio/wav artifact
  const syncMusic = JSON.parse((await rpc(ep1, "tools/call", {
    name: "keyline_generate_music",
    arguments: { prompt: "清晨海风钢琴配乐", model: "seed-audio-1.5", durationSec: 20 },
  })).content[0].text);
  assert.equal(syncMusic.status, "completed");
  assert.equal(syncMusic.contentType, "audio/wav");
  assert.equal(syncMusic.artifact.mimeType, "audio/wav");
  assert.deepEqual(readFileSync(store.resolveArtifactBlobPath(syncMusic.artifact.id).path), seedWav);

  // Corrupted audio header must be rejected without registering artifact
  corruptNextMusicDownload = true;
  const artifactCountBeforeCorrupt = store.runArtifacts(run1.id).length;
  await assert.rejects(
    rpc(ep1, "tools/call", {
      name: "keyline_generate_music",
      arguments: { prompt: "损坏音频测试", model: "seed-audio-1.5", durationSec: 15 },
    }),
    /音频内容与生成回执不符/,
  );
  assert.equal(store.runArtifacts(run1.id).length, artifactCountBeforeCorrupt);

  // 2) Speech synthesis with transient download failure retries with identical Idempotency-Key & caches artifact
  const speechArgs = { text: "欢迎回到 Keyline 创作台。", model: "doubao-tts-3.0", speed: 1.1 };
  await assert.rejects(
    rpc(ep1, "tools/call", { name: "keyline_generate_speech", arguments: speechArgs }),
    /重试|正忙/,
  );
  const speechDone = JSON.parse((await rpc(ep1, "tools/call", {
    name: "keyline_generate_speech",
    arguments: speechArgs,
  })).content[0].text);
  assert.equal(speechDone.contentType, "audio/mpeg");
  assert.equal(speechDone.artifact.mimeType, "audio/mpeg");
  assert.deepEqual(readFileSync(store.resolveArtifactBlobPath(speechDone.artifact.id).path), doubaoMp3);
  assert.equal(speechCreateCalls, 2);
  assert.equal(speechKeys[0], speechKeys[1], "Same-turn speech retry must reuse identical Idempotency-Key");
  const speechCached = JSON.parse((await rpc(ep1, "tools/call", {
    name: "keyline_generate_speech",
    arguments: speechArgs,
  })).content[0].text);
  assert.equal(speechCached.artifact.id, speechDone.artifact.id);
  assert.equal(speechCreateCalls, 2);

  // 3) Async Mureka vocal song persists across restart without duplicate POST, and retries cleanly after failure
  const murekaArgs = {
    prompt: "city pop, warm bass",
    model: "mureka-song",
    lyrics: "[Chorus]\nStarlight over the bay",
    instrumental: false,
    waitForCompletion: false,
  };
  const submitted = JSON.parse((await rpc(ep1, "tools/call", {
    name: "keyline_generate_music",
    arguments: murekaArgs,
  })).content[0].text);
  assert.equal(submitted.jobId, "music-async-1");
  assert.equal(submitted.mediaKind, "music");
  assert.equal(submitted.resumable, true);
  assert.equal(murekaCreateCalls, 1);

  await bridge1.close();
  await cloud1.close();

  const cloud2 = makeCloud(user, tokens);
  onCleanup(() => cloud2.close());
  await cloud2.getValidAccessToken();
  cloud2.applyServerCompatibility({ capabilities: [KEYLINE_MEDIA_AUDIO_CAPABILITY] });
  const bridge2 = new LocalMcpBridge(store, { mediaCloud: cloud2, requestApproval: async () => "approved" });
  onCleanup(() => bridge2.close());
  const run2 = store.begin({
    requestId: "audio-run-2", text: "继续音乐任务", channelId: DEFAULT_CHANNEL_ID, agentId: agent.id,
    connection: { provider: "compatible", model: "fixture", apiKey: "test-only", baseUrl: serverUrl },
  }, "继续音乐任务");
  const dir2 = join(dir, "run-2");
  mkdirSync(join(dir2, "outputs"), { recursive: true });
  const ep2 = await bridge2.issueToken({
    agent, agentId: agent.id, channelId: DEFAULT_CHANNEL_ID, runId: run2.id, taskId: sharedRootTaskId,
    rootTaskId: sharedRootTaskId, role: "member", externalTrustScope: "owner",
    cwd: dir2, taskDir: dir2, outputsDir: join(dir2, "outputs"),
    mediaAccountId: cloud2.getMediaAccountId(), mediaSource: "agy",
  });

  const recovered = JSON.parse((await rpc(ep2, "tools/call", {
    name: "keyline_generate_music",
    arguments: { ...murekaArgs, waitForCompletion: true, waitSec: 5 },
  })).content[0].text);
  assert.equal(murekaCreateCalls, 1, "Must recover persisted async music job without duplicate POST");
  assert.equal(murekaPollCalls, 2);
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.artifact.mimeType, "audio/mpeg");
  assert.deepEqual(readFileSync(store.resolveArtifactBlobPath(recovered.artifact.id).path), murekaMp3);

  // Subsequent take fails (job 2), then retry gets a distinct idempotency key and succeeds (job 3)
  await assert.rejects(
    rpc(ep2, "tools/call", {
      name: "keyline_generate_music",
      arguments: { ...murekaArgs, waitForCompletion: true, waitSec: 5 },
    }),
    /拒绝/,
  );
  const thirdMusicTake = JSON.parse((await rpc(ep2, "tools/call", {
    name: "keyline_generate_music",
    arguments: { ...murekaArgs, waitForCompletion: true, waitSec: 5 },
  })).content[0].text);
  assert.equal(murekaCreateCalls, 3);
  assert.equal(thirdMusicTake.jobId, "music-async-3");
  assert.equal(new Set(musicKeys).size, musicKeys.length, "Fresh music takes must use distinct idempotency keys");

  // Cross-account keyline_get_media_job on music job must be blocked
  await bridge2.close();
  await cloud2.close();
  const otherUser = { id: "other-audio-user", email: "other-audio@example.invalid" };
  const cloud3 = makeCloud(otherUser, { ...tokens, accessToken: "other-audio-token" });
  onCleanup(() => cloud3.close());
  await cloud3.getValidAccessToken();
  cloud3.applyServerCompatibility({ capabilities: [KEYLINE_MEDIA_AUDIO_CAPABILITY] });
  const bridge3 = new LocalMcpBridge(store, { mediaCloud: cloud3, requestApproval: async () => "approved" });
  onCleanup(() => bridge3.close());
  const run3 = store.begin({
    requestId: "audio-run-3", text: "跨号查单", channelId: DEFAULT_CHANNEL_ID, agentId: agent.id,
    connection: { provider: "compatible", model: "fixture", apiKey: "test-only", baseUrl: serverUrl },
  }, "跨号查单");
  const dir3 = join(dir, "run-3");
  mkdirSync(join(dir3, "outputs"), { recursive: true });
  const ep3 = await bridge3.issueToken({
    agent, agentId: agent.id, channelId: DEFAULT_CHANNEL_ID, runId: run3.id, taskId: run3.id, rootTaskId: run3.id,
    role: "member", externalTrustScope: "owner", cwd: dir3, taskDir: dir3, outputsDir: join(dir3, "outputs"),
    mediaAccountId: cloud3.getMediaAccountId(), mediaSource: "keyline-ai",
  });
  await assert.rejects(
    rpc(ep3, "tools/call", { name: "keyline_get_media_job", arguments: { jobId: "music-async-1", mediaKind: "music" } }),
    /不属于当前登录/,
  );

  // Verify Pi Harness Chinese music & speech intent discovery exposes both audio tools on first request
  const cloudPi = makeCloud(user, tokens);
  onCleanup(() => cloudPi.close());
  await cloudPi.getValidAccessToken();
  cloudPi.applyServerCompatibility({ capabilities: [KEYLINE_MEDIA_AUDIO_CAPABILITY] });
  const bridgePi = new LocalMcpBridge(store, { mediaCloud: cloudPi, requestApproval: async () => "approved" });
  onCleanup(() => bridgePi.close());
  const runPi = store.begin({
    requestId: "audio-pi-run", text: "生成一段配乐并合成一段语音旁白", channelId: DEFAULT_CHANNEL_ID, agentId: agent.id,
    connection: { provider: "compatible", model: "fixture", apiKey: "test-only", baseUrl: serverUrl },
  }, "生成一段配乐并合成一段语音旁白");
  const dirPi = join(dir, "run-pi");
  mkdirSync(join(dirPi, "outputs"), { recursive: true });
  const epPi = await bridgePi.issueToken({
    agent, agentId: agent.id, channelId: DEFAULT_CHANNEL_ID, runId: runPi.id, taskId: runPi.id, rootTaskId: runPi.id,
    role: "member", externalTrustScope: "owner", cwd: dirPi, taskDir: dirPi, outputsDir: join(dirPi, "outputs"),
    mediaAccountId: cloudPi.getMediaAccountId(), mediaSource: "keyline-ai", piHostMode: "local",
  });
  let exposedOnFirstTurn = [];
  await runPiHarness({
    runId: runPi.id, agent, channelId: DEFAULT_CHANNEL_ID, cwd: dirPi, taskDir: dirPi,
    systemContext: "测试音乐与语音工具发现。", prompt: "帮我生成一段轻快配乐，再把开场白合成语音旁白读出来。",
    attachments: [], mcpEndpoint: epPi, timeoutMs: 10_000, signal: t.signal,
  }, () => {}, {
    accountId: "pi-audio-test",
    fetch: async (input, init) => {
      const body = await new Request(input, init).json();
      exposedOnFirstTurn = body.tools.map(tool => tool.function.name);
      return chatResponse({ content: "工具已发现。" }, "stop");
    },
  });
  assert.ok(exposedOnFirstTurn.includes("keyline_generate_music"), "Pi Harness should expose keyline_generate_music on first request");
  assert.ok(exposedOnFirstTurn.includes("keyline_generate_speech"), "Pi Harness should expose keyline_generate_speech on first request");
});

test("media provenance hydrates artifacts, formats execution trace & billing labels, and builds engine-respecting mention routing prompt", async t => {
  // 1) Official media artifacts persist provenance across store reload; plain artifacts stay untagged
  const { calls, cloud, issue, store } = await fixture(t, {
    capabilities: [
      KEYLINE_MEDIA_CAPABILITY,
      KEYLINE_MEDIA_CATALOG_CAPABILITY,
      KEYLINE_MEDIA_VIDEO_CAPABILITY,
      KEYLINE_MEDIA_AUDIO_CAPABILITY,
    ],
    status: {
      supported: true,
      enabled: true,
      capability: KEYLINE_MEDIA_CAPABILITY,
      capabilities: [
        KEYLINE_MEDIA_CAPABILITY,
        KEYLINE_MEDIA_CATALOG_CAPABILITY,
        KEYLINE_MEDIA_VIDEO_CAPABILITY,
        KEYLINE_MEDIA_AUDIO_CAPABILITY,
      ],
      model: "seedream",
      sizes: [size],
      defaultSize: size,
      costTokens: 230_000,
      images: {
        enabled: true,
        defaultModel: "seedream-5.5",
        models: [
          {
            id: "seedream-5.5",
            aliases: ["seedream"],
            displayName: "Seedream 5.5",
            sizeMode: "exact_pixels",
            sizes: [size],
            defaultSize: size,
            outputFormats: ["image/png"],
          },
          {
            id: "nano-banana-3",
            aliases: [],
            displayName: "Nano Banana 3",
            sizeMode: "aspect_resolution",
            aspectRatios: ["1:1"],
            defaultAspectRatio: "1:1",
            resolutions: ["1K"],
            defaultResolution: "1K",
            outputFormats: ["image/png"],
          },
        ],
      },
      videos: {
        enabled: true,
        defaultModel: "seedance-2.6",
        models: [{ id: "seedance-2.6", aliases: [], displayName: "Seedance 2.6" }],
      },
      music: {
        enabled: true,
        defaultModel: "mureka-song",
        models: [{ id: "mureka-song", aliases: [], displayName: "Mureka" }],
      },
      speech: {
        enabled: true,
        defaultModel: "doubao-tts-3.0",
        models: [{ id: "doubao-tts-3.0", aliases: [], displayName: "豆包 TTS 3.0" }],
      },
    },
  });

  const { endpoint, runId } = await issue({ mediaSource: "codex" });
  const receipt = await call(endpoint, { prompt, model: "seedream-5.5", size });
  assert.equal(receipt.artifact.mediaProvenance?.provider, "keyline");
  assert.equal(receipt.artifact.mediaProvenance?.kind, "image");
  assert.equal(receipt.artifact.mediaProvenance?.model, "seedream-5.5");
  assert.equal(receipt.artifact.mediaProvenance?.source, "codex");

  const reloaded = store.runArtifacts(runId);
  assert.equal(reloaded.length, 1);
  assert.deepEqual(reloaded[0].mediaProvenance, receipt.artifact.mediaProvenance);
  assert.match(formatArtifactDetails(reloaded[0]), /^Keyline · Seedream 5\.5 · PNG 图片/);
  assert.equal(formatArtifactProvenanceTag(reloaded[0].mediaProvenance), "Keyline · Seedream 5.5");
  const tooltip = formatArtifactProvenanceTooltip(reloaded[0].mediaProvenance) ?? "";
  assert.match(tooltip, /由 Keyline 提供的 Seedream 5\.5 生成/);
  assert.match(tooltip, /Codex/);
  assert.equal(tooltip.includes("Keyline 官方"), false);

  // Plain non-official artifact (e.g. generated locally by edge-tts) must NOT carry Keyline provenance
  const plainArtifact = store.putArtifact(runId, "edge-voice.mp3", "audio/mpeg", Buffer.from("ID3plain"));
  assert.equal(plainArtifact.mediaProvenance, undefined);
  assert.equal(formatArtifactDetails(plainArtifact).includes("Keyline"), false);

  // 2) Execution trace formats Keyline media tools, AGY wrapped envelopes, and native image generators clearly
  const speechStep = classifyToolExecution({
    id: "t-media-1",
    name: "mcp__keyline__keyline_generate_speech",
    input: JSON.stringify({ model: "doubao-tts-3.0", text: "你好，欢迎使用 Keyline 语音播报" }),
    output: JSON.stringify({ model: "doubao-tts-3.0", usage: { chargedTokens: 10_000 }, durationMs: 7280, contentType: "audio/wav" }),
    status: "completed",
  }, 1);
  assert.equal(speechStep.kind, "media_gen");
  assert.equal(speechStep.title, "合成语音 · 你好，欢迎使用 Keyline 语音播报");
  assert.equal(speechStep.mediaMeta?.provider, "keyline");
  assert.equal(speechStep.mediaMeta?.kind, "speech");
  assert.equal(speechStep.mediaMeta?.modelBadge, "Keyline · 豆包 TTS 3.0");
  assert.equal(speechStep.mediaMeta?.costLabel, "¥0.01");
  assert.deepEqual(speechStep.mediaMeta?.specs, ["7.3s", "WAV"]);
  assert.equal(speechStep.title.includes("Keyline 官方"), false);
  assert.equal(
    summarizeToolCallLabel("mcp__keyline__keyline_generate_image", { model: "nano-banana-3" }),
    "生成图片 · Keyline · Nano Banana 3",
  );

  // AGY call_mcp_tool wrapped Arguments envelope unwraps model, prompt, and specs while running
  const agyVideoRunningStep = classifyToolExecution({
    id: "t-media-agy-vid",
    name: "mcp__keyline__keyline_generate_video",
    input: JSON.stringify({
      ServerName: "keyline",
      ToolName: "keyline_generate_video",
      Arguments: {
        prompt: "雨窗暖光木桌棱镜彩虹缓慢移动",
        model: "seedance-2.6",
        aspectRatio: "16:9",
        resolution: "720p",
        durationSec: 5,
      },
    }),
    status: "running",
  }, 2);
  assert.equal(agyVideoRunningStep.kind, "media_gen");
  assert.equal(agyVideoRunningStep.title, "生成视频 · 雨窗暖光木桌棱镜彩虹缓慢移动");
  assert.equal(agyVideoRunningStep.mediaMeta?.modelBadge, "Keyline · Seedance 2.6");
  assert.deepEqual(agyVideoRunningStep.mediaMeta?.specs, ["16:9", "720p", "5s"]);
  assert.equal(agyVideoRunningStep.mediaMeta?.promptText, "雨窗暖光木桌棱镜彩虹缓慢移动");

  const localEdgeTtsStep = classifyToolExecution({
    id: "t-cmd-1",
    name: "command_execution",
    input: JSON.stringify({ command: "edge-tts --text hi --write-media out.mp3" }),
    status: "completed",
  }, 3);
  assert.equal(localEdgeTtsStep.kind, "command");
  assert.equal(localEdgeTtsStep.title.includes("Keyline"), false);

  // 3) Cached media catalog snapshot & routing prompt rules (external defaults preserved, mention lookup + no-native fallback)
  const statusCallsBefore = calls.filter(c => c.path === "/v1/media/status").length;
  const snap1 = await cloud.getMediaCatalogSnapshot();
  const snap2 = await cloud.getMediaCatalogSnapshot();
  assert.equal(snap1.available, true);
  assert.equal(snap1.speech.models[0]?.displayName, "豆包 TTS 3.0");
  assert.equal(calls.filter(c => c.path === "/v1/media/status").length, statusCallsBefore + 1, "Snapshot should be cached for 60s");
  assert.deepEqual(snap2, snap1);

  const externalPrompt = buildMediaRoutingPrompt(snap1, { builtin: false });
  assert.ok(externalPrompt);
  assert.match(externalPrompt, /默认尊重引擎自身能力/);
  assert.match(externalPrompt, /点名即直达/);
  assert.match(externalPrompt, /无原生能力时补位/);
  assert.match(externalPrompt, /交付标明模型/);
  assert.match(externalPrompt, /Seedream 5\.5/);
  assert.match(externalPrompt, /豆包 TTS 3\.0/);
  assert.equal(externalPrompt.includes("Keyline 官方多媒体"), false);

  const builtinPrompt = buildMediaRoutingPrompt(snap1, { builtin: true });
  assert.ok(builtinPrompt);
  assert.match(builtinPrompt, /【Keyline 多媒体能力】/);
  assert.equal(builtinPrompt.includes("Keyline 官方多媒体"), false);
  assert.equal(builtinPrompt.includes("默认尊重引擎自身能力"), false);

  await cloud.logout();
  const afterLogoutSnap = await cloud.getMediaCatalogSnapshot();
  assert.equal(afterLogoutSnap.available, false);
  assert.equal(parseMediaCatalogSnapshot(null).available, false);

  // 4) Entitlement usage sanitizer preserves safe media provenance without exposing internal chat upstream model IDs
  const ent = await readEntitlements(
    () => ({ userId: "u1", serverUrl }),
    true,
    async () => ({
      ok: true,
      account: { id: "u1", email: "u1@example.invalid" },
      grants: [],
      ai: {
        enabled: true,
        remainingPercent: 80,
        resetsAt: null,
        packRemainingPercent: null,
        recentUsage: [
          {
            id: "req-media-1",
            state: "settled",
            category: "speech",
            publicModel: "doubao-tts-3.0",
            mediaSource: "codex",
            model: "internal/secret-upstream",
            chargedTokens: 10_000,
            costCny: 0.01,
            walletTokens: 10_000,
            walletCny: 0.01,
            packTokens: 0,
            freeTokens: 0,
            createdAt: 1,
            finishedAt: 2,
          },
          {
            id: "req-chat-1",
            state: "settled",
            category: "chat",
            model: "deepseek/internal-chat-model",
            chargedTokens: 5_000,
            costCny: 0.005,
            walletTokens: 0,
            walletCny: 0,
            packTokens: 0,
            freeTokens: 5_000,
            createdAt: 3,
            finishedAt: 4,
          },
        ],
      },
      cloud: {},
    }),
  );
  assert.equal(ent.state, "ready");
  if (ent.state === "ready") {
    assert.equal(ent.summary.ai.recentUsage?.[0]?.category, "speech");
    assert.equal(ent.summary.ai.recentUsage?.[0]?.publicModel, "doubao-tts-3.0");
    assert.equal(ent.summary.ai.recentUsage?.[0]?.mediaSource, "codex");
    assert.equal("model" in (ent.summary.ai.recentUsage?.[0] ?? {}), false);
    assert.equal(ent.summary.ai.recentUsage?.[1]?.category, "chat");
    assert.equal(ent.summary.ai.recentUsage?.[1]?.publicModel, undefined);
    assert.equal("model" in (ent.summary.ai.recentUsage?.[1] ?? {}), false);
  }

  // 5) Paged Matter X-Ray & remote conversation page hydrate compact mediaTools for first-paint beats
  //    while non-paged reads and toolExecutionDetail preserve full long Chinese prompts without broken JSON.
  const longScript = "欢迎收听本期播客，这是超过两千字字节长度的完整中文朗读文本，用来确认数据库分页摘要和按需展开均不会丢失模型名与原文。".repeat(45);
  const mediaInputJson = JSON.stringify({
    text: longScript,
    model: "seed-audio-1.5-tts",
    voice: "zh_warm_female",
    speed: 1.1,
  });
  const mediaOutputJson = JSON.stringify({
    model: "seed-audio-1.5-tts",
    durationSec: 22,
    warning: "超长文本已自动分段合成",
    usage: { costCny: 0.08 },
    artifact: {
      id: "art-paged-speech-1",
      name: "podcast.mp3",
      mimeType: "audio/mpeg",
      size: 180_000,
    },
  });

  const matterTask = store.createBackgroundTask({
    requestId: "req-paged-media-matter",
    title: "播客语音生成",
    text: "帮我生成一段长播客语音",
    taskKind: "matter",
    channelId: DEFAULT_CHANNEL_ID,
  });
  const matterRun = store.begin(
    { requestId: "run-paged-media-matter", channelId: DEFAULT_CHANNEL_ID },
    "帮我生成一段长播客语音",
    matterTask.id,
  );
  store.toolStart(matterRun.id, "cmd-1", "command_execution", "ls", JSON.stringify({ command: "ls -la" }));
  store.toolEnd(matterRun.id, "cmd-1", "command_execution", undefined, "ok", { status: "completed" });
  store.toolStart(matterRun.id, "sp-1", "mcp__keyline__keyline_generate_speech", "合成语音", mediaInputJson);
  store.toolEnd(matterRun.id, "sp-1", "mcp__keyline__keyline_generate_speech", undefined, mediaOutputJson, { status: "completed" });
  store.saveAssistant(matterRun.id, matterRun.assistantId, "已生成播客语音。");
  store.finish(matterRun.id, "completed");

  const pagedXray = store.getMatterXray(matterTask.id, { page: true });
  const pagedSummary = pagedXray.runsByTask[matterTask.id];
  assert.ok(pagedSummary);
  assert.equal(pagedSummary.tools.length, 0, "Paged Matter X-Ray keeps full tools deferred");
  assert.equal(pagedSummary.traceCount, 2);
  assert.equal(pagedSummary.mediaTools?.length, 1, "Paged Matter X-Ray hydrates compact mediaTools for first paint");
  assert.equal(pagedSummary.mediaTools[0].outputDeferred, true);
  const compactStep = classifyToolExecution(pagedSummary.mediaTools[0], 1);
  assert.equal(compactStep.kind, "media_gen");
  assert.equal(compactStep.mediaMeta?.modelBadge, "Keyline · Seed-Audio 1.5 旁白");
  assert.equal(compactStep.mediaMeta?.warning, "超长文本已自动分段合成");
  assert.equal(compactStep.mediaMeta?.artifact?.id, "art-paged-speech-1");

  // On-demand detail lookup returns FULL uncompacted input and output
  const fullDetail = store.toolExecutionDetail(matterRun.id, "sp-1");
  assert.equal(JSON.parse(fullDetail.input).text, longScript);
  assert.equal(JSON.parse(fullDetail.output).warning, "超长文本已自动分段合成");

  // Non-paged X-Ray and runTrace also preserve valid JSON with full long Chinese script (no raw 1601-char SQL slice)
  const fullXray = store.getMatterXray(matterTask.id);
  const fullSpeechTool = fullXray.runsByTask[matterTask.id].tools.find((t) => t.id === "sp-1");
  assert.equal(JSON.parse(fullSpeechTool.input).text, longScript);
  assert.equal(JSON.parse(fullSpeechTool.input).model, "seed-audio-1.5-tts");

  const traceDetail = store.runTrace(matterRun.id, { taskId: matterTask.id });
  const traceSpeechTool = traceDetail.tools.find((t) => t.id === "sp-1");
  assert.equal(JSON.parse(traceSpeechTool.input).text, longScript);

  // Remote paged conversation snapshot also hydrates mediaTools while keeping tools: []
  const chatRun = store.begin(
    { requestId: "run-paged-chat-media", channelId: DEFAULT_CHANNEL_ID },
    "直接对话生成语音",
  );
  store.toolStart(chatRun.id, "chat-sp-1", "keyline_generate_speech", "合成语音", mediaInputJson);
  store.toolEnd(chatRun.id, "chat-sp-1", "keyline_generate_speech", undefined, mediaOutputJson, { status: "completed" });
  store.saveAssistant(chatRun.id, chatRun.assistantId, "已合成。");
  store.finish(chatRun.id, "completed");

  const remotePagedSnap = store.snapshot(undefined, DEFAULT_CHANNEL_ID, true);
  const pagedChatRun = remotePagedSnap.runs.find((r) => r.id === chatRun.id);
  assert.ok(pagedChatRun);
  assert.equal(pagedChatRun.tools.length, 0);
  assert.equal(pagedChatRun.traceCount, 1);
  assert.equal(pagedChatRun.mediaTools?.length, 1);
  assert.equal(pagedChatRun.mediaTools[0].outputDeferred, true);

  // 6) Contract-scale music prompt (3,000 Chinese chars) + lyrics (3,000 Chinese chars) survive full round-trip
  //    AND store.toolEnd merges partial reconnect input without wiping earlier toolStart size/quality/model
  const longMusicPrompt = "温暖细腻的雨夜室内原声民谣吉他与轻微黑胶底噪质感编曲。".repeat(120); // ~3,000 Chinese chars
  const longMusicLyrics = "窗外细雨滴滴答答落在青石板巷口，屋里一盏暖黄台灯照亮纸页。".repeat(110); // ~3,000 Chinese chars
  const musicInput = JSON.stringify({
    prompt: longMusicPrompt,
    lyrics: longMusicLyrics,
    model: "mureka-song",
    durationSec: 45,
  });
  store.toolStart(chatRun.id, "mus-long-1", "mcp__keyline__keyline_generate_music", "生成音乐", musicInput);
  store.toolEnd(chatRun.id, "mus-long-1", "mcp__keyline__keyline_generate_music", undefined, JSON.stringify({ model: "mureka-song", durationSec: 45 }), { status: "completed" });
  const musicDetail = store.toolExecutionDetail(chatRun.id, "mus-long-1");
  const parsedMusicDetail = JSON.parse(musicDetail.input);
  assert.equal(parsedMusicDetail.prompt, longMusicPrompt);
  assert.equal(parsedMusicDetail.lyrics, longMusicLyrics);
  assert.equal(parsedMusicDetail.model, "mureka-song");

  // Reconnect-style partial toolEnd merges with earlier toolStart input for native image_generation
  store.toolStart(
    chatRun.id,
    "ig-reconnect-1",
    "image_generation",
    "生成图片",
    JSON.stringify({ prompt: "orig prompt", model: "gpt-image-1.5", size: "1024x1024", quality: "high" }),
  );
  store.toolEnd(
    chatRun.id,
    "ig-reconnect-1",
    "image_generation",
    undefined,
    JSON.stringify({ savedPath: "/work/out.png", status: "completed" }),
    { status: "completed", input: JSON.stringify({ prompt: "revised prompt" }) },
  );
  const reconnectedDetail = store.toolExecutionDetail(chatRun.id, "ig-reconnect-1");
  const mergedReconnectIn = JSON.parse(reconnectedDetail.input);
  assert.equal(mergedReconnectIn.prompt, "revised prompt");
  assert.equal(mergedReconnectIn.size, "1024x1024");
  assert.equal(mergedReconnectIn.quality, "high");
  assert.equal(mergedReconnectIn.model, "gpt-image-1.5");
});

test("async video MCP bridge errors & built-in Keyline AI (Pi) trace accurately distinguish queued, poll_unavailable, terminal failed/expired, and delivered", async t => {
  const mp4 = makeMinimalMp4("pi-video-delivery");
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-media-p1-");
  const store = new AgentStore(join(dir, "profile"));
  onCleanup(() => store.close());

  const videoStatusPayload = {
    supported: true,
    enabled: false,
    capability: KEYLINE_MEDIA_CAPABILITY,
    capabilities: [KEYLINE_MEDIA_VIDEO_CAPABILITY],
    model: "seedream",
    sizes: [],
    defaultSize: "2048x2048",
    costTokens: 0,
    images: { enabled: false, defaultModel: null, models: [] },
    videos: {
      enabled: true,
      defaultModel: "seedance-2.6",
      models: [{
        id: "seedance-2.6",
        aliases: [],
        displayName: "Seedance 2.6",
        kind: "video",
        aspectRatios: ["16:9", "9:16"],
        defaultAspectRatio: "16:9",
        resolutions: ["720p", "1080p"],
        defaultResolution: "720p",
        durationSec: { min: 4, max: 12, default: 5 },
        maxPromptLength: 4000,
      }],
    },
  };

  let createdSeq = 0;
  const pollHandlers = new Map();
  const contentHandlers = new Map();
  let refreshHandler = () => Response.json({
    ok: true,
    user,
    device: { deviceId, name: "Mac" },
    tokens: { ...tokens, accessToken: "refreshed-access-token", expiresAt: Date.now() + 3600_000 },
    regionRouting: { region: "cn", apiBaseUrl: serverUrl, wsUrl: serverUrl, storageEndpoint: serverUrl },
  });
  store.workspace.setWorkspaceSettingJson("keyline_cloud_state_v1", { serverUrl, user });
  let savedLogin = JSON.stringify({ ...tokens, serverUrl, userId: user.id, deviceId });
  const cloud = new KeylineCloudService({
    store,
    secrets: {
      get: async () => savedLogin,
      set: async (_, v) => { savedLogin = v; },
      delete: async () => { savedLogin = null; },
    },
    fetchImpl: async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/v1/auth/refresh" && req.method === "POST") {
        return refreshHandler();
      }
      if (url.pathname === "/v1/media/status") return Response.json(videoStatusPayload);
      if (url.pathname === "/v1/media/videos" && req.method === "POST") {
        const id = `vid-p1-${++createdSeq}`;
        return Response.json({ id, model: "seedance-2.6", status: "queued", pollAfterMs: 10 }, { status: 202 });
      }
      const statusMatch = /^\/v1\/media\/videos\/([^/]+)$/.exec(url.pathname);
      if (statusMatch) {
        const handler = pollHandlers.get(statusMatch[1]);
        if (handler) return handler();
      }
      const contentMatch = /^\/v1\/media\/videos\/([^/]+)\/content$/.exec(url.pathname);
      if (contentMatch) {
        const handler = contentHandlers.get(contentMatch[1]);
        if (handler) return handler();
        return new Response(mp4, { headers: { "content-type": "video/mp4" } });
      }
      return Response.json({ error: "media_not_found" }, { status: 404 });
    },
  });
  onCleanup(() => cloud.close());
  await cloud.getValidAccessToken();
  cloud.applyServerCompatibility({ capabilities: [KEYLINE_MEDIA_VIDEO_CAPABILITY] });
  const bridge = new LocalMcpBridge(store, { mediaCloud: cloud, requestApproval: async () => "approved" });
  onCleanup(() => bridge.close());
  const agent = store.workspace.upsertAgent({
    name: "Media Lifecycle Agent",
    executionSafetyMode: "workspace_write",
    mcpPolicy: { artifacts: true },
  });

  async function rawMcpCall(endpoint, name, toolArgs) {
    const response = await fetch(endpoint.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + endpoint.token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: toolArgs } }),
    });
    assert.equal(response.status, 200);
    return await response.json();
  }

  async function newEndpoint(tag, mediaSource = "codex") {
    const run = store.begin({
      requestId: `p1-${tag}`, text: tag, channelId: DEFAULT_CHANNEL_ID, agentId: agent.id,
      connection: { provider: "compatible", model: "fixture", apiKey: "test-only", baseUrl: serverUrl },
    }, tag);
    const taskDir = join(dir, tag);
    mkdirSync(join(taskDir, "outputs"), { recursive: true });
    const endpoint = await bridge.issueToken({
      agent, agentId: agent.id, channelId: DEFAULT_CHANNEL_ID, runId: run.id, taskId: run.id, rootTaskId: run.id,
      role: "member", externalTrustScope: "owner", cwd: taskDir, taskDir, outputsDir: join(taskDir, "outputs"),
      mediaAccountId: cloud.getMediaAccountId(), mediaSource, piHostMode: mediaSource === "keyline-ai" ? "local" : undefined,
    });
    return { run, taskDir, endpoint };
  }

  // 1) Real MCP bridge + handlers-media: queued -> cloud terminal failed / expired transitions summary to failure
  for (const terminalStatus of ["failed", "expired"]) {
    const { run, endpoint } = await newEndpoint(`mcp-${terminalStatus}`);
    const submitPacket = await rawMcpCall(endpoint, "keyline_generate_video", {
      prompt: `海面${terminalStatus}测试`, model: "seedance-2.6", durationSec: 5, waitForCompletion: false,
    });
    assert.equal(submitPacket.error, undefined);
    assert.equal(submitPacket.result.isError, undefined);
    const submitText = submitPacket.result.content[0].text;
    const submitJson = JSON.parse(submitText);
    assert.equal(submitJson.status, "queued");
    store.toolEnd(run.id, "sub-1", "mcp__keyline__keyline_generate_video", undefined, submitText, {
      status: "completed",
      input: JSON.stringify({ prompt: `海面${terminalStatus}测试`, model: "seedance-2.6", durationSec: 5 }),
    });

    pollHandlers.set(submitJson.jobId, () => Response.json({
      id: submitJson.jobId, model: "seedance-2.6", status: terminalStatus,
      ...(terminalStatus === "failed" ? { error: "generation_rejected" } : {}),
    }));
    const pollPacket = await rawMcpCall(endpoint, "keyline_get_media_job", {
      jobId: submitJson.jobId, waitForCompletion: false,
    });
    assert.equal(pollPacket.error, undefined, "Structured media error must use MCP isError result, not opaque JSON-RPC error");
    assert.equal(pollPacket.result.isError, true);
    const pollText = pollPacket.result.content[0].text;
    const pollJson = JSON.parse(pollText);
    assert.equal(pollJson.jobId, submitJson.jobId);
    assert.equal(pollJson.mediaKind, "video");
    assert.equal(pollJson.status, terminalStatus);
    store.toolEnd(run.id, "poll-1", "mcp__keyline__keyline_get_media_job", pollJson.error, pollText, {
      status: "failed",
      input: JSON.stringify({ jobId: submitJson.jobId }),
    });
    store.finish(run.id, "completed");

    const loadedRun = store.snapshot(undefined, DEFAULT_CHANNEL_ID).runs.find((r) => r.id === run.id);
    const trace = buildRunExecutionTrace(loadedRun);
    assert.equal(
      summarizeExecutionTrace(loadedRun, trace, Date.now(), { includeDuration: false }),
      "视频生成失败",
      `Cloud terminal ${terminalStatus} must summarize as failure instead of queued`,
    );
  }

  // 2) Real MCP bridge + handlers-media: same-turn HTTP 503 keeps queued; later-turn standalone HTTP 503 reports poll_unavailable
  const sameTurn503 = await newEndpoint("mcp-same-turn-503");
  const sub503Text = (await rawMcpCall(sameTurn503.endpoint, "keyline_generate_video", {
    prompt: "云海延时", model: "seedance-2.6", durationSec: 5, waitForCompletion: false,
  })).result.content[0].text;
  const sub503Json = JSON.parse(sub503Text);
  pollHandlers.set(sub503Json.jobId, () => Response.json({ error: "media_busy" }, { status: 503 }));
  const poll503Packet = await rawMcpCall(sameTurn503.endpoint, "keyline_get_media_job", {
    jobId: sub503Json.jobId, waitForCompletion: false,
  });
  assert.equal(poll503Packet.result.isError, true);
  const poll503Text = poll503Packet.result.content[0].text;
  const poll503Json = JSON.parse(poll503Text);
  assert.equal(poll503Json.status, "poll_unavailable");
  assert.equal(poll503Json.retryable, true);
  assert.equal(poll503Json.httpStatus, 503);

  store.toolEnd(sameTurn503.run.id, "sub-503", "mcp__keyline__keyline_generate_video", undefined, sub503Text, {
    status: "completed",
    input: JSON.stringify({ prompt: "云海延时", model: "seedance-2.6" }),
  });
  store.toolEnd(sameTurn503.run.id, "poll-503", "mcp__keyline__keyline_get_media_job", poll503Json.error, poll503Text, {
    status: "failed",
    input: JSON.stringify({ jobId: sub503Json.jobId }),
  });
  store.finish(sameTurn503.run.id, "completed");
  const sameTurnRun = store.snapshot(undefined, DEFAULT_CHANNEL_ID).runs.find((r) => r.id === sameTurn503.run.id);
  assert.equal(
    summarizeExecutionTrace(sameTurnRun, buildRunExecutionTrace(sameTurnRun), Date.now(), { includeDuration: false }),
    "1 段视频排队生成中",
  );

  // Later-turn standalone 503 poll must report "视频进度暂不可查", NOT "视频生成失败" or "媒体生成失败"
  const laterTurn503 = await newEndpoint("mcp-later-turn-503");
  const later503Text = (await rawMcpCall(laterTurn503.endpoint, "keyline_get_media_job", {
    jobId: sub503Json.jobId, waitForCompletion: false,
  })).result.content[0].text;
  const later503Json = JSON.parse(later503Text);
  store.toolEnd(laterTurn503.run.id, "later-poll-503", "mcp__keyline__keyline_get_media_job", later503Json.error, later503Text, {
    status: "failed",
    input: JSON.stringify({ jobId: sub503Json.jobId }),
  });
  store.finish(laterTurn503.run.id, "completed");
  const laterTurnRun = store.snapshot(undefined, DEFAULT_CHANNEL_ID).runs.find((r) => r.id === laterTurn503.run.id);
  assert.equal(
    summarizeExecutionTrace(laterTurnRun, buildRunExecutionTrace(laterTurnRun), Date.now(), { includeDuration: false }),
    "视频进度暂不可查",
  );

  // 3) Real built-in Keyline AI (runPiHarness): queued submit, standalone 503 poll, terminal failure poll, and artifact delivery
  async function runPiTurn(tag, promptText, toolCalls) {
    const ctx = await newEndpoint(tag, "keyline-ai");
    let turn = 0;
    const events = [];
    await runPiHarness({
      runId: ctx.run.id, agent, channelId: DEFAULT_CHANNEL_ID, cwd: ctx.taskDir, taskDir: ctx.taskDir,
      systemContext: "测试 Keyline AI 媒体轨迹。", prompt: promptText,
      attachments: [], mcpEndpoint: ctx.endpoint, timeoutMs: 10_000, signal: t.signal,
    }, (ev) => {
      events.push(ev);
      if (ev.type === "tool_start") {
        store.toolStart(ctx.run.id, ev.id, ev.name, ev.label, ev.input);
      } else if (ev.type === "tool_end") {
        store.toolEnd(ctx.run.id, ev.id, ev.name ?? "tool", ev.error, ev.output, {
          status: ev.status,
          ...(ev.label ? { label: ev.label } : {}),
          ...(ev.input ? { input: ev.input } : {}),
        });
      }
    }, {
      accountId: "pi-video-trace-test",
      fetch: async () => {
        if (turn < toolCalls.length) {
          const tc = toolCalls[turn++];
          return chatResponse({ tool_calls: [{
            index: 0, type: "function", id: `pi-call-${tag}-${turn}`,
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
          }] }, "tool_calls");
        }
        return chatResponse({ content: "处理完成。" }, "stop");
      },
    });
    store.finish(ctx.run.id, "completed");
    const persistedRun = store.snapshot(undefined, DEFAULT_CHANNEL_ID).runs.find((r) => r.id === ctx.run.id);
    return { run: persistedRun, trace: buildRunExecutionTrace(persistedRun), events };
  }

  // Pi Turn A: queued video submission must NOT be reported as "生成 1 段视频", and must retain model/prompt/jobId
  const piQueued = await runPiTurn("pi-queued", "帮我生成一段 5 秒海浪视频。", [{
    name: "keyline_generate_video",
    arguments: { prompt: "月光下的海浪慢镜头", model: "seedance-2.6", durationSec: 5, waitForCompletion: false },
  }]);
  assert.equal(piQueued.trace.steps.length, 1);
  assert.equal(piQueued.trace.steps[0].kind, "media_gen");
  assert.equal(piQueued.trace.steps[0].mediaMeta?.modelBadge, "Keyline · Seedance 2.6");
  assert.equal(piQueued.trace.steps[0].mediaMeta?.promptText, "月光下的海浪慢镜头");
  const piJobId = piQueued.trace.steps[0].mediaMeta?.jobId;
  assert.ok(piJobId, "Pi trace must preserve jobId from structured output");
  assert.equal(piQueued.trace.steps[0].mediaMeta?.jobStatus, "queued");
  assert.equal(
    summarizeExecutionTrace(piQueued.run, piQueued.trace, Date.now(), { includeDuration: false }),
    "1 段视频排队生成中",
  );

  // Pi Turn B: standalone HTTP 503 poll via Pi reports "视频进度暂不可查"
  pollHandlers.set(piJobId, () => Response.json({ error: "media_busy" }, { status: 503 }));
  const piPoll503 = await runPiTurn("pi-poll-503", "查一下刚才视频的进度。", [{
    name: "keyline_get_media_job",
    arguments: { jobId: piJobId, waitForCompletion: false },
  }]);
  assert.equal(
    summarizeExecutionTrace(piPoll503.run, piPoll503.trace, Date.now(), { includeDuration: false }),
    "视频进度暂不可查",
  );

  // Pi Turn C: cloud terminal failed poll via Pi reports "视频生成失败"
  pollHandlers.set(piJobId, () => Response.json({
    id: piJobId, model: "seedance-2.6", status: "failed", error: "generation_rejected",
  }));
  const piPollFail = await runPiTurn("pi-poll-fail", "再查一下刚才视频的状态。", [{
    name: "keyline_get_media_job",
    arguments: { jobId: piJobId, waitForCompletion: false },
  }]);
  assert.equal(
    summarizeExecutionTrace(piPollFail.run, piPollFail.trace, Date.now(), { includeDuration: false }),
    "视频生成失败",
  );

  // Pi Turn D: completed video delivery via Pi reports "生成 1 段视频" with artifact & metadata
  const piDoneJobId = `vid-p1-${createdSeq + 1}`;
  pollHandlers.set(piDoneJobId, () => Response.json({
    id: piDoneJobId, model: "seedance-2.6", status: "completed",
    contentType: "video/mp4", sizeBytes: mp4.length, durationSec: 5, aspectRatio: "16:9", resolution: "720p",
    usage: { chargedTokens: 1_000_000 },
  }));
  const piDelivered = await runPiTurn("pi-delivered", "重新生成一段 5 秒极光视频并等它完成。", [{
    name: "keyline_generate_video",
    arguments: { prompt: "冰岛极光延时摄影", model: "seedance-2.6", durationSec: 5, waitForCompletion: true, waitSec: 5 },
  }]);
  assert.equal(piDelivered.trace.steps[0].mediaMeta?.modelBadge, "Keyline · Seedance 2.6");
  assert.equal(piDelivered.trace.steps[0].mediaMeta?.promptText, "冰岛极光延时摄影");
  assert.ok(piDelivered.trace.steps[0].mediaMeta?.artifact?.id, "Delivered Pi video step must include artifact metadata");
  assert.equal(
    summarizeExecutionTrace(piDelivered.run, piDelivered.trace, Date.now(), { includeDuration: false }),
    "生成 1 段视频",
  );

  // 4) P2-3: Pi per-field redaction keeps JSON valid, preserves specs, never leaks secrets,
  //    never persists unvalidated arguments on SDK schema failure, and redacts sensitive keys / deep subtrees
  const secretToken = "sk-secret-media-prompt-1234567890";
  const piRedacted = await runPiTurn("pi-redact", "生成带占位令牌的测试视频。", [{
    name: "keyline_generate_video",
    arguments: { prompt: `画面标题 TOKEN: ${secretToken} 极光`, model: "seedance-2.6", durationSec: 5, waitForCompletion: false },
  }]);
  const redactedStep = piRedacted.trace.steps[0];
  assert.ok(redactedStep);
  assert.equal(redactedStep.title.includes(secretToken), false, "Secret token must not appear in step title/label");
  assert.equal((redactedStep.input ?? "").includes(secretToken), false, "Secret token must not appear in step input");
  const parsedRedactedInput = JSON.parse(redactedStep.input ?? "{}");
  assert.equal(parsedRedactedInput.model, "seedance-2.6");
  assert.equal(parsedRedactedInput.durationSec, 5);
  assert.deepEqual(redactedStep.mediaMeta?.specs, ["16:9", "720p", "5s"]);
  // Initial tool_start emitted before validation carries only the fixed label and no input
  const firstStartEv = piRedacted.events.find((e) => e.type === "tool_start");
  assert.equal(firstStartEv?.label, "生成视频");
  assert.equal(firstStartEv?.input, undefined);

  // SDK validation failure on media tool (additionalProperties: false + wrong type) must NEVER persist rejected args
  const rejectedSecret = "unvalidated-secret-value-xyz987654321";
  const piInvalid = await runPiTurn("pi-invalid-media", "生成一段视频。", [{
    name: "keyline_generate_video",
    arguments: { prompt: rejectedSecret, apiKey: "sk-leaked-api-key-9999999999", durationSec: "five" },
  }]);
  const serializedInvalidEvents = JSON.stringify(piInvalid.events);
  const serializedInvalidRun = JSON.stringify(piInvalid.run.tools);
  assert.equal(serializedInvalidEvents.includes(rejectedSecret), false, "Rejected prompt must never appear in Pi events");
  assert.equal(serializedInvalidEvents.includes("sk-leaked-api-key"), false, "Rejected extra key value must never appear in Pi events");
  assert.equal(serializedInvalidRun.includes(rejectedSecret), false, "Rejected prompt must never be persisted to SQLite");
  assert.equal(serializedInvalidRun.includes("apiKey"), false, "Rejected extra field name must never be persisted to SQLite");
  assert.equal(piInvalid.run.tools[0]?.input, undefined);
  assert.equal(piInvalid.run.tools[0]?.label, "生成视频");

  // P2-3: Gateway keyline_toolset_exec media call rejected by mcp-bridge must NEVER persist rejected inner args,
  // while a succeeding gateway media call still emits allowlisted input/output at tool_end
  const gatewaySecret = "gateway-rejected-secret-prompt-xyz111222";
  const piGatewayInvalid = await runPiTurn("pi-gateway-invalid", "请通过工具包执行生成视频。", [{
    name: "keyline_toolset_exec",
    arguments: {
      tool: "keyline_generate_video",
      input: { prompt: gatewaySecret, badGatewayExtra: "sk-gateway-leaked-secret-9999" },
    },
  }]);
  const serializedGwInvalidEvents = JSON.stringify(piGatewayInvalid.events);
  const serializedGwInvalidRun = JSON.stringify(piGatewayInvalid.run.tools);
  assert.equal(serializedGwInvalidEvents.includes(gatewaySecret), false, "Rejected gateway prompt must never appear in Pi events");
  assert.equal(serializedGwInvalidEvents.includes("sk-gateway-leaked-secret"), false, "Rejected gateway extra secret must never appear in Pi events");
  assert.equal(serializedGwInvalidEvents.includes("badGatewayExtra"), false, "Rejected gateway unknown field name must never appear in Pi error events");
  assert.equal(serializedGwInvalidRun.includes(gatewaySecret), false, "Rejected gateway prompt must never be persisted to SQLite");
  assert.equal(serializedGwInvalidRun.includes("badGatewayExtra"), false, "Rejected gateway unknown field name must never be persisted to SQLite");
  assert.equal(piGatewayInvalid.run.tools[0]?.input, undefined);
  assert.equal(piGatewayInvalid.run.tools[0]?.label, "生成视频");
  assert.equal(piGatewayInvalid.run.tools[0]?.output, undefined);
  assert.equal(piGatewayInvalid.run.tools[0]?.error, "媒体参数校验未通过，未执行。");

  // Gateway call referencing an unenabled model name must NOT echo the model value into persisted trace/SQLite error
  const unenabledModelValue = "kling-secret-unenabled-999";
  const piGatewayBadModel = await runPiTurn("pi-gateway-bad-model", "请通过工具包执行生成视频。", [{
    name: "keyline_toolset_exec",
    arguments: {
      tool: "keyline_generate_video",
      input: { prompt: "gateway-bad-model-prompt", model: unenabledModelValue, waitForCompletion: false },
    },
  }]);
  assert.equal(JSON.stringify(piGatewayBadModel.events).includes(unenabledModelValue), false, "Unenabled model value must not leak into Pi trace events");
  assert.equal(JSON.stringify(piGatewayBadModel.run.tools).includes(unenabledModelValue), false, "Unenabled model value must not leak into SQLite tool error");
  assert.equal(piGatewayBadModel.run.tools[0]?.input, undefined);
  assert.equal(piGatewayBadModel.run.tools[0]?.output, undefined);
  assert.equal(piGatewayBadModel.run.tools[0]?.error, "请求的媒体模型当前未启用，请切换可用模型后重试。");

  const piGatewayValid = await runPiTurn("pi-gateway-valid", "请通过工具包执行生成一段 5 秒极光视频。", [{
    name: "keyline_toolset_exec",
    arguments: {
      tool: "keyline_generate_video",
      input: { prompt: "网关极光延时测试", model: "seedance-2.6", durationSec: 5, waitForCompletion: false },
    },
  }]);
  const gwStartEvents = piGatewayValid.events.filter((e) => e.type === "tool_start");
  assert.equal(gwStartEvents.length, 1, "Gateway media call must not emit pre-bridge validated tool_start update");
  assert.equal(gwStartEvents[0]?.label, "生成视频");
  assert.equal(gwStartEvents[0]?.input, undefined);
  assert.equal(piGatewayValid.trace.steps[0]?.mediaMeta?.promptText, "网关极光延时测试");
  assert.equal(piGatewayValid.trace.steps[0]?.mediaMeta?.modelBadge, "Keyline · Seedance 2.6");
  assert.equal(piGatewayValid.trace.steps[0]?.mediaMeta?.jobStatus, "queued");

  // Output redaction redacts sensitive keys by key name and omits subtrees beyond depth 6
  const deepMcpServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.setHeader("content-type", "application/json");
    if (body.method === "tools/list") {
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          tools: [{
            name: "keyline_get_media_job",
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
            description: "Poll media job",
            inputSchema: {
              type: "object",
              properties: { jobId: { type: "string" } },
              required: ["jobId"],
              additionalProperties: false,
            },
          }],
        },
      }));
      return;
    }
    res.end(JSON.stringify({
      jsonrpc: "2.0",
      id: body.id,
      result: {
        content: [{
          type: "text",
          text: JSON.stringify({
            jobId: "vid-deep-1",
            mediaKind: "video",
            model: "seedance-2.6",
            status: "queued",
            apiKey: "plain-non-sk-secret-value",
            authorization: "opaque-auth-header",
            nested: { l1: { l2: { l3: { l4: { l5: { l6: { leak: "deep-hidden-leaf" } } } } } } },
          }),
        }],
      },
    }));
  });
  await new Promise((resolve) => deepMcpServer.listen(0, "127.0.0.1", resolve));
  onCleanup(() => deepMcpServer.close());
  const deepPort = deepMcpServer.address().port;
  const deepEvents = [];
  let deepTurn = 0;
  await runPiHarness({
    runId: "run-pi-deep-redact", agent, channelId: DEFAULT_CHANNEL_ID, cwd: dir, taskDir: dir,
    systemContext: "测试深度脱敏。", prompt: "查一下 vid-deep-1 的视频进度。",
    attachments: [], mcpEndpoint: { url: `http://127.0.0.1:${deepPort}/mcp`, token: "deep-tok-123" },
    timeoutMs: 10_000, signal: t.signal,
  }, (ev) => { deepEvents.push(ev); }, {
    accountId: "pi-deep-redact-test",
    fetch: async () => {
      if (deepTurn++ === 0) {
        return chatResponse({ tool_calls: [{
          index: 0, type: "function", id: "pi-deep-call-1",
          function: { name: "keyline_get_media_job", arguments: JSON.stringify({ jobId: "vid-deep-1" }) },
        }] }, "tool_calls");
      }
      return chatResponse({ content: "已查询。" }, "stop");
    },
  });
  const deepToolEnd = deepEvents.find((e) => e.type === "tool_end");
  assert.ok(deepToolEnd?.output);
  assert.equal(deepToolEnd.output.includes("plain-non-sk-secret-value"), false, "Sensitive key value must be redacted by key name");
  assert.equal(deepToolEnd.output.includes("opaque-auth-header"), false, "Authorization key value must be redacted by key name");
  assert.equal(deepToolEnd.output.includes("deep-hidden-leaf"), false, "Deep subtree beyond depth limit must be omitted");
  const deepOutParsed = JSON.parse(deepToolEnd.output);
  assert.equal(deepOutParsed.apiKey, "[已隐藏]");
  assert.equal(deepOutParsed.authorization, "[已隐藏]");
  assert.equal(deepOutParsed.nested.l1.l2.l3.l4.l5, "[已省略]");

  // 4.5) P2-4: HTTP 404 (media_not_found) returns status="not_found" and does NOT summarize as generation failure
  const nf404Ctx = await newEndpoint("mcp-not-found-404");
  pollHandlers.set("vid-missing-404", () => Response.json({ error: "media_not_found" }, { status: 404 }));
  const nf404Packet = await rawMcpCall(nf404Ctx.endpoint, "keyline_get_media_job", {
    jobId: "vid-missing-404", mediaKind: "video", waitForCompletion: false,
  });
  assert.equal(nf404Packet.result.isError, true);
  const nf404Text = nf404Packet.result.content[0].text;
  const nf404Json = JSON.parse(nf404Text);
  assert.equal(nf404Json.status, "not_found");
  assert.equal(nf404Json.retryable, undefined);
  assert.equal(nf404Json.errorCode, "media_not_found");
  store.toolEnd(nf404Ctx.run.id, "poll-404", "mcp__keyline__keyline_get_media_job", nf404Json.error, nf404Text, {
    status: "failed",
    input: JSON.stringify({ jobId: "vid-missing-404", mediaKind: "video" }),
  });
  store.finish(nf404Ctx.run.id, "completed");
  const nf404Run = store.snapshot(undefined, DEFAULT_CHANNEL_ID).runs.find((r) => r.id === nf404Ctx.run.id);
  assert.equal(
    summarizeExecutionTrace(nf404Run, buildRunExecutionTrace(nf404Run), Date.now(), { includeDuration: false }),
    "未找到视频任务",
  );

  // 5) P2-4: HTTP 401 -> auth_required (not retryable poll_unavailable) and HTTP 410 on /content -> download_expired (not failed)
  const auth401Ctx = await newEndpoint("mcp-auth-401");
  pollHandlers.set("vid-auth-401", () => Response.json({ error: "unauthorized" }, { status: 401 }));
  const auth401Packet = await rawMcpCall(auth401Ctx.endpoint, "keyline_get_media_job", {
    jobId: "vid-auth-401", mediaKind: "video", waitForCompletion: false,
  });
  assert.equal(auth401Packet.result.isError, true);
  const auth401Text = auth401Packet.result.content[0].text;
  const auth401Json = JSON.parse(auth401Text);
  assert.equal(auth401Json.status, "auth_required");
  assert.equal(auth401Json.retryable, undefined);
  assert.match(auth401Json.error, /重新登录/);
  store.toolEnd(auth401Ctx.run.id, "poll-401", "mcp__keyline__keyline_get_media_job", auth401Json.error, auth401Text, {
    status: "failed",
    input: JSON.stringify({ jobId: "vid-auth-401", mediaKind: "video" }),
  });
  store.finish(auth401Ctx.run.id, "completed");
  const auth401Run = store.snapshot(undefined, DEFAULT_CHANNEL_ID).runs.find((r) => r.id === auth401Ctx.run.id);
  assert.equal(
    summarizeExecutionTrace(auth401Run, buildRunExecutionTrace(auth401Run), Date.now(), { includeDuration: false }),
    "需重新登录后查询媒体进度",
  );

  // HTTP 410 on completed video /content download reports download_expired, NOT generation failure
  const exp410Ctx = await newEndpoint("mcp-exp-410");
  pollHandlers.set("vid-exp-410", () => Response.json({
    id: "vid-exp-410", model: "seedance-2.6", status: "completed", contentType: "video/mp4",
  }));
  contentHandlers.set("vid-exp-410", () => Response.json({ error: "media_result_expired" }, { status: 410 }));
  const exp410Packet = await rawMcpCall(exp410Ctx.endpoint, "keyline_get_media_job", {
    jobId: "vid-exp-410", mediaKind: "video", waitForCompletion: false,
  });
  assert.equal(exp410Packet.result.isError, true);
  const exp410Text = exp410Packet.result.content[0].text;
  const exp410Json = JSON.parse(exp410Text);
  assert.equal(exp410Json.status, "download_expired");
  store.toolEnd(exp410Ctx.run.id, "poll-410", "mcp__keyline__keyline_get_media_job", exp410Json.error, exp410Text, {
    status: "failed",
    input: JSON.stringify({ jobId: "vid-exp-410", mediaKind: "video" }),
  });
  store.finish(exp410Ctx.run.id, "completed");
  const exp410Run = store.snapshot(undefined, DEFAULT_CHANNEL_ID).runs.find((r) => r.id === exp410Ctx.run.id);
  assert.equal(
    summarizeExecutionTrace(exp410Run, buildRunExecutionTrace(exp410Run), Date.now(), { includeDuration: false }),
    "视频取件已过期",
  );

  // Refresh failure returning 401 (without clearing session) still classifies as auth_required
  refreshHandler = () => Response.json({ code: "UNAUTHORIZED" }, { status: 401 });
  const refreshFailCtx = await newEndpoint("mcp-refresh-401");
  pollHandlers.set("vid-refresh-401", () => Response.json({ error: "unauthorized" }, { status: 401 }));
  const refreshFailPacket = await rawMcpCall(refreshFailCtx.endpoint, "keyline_get_media_job", {
    jobId: "vid-refresh-401", mediaKind: "video", waitForCompletion: false,
  });
  assert.equal(refreshFailPacket.result.isError, true);
  const refreshFailJson = JSON.parse(refreshFailPacket.result.content[0].text);
  assert.equal(refreshFailJson.status, "auth_required");
  assert.equal(refreshFailJson.retryable, undefined);

  // HTTP 403 DEVICE_REVOKED invalidates local session and maps to auth_required
  const revokedCtx = await newEndpoint("mcp-revoked-403");
  pollHandlers.set("vid-revoked-403", () => Response.json({ code: "DEVICE_REVOKED" }, { status: 403 }));
  const revokedPacket = await rawMcpCall(revokedCtx.endpoint, "keyline_get_media_job", {
    jobId: "vid-revoked-403", mediaKind: "video", waitForCompletion: false,
  });
  assert.equal(revokedPacket.result.isError, true);
  const revokedJson = JSON.parse(revokedPacket.result.content[0].text);
  assert.equal(revokedJson.status, "auth_required");
  assert.equal(revokedJson.retryable, undefined);
  assert.match(revokedJson.error, /设备已被移除|重新登录/);

  // Logout occurring DURING poll response body read must still return structured auth_required (not raw JSON-RPC error)
  store.workspace.setWorkspaceSettingJson("keyline_cloud_state_v1", { serverUrl, user });
  let logoutSavedLogin = JSON.stringify({ ...tokens, serverUrl, userId: user.id, deviceId });
  let statusBodyLogoutPulled = false;
  const logoutCloud = new KeylineCloudService({
    store,
    secrets: {
      get: async () => logoutSavedLogin,
      set: async (_, v) => { logoutSavedLogin = v; },
      delete: async () => { logoutSavedLogin = null; },
    },
    fetchImpl: async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/v1/media/videos/vid-logout-body") {
        let responseReturned = false;
        let response;
        const stream = new ReadableStream({
          async pull(controller) {
            if (statusBodyLogoutPulled) return;
            statusBodyLogoutPulled = true;
            assert.equal(responseReturned, true, "pull must only run after Response is returned to handler");
            assert.equal(response.bodyUsed, true, "Logout must trigger only after handler starts consuming response body");
            assert.ok(logoutCloud.getMediaAccountId(), "Session must still be signed in until handler begins reading response body");
            await logoutCloud.logout();
            controller.enqueue(new TextEncoder().encode(JSON.stringify({ id: "vid-logout-body", status: "queued" })));
            controller.close();
          },
        }, { highWaterMark: 0 });
        response = new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
        assert.equal(statusBodyLogoutPulled, false, "highWaterMark: 0 must prevent eager pull before body read");
        assert.equal(response.bodyUsed, false);
        responseReturned = true;
        return response;
      }
      return Response.json({ error: "media_not_found" }, { status: 404 });
    },
  });
  onCleanup(() => logoutCloud.close());
  await logoutCloud.getValidAccessToken();
  logoutCloud.applyServerCompatibility({ capabilities: [KEYLINE_MEDIA_VIDEO_CAPABILITY] });
  assert.ok(logoutCloud.getMediaAccountId(), "logoutCloud must start signed in with media capability");
  const logoutBridge = new LocalMcpBridge(store, { mediaCloud: logoutCloud, requestApproval: async () => "approved" });
  onCleanup(() => logoutBridge.close());
  const logoutRun = store.begin({
    requestId: "p1-logout-body", text: "logout-body", channelId: DEFAULT_CHANNEL_ID, agentId: agent.id,
    connection: { provider: "compatible", model: "fixture", apiKey: "test-only", baseUrl: serverUrl },
  }, "logout-body");
  const logoutDir = join(dir, "logout-body");
  mkdirSync(join(logoutDir, "outputs"), { recursive: true });
  const logoutEndpoint = await logoutBridge.issueToken({
    agent, agentId: agent.id, channelId: DEFAULT_CHANNEL_ID, runId: logoutRun.id, taskId: logoutRun.id, rootTaskId: logoutRun.id,
    role: "member", externalTrustScope: "owner", cwd: logoutDir, taskDir: logoutDir, outputsDir: join(logoutDir, "outputs"),
    mediaAccountId: logoutCloud.getMediaAccountId(), mediaSource: "codex",
  });
  const logoutBodyPacket = await rawMcpCall(logoutEndpoint, "keyline_get_media_job", {
    jobId: "vid-logout-body", mediaKind: "video", waitForCompletion: false,
  });
  assert.equal(statusBodyLogoutPulled, true, "Handler must have consumed the status response body");
  assert.equal(logoutBodyPacket.error, undefined, "Logout during poll body read must emit structured MCP auth_required, not raw JSON-RPC error");
  assert.equal(logoutBodyPacket.result.isError, true);
  const logoutBodyJson = JSON.parse(logoutBodyPacket.result.content[0].text);
  assert.equal(logoutBodyJson.status, "auth_required");
  assert.equal(logoutBodyJson.retryable, undefined);
});

test("mismatched mediaKind on keyline_get_media_job preserves persisted job and prevents duplicate paid creation in both video and music directions", async t => {
  const mp4 = makeMinimalMp4("bi-video");
  const mp3 = makeMinimalMp3("bi-music");
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-media-kind-guard-");
  const store = new AgentStore(join(dir, "profile"));
  onCleanup(() => store.close());

  const dualStatus = {
    supported: true,
    enabled: false,
    capability: KEYLINE_MEDIA_CAPABILITY,
    capabilities: [KEYLINE_MEDIA_VIDEO_CAPABILITY, KEYLINE_MEDIA_AUDIO_CAPABILITY],
    model: "seedream",
    sizes: [],
    defaultSize: "2048x2048",
    costTokens: 0,
    images: { enabled: false, defaultModel: null, models: [] },
    videos: {
      enabled: true,
      defaultModel: "seedance-2.6",
      models: [{
        id: "seedance-2.6",
        aliases: [],
        displayName: "Seedance 2.6",
        kind: "video",
        aspectRatios: ["16:9"],
        defaultAspectRatio: "16:9",
        resolutions: ["720p"],
        defaultResolution: "720p",
        durationSec: { min: 4, max: 12, default: 5 },
        maxPromptLength: 4000,
      }],
    },
    music: {
      enabled: true,
      defaultModel: "mureka-song",
      models: [{
        id: "mureka-song",
        aliases: [],
        displayName: "Mureka Song",
        kind: "music",
        async: true,
        supportsLyrics: true,
        supportsInstrumental: true,
        maxPromptLength: 4000,
        maxLyricsLength: 8000,
        outputFormats: ["audio/mpeg"],
        defaultOutputFormat: "audio/mpeg",
      }],
    },
    speech: { enabled: false, defaultModel: null, models: [] },
  };

  let videoCreates = 0;
  let musicCreates = 0;
  let wrongEndpointPolls = 0;
  let videoReady = false;
  let musicReady = false;
  let transient404Once = false;
  let videoPollOverride = null;
  let musicPollOverride = null;

  store.workspace.setWorkspaceSettingJson("keyline_cloud_state_v1", { serverUrl, user });
  let savedLogin = JSON.stringify({ ...tokens, serverUrl, userId: user.id, deviceId });
  const cloud = new KeylineCloudService({
    store,
    secrets: {
      get: async () => savedLogin,
      set: async (_, v) => { savedLogin = v; },
      delete: async () => { savedLogin = null; },
    },
    fetchImpl: async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/v1/media/status") return Response.json(dualStatus);
      if (url.pathname === "/v1/media/videos" && req.method === "POST") {
        videoCreates += 1;
        return Response.json({ id: `vid-bi-${videoCreates}`, model: "seedance-2.6", status: "queued", pollAfterMs: 10 }, { status: 202 });
      }
      if (url.pathname === "/v1/media/music" && req.method === "POST") {
        musicCreates += 1;
        return Response.json({ id: `mus-bi-${musicCreates}`, model: "mureka-song", status: "queued", pollAfterMs: 10 }, { status: 202 });
      }
      if (url.pathname === "/v1/media/music/vid-bi-1" || url.pathname === "/v1/media/videos/mus-bi-1") {
        wrongEndpointPolls += 1;
        return Response.json({ error: "media_not_found" }, { status: 404 });
      }
      if (url.pathname === "/v1/media/videos/vid-bi-1") {
        if (videoPollOverride) {
          const fn = videoPollOverride;
          videoPollOverride = null;
          return fn();
        }
        if (transient404Once) {
          transient404Once = false;
          return Response.json({ error: "media_not_found" }, { status: 404 });
        }
        if (!videoReady) {
          return Response.json({ id: "vid-bi-1", model: "seedance-2.6", status: "in_progress", pollAfterMs: 10 }, { status: 202 });
        }
        return Response.json({
          id: "vid-bi-1", model: "seedance-2.6", status: "completed",
          contentType: "video/mp4", sizeBytes: mp4.length, durationSec: 5, aspectRatio: "16:9", resolution: "720p",
          usage: { chargedTokens: 1_000_000 },
        });
      }
      if (url.pathname === "/v1/media/videos/vid-bi-1/content") {
        return new Response(mp4, { headers: { "content-type": "video/mp4" } });
      }
      if (url.pathname === "/v1/media/music/mus-bi-1") {
        if (musicPollOverride) {
          const fn = musicPollOverride;
          musicPollOverride = null;
          return fn();
        }
        if (!musicReady) {
          return Response.json({ id: "mus-bi-1", model: "mureka-song", status: "in_progress", pollAfterMs: 10 }, { status: 202 });
        }
        return Response.json({
          id: "mus-bi-1", model: "mureka-song", status: "completed",
          contentType: "audio/mpeg", sizeBytes: mp3.length, durationSec: 30,
          usage: { chargedTokens: 300_000 },
        });
      }
      if (url.pathname === "/v1/media/music/mus-bi-1/content") {
        return new Response(mp3, { headers: { "content-type": "audio/mpeg" } });
      }
      return Response.json({ error: "media_not_found" }, { status: 404 });
    },
  });
  onCleanup(() => cloud.close());
  await cloud.getValidAccessToken();
  cloud.applyServerCompatibility({ capabilities: [KEYLINE_MEDIA_VIDEO_CAPABILITY, KEYLINE_MEDIA_AUDIO_CAPABILITY] });
  const bridge = new LocalMcpBridge(store, { mediaCloud: cloud, requestApproval: async () => "approved" });
  onCleanup(() => bridge.close());

  const agent = store.workspace.upsertAgent({
    name: "Dual Media Agent",
    executionSafetyMode: "workspace_write",
    mcpPolicy: { artifacts: true },
  });
  const sharedMatterId = "matter-dual-guard";
  const run = store.begin({
    requestId: "req-dual-guard", text: "测试视频和音乐误查保护", channelId: DEFAULT_CHANNEL_ID, agentId: agent.id,
    connection: { provider: "compatible", model: "fixture", apiKey: "test-only", baseUrl: serverUrl },
  }, "测试视频和音乐误查保护");
  const taskDir = join(dir, "dual-run");
  mkdirSync(join(taskDir, "outputs"), { recursive: true });
  const endpoint = await bridge.issueToken({
    agent, agentId: agent.id, channelId: DEFAULT_CHANNEL_ID, runId: run.id, taskId: sharedMatterId, rootTaskId: sharedMatterId,
    role: "member", externalTrustScope: "owner", cwd: taskDir, taskDir, outputsDir: join(taskDir, "outputs"),
    mediaAccountId: cloud.getMediaAccountId(), mediaSource: "codex",
  });

  async function rawCall(name, toolArgs) {
    const res = await fetch(endpoint.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + endpoint.token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: toolArgs } }),
    });
    return await res.json();
  }

  // Direction A: Video job queried with wrong mediaKind="music" -> rejected without cloud 404 or overwriting persisted job
  const vidSubmit = JSON.parse((await rawCall("keyline_generate_video", {
    prompt: "星云航行", model: "seedance-2.6", durationSec: 5, waitForCompletion: false,
  })).result.content[0].text);
  assert.equal(vidSubmit.jobId, "vid-bi-1");
  assert.equal(videoCreates, 1);

  const wrongVidPoll = await rawCall("keyline_get_media_job", { jobId: "vid-bi-1", mediaKind: "music", waitForCompletion: false });
  assert.equal(wrongVidPoll.result.isError, true);
  assert.equal(JSON.parse(wrongVidPoll.result.content[0].text).errorCode, "media_kind_mismatch");
  assert.equal(wrongEndpointPolls, 0, "Mismatched mediaKind must be rejected locally before hitting wrong cloud endpoint");

  // Even a transient HTTP 404 from cloud does not overwrite persisted queued job to failed
  transient404Once = true;
  const poll404 = await rawCall("keyline_get_media_job", { jobId: "vid-bi-1", waitForCompletion: false });
  assert.equal(poll404.result.isError, true);
  assert.equal(JSON.parse(poll404.result.content[0].text).status, "not_found");

  // Truncated/broken 200 JSON body stream AND unknown 200 status must NOT mark persisted video job failed
  videoPollOverride = () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("{\"id\":\"vid-bi-1\",\"stat"));
      controller.error(new Error("socket hang up mid-body"));
    },
  }), { status: 200, headers: { "content-type": "application/json" } });
  const vidBrokenBody = await rawCall("keyline_get_media_job", { jobId: "vid-bi-1", waitForCompletion: false });
  assert.equal(vidBrokenBody.result.isError, true);
  const vidBrokenJson = JSON.parse(vidBrokenBody.result.content[0].text);
  assert.equal(vidBrokenJson.status, "poll_unavailable");
  assert.equal(vidBrokenJson.retryable, true);
  assert.equal(vidBrokenJson.errorCode, "media_poll_invalid_response");

  videoPollOverride = () => Response.json({ id: "vid-bi-1", model: "seedance-2.6", status: "unknown_future_state" });
  const vidUnknownStatus = await rawCall("keyline_get_media_job", { jobId: "vid-bi-1", waitForCompletion: false });
  assert.equal(vidUnknownStatus.result.isError, true);
  const vidUnknownJson = JSON.parse(vidUnknownStatus.result.content[0].text);
  assert.equal(vidUnknownJson.status, "poll_unavailable");
  assert.equal(vidUnknownJson.retryable, true);
  assert.equal(vidUnknownJson.errorCode, "media_poll_unknown_status");

  // Subsequent poll omitting mediaKind still hits /v1/media/videos/vid-bi-1 and sees in_progress
  const vidStillRunning = JSON.parse((await rawCall("keyline_get_media_job", {
    jobId: "vid-bi-1", waitForCompletion: false,
  })).result.content[0].text);
  assert.equal(vidStillRunning.jobId, "vid-bi-1");
  assert.equal(vidStillRunning.mediaKind, "video");
  assert.equal(vidStillRunning.status, "in_progress");

  // Same-params retry of keyline_generate_video recovers original job with ZERO second POST creation
  videoReady = true;
  const vidRecovered = JSON.parse((await rawCall("keyline_generate_video", {
    prompt: "星云航行", model: "seedance-2.6", durationSec: 5, waitForCompletion: true, waitSec: 5,
  })).result.content[0].text);
  assert.equal(videoCreates, 1, "Same-params video retry must reuse original job instead of creating a duplicate paid job");
  assert.equal(vidRecovered.jobId, "vid-bi-1");
  assert.equal(vidRecovered.status, "completed");

  // Direction B: Music job queried with wrong mediaKind="video" -> rejected locally; omitting mediaKind & same-params retry both recover original job
  const musSubmit = JSON.parse((await rawCall("keyline_generate_music", {
    prompt: "lo-fi rain", model: "mureka-song", instrumental: true, waitForCompletion: false,
  })).result.content[0].text);
  assert.equal(musSubmit.jobId, "mus-bi-1");
  assert.equal(musicCreates, 1);

  const wrongMusPoll = await rawCall("keyline_get_media_job", { jobId: "mus-bi-1", mediaKind: "video", waitForCompletion: false });
  assert.equal(wrongMusPoll.result.isError, true);
  assert.equal(JSON.parse(wrongMusPoll.result.content[0].text).errorCode, "media_kind_mismatch");
  assert.equal(wrongEndpointPolls, 0);

  // Truncated/broken 200 JSON body stream AND unknown 200 status must NOT mark persisted music job failed
  musicPollOverride = () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("{\"id\":\"mus-bi-1\""));
      controller.error(new Error("connection reset mid-body"));
    },
  }), { status: 200, headers: { "content-type": "application/json" } });
  const musBrokenBody = await rawCall("keyline_get_media_job", { jobId: "mus-bi-1", waitForCompletion: false });
  assert.equal(musBrokenBody.result.isError, true);
  const musBrokenJson = JSON.parse(musBrokenBody.result.content[0].text);
  assert.equal(musBrokenJson.status, "poll_unavailable");
  assert.equal(musBrokenJson.retryable, true);
  assert.equal(musBrokenJson.errorCode, "media_poll_invalid_response");

  musicPollOverride = () => Response.json({ id: "mus-bi-1", model: "mureka-song", status: "unknown_future_state" });
  const musUnknownStatus = await rawCall("keyline_get_media_job", { jobId: "mus-bi-1", waitForCompletion: false });
  assert.equal(musUnknownStatus.result.isError, true);
  const musUnknownJson = JSON.parse(musUnknownStatus.result.content[0].text);
  assert.equal(musUnknownJson.status, "poll_unavailable");
  assert.equal(musUnknownJson.retryable, true);
  assert.equal(musUnknownJson.errorCode, "media_poll_unknown_status");

  const musStillRunning = JSON.parse((await rawCall("keyline_get_media_job", {
    jobId: "mus-bi-1", waitForCompletion: false,
  })).result.content[0].text);
  assert.equal(musStillRunning.jobId, "mus-bi-1");
  assert.equal(musStillRunning.mediaKind, "music");
  assert.equal(musStillRunning.status, "in_progress");

  musicReady = true;
  const musRecovered = JSON.parse((await rawCall("keyline_generate_music", {
    prompt: "lo-fi rain", model: "mureka-song", instrumental: true, waitForCompletion: true, waitSec: 5,
  })).result.content[0].text);
  assert.equal(musicCreates, 1, "Same-params music retry must reuse original job instead of creating a duplicate paid job");
  assert.equal(musRecovered.jobId, "mus-bi-1");
  assert.equal(musRecovered.status, "completed");
});

test("post-discovery logout on keyline_get_media_job returns structured auth_required while keeping tools/list and ineligible grants blocked, and logout during download error body read returns auth_required", async t => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-media-logout-fallback-");
  const store = new AgentStore(join(dir, "profile"));
  onCleanup(() => store.close());

  const dualStatus = {
    supported: true,
    enabled: false,
    capability: KEYLINE_MEDIA_CAPABILITY,
    capabilities: [KEYLINE_MEDIA_VIDEO_CAPABILITY, KEYLINE_MEDIA_AUDIO_CAPABILITY],
    model: "seedream",
    sizes: [],
    defaultSize: "2048x2048",
    costTokens: 0,
    images: { enabled: false, defaultModel: null, models: [] },
    videos: {
      enabled: true,
      defaultModel: "seedance-2.6",
      models: [{
        id: "seedance-2.6",
        aliases: [],
        displayName: "Seedance 2.6",
        kind: "video",
        aspectRatios: ["16:9"],
        defaultAspectRatio: "16:9",
        resolutions: ["720p"],
        defaultResolution: "720p",
        durationSec: { min: 4, max: 12, default: 5 },
        maxPromptLength: 4000,
      }],
    },
    music: {
      enabled: true,
      defaultModel: "mureka-song",
      models: [{
        id: "mureka-song",
        aliases: [],
        displayName: "Mureka Song",
        kind: "music",
        async: true,
        supportsLyrics: true,
        supportsInstrumental: true,
        maxPromptLength: 4000,
        maxLyricsLength: 8000,
        outputFormats: ["audio/mpeg"],
        defaultOutputFormat: "audio/mpeg",
      }],
    },
    speech: { enabled: false, defaultModel: null, models: [] },
  };

  store.workspace.setWorkspaceSettingJson("keyline_cloud_state_v1", { serverUrl, user });
  let savedLogin = JSON.stringify({ ...tokens, serverUrl, userId: user.id, deviceId });
  let cloudRef = null;
  let logoutDuringContentError = false;
  const cloud = new KeylineCloudService({
    store,
    secrets: {
      get: async () => savedLogin,
      set: async (_, v) => { savedLogin = v; },
      delete: async () => { savedLogin = null; },
    },
    fetchImpl: async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/v1/media/status") return Response.json(dualStatus);
      if (url.pathname === "/v1/media/videos" && req.method === "POST") {
        return Response.json({ id: "vid-post-logout-1", model: "seedance-2.6", status: "queued" }, { status: 202 });
      }
      if (url.pathname === "/v1/media/music" && req.method === "POST") {
        return Response.json({ id: "mus-post-logout-1", model: "mureka-song", status: "queued" }, { status: 202 });
      }
      if (url.pathname === "/v1/media/videos/vid-err-logout") {
        return Response.json({ id: "vid-err-logout", model: "seedance-2.6", status: "completed", contentType: "video/mp4" });
      }
      if (url.pathname === "/v1/media/music/mus-err-logout") {
        return Response.json({ id: "mus-err-logout", model: "mureka-song", status: "completed", contentType: "audio/mpeg" });
      }
      if (url.pathname === "/v1/media/videos/vid-err-logout/content" || url.pathname === "/v1/media/music/mus-err-logout/content") {
        const stream = new ReadableStream({
          async start(controller) {
            if (logoutDuringContentError && cloudRef) await cloudRef.logout();
            controller.enqueue(new TextEncoder().encode(JSON.stringify({ error: "media_result_expired" })));
            controller.close();
          },
        });
        return new Response(stream, { status: 410, headers: { "content-type": "application/json" } });
      }
      if (url.pathname === "/v1/auth/logout") return Response.json({ ok: true });
      return Response.json({ error: "media_not_found" }, { status: 404 });
    },
  });
  cloudRef = cloud;
  onCleanup(() => cloud.close());
  await cloud.getValidAccessToken();
  cloud.applyServerCompatibility({ capabilities: [KEYLINE_MEDIA_VIDEO_CAPABILITY, KEYLINE_MEDIA_AUDIO_CAPABILITY] });

  const bridge = new LocalMcpBridge(store, { mediaCloud: cloud, requestApproval: async () => "approved" });
  onCleanup(() => bridge.close());

  const agent = store.workspace.upsertAgent({
    name: "Logout Guard Agent",
    executionSafetyMode: "workspace_write",
    mcpPolicy: { artifacts: true },
  });
  const issueEndpoint = async (tag, overrides = {}) => {
    const run = store.begin({
      requestId: `req-${tag}`, text: tag, channelId: DEFAULT_CHANNEL_ID, agentId: agent.id,
      connection: { provider: "compatible", model: "fixture", apiKey: "test-only", baseUrl: serverUrl },
    }, tag);
    const taskDir = join(dir, tag);
    mkdirSync(join(taskDir, "outputs"), { recursive: true });
    return bridge.issueToken({
      agent, agentId: agent.id, channelId: DEFAULT_CHANNEL_ID, runId: run.id, taskId: run.id, rootTaskId: run.id,
      role: "member", externalTrustScope: "owner", cwd: taskDir, taskDir, outputsDir: join(taskDir, "outputs"),
      mediaAccountId: cloud.getMediaAccountId(), mediaSource: "codex",
      ...overrides,
    });
  };
  const rawRpc = async (endpoint, method, params = {}) => {
    const res = await fetch(endpoint.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + endpoint.token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return await res.json();
  };

  // Part A: Eligible grant submits video & music jobs while signed in; ineligible grants are issued too
  const eligibleEp = await issueEndpoint("eligible");
  const guestEp = await issueEndpoint("ineligible-guest", { externalTrustScope: "guest" });
  const readonlyEp = await issueEndpoint("ineligible-ro", { agent: { ...agent, executionSafetyMode: "readonly" } });
  const noArtEp = await issueEndpoint("ineligible-noart", { agent: { ...agent, mcpPolicy: { artifacts: false } } });

  const vidRes = await rawRpc(eligibleEp, "tools/call", {
    name: "keyline_generate_video",
    arguments: { prompt: "海浪", model: "seedance-2.6", durationSec: 5, waitForCompletion: false },
  });
  assert.equal(JSON.parse(vidRes.result.content[0].text).jobId, "vid-post-logout-1");
  const musRes = await rawRpc(eligibleEp, "tools/call", {
    name: "keyline_generate_music",
    arguments: { prompt: "雨声钢琴", model: "mureka-song", instrumental: true, waitForCompletion: false },
  });
  assert.equal(JSON.parse(musRes.result.content[0].text).jobId, "mus-post-logout-1");

  // Sign out AFTER discovery & submission
  await cloud.logout();
  assert.equal(cloud.getMediaAccountId(), undefined);

  // 1) tools/list must NOT expose keyline_get_media_job after logout
  const listed = await rawRpc(eligibleEp, "tools/list");
  assert.equal(listed.result.tools.some((tool) => tool.name === "keyline_get_media_job"), false);

  // 2) Direct & gateway keyline_get_media_job on the eligible grant return structured auth_required (video & music)
  for (const [jobId, expectedKind] of [["vid-post-logout-1", "video"], ["mus-post-logout-1", "music"]]) {
    const directPkt = await rawRpc(eligibleEp, "tools/call", {
      name: "keyline_get_media_job",
      arguments: { jobId, waitForCompletion: false },
    });
    assert.equal(directPkt.error, undefined, `Direct post-logout poll for ${jobId} must return structured MCP error`);
    assert.equal(directPkt.result.isError, true);
    const directJson = JSON.parse(directPkt.result.content[0].text);
    assert.equal(directJson.status, "auth_required");
    assert.equal(directJson.mediaKind, expectedKind);
    assert.equal(directJson.errorCode, "auth_required");

    const gwPkt = await rawRpc(eligibleEp, "tools/call", {
      name: "keyline_toolset_exec",
      arguments: { tool: "keyline_get_media_job", input: { jobId, waitForCompletion: false } },
    });
    assert.equal(gwPkt.error, undefined, `Gateway post-logout poll for ${jobId} must return structured MCP error`);
    assert.equal(gwPkt.result.isError, true);
    const gwJson = JSON.parse(gwPkt.result.content[0].text);
    assert.equal(gwJson.status, "auth_required");
    assert.equal(gwJson.mediaKind, expectedKind);
  }

  // 2.5) P3: Unknown jobId (not in persisted store) with omitted mediaKind after logout must NOT mislabel as "music"
  for (const callPayload of [
    { name: "keyline_get_media_job", arguments: { jobId: "unknown-job-after-logout", waitForCompletion: false } },
    { name: "keyline_toolset_exec", arguments: { tool: "keyline_get_media_job", input: { jobId: "unknown-job-after-logout", waitForCompletion: false } } },
  ]) {
    const unknownPkt = await rawRpc(eligibleEp, "tools/call", callPayload);
    assert.equal(unknownPkt.error, undefined);
    assert.equal(unknownPkt.result.isError, true);
    const unknownText = unknownPkt.result.content[0].text;
    const unknownJson = JSON.parse(unknownText);
    assert.equal(unknownJson.status, "auth_required");
    assert.equal(unknownJson.errorCode, "auth_required");
    assert.equal("mediaKind" in unknownJson, false, "Unknown media job after logout must omit mediaKind instead of defaulting to music");
    const unknownRun = {
      id: "run-unknown-auth",
      status: "completed",
      createdAt: 1_000,
      updatedAt: 2_000,
      tools: [{
        id: "poll-unknown-auth",
        name: "mcp__keyline__keyline_get_media_job",
        input: JSON.stringify({ jobId: "unknown-job-after-logout" }),
        output: unknownText,
        error: unknownJson.error,
        status: "failed",
      }],
      artifacts: [],
    };
    const unknownTrace = buildRunExecutionTrace(unknownRun);
    assert.equal(unknownTrace.steps[0]?.mediaMeta?.kind, "job");
    assert.equal(
      summarizeExecutionTrace(unknownRun, unknownTrace, 2_000, { includeDuration: false }),
      "需重新登录后查询媒体进度",
    );
  }

  // 3) Generation tools after logout remain unauthorized (fallback is strictly limited to keyline_get_media_job)
  const genAfterLogout = await rawRpc(eligibleEp, "tools/call", {
    name: "keyline_generate_video",
    arguments: { prompt: "应被拒绝", waitForCompletion: false },
  });
  assert.equal(genAfterLogout.result?.isError, true, "keyline_generate_video must remain unauthorized after logout");
  assert.equal(JSON.parse(genAfterLogout.result.content[0].text).code, "policy_denied");

  // 4) Ineligible grants remain strictly blocked even on keyline_get_media_job after logout
  for (const ep of [guestEp, readonlyEp, noArtEp]) {
    const pkt = await rawRpc(ep, "tools/call", {
      name: "keyline_get_media_job",
      arguments: { jobId: "vid-post-logout-1", waitForCompletion: false },
    });
    assert.equal(pkt.result?.isError, true, "Ineligible grant must remain blocked on keyline_get_media_job");
    assert.equal(JSON.parse(pkt.result.content[0].text).code, "policy_denied");
  }

  // Part B: Logout occurring DURING HTTP 410 /content error body read returns auth_required (video & music)
  for (const [jobId, mediaKind] of [["vid-err-logout", "video"], ["mus-err-logout", "music"]]) {
    store.workspace.setWorkspaceSettingJson("keyline_cloud_state_v1", { serverUrl, user });
    savedLogin = JSON.stringify({ ...tokens, serverUrl, userId: user.id, deviceId });
    let errBodyLogoutPulled = false;
    const freshCloud = new KeylineCloudService({
      store,
      secrets: {
        get: async () => savedLogin,
        set: async (_, v) => { savedLogin = v; },
        delete: async () => { savedLogin = null; },
      },
      fetchImpl: async (input, init) => {
        const req = new Request(input, init);
        const url = new URL(req.url);
        if (url.pathname === `/v1/media/${mediaKind === "video" ? "videos" : "music"}/${jobId}`) {
          return Response.json({
            id: jobId,
            model: mediaKind === "video" ? "seedance-2.6" : "mureka-song",
            status: "completed",
            contentType: mediaKind === "video" ? "video/mp4" : "audio/mpeg",
          });
        }
        if (url.pathname === `/v1/media/${mediaKind === "video" ? "videos" : "music"}/${jobId}/content`) {
          let responseReturned = false;
          let response;
          const stream = new ReadableStream({
            async pull(controller) {
              if (errBodyLogoutPulled) return;
              errBodyLogoutPulled = true;
              assert.equal(responseReturned, true, `${mediaKind} 410 pull must only run after Response is returned`);
              assert.equal(response.bodyUsed, true, `${mediaKind} 410 logout must occur only while consuming error body`);
              assert.ok(freshCloud.getMediaAccountId(), `Session must remain active until ${mediaKind} 410 error body is consumed`);
              await freshCloud.logout();
              controller.enqueue(new TextEncoder().encode(JSON.stringify({ error: "media_result_expired" })));
              controller.close();
            },
          }, { highWaterMark: 0 });
          response = new Response(stream, { status: 410, headers: { "content-type": "application/json" } });
          assert.equal(errBodyLogoutPulled, false, `${mediaKind} 410 highWaterMark: 0 must prevent eager pull`);
          assert.equal(response.bodyUsed, false);
          responseReturned = true;
          return response;
        }
        if (url.pathname === "/v1/auth/logout") return Response.json({ ok: true });
        return Response.json({ error: "media_not_found" }, { status: 404 });
      },
    });
    onCleanup(() => freshCloud.close());
    await freshCloud.getValidAccessToken();
    freshCloud.applyServerCompatibility({ capabilities: [KEYLINE_MEDIA_VIDEO_CAPABILITY, KEYLINE_MEDIA_AUDIO_CAPABILITY] });
    const freshBridge = new LocalMcpBridge(store, { mediaCloud: freshCloud, requestApproval: async () => "approved" });
    onCleanup(() => freshBridge.close());
    const run = store.begin({
      requestId: `req-err-logout-${mediaKind}`, text: mediaKind, channelId: DEFAULT_CHANNEL_ID, agentId: agent.id,
      connection: { provider: "compatible", model: "fixture", apiKey: "test-only", baseUrl: serverUrl },
    }, mediaKind);
    const taskDir = join(dir, `err-logout-${mediaKind}`);
    mkdirSync(join(taskDir, "outputs"), { recursive: true });
    const ep = await freshBridge.issueToken({
      agent, agentId: agent.id, channelId: DEFAULT_CHANNEL_ID, runId: run.id, taskId: run.id, rootTaskId: run.id,
      role: "member", externalTrustScope: "owner", cwd: taskDir, taskDir, outputsDir: join(taskDir, "outputs"),
      mediaAccountId: freshCloud.getMediaAccountId(), mediaSource: "codex",
    });
    const pkt = await rawRpc(ep, "tools/call", {
      name: "keyline_get_media_job",
      arguments: { jobId, mediaKind, waitForCompletion: false },
    });
    assert.equal(errBodyLogoutPulled, true, `${mediaKind} handler must have consumed 410 error body`);
    assert.equal(pkt.error, undefined);
    assert.equal(pkt.result.isError, true);
    const parsed = JSON.parse(pkt.result.content[0].text);
    assert.equal(parsed.status, "auth_required", `Logout during ${mediaKind} 410 error body read must return auth_required`);
    assert.equal(parsed.errorCode, "auth_required");
  }
});

test("async video and music poll timeouts return retryable poll_unavailable without mutating persisted jobs, while run abort still throws cancellation", async t => {
  const mp4 = makeMinimalMp4("timeout-video");
  const mp3 = makeMinimalMp3("timeout-music");
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-media-poll-timeout-");
  const store = new AgentStore(join(dir, "profile"));
  onCleanup(() => store.close());

  const dualStatus = {
    supported: true,
    enabled: false,
    capability: KEYLINE_MEDIA_CAPABILITY,
    capabilities: [KEYLINE_MEDIA_VIDEO_CAPABILITY, KEYLINE_MEDIA_AUDIO_CAPABILITY],
    model: "seedream",
    sizes: [],
    defaultSize: "2048x2048",
    costTokens: 0,
    images: { enabled: false, defaultModel: null, models: [] },
    videos: {
      enabled: true,
      defaultModel: "seedance-2.6",
      models: [{
        id: "seedance-2.6",
        aliases: [],
        displayName: "Seedance 2.6",
        kind: "video",
        aspectRatios: ["16:9"],
        defaultAspectRatio: "16:9",
        resolutions: ["720p"],
        defaultResolution: "720p",
        durationSec: { min: 4, max: 12, default: 5 },
        maxPromptLength: 4000,
      }],
    },
    music: {
      enabled: true,
      defaultModel: "mureka-song",
      models: [{
        id: "mureka-song",
        aliases: [],
        displayName: "Mureka Song",
        kind: "music",
        async: true,
        supportsLyrics: true,
        supportsInstrumental: true,
        maxPromptLength: 4000,
        maxLyricsLength: 8000,
        outputFormats: ["audio/mpeg"],
        defaultOutputFormat: "audio/mpeg",
      }],
    },
    speech: { enabled: false, defaultModel: null, models: [] },
  };

  let videoCreates = 0;
  let musicCreates = 0;
  let videoMode = "stall_status_body";
  let musicMode = "stall_status_body";
  let currentPollTimeoutMs = 150;
  let onVideoStatusStall = null;

  const makeStallingStream = (signal) => new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("{\"id\":\"stalled\""));
      const onAbort = () => controller.error(signal?.reason ?? new Error("aborted"));
      if (signal?.aborted) {
        onAbort();
      } else {
        signal?.addEventListener("abort", onAbort, { once: true });
      }
    },
  });

  store.workspace.setWorkspaceSettingJson("keyline_cloud_state_v1", { serverUrl, user });
  let savedLogin = JSON.stringify({ ...tokens, serverUrl, userId: user.id, deviceId });
  const cloud = new KeylineCloudService({
    store,
    secrets: {
      get: async () => savedLogin,
      set: async (_, v) => { savedLogin = v; },
      delete: async () => { savedLogin = null; },
    },
    fetchImpl: async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/v1/media/status") return Response.json(dualStatus);
      if (url.pathname === "/v1/media/videos" && req.method === "POST") {
        videoCreates += 1;
        return Response.json({ id: `vid-to-${videoCreates}`, model: "seedance-2.6", status: "queued" }, { status: 202 });
      }
      if (url.pathname === "/v1/media/music" && req.method === "POST") {
        musicCreates += 1;
        return Response.json({ id: `mus-to-${musicCreates}`, model: "mureka-song", status: "queued" }, { status: 202 });
      }
      if (url.pathname === "/v1/media/videos/vid-to-1") {
        if (videoMode === "stall_status_body") {
          onVideoStatusStall?.();
          return new Response(makeStallingStream(init?.signal), { status: 200, headers: { "content-type": "application/json" } });
        }
        return Response.json({
          id: "vid-to-1", model: "seedance-2.6", status: "completed",
          contentType: "video/mp4", sizeBytes: mp4.length, durationSec: 5, aspectRatio: "16:9", resolution: "720p",
        });
      }
      if (url.pathname === "/v1/media/videos/vid-to-1/content") {
        if (videoMode === "stall_content") {
          return new Response(makeStallingStream(init?.signal), { status: 200, headers: { "content-type": "video/mp4" } });
        }
        return new Response(mp4, { headers: { "content-type": "video/mp4" } });
      }
      if (url.pathname === "/v1/media/music/mus-to-1") {
        if (musicMode === "stall_status_body") {
          return new Response(makeStallingStream(init?.signal), { status: 200, headers: { "content-type": "application/json" } });
        }
        return Response.json({
          id: "mus-to-1", model: "mureka-song", status: "completed",
          contentType: "audio/mpeg", sizeBytes: mp3.length, durationSec: 30,
        });
      }
      if (url.pathname === "/v1/media/music/mus-to-1/content") {
        if (musicMode === "stall_content") {
          return new Response(makeStallingStream(init?.signal), { status: 200, headers: { "content-type": "audio/mpeg" } });
        }
        return new Response(mp3, { headers: { "content-type": "audio/mpeg" } });
      }
      return Response.json({ error: "media_not_found" }, { status: 404 });
    },
  });
  onCleanup(() => cloud.close());
  await cloud.getValidAccessToken();
  cloud.applyServerCompatibility({ capabilities: [KEYLINE_MEDIA_VIDEO_CAPABILITY, KEYLINE_MEDIA_AUDIO_CAPABILITY] });

  const abortByRun = new Map();
  const bridge = new LocalMcpBridge(store, {
    mediaCloud: cloud,
    get mediaPollTimeoutMs() {
      return currentPollTimeoutMs;
    },
    getRunAbortSignal: (runId) => abortByRun.get(runId)?.signal,
    requestApproval: async () => "approved",
  });
  onCleanup(() => bridge.close());

  const agent = store.workspace.upsertAgent({
    name: "Timeout Media Agent",
    executionSafetyMode: "workspace_write",
    mcpPolicy: { artifacts: true },
  });
  const sharedTaskId = "matter-poll-timeout";
  const run = store.begin({
    requestId: "req-poll-timeout", text: "超时恢复测试", channelId: DEFAULT_CHANNEL_ID, agentId: agent.id,
    connection: { provider: "compatible", model: "fixture", apiKey: "test-only", baseUrl: serverUrl },
  }, "超时恢复测试");
  const taskDir = join(dir, "timeout-run");
  mkdirSync(join(taskDir, "outputs"), { recursive: true });
  const endpoint = await bridge.issueToken({
    agent, agentId: agent.id, channelId: DEFAULT_CHANNEL_ID, runId: run.id, taskId: sharedTaskId, rootTaskId: sharedTaskId,
    role: "member", externalTrustScope: "owner", cwd: taskDir, taskDir, outputsDir: join(taskDir, "outputs"),
    mediaAccountId: cloud.getMediaAccountId(), mediaSource: "codex",
  });

  const rawCall = async (name, toolArgs) => {
    const res = await fetch(endpoint.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + endpoint.token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: toolArgs } }),
    });
    return await res.json();
  };

  // Submit initial video & music jobs
  const vSub = JSON.parse((await rawCall("keyline_generate_video", {
    prompt: "星海延时", model: "seedance-2.6", durationSec: 5, waitForCompletion: false,
  })).result.content[0].text);
  assert.equal(vSub.jobId, "vid-to-1");
  const mSub = JSON.parse((await rawCall("keyline_generate_music", {
    prompt: "轻盈钢琴", model: "mureka-song", instrumental: true, waitForCompletion: false,
  })).result.content[0].text);
  assert.equal(mSub.jobId, "mus-to-1");

  // 1) Status body timeout on video & music -> structured retryable poll_unavailable (errorCode: media_poll_timeout)
  for (const [jobId, mediaKind] of [["vid-to-1", "video"], ["mus-to-1", "music"]]) {
    const pkt = await rawCall("keyline_get_media_job", { jobId, waitForCompletion: false });
    assert.equal(pkt.error, undefined, `${mediaKind} poll timeout must return structured MCP error, not raw AbortError`);
    assert.equal(pkt.result.isError, true);
    const parsed = JSON.parse(pkt.result.content[0].text);
    assert.equal(parsed.status, "poll_unavailable");
    assert.equal(parsed.retryable, true);
    assert.equal(parsed.mediaKind, mediaKind);
    assert.equal(parsed.errorCode, "media_poll_timeout");
  }

  // 2) Content download timeout on video & music -> structured retryable poll_unavailable
  videoMode = "stall_content";
  musicMode = "stall_content";
  for (const [jobId, mediaKind] of [["vid-to-1", "video"], ["mus-to-1", "music"]]) {
    const pkt = await rawCall("keyline_get_media_job", { jobId, waitForCompletion: false });
    assert.equal(pkt.error, undefined, `${mediaKind} download timeout must return structured MCP error`);
    assert.equal(pkt.result.isError, true);
    const parsed = JSON.parse(pkt.result.content[0].text);
    assert.equal(parsed.status, "poll_unavailable");
    assert.equal(parsed.retryable, true);
    assert.equal(parsed.mediaKind, mediaKind);
    assert.equal(parsed.errorCode, "media_poll_timeout");
  }

  // 3) User/run abort via getRunAbortSignal still surfaces cancellation (not poll_unavailable)
  videoMode = "stall_status_body";
  currentPollTimeoutMs = 2_000;
  const runAc = new AbortController();
  abortByRun.set(run.id, runAc);
  onVideoStatusStall = () => {
    onVideoStatusStall = null;
    setTimeout(() => runAc.abort(new Error("user_cancelled_run")), 15);
  };
  const cancelledPkt = await rawCall("keyline_get_media_job", { jobId: "vid-to-1", waitForCompletion: false });
  assert.ok(cancelledPkt.error, "Run cancellation must still throw abort error rather than poll_unavailable");
  abortByRun.delete(run.id);

  // 4) Persisted jobs remained intact through all timeouts & cancel; same-params retries recover originals with ZERO duplicate creations
  videoMode = "ready";
  musicMode = "ready";
  currentPollTimeoutMs = 5_000;
  const vidDone = JSON.parse((await rawCall("keyline_generate_video", {
    prompt: "星海延时", model: "seedance-2.6", durationSec: 5, waitForCompletion: true, waitSec: 5,
  })).result.content[0].text);
  assert.equal(videoCreates, 1, "Video retry after poll timeout must reuse original job without duplicate creation");
  assert.equal(vidDone.jobId, "vid-to-1");
  assert.equal(vidDone.status, "completed");

  const musDone = JSON.parse((await rawCall("keyline_generate_music", {
    prompt: "轻盈钢琴", model: "mureka-song", instrumental: true, waitForCompletion: true, waitSec: 5,
  })).result.content[0].text);
  assert.equal(musicCreates, 1, "Music retry after poll timeout must reuse original job without duplicate creation");
  assert.equal(musDone.jobId, "mus-to-1");
  assert.equal(musDone.status, "completed");
});
