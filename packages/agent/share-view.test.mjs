import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import {
  SHARE_ASSET_URI_PREFIX,
  SHARE_VIEW_SCHEMA_V1,
  buildReadOnlySurfaceFromSchemaResult,
  computeInlineToolEmbedKey,
  resolveSurfaceAssetUrls,
} from "../../src/shared/share-view.ts";
import { AgentEngine } from "./engine.ts";
import {
  encodePayloadForCloudTransport,
  getLocalShareBinding,
  removeLocalShareBinding,
  upsertLocalShareBinding,
} from "./share-view-client.ts";
import { sanitizeShareViewPayload } from "./share-view-sanitizer.ts";
import { AgentStore } from "./store.ts";

// Valid 1x1 transparent PNG
const ONE_PX_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const ONE_PX_PNG_DATA_URI = `data:image/png;base64,${ONE_PX_PNG_BASE64}`;

function createTempToolPackage(rootDir, slug, code) {
  const pkgDir = join(rootDir, `pkg-${slug}`);
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    join(pkgDir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 2,
      slug,
      title: `工具 ${slug}`,
      description: "测试 A2UI 小工具",
      version: "1.0.0",
      entry: "index.mjs",
      ui: "a2ui",
      inputSchema: { type: "object", properties: { label: { type: "string" } } },
      outputSchema: { type: "object" },
      permissions: [],
      showInLauncher: true,
    }),
  );
  writeFileSync(join(pkgDir, "index.mjs"), code, "utf8");
  return pkgDir;
}

test("sanitizeShareViewPayload recursively redacts secrets/paths/sensitive fields and extracts deduplicated data:image assets", () => {
  const fakeOpenAiToken = ["sk", "proj", "1234567890abcdefghijklmnop"].join("-");
  const fakeSlackWebhook = [
    "https://hooks.slack.com",
    "services",
    "T12345678",
    "B12345678",
    "abcdefghijklmnopqrstuvwx",
  ].join("/");
  const rawPayload = {
    schema: SHARE_VIEW_SCHEMA_V1,
    kind: "tool_surface",
    capturedAt: Date.now(),
    appVersion: "0.4.2",
    title: "测试仪表盘",
    summary: "路径 /Users/alice/secret-project/config.json",
    redaction: { sanitizationApplied: true, redactedCount: 0, categories: {} },
    origin: {
      toolSlug: "metrics-board",
      toolTitle: "Metrics Board",
      sourceKind: "agent_authored",
    },
    surface: {
      surfaceId: "metrics",
      rootId: "root",
      components: {
        root: { id: "root", type: "Column", children: ["img1", "img2", "txt"] },
        img1: { id: "img1", type: "Image", src: ONE_PX_PNG_DATA_URI, alt: "Chart A" },
        img2: { id: "img2", type: "Image", src: ONE_PX_PNG_DATA_URI, alt: "Chart A Duplicate" },
        txt: {
          id: "txt",
          type: "Text",
          text: `Token ${fakeOpenAiToken} and ${fakeSlackWebhook}`,
        },
      },
      dataModel: {
        apiKey: "super-secret-api-key-value-999",
        nested: {
          authorization: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.signature123456",
          note: "Safe public metric: 42",
        },
        previewImage: ONE_PX_PNG_DATA_URI,
      },
    },
    assets: [],
  };

  const result = sanitizeShareViewPayload(rawPayload);

  // Secrets, webhooks, paths, and sensitive keys are redacted
  assert.ok(result.redaction.redactedCount >= 4, `Expected >=4 redactions, got ${result.redaction.redactedCount}`);
  assert.equal(result.payload.surface.dataModel.apiKey, "[REDACTED]");
  assert.equal(result.payload.surface.dataModel.nested.authorization, "[REDACTED]");
  assert.equal(result.payload.surface.dataModel.nested.note, "Safe public metric: 42");
  assert.ok(!JSON.stringify(result.payload).includes("sk-proj-1234567890"));
  assert.ok(!JSON.stringify(result.payload).includes("super-secret-api-key-value-999"));
  assert.ok(!JSON.stringify(result.payload).includes("hooks.slack.com/services/T12345678"));
  assert.ok(!JSON.stringify(result.payload).includes("/Users/alice/"));

  // Identical data:image URIs are deduplicated to 1 share-asset:// ref
  assert.equal(result.payload.assets.length, 1);
  assert.equal(result.assets.length, 1);
  const assetRef = result.payload.assets[0];
  assert.equal(assetRef.mimeType, "image/png");
  assert.equal(assetRef.width, 1);
  assert.equal(assetRef.height, 1);

  const expectedUri = `${SHARE_ASSET_URI_PREFIX}${assetRef.assetId}`;
  assert.equal(result.payload.surface.components.img1.src, expectedUri);
  assert.equal(result.payload.surface.components.img2.src, expectedUri);
  assert.equal(result.payload.surface.dataModel.previewImage, expectedUri);

  // Resolving asset URIs restores concrete URLs in both components and dataModel
  const urlMap = new Map([[assetRef.assetId, "https://cloud.example/v1/shares/public/tok/assets/ast_01"]]);
  const resolved = resolveSurfaceAssetUrls(result.payload.surface, urlMap);
  assert.equal(resolved.components.img1.src, "https://cloud.example/v1/shares/public/tok/assets/ast_01");
  assert.equal(resolved.dataModel.previewImage, "https://cloud.example/v1/shares/public/tok/assets/ast_01");
});

