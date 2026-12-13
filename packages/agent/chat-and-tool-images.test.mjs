import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";

// Minimal valid 1x1 transparent PNG
const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_PNG_BYTES = Buffer.from(TINY_PNG_BASE64, "base64");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-chat-img-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("matter initial prompt & follow-up preserve inputArtifacts without leaking into deliverables and backfill legacy mails", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  // 1. Create a root matter with an image attachment
  const rootTask = store.createBackgroundTask({
    requestId: "req-root-img-1",
    title: "检查页面布局截图",
    text: "请帮我看看这张图里的布局问题",
    attachments: [{ name: "initial.png", mimeType: "image/png", base64: TINY_PNG_BASE64 }],
    assigneeAgentId: "agent:coordinator",
    ownerAgentId: "agent:coordinator",
    taskKind: "matter",
  });
  assert.equal(rootTask.attachmentIds?.length, 1);

  const initialXray = store.getMatterXray(rootTask.id);
  assert.deepEqual(initialXray.artifacts, [], "user input image must not leak into deliverable artifacts");
  assert.equal(initialXray.inputArtifacts?.length, 1);
  assert.equal(initialXray.inputArtifacts?.[0]?.id, rootTask.attachmentIds?.[0]);
  assert.equal(initialXray.inputArtifacts?.[0]?.name, "initial.png");

  // 2. Send a follow-up with an image via orchestrator.instructMatter
  const afterFollowup = engine.orchestrator.instructMatter(
    rootTask.id,
    "这种左右两边布局有问题啊",
    [{ name: "image.png", mimeType: "image/png", base64: TINY_PNG_BASE64 }],
    { deferTick: true },
  );
  assert.deepEqual(afterFollowup.artifacts, [], "follow-up input image must not leak into deliverables");
  assert.equal(afterFollowup.inputArtifacts?.length, 2);

  const bossMail = afterFollowup.timeline.find((ev) => ev.kind === "mail" && ev.subKind === "boss_instruction");
  assert.ok(bossMail, "boss_instruction timeline item should exist");
  assert.equal(bossMail.body, "这种左右两边布局有问题啊", "new boss_instruction should not append legacy [附件：...] suffix");
  assert.equal(bossMail.artifactIds?.length, 1);
  const followupArt = afterFollowup.inputArtifacts?.find((a) => a.id === bossMail.artifactIds?.[0]);
  assert.equal(followupArt?.name, "image.png");

  // 3. Simulate a legacy boss_instruction record (saved before this fix: empty artifactIds + [附件：...] suffix)
  const legacyFollowup = store.createBackgroundTask({
    requestId: "req-legacy-followup-1",
    title: "跟进响应：legacy",
    text: "legacy followup",
    attachments: [{ name: "legacy.png", mimeType: "image/png", base64: TINY_PNG_BASE64 }],
    channelId: rootTask.channelId,
    assigneeAgentId: "agent:coordinator",
    parentTaskId: rootTask.id,
    rootTaskId: rootTask.id,
    taskKind: "followup",
  });
  store.workspace.sendMail({
    channelId: rootTask.channelId,
    taskId: rootTask.id,
    rootTaskId: rootTask.id,
    toAgentId: "agent:coordinator",
    kind: "boss_instruction",
    subject: "补充指示：legacy",
    body: "旧消息文本\n\n[附件：legacy.png]",
    metadata: { followupTaskId: legacyFollowup.id, attachmentNames: ["legacy.png"] },
  }, legacyFollowup.createdAt);

  const legacyXray = store.getMatterXray(rootTask.id);
  const legacyMail = legacyXray.timeline.find((ev) => ev.kind === "mail" && ev.body.includes("旧消息文本"));
  assert.ok(legacyMail, "legacy boss_instruction should exist");
  assert.deepEqual(legacyMail.artifactIds, legacyFollowup.attachmentIds, "legacy mail must inherit artifactIds from linked followup");
  assert.ok(
    legacyXray.inputArtifacts?.some((a) => a.id === legacyFollowup.attachmentIds?.[0] && a.name === "legacy.png"),
    "legacy followup attachment must be resolved in inputArtifacts",
  );
  assert.deepEqual(legacyXray.artifacts, [], "legacy input attachment must not leak into deliverables");
});

