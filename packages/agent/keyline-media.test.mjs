import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import {
  KEYLINE_MEDIA_CAPABILITY,
  KEYLINE_MEDIA_CATALOG_CAPABILITY,
  KEYLINE_MEDIA_VIDEO_CAPABILITY,
  KeylineCloudService,
} from "./keyline-cloud.ts";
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