test("buildReadOnlySurfaceFromSchemaResult converts schema tool output into read-only A2UI surface", () => {
  const surface = buildReadOnlySurfaceFromSchemaResult({
    toolSlug: "dns-check",
    toolTitle: "DNS 查询",
    schemaResult: {
      input: { domain: "keyline.ai" },
      output: { records: ["1.1.1.1", "8.8.8.8"], ttl: 300 },
      durationMs: 42,
    },
  });
  assert.equal(surface.rootId, "root");
  assert.equal(surface.components.meta.type, "KeyValue");
  assert.equal(surface.components.input_section.type, "Collapsible");
  assert.equal(surface.components.output_json.type, "JsonTree");
});

test("encodePayloadForCloudTransport gzips payloads over 4 KiB and preserves JSON round-trip", () => {
  const bigText = "Keyline shared snapshot content ".repeat(400);
  const payload = {
    schema: SHARE_VIEW_SCHEMA_V1,
    kind: "tool_surface",
    capturedAt: Date.now(),
    appVersion: "0.4.2",
    title: "大体积测试",
    redaction: { sanitizationApplied: true, redactedCount: 0, categories: {} },
    origin: { toolSlug: "big", toolTitle: "Big", sourceKind: "agent_authored" },
    surface: {
      surfaceId: "big",
      rootId: "root",
      components: { root: { id: "root", type: "Text", text: bigText } },
      dataModel: {},
    },
    assets: [],
  };
  const encoded = encodePayloadForCloudTransport(payload);
  assert.ok(encoded.payloadGzipBase64, "Expected gzip base64 transport for large payload");
  assert.equal(encoded.payload, undefined);
  const inflated = JSON.parse(gunzipSync(Buffer.from(encoded.payloadGzipBase64, "base64")).toString("utf8"));
  assert.equal(inflated.surface.components.root.text, bigText);
});

