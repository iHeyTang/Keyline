import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";
import { CONTEXT_WINDOW_ALLOWED_METHODS } from "./rpc-acl.ts";
import { resolveExternalMessageDisplay } from "../../src/shared/external-message-origin.ts";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

test("recordQuickRunTurn registers to main partner chat with reinject=0, FTS indexing, attachments and replyTo follow-up", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-quick-run-test-"));
  const store = new AgentStore(dir);
  try {
    const agent = store.workspace.listAgents()[0];
    assert.ok(agent, "default partner should exist");
    const channel = store.workspace.ensureAgentDirectChannel(agent);

    const first = store.recordQuickRunTurn({
      channelId: channel.id,
      agentId: agent.id,
      userText: "Hello world, please polish this sentence.",
      assistantText: "Hello world — please polish this sentence smoothly.",
      externalOrigin: {
        platform: "quick_dispatch",
        platformLabel: "闪派",
        sourceKind: "quick_dispatch",
        isOwner: true,
        quickActionId: "polish",
        quickActionLabel: "润色表达",
        sourceAppName: "Google Chrome",
      },
      runtimeKind: "quick_dispatch",
    });

    // 1. Run is recorded as completed with reinject = 0 so it never pollutes future main-chat LLM context.
    const runRow = store.db
      .prepare("SELECT status, reinject, channel_id AS channelId, agent_id AS agentId FROM runs WHERE id = ?")
      .get(first.runId);
    assert.equal(runRow.status, "completed");
    assert.equal(runRow.reinject, 0);
    assert.equal(runRow.channelId, channel.id);
    assert.equal(runRow.agentId, agent.id);

    // 2. Visible in main partner chat snapshot with structured quick_dispatch origin.
    const snap = store.snapshot(undefined, channel.id);
    const recordedRun = snap.runs.find((r) => r.id === first.runId);
    assert.ok(recordedRun, "quick run should appear in main partner chat snapshot");
    const userMsg = snap.messages.find((m) => m.id === first.userMessageId);
    const assistantMsg = snap.messages.find((m) => m.id === first.assistantMessageId);
    assert.equal(userMsg?.role, "user");
    assert.equal(userMsg?.externalOrigin?.platform, "quick_dispatch");
    assert.equal(userMsg?.externalOrigin?.quickActionLabel, "润色表达");
    assert.equal(userMsg?.externalOrigin?.sourceAppName, "Google Chrome");
    assert.equal(assistantMsg?.role, "assistant");
    assert.equal(assistantMsg?.text, "Hello world — please polish this sentence smoothly.");

    // 3. Excluded from automatic LLM history reinjection on subsequent main-chat turns.
    const nextRun = store.begin({
      requestId: "main-after-quick",
      text: "主线新问题",
      channelId: channel.id,
      agentId: agent.id,
      attachments: [],
    }, "主线新问题");
    const history = store.history(nextRun.id, 20);
    assert.ok(
      !history.some((turn) => turn.user.includes("please polish this sentence")),
      "reinject=0 quick run must not be auto-injected into main chat LLM history",
    );

    // 4. Searchable via FTS.
    const ftsHits = store.fts.search({ query: "polish this sentence smoothly", kinds: ["message"], limit: 5 });
    assert.ok(ftsHits.some((hit) => hit.entityId === first.assistantMessageId), "quick run output should be indexed in FTS");

    // 5. Follow-up tweak links via replyTo to the previous assistant message.
    const followUp = store.recordQuickRunTurn({
      channelId: channel.id,
      agentId: agent.id,
      userText: "更口语化一点",
      assistantText: "Hey there, could you help polish this line?",
      externalOrigin: {
        platform: "quick_dispatch",
        platformLabel: "闪派",
        sourceKind: "quick_dispatch",
        isOwner: true,
        quickActionId: "polish",
        quickActionLabel: "润色表达",
        sourceAppName: "Google Chrome",
      },
      replyToMessageId: first.assistantMessageId,
      runtimeKind: "quick_dispatch",
    });
    const snap2 = store.snapshot(undefined, channel.id);
    const followUserMsg = snap2.messages.find((m) => m.id === followUp.userMessageId);
    assert.equal(followUserMsg?.replyTo?.id, first.assistantMessageId);
    assert.equal(followUserMsg?.text, "更口语化一点");

    // 6. Local OCR with image attachment persists artifact cleanly.
    const ocr = store.recordQuickRunTurn({
      channelId: channel.id,
      agentId: agent.id,
      userText: "",
      assistantText: "提取到的屏幕文字内容",
      attachments: [{ name: "shot.png", mimeType: "image/png", base64: TINY_PNG_BASE64 }],
      externalOrigin: {
        platform: "quick_dispatch",
        platformLabel: "闪派",
        sourceKind: "quick_dispatch",
        isOwner: true,
        quickActionId: "ocr_image",
        quickActionLabel: "提取文字",
      },
      runtimeKind: "local_ocr",
    });
    const snap3 = store.snapshot(undefined, channel.id);
    const ocrUserMsg = snap3.messages.find((m) => m.id === ocr.userMessageId);
    assert.equal(ocrUserMsg?.attachments.length, 1);
    assert.equal(ocrUserMsg?.attachments[0]?.name, "shot.png");
    // 7. Cross-channel replyToMessageId is ignored to prevent cross-channel/org leakage.
    const otherChannel = store.workspace.createChannel({
      kind: "direct",
      title: "其他频道",
      primaryAgentId: agent.id,
    });
    const otherTurn = store.recordQuickRunTurn({
      channelId: otherChannel.id,
      agentId: agent.id,
      userText: "别的频道的敏感内容",
      assistantText: "别的频道的回复",
      externalOrigin: {
        platform: "quick_dispatch",
        platformLabel: "闪派",
        sourceKind: "quick_dispatch",
        isOwner: true,
        quickActionId: "translate",
        quickActionLabel: "译为中文",
      },
    });
    const crossAttempt = store.recordQuickRunTurn({
      channelId: channel.id,
      agentId: agent.id,
      userText: "尝试跨频道引用",
      assistantText: "回复",
      externalOrigin: {
        platform: "quick_dispatch",
        platformLabel: "闪派",
        sourceKind: "quick_dispatch",
        isOwner: true,
        quickActionId: "translate",
        quickActionLabel: "译为中文",
      },
      replyToMessageId: otherTurn.assistantMessageId,
    });
    const snap4 = store.snapshot(undefined, channel.id);
    const crossUserMsg = snap4.messages.find((m) => m.id === crossAttempt.userMessageId);
    assert.equal(crossUserMsg?.replyTo, undefined, "cross-channel replyToMessageId must not leak");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("context_quick_record RPC records local OCR result into main partner chat and is allowed in context ACL", async (t) => {
  assert.ok(CONTEXT_WINDOW_ALLOWED_METHODS.has("context_quick_run"));
  assert.ok(CONTEXT_WINDOW_ALLOWED_METHODS.has("context_quick_record"));

  const dir = mkdtempSync(join(tmpdir(), "keyline-quick-record-rpc-"));
  const store = new AgentStore(dir);
  const published = [];
  const engine = new AgentEngine(store, async () => ({}), (snap) => {
    published.push(snap);
  });
  engine.tickBackground = () => {};
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const res = await engine.handleDesktopRpc("context_quick_record", {
    actionId: "ocr_image",
    actionLabel: "提取文字",
    result: "本地 Vision OCR 识别文本",
    appName: "Preview",
    images: [{ name: "capture.png", mime: "image/png", base64: TINY_PNG_BASE64 }],
  }, { callerRole: "context" });
  assert.equal(res.recorded, true);
  assert.ok(res.runId);
  assert.ok(res.assistantMessageId);
  assert.ok(res.channelId);
  assert.ok(published.length > 0, "should publish live snapshot update");

  await assert.rejects(
    async () => engine.handleDesktopRpc("context_quick_record", {
      actionId: "ocr_image",
      result: "unauthorized",
    }, { callerRole: "pinned-tool" }),
    /无权|权限|允许|denied|not allowed/i,
  );

  const snap = store.snapshot(undefined, res.channelId);
  const run = snap.runs.find((r) => r.id === res.runId);
  assert.ok(run, "local OCR run should appear in snapshot");
  const userMsg = snap.messages.find((m) => m.id === res.userMessageId);
  const assistantMsg = snap.messages.find((m) => m.id === res.assistantMessageId);
  assert.equal(userMsg?.attachments.length, 1);
  assert.equal(userMsg?.externalOrigin?.quickActionLabel, "提取文字");
  assert.equal(userMsg?.externalOrigin?.sourceAppName, "Preview");
  assert.equal(assistantMsg?.text, "本地 Vision OCR 识别文本");
});

test("resolveExternalMessageDisplay renders quick_dispatch badge cleanly and omits self app name", () => {
  const withApp = resolveExternalMessageDisplay({
    text: "需要翻译的英文句子",
    externalOrigin: {
      platform: "quick_dispatch",
      platformLabel: "闪派",
      sourceKind: "quick_dispatch",
      isOwner: true,
      quickActionId: "translate",
      quickActionLabel: "译为中文",
      sourceAppName: "Cursor",
    },
  });
  assert.equal(withApp.badge?.scopeKind, "quick_dispatch");
  assert.equal(withApp.badge?.platformKey, "quick_dispatch");
  assert.match(withApp.badge?.scopeLabel ?? "", /译为中文/);
  assert.equal(withApp.badge?.chatName, "Cursor");
  assert.equal(withApp.bodyText, "需要翻译的英文句子");

  const selfApp = resolveExternalMessageDisplay({
    text: "润色文本",
    externalOrigin: {
      platform: "quick_dispatch",
      platformLabel: "闪派",
      sourceKind: "quick_dispatch",
      isOwner: true,
      quickActionId: "polish",
      quickActionLabel: "润色表达",
      sourceAppName: "Keyline Dev",
    },
  });
  assert.equal(selfApp.badge?.chatName, undefined);
});