test("run_tool_image_resolve and run_tool_image_read authorize only run-referenced images and fall back to stored artifacts", async (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  // Create a run and seed a real image file + a non-image secret file + an unreferenced image
  const workDir = join(dir, "work");
  mkdirSync(workDir, { recursive: true });
  const viewedImagePath = join(workDir, "preview.png");
  const unreferencedImagePath = join(workDir, "other.png");
  const secretTxtPath = join(workDir, "secret.txt");
  writeFileSync(viewedImagePath, TINY_PNG_BYTES);
  writeFileSync(unreferencedImagePath, TINY_PNG_BYTES);
  writeFileSync(secretTxtPath, "TOP_SECRET");

  const started = store.begin({
    requestId: "req-tool-img-1",
    text: "查看图片",
    attachments: [],
    channelId: "channel:general",
    agentId: "agent:general",
  }, "查看图片");
  const runId = started.id;
  store.db.prepare("UPDATE runs SET workspace_path = ? WHERE id = ?").run(workDir, runId);

  // Record an image_view tool referencing viewedImagePath and a missing run-input image backed by an artifact
  const savedArt = store.saveInputAttachments(
    [{ name: "image.png", mimeType: "image/png", base64: TINY_PNG_BASE64 }],
    null,
    null,
  )[0];
  const deletedInputPath = join(dir, "runtime-state", "orgs", "personal", "runs", runId, "inputs", `${savedArt.id.slice(0, 8)}-image.png`);

  store.toolStart(runId, "call-img-1", "image_view", "查看图片 preview.png", viewedImagePath);
  store.toolEnd(runId, "call-img-1", "completed");
  store.toolStart(runId, "call-img-2", "image_view", "查看图片 image.png", deletedInputPath);
  store.toolEnd(runId, "call-img-2", "completed");
  store.toolStart(runId, "call-txt-1", "image_view", "查看图片 secret.txt", secretTxtPath);
  store.toolEnd(runId, "call-txt-1", "completed");

  // 1. Authorized local image file resolves and streams bytes accurately
  const resolved = await engine.handle("run_tool_image_resolve", {
    runId,
    toolCallId: "call-img-1",
    path: viewedImagePath,
  });
  assert.equal(resolved.kind, "file");
  assert.equal(resolved.name, "preview.png");
  assert.equal(resolved.mimeType, "image/png");
  assert.equal(resolved.size, TINY_PNG_BYTES.length);

  const slice = await engine.handle("run_tool_image_read", {
    runId,
    toolCallId: "call-img-1",
    path: viewedImagePath,
    offset: 0,
    length: 1024,
  });
  assert.equal(slice.nextOffset, null);
  assert.equal(Buffer.from(slice.base64, "base64").equals(TINY_PNG_BYTES), true);

  // 2. Unreferenced image path is rejected
  await assert.rejects(
    async () => engine.handle("run_tool_image_resolve", { runId, path: unreferencedImagePath }),
    /无权读取该图片路径/,
  );

  // 3. Non-image file is rejected even when referenced by image_view
  await assert.rejects(
    async () => engine.handle("run_tool_image_resolve", { runId, toolCallId: "call-txt-1", path: secretTxtPath }),
    /不是可展示的图片格式/,
  );

  // 4. Deleted materialized run-input image recovers cleanly via stored Artifact fallback
  const recovered = await engine.handle("run_tool_image_resolve", {
    runId,
    toolCallId: "call-img-2",
    path: deletedInputPath,
  });
  assert.equal(recovered.kind, "artifact");
  assert.equal(recovered.artifact.id, savedArt.id);

  const recoveredSlice = await engine.handle("run_tool_image_read", {
    runId,
    toolCallId: "call-img-2",
    path: deletedInputPath,
  });
  assert.equal(Buffer.from(recoveredSlice.base64, "base64").equals(TINY_PNG_BYTES), true);
});