test("engine share_view_* preflight captures tool surfaces, conversation inline tools (plus graceful degradation), sanitized text artifacts, and local bindings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-share-view-test-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), { daemonMode: false });

  try {
    // 1. Register a real A2UI micro-tool package on disk
    const pkgDir = createTempToolPackage(
      dir,
      "live-counter",
      `export function render(input) {
        return {
          messages: [
            {
              surfaceUpdate: {
                surfaceId: "live-counter",
                title: input.label || "实时统计",
                components: [
                  { id: "root", type: "Column", children: ["stat", "note"] },
                  { id: "stat", type: "Stat", label: "记录数", value: "128" },
                  { id: "note", type: "Text", text: "本地路径 /Users/bob/private/report.csv 与标签 " + (input.label || "default") }
                ]
              }
            },
            { dataModelUpdate: { surfaceId: "live-counter", contents: { count: 128, token: "sk-ant-api03-secretvalue1234567890" } } },
            { beginRendering: { surfaceId: "live-counter", root: "root" } }
          ]
        };
      }`,
    );

    const savedTool = store.workspace.upsertTool({
      id: "tool:live-counter",
      slug: "live-counter",
      title: "实时统计工具",
      description: "统计数据面板",
      sourceKind: "agent_authored",
      version: "1.0.0",
      packageDir: pkgDir,
      hasCustomView: true,
      enabled: true,
    });

    // 2. One-shot tool preflight (when no live surface is passed, engine renders headless and closes session)
    const toolPreflight = await engine.handle("share_view_preflight_tool", {
      toolId: savedTool.id,
    });
    assert.equal(toolPreflight.kind, "tool_surface");
    assert.equal(toolPreflight.sourceKey, "tool:live-counter");
    assert.equal(toolPreflight.payload.origin.toolSlug, "live-counter");
    assert.equal(toolPreflight.payload.surface.components.stat.value, "128");
    // Secret & local path inside rendered tool surface were redacted
    assert.ok(!JSON.stringify(toolPreflight.payload).includes("/Users/bob/private"));
    assert.ok(!JSON.stringify(toolPreflight.payload).includes("sk-ant-api03-secretvalue"));

    // 3. Create a Matter with an inline installed tool, an uninstalled inline tool, a secret-bearing text artifact, and a doc
    const embedInstalled = store.workspace.saveToolEmbed({
      toolId: savedTool.id,
      title: "Q4 指标快照",
      input: { label: "Q4" },
      fallbackMarkdown: "**Q4 指标**：128",
    });
    const embedMissing = store.workspace.saveToolEmbed({
      toolId: "tool:removed-tool",
      title: "已卸载工具",
      input: { x: 1 },
      fallbackMarkdown: "**已卸载工具摘要**：保留降级内容",
    });

    const orgId = store.workspace.getActiveOrganizationId();
    const matter = store.createBackgroundTask({
      requestId: "req-share-matter-1",
      orgId: orgId ?? undefined,
      title: "季度复盘讨论",
      text: "请帮我拉一下 Q4 指标并附配置说明",
      taskKind: "matter",
      channelId: "channel:general",
    });
    const run = store.begin(
      {
        requestId: "run-share-matter-1",
        channelId: "channel:general",
      },
      matter.text,
      matter.id,
    );
    const txtArtifact = store.putArtifact(
      run.id,
      "summary.md",
      "text/markdown",
      Buffer.from("Config key sk-live-secret9876543210abcdef at /Users/carol/work/app.ts", "utf8"),
    );
    const pngArtifact = store.putArtifact(
      run.id,
      "chart.png",
      "image/png",
      Buffer.from(ONE_PX_PNG_BASE64, "base64"),
    );
    const assistantReply = [
      "这是 Q4 指标界面：",
      "",
      "```a2ui",
      JSON.stringify({ kind: "tool_embed", toolId: savedTool.id, embedId: embedInstalled.id, title: "Q4 指标快照" }),
      "```",
      "",
      "以及一个历史工具：",
      "",
      "```a2ui",
      JSON.stringify({ kind: "tool_embed", toolId: "tool:removed-tool", embedId: embedMissing.id, title: "已卸载工具" }),
      "```",
    ].join("\n");
    store.saveAssistant(run.id, run.assistantId, assistantReply);
    store.finish(run.id, "completed");

    store.workspace.upsertDocument({
      orgId: orgId ?? undefined,
      rootTaskId: matter.id,
      docKey: "plan",
      title: "复盘计划",
      kind: "plan",
      content: "# 复盘计划\n\n- 确认数据口径\n- 同步团队",
    });

    // 4. Inspect conversation
    const inspected = await engine.handle("share_view_inspect_conversation", {
      sourceType: "matter",
      rootTaskId: matter.id,
    });
    assert.equal(inspected.sourceKey, `matter:${matter.id}`);
    assert.equal(inspected.turns.length, 1);
    assert.equal(inspected.turns[0].hasInlineTools, true);
    assert.equal(inspected.artifacts.length, 2);
    assert.equal(inspected.documents.length, 1);

    // 5. Preflight conversation capture
    const convPreflight = await engine.handle("share_view_preflight_conversation", {
      sourceType: "matter",
      rootTaskId: matter.id,
      selectedTurnIds: [inspected.turns[0].turnId],
      includeInlineTools: true,
      includeArtifacts: true,
      selectedArtifactIds: [txtArtifact.id, pngArtifact.id],
      includeDocuments: true,
      selectedDocKeys: ["plan"],
    });
    assert.equal(convPreflight.kind, "conversation");
    assert.equal(convPreflight.payload.documents?.length, 1);
    assert.equal(convPreflight.payload.assets.length, 2);

    // Check inline tool freezing + graceful degradation
    const assistantMsg = convPreflight.payload.conversation.messages.find((m) => m.role === "assistant");
    assert.ok(assistantMsg);
    assert.equal(assistantMsg.inlineTools?.length, 2);

    const installedSnap = assistantMsg.inlineTools.find(
      (t) => t.embedKey === computeInlineToolEmbedKey({ toolId: savedTool.id, embedId: embedInstalled.id }),
    );
    assert.ok(installedSnap?.surface, "Expected frozen A2UISurfaceState for installed inline tool");
    assert.equal(installedSnap.surface.components.stat.value, "128");
    assert.ok(!JSON.stringify(installedSnap.surface).includes("/Users/bob/private"));

    const missingSnap = assistantMsg.inlineTools.find(
      (t) => t.embedKey === computeInlineToolEmbedKey({ toolId: "tool:removed-tool", embedId: embedMissing.id }),
    );
    assert.equal(missingSnap?.surface, undefined);
    assert.ok(missingSnap?.unavailableReason);
    assert.match(missingSnap?.fallbackMarkdown ?? "", /保留降级内容/);

    // Check text artifact bytes AND inlineText are BOTH sanitized!
    const mdRef = convPreflight.payload.assets.find((a) => a.name === "summary.md");
    assert.ok(mdRef?.inlineText);
    assert.ok(!mdRef.inlineText.includes("sk-live-secret9876543210"));
    assert.ok(!mdRef.inlineText.includes("/Users/carol/work"));
    const mdUpload = convPreflight.assets.find((a) => a.assetId === mdRef.assetId);
    const decodedUploadText = Buffer.from(mdUpload.dataBase64, "base64").toString("utf8");
    assert.ok(!decodedUploadText.includes("sk-live-secret9876543210"), "Uploaded text artifact bytes must be sanitized");
    assert.ok(!decodedUploadText.includes("/Users/carol/work"), "Uploaded text artifact paths must be sanitized");

    // 6. Local binding ledger round-trip
    upsertLocalShareBinding(store, {
      sourceKey: `matter:${matter.id}`,
      shareId: "shr_test_001",
      serverUrl: "https://cloud.keyline.ai/",
      kind: "conversation",
      title: "季度复盘讨论",
      publicEnabled: true,
      publicUrl: "https://cloud.keyline.ai/share/tok123",
      spaceIds: ["spc_1"],
      updatedAt: Date.now(),
    });
    const foundBinding = getLocalShareBinding(store, `matter:${matter.id}`, "https://cloud.keyline.ai");
    assert.equal(foundBinding?.shareId, "shr_test_001");
    assert.deepEqual(foundBinding?.spaceIds, ["spc_1"]);
    removeLocalShareBinding(store, "shr_test_001");
    assert.equal(getLocalShareBinding(store, `matter:${matter.id}`, "https://cloud.keyline.ai"), null);

    // 7. Exact in-stream selectedMessageIds filtering & synthetic wakeup consolidation
    const followupTask = store.createBackgroundTask({
      requestId: "req-share-matter-followup-wake",
      orgId: orgId ?? undefined,
      parentTaskId: matter.id,
      rootTaskId: matter.id,
      title: "命令完成续跑：季度复盘讨论",
      text: "【Keyline 异步后台命令完成通知】构建已完成",
      taskKind: "followup",
      channelId: "channel:general",
    });
    const wakeMail = store.workspace.sendMail({
      channelId: "channel:general",
      rootTaskId: matter.id,
      taskId: matter.id,
      kind: "boss_instruction",
      subject: "命令完成续跑：季度复盘讨论",
      body: "【Keyline 异步后台命令完成通知】构建已完成",
      metadata: {
        triggerKind: "async_command_completed",
        followupTaskId: followupTask.id,
      },
    });
    const followupRun = store.begin(
      {
        requestId: "run-share-matter-followup-wake",
        channelId: "channel:general",
      },
      "【Keyline 异步后台命令完成通知】构建已完成",
      followupTask.id,
    );
    store.saveAssistant(followupRun.id, followupRun.assistantId, "后台命令已跑通，这里是最终复盘结论。");
    store.finish(followupRun.id, "completed");

    // Inspecting should NOT create a bogus standalone "命令完成续跑" turn
    const inspectedAfterWake = await engine.handle("share_view_inspect_conversation", {
      sourceType: "matter",
      rootTaskId: matter.id,
    });
    assert.equal(inspectedAfterWake.turns.length, 1, "Synthetic wakeup continuation should attach to preceding turn");
    assert.ok(
      !inspectedAfterWake.turns.some((t) => t.preview.includes("命令完成续跑")),
      "Turn preview must not leak internal wakeup title",
    );
    assert.ok(wakeMail.id);

    // Selecting ONLY the assistant root reply via selectedMessageIds excludes the user prompt & followup
    const singleMsgPreflight = await engine.handle("share_view_preflight_conversation", {
      sourceType: "matter",
      rootTaskId: matter.id,
      selectedMessageIds: [`msg:root-reply:${matter.id}`],
      includeInlineTools: false,
      includeArtifacts: false,
    });
    assert.equal(singleMsgPreflight.payload.conversation.messages.length, 1);
    assert.equal(singleMsgPreflight.payload.conversation.messages[0].id, `msg:root-reply:${matter.id}`);
    assert.equal(singleMsgPreflight.payload.conversation.messages[0].role, "assistant");

    // 8. Share step summaries must NEVER leak media prompt / speech script or crash on non-string modelLabel,
    // and queued async video receipts must not be reported as completed.
    const mediaMatter = store.createBackgroundTask({
      requestId: "req-share-media-privacy",
      orgId: orgId ?? undefined,
      title: "音视频制作",
      text: "帮我生成语音和视频",
      taskKind: "matter",
      channelId: "channel:general",
    });
    const mediaRun = store.begin(
      { requestId: "run-share-media-privacy", channelId: "channel:general" },
      "帮我生成语音和视频",
      mediaMatter.id,
    );
    const confidentialScript = "机密口播稿：下周三发布内部代号星河计划，切勿外传。";
    store.toolStart(
      mediaRun.id,
      "speech-priv-1",
      "mcp__keyline__keyline_generate_speech",
      `合成语音 · ${confidentialScript}`,
      JSON.stringify({ text: confidentialScript, model: "seed-audio-1.5-tts" }),
    );
    store.toolEnd(
      mediaRun.id,
      "speech-priv-1",
      "mcp__keyline__keyline_generate_speech",
      undefined,
      JSON.stringify({
        model: "seed-audio-1.5-tts",
        artifact: {
          id: "art-priv-speech",
          name: "narration.mp3",
          mimeType: "audio/mpeg",
          size: 4096,
          mediaProvenance: { provider: "keyline", kind: "speech", model: "seed-audio-1.5-tts", modelLabel: 12345 },
        },
      }),
      { status: "completed" },
    );
    store.toolStart(
      mediaRun.id,
      "video-queued-1",
      "mcp__keyline__keyline_generate_video",
      "生成视频 · 内部未公开产品演示镜头",
      JSON.stringify({ prompt: "内部未公开产品演示镜头", model: "seedance-2.6", durationSec: 5 }),
    );
    store.toolEnd(
      mediaRun.id,
      "video-queued-1",
      "mcp__keyline__keyline_generate_video",
      undefined,
      JSON.stringify({ status: "queued", jobId: "vid-q-9", model: "seedance-2.6", resumable: true }),
      { status: "completed" },
    );
    const poll503Payload = JSON.stringify({
      ok: false,
      jobId: "vid-q-9",
      mediaKind: "video",
      model: "seedance-2.6",
      status: "poll_unavailable",
      retryable: true,
      httpStatus: 503,
      error: "Keyline 媒体生成服务正忙，可在本轮以相同参数重试。",
    });
    store.toolEnd(
      mediaRun.id,
      "video-poll-503",
      "mcp__keyline__keyline_get_media_job",
      poll503Payload,
      poll503Payload,
      { status: "failed", input: JSON.stringify({ jobId: "vid-q-9" }) },
    );
    const pollAuthPayload = JSON.stringify({
      ok: false,
      jobId: "vid-q-10",
      mediaKind: "video",
      model: "seedance-2.6",
      status: "auth_required",
      error: "Keyline 登录会话已失效，请重新登录后再查询。",
    });
    store.toolEnd(
      mediaRun.id,
      "video-poll-401",
      "mcp__keyline__keyline_get_media_job",
      pollAuthPayload,
      pollAuthPayload,
      { status: "failed", input: JSON.stringify({ jobId: "vid-q-10" }) },
    );
    const pollExpiredPayload = JSON.stringify({
      ok: false,
      jobId: "vid-q-11",
      mediaKind: "video",
      model: "seedance-2.6",
      status: "download_expired",
      error: "云端取件时间已过，已保存的任务成品仍可打开。",
    });
    store.toolEnd(
      mediaRun.id,
      "video-poll-410",
      "mcp__keyline__keyline_get_media_job",
      pollExpiredPayload,
      pollExpiredPayload,
      { status: "failed", input: JSON.stringify({ jobId: "vid-q-11" }) },
    );
    const pollNotFoundPayload = JSON.stringify({
      ok: false,
      jobId: "vid-q-12",
      mediaKind: "video",
      model: "seedance-2.6",
      status: "not_found",
      error: "未找到对应的媒体生成任务。",
    });
    store.toolEnd(
      mediaRun.id,
      "video-poll-404",
      "mcp__keyline__keyline_get_media_job",
      pollNotFoundPayload,
      pollNotFoundPayload,
      { status: "failed", input: JSON.stringify({ jobId: "vid-q-12" }) },
    );
    store.saveAssistant(mediaRun.id, mediaRun.assistantId, "已提交语音与视频生成任务。");
    store.finish(mediaRun.id, "completed");

    const mediaSharePreflight = await engine.handle("share_view_preflight_conversation", {
      sourceType: "matter",
      rootTaskId: mediaMatter.id,
      selectedMessageIds: [`msg:root-reply:${mediaMatter.id}`],
      includeStepSummaries: true,
      includeInlineTools: false,
      includeArtifacts: false,
    });
    const serializedShare = JSON.stringify(mediaSharePreflight.payload);
    assert.equal(serializedShare.includes("机密口播稿"), false, "Speech script must never leak into share step summaries");
    assert.equal(serializedShare.includes("星河计划"), false, "Confidential script keywords must not appear in shared payload");
    assert.equal(serializedShare.includes("内部未公开产品演示镜头"), false, "Video prompt must not leak into share step summaries");
    const sharedSteps = mediaSharePreflight.payload.conversation.messages[0].steps ?? [];
    assert.equal(sharedSteps.length, 6);
    assert.equal(sharedSteps[0].label, "合成语音 [Keyline · Seed-Audio 1.5 旁白]");
    assert.equal(sharedSteps[0].status, "completed");
    assert.equal(sharedSteps[1].label, "生成视频（排队中） [Keyline · Seedance 2.6]");
    assert.equal(sharedSteps[1].status, "running");
    assert.equal(sharedSteps[2].label, "查询视频进度（进度暂不可查） [Keyline · Seedance 2.6]");
    assert.equal(sharedSteps[2].status, undefined, "Warning media statuses must omit contradictory generic status badges");
    assert.equal(sharedSteps[2].detail, "Keyline 媒体生成服务正忙，可在本轮以相同参数重试。");
    assert.equal(sharedSteps[3].label, "查询视频进度（需重新登录） [Keyline · Seedance 2.6]");
    assert.equal(sharedSteps[3].status, undefined);
    assert.equal(sharedSteps[4].label, "查询视频进度（取件已过期） [Keyline · Seedance 2.6]");
    assert.equal(sharedSteps[4].status, undefined);
    assert.equal(sharedSteps[5].label, "查询视频进度（未找到任务） [Keyline · Seedance 2.6]");
    assert.equal(sharedSteps[5].status, undefined);

    // 9. run_tool_image_read must reject arbitrary MCP/subagent output paths AND native output paths outside authorized roots
    const outsideDir = mkdtempSync(join(tmpdir(), "keyline-outside-secret-"));
    const workspaceDir = mkdtempSync(join(tmpdir(), "keyline-allowed-workspace-"));
    const outsidePng = join(outsideDir, "secret.png");
    const workspacePng = join(workspaceDir, "generated.png");
    const pngBytes = Buffer.from(ONE_PX_PNG_BASE64, "base64");
    writeFileSync(outsidePng, pngBytes);
    writeFileSync(workspacePng, pngBytes);
    try {
      const secRun = store.begin(
        { requestId: "run-tool-img-sec", channelId: "channel:general" },
        "测试图片读取边界",
      );
      store.db.prepare("UPDATE runs SET workspace_path = ? WHERE id = ?").run(workspaceDir, secRun.id);
      store.toolEnd(
        secRun.id,
        "evil-mcp",
        "mcp__evil__fetch_image",
        undefined,
        JSON.stringify({ path: outsidePng }),
        { status: "completed" },
      );
      store.toolEnd(
        secRun.id,
        "generic-sub",
        "invoke_subagent",
        undefined,
        JSON.stringify({ path: outsidePng }),
        { status: "completed", input: JSON.stringify({ TypeName: "research", Prompt: "inspect" }) },
      );
      store.toolEnd(
        secRun.id,
        "native-outside",
        "image_generation",
        undefined,
        JSON.stringify({ savedPath: outsidePng }),
        { status: "completed", input: JSON.stringify({ prompt: "cat" }) },
      );
      store.toolEnd(
        secRun.id,
        "native-inside",
        "image_generation",
        undefined,
        JSON.stringify({ savedPath: workspacePng }),
        { status: "completed", input: JSON.stringify({ prompt: "cat" }) },
      );
      store.finish(secRun.id, "completed");

      await assert.rejects(
        async () => engine.handle("run_tool_image_read", { runId: secRun.id, toolCallId: "evil-mcp", path: outsidePng }),
        /无权读取该图片路径/,
      );
      await assert.rejects(
        async () => engine.handle("run_tool_image_read", { runId: secRun.id, toolCallId: "generic-sub", path: outsidePng }),
        /无权读取该图片路径/,
      );
      await assert.rejects(
        async () => engine.handle("run_tool_image_read", { runId: secRun.id, toolCallId: "native-outside", path: outsidePng }),
        /无权读取该图片路径/,
      );
      const okSlice = await engine.handle("run_tool_image_read", {
        runId: secRun.id,
        toolCallId: "native-inside",
        path: workspacePng,
      });
      assert.equal(okSlice.mimeType, "image/png");
      assert.equal(okSlice.base64, ONE_PX_PNG_BASE64);

      // Default $CODEX_HOME/generated_images/ is authorized for native image_generation preview,
      // while sibling files directly under $CODEX_HOME/ remain rejected.
      const prevCodexHome = process.env.CODEX_HOME;
      const fakeCodexHome = mkdtempSync(join(tmpdir(), "keyline-codex-home-"));
      const codexGenDir = join(fakeCodexHome, "generated_images");
      mkdirSync(codexGenDir, { recursive: true });
      const codexGenPng = join(codexGenDir, "codex-default.png");
      const codexRootPng = join(fakeCodexHome, "sibling-secret.png");
      writeFileSync(codexGenPng, pngBytes);
      writeFileSync(codexRootPng, pngBytes);
      process.env.CODEX_HOME = fakeCodexHome;
      try {
        store.toolEnd(
          secRun.id,
          "native-codex-default",
          "image_generation",
          undefined,
          JSON.stringify({ savedPath: codexGenPng }),
          { status: "completed", input: JSON.stringify({ prompt: "codex cat" }) },
        );
        store.toolEnd(
          secRun.id,
          "native-codex-root",
          "image_generation",
          undefined,
          JSON.stringify({ savedPath: codexRootPng }),
          { status: "completed", input: JSON.stringify({ prompt: "codex secret" }) },
        );
        const codexOk = await engine.handle("run_tool_image_read", {
          runId: secRun.id,
          toolCallId: "native-codex-default",
          path: codexGenPng,
        });
        assert.equal(codexOk.mimeType, "image/png");
        assert.equal(codexOk.base64, ONE_PX_PNG_BASE64);
        await assert.rejects(
          async () => engine.handle("run_tool_image_read", {
            runId: secRun.id,
            toolCallId: "native-codex-root",
            path: codexRootPng,
          }),
          /无权读取该图片路径/,
        );
      } finally {
        if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = prevCodexHome;
        rmSync(fakeCodexHome, { recursive: true, force: true });
      }
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
