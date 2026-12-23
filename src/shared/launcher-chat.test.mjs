import assert from "node:assert/strict";
import test from "node:test";
import {
  computeChannelViewedWatermark,
  extractLauncherChatTurns,
  hasUnreadChannelReply,
  parseKeylineDeepLinkTarget,
  replyHasTaskLink,
  resolveLauncherConversationTarget,
  shouldMarkChannelReadOnDismiss,
} from "./launcher-chat.ts";

const makeAgent = (id, name, extra = {}) => ({
  id,
  name,
  slug: id,
  description: "",
  roleTitle: "",
  runtimeProviderId: "p1",
  systemPrompt: "",
  memoryMode: "shared",
  maxConcurrency: 2,
  isBuiltin: false,
  archived: false,
  mcpPolicy: {},
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

const makeChannel = (id, primaryAgentId, extra = {}) => ({
  id,
  kind: "direct",
  title: primaryAgentId,
  description: "",
  primaryAgentId,
  guardrails: { maxSteps: 10, taskTimeoutMs: 60_000, requireApprovalOnWrite: false },
  pinned: false,
  archived: false,
  lastActivityAt: 100,
  createdAt: 1,
  updatedAt: 100,
  ...extra,
});

test("hasUnreadChannelReply compares lastReplyAt against lastViewedAt", () => {
  assert.equal(hasUnreadChannelReply(null), false);
  assert.equal(hasUnreadChannelReply({ lastReplyAt: undefined, lastViewedAt: undefined }), false);
  assert.equal(hasUnreadChannelReply({ lastReplyAt: 500, lastViewedAt: undefined }), true);
  assert.equal(hasUnreadChannelReply({ lastReplyAt: 500, lastViewedAt: 499 }), true);
  assert.equal(hasUnreadChannelReply({ lastReplyAt: 500, lastViewedAt: 500 }), false);
  assert.equal(hasUnreadChannelReply({ lastReplyAt: 500, lastViewedAt: 600 }), false);
});

test("resolveLauncherConversationTarget stays compact on default partner when all channels are read", () => {
  const defaultAgent = makeAgent("ag-sec", "小秘", { isSecretary: true });
  const peerAgent = makeAgent("ag-dev", "小舟");
  const channels = [
    makeChannel("ch-sec", "ag-sec", { lastReplyAt: 1000, lastViewedAt: 1000 }),
    makeChannel("ch-dev", "ag-dev", { lastReplyAt: 900, lastViewedAt: 900 }),
  ];

  const target = resolveLauncherConversationTarget({
    activeAgents: [defaultAgent, peerAgent],
    channels,
    defaultAgent,
    liveRuns: [],
  });

  assert.equal(target.agent?.id, "ag-sec");
  assert.equal(target.channel?.id, "ch-sec");
  assert.equal(target.shouldAutoExpand, false);
  assert.equal(target.reason, "default");
  assert.equal(target.otherUnreadPartners.length, 0);
});

test("resolveLauncherConversationTarget auto-expands unread default partner and tracks other unread partners", () => {
  const defaultAgent = makeAgent("ag-sec", "小秘", { isSecretary: true });
  const peerAgent = makeAgent("ag-dev", "小舟");
  const channels = [
    makeChannel("ch-sec", "ag-sec", { lastReplyAt: 1200, lastViewedAt: 1000 }),
    makeChannel("ch-dev", "ag-dev", { lastReplyAt: 1500, lastViewedAt: 1000 }),
  ];

  const target = resolveLauncherConversationTarget({
    activeAgents: [defaultAgent, peerAgent],
    channels,
    defaultAgent,
    liveRuns: [],
  });

  assert.equal(target.agent?.id, "ag-sec");
  assert.equal(target.shouldAutoExpand, true);
  assert.equal(target.reason, "unread");
  assert.deepEqual(target.otherUnreadPartners.map((p) => p.agent.id), ["ag-dev"]);
});

test("resolveLauncherConversationTarget surfaces unread or running non-default partner when default is read", () => {
  const defaultAgent = makeAgent("ag-sec", "小秘", { isSecretary: true });
  const devAgent = makeAgent("ag-dev", "小舟");
  const designAgent = makeAgent("ag-des", "小艺");
  const channels = [
    makeChannel("ch-sec", "ag-sec", { lastReplyAt: 1000, lastViewedAt: 1000 }),
    makeChannel("ch-dev", "ag-dev", { lastReplyAt: 1800, lastViewedAt: 1000 }),
    makeChannel("ch-des", "ag-des", { lastReplyAt: 1200, lastViewedAt: 1200 }),
  ];

  const target = resolveLauncherConversationTarget({
    activeAgents: [defaultAgent, devAgent, designAgent],
    channels,
    defaultAgent,
    liveRuns: [
      { id: "run-des", channelId: "ch-des", agentId: "ag-des", kind: "chat", startedAt: 1900 },
    ],
  });

  assert.equal(target.agent?.id, "ag-des");
  assert.equal(target.shouldAutoExpand, true);
  assert.equal(target.reason, "running");
  assert.deepEqual(target.otherUnreadPartners.map((p) => p.agent.id), ["ag-dev"]);
});

test("resolveLauncherConversationTarget respects explicit partner selection", () => {
  const defaultAgent = makeAgent("ag-sec", "小秘", { isSecretary: true });
  const peerAgent = makeAgent("ag-dev", "小舟");
  const channels = [
    makeChannel("ch-sec", "ag-sec", { lastReplyAt: 2000, lastViewedAt: 1000 }),
    makeChannel("ch-dev", "ag-dev", { lastReplyAt: 1000, lastViewedAt: 1000 }),
  ];

  const target = resolveLauncherConversationTarget({
    activeAgents: [defaultAgent, peerAgent],
    channels,
    defaultAgent,
    selectedAgentId: "ag-dev",
  });

  assert.equal(target.agent?.id, "ag-dev");
  assert.equal(target.shouldAutoExpand, false);
  assert.equal(target.reason, "selected");
  assert.deepEqual(target.otherUnreadPartners.map((p) => p.agent.id), ["ag-sec"]);
});

test("extractLauncherChatTurns filters unread, running, and pinned turns with tool labels", () => {
  const snapshot = {
    runs: [
      { id: "r1", userId: "u1", assistantId: "a1", status: "completed", createdAt: 100, updatedAt: 200 },
      { id: "r2", userId: "u2", assistantId: "a2", status: "completed", createdAt: 300, updatedAt: 400 },
      {
        id: "r3",
        userId: "u3",
        assistantId: "a3",
        status: "running",
        createdAt: 500,
        updatedAt: 550,
        tools: [{ id: "t1", name: "matter_create", label: "创建后台任务", status: "running" }],
      },
    ],
    messages: [
      { id: "u1", runId: "r1", role: "user", text: "旧消息", attachments: [], createdAt: 100 },
      { id: "a1", runId: "r1", role: "assistant", text: "旧回复", attachments: [], createdAt: 200 },
      { id: "u2", runId: "r2", role: "user", text: "新问题", attachments: [], createdAt: 300 },
      { id: "a2", runId: "r2", role: "assistant", text: "新回复", attachments: [], createdAt: 400 },
      { id: "u3", runId: "r3", role: "user", text: "帮我查日志", attachments: [], createdAt: 500 },
    ],
  };

  const turns = extractLauncherChatTurns(snapshot, { unreadBaselineAt: 250 });
  assert.deepEqual(turns.map((t) => t.runId), ["r2", "r3"]);
  assert.equal(turns[1]?.activeToolLabel, "创建后台任务");

  const pinnedOnly = extractLauncherChatTurns(snapshot, {
    unreadBaselineAt: 999,
    pinnedRunIds: new Set(["r1"]),
  });
  assert.deepEqual(pinnedOnly.map((t) => t.runId), ["r1", "r3"]);
});

test("computeChannelViewedWatermark and shouldMarkChannelReadOnDismiss protect unread messages", () => {
  assert.equal(
    computeChannelViewedWatermark({
      channel: { lastReplyAt: 1200 },
      turns: [
        { status: "completed", updatedAt: 1250 },
        { status: "running", updatedAt: 1900 },
      ],
    }),
    1250,
  );

  // Never mark read while partner is still replying
  assert.equal(
    shouldMarkChannelReadOnDismiss({
      hasDisplayedCanvas: true,
      isRunning: true,
      coveredByLocalDrawer: false,
      explicitDismiss: true,
      visibleDurationMs: 5000,
    }),
    false,
  );

  // Never mark read when user typed an app name into local search
  assert.equal(
    shouldMarkChannelReadOnDismiss({
      hasDisplayedCanvas: true,
      isRunning: false,
      coveredByLocalDrawer: true,
      explicitDismiss: false,
      visibleDurationMs: 5000,
    }),
    false,
  );

  // Explicit Esc / dismiss marks read immediately
  assert.equal(
    shouldMarkChannelReadOnDismiss({
      hasDisplayedCanvas: true,
      isRunning: false,
      coveredByLocalDrawer: false,
      explicitDismiss: true,
      visibleDurationMs: 120,
    }),
    true,
  );

  // Implicit hide requires brief dwell so accidental flash does not swallow unread
  assert.equal(
    shouldMarkChannelReadOnDismiss({
      hasDisplayedCanvas: true,
      isRunning: false,
      coveredByLocalDrawer: false,
      explicitDismiss: false,
      visibleDurationMs: 300,
    }),
    false,
  );
  assert.equal(
    shouldMarkChannelReadOnDismiss({
      hasDisplayedCanvas: true,
      isRunning: false,
      coveredByLocalDrawer: false,
      explicitDismiss: false,
      visibleDurationMs: 1100,
    }),
    true,
  );
});

test("parseKeylineDeepLinkTarget and replyHasTaskLink handle partner task handoff links", () => {
  assert.deepEqual(parseKeylineDeepLinkTarget("keyline://task/matter-123"), {
    section: "tasks",
    taskId: "matter-123",
  });
  assert.deepEqual(parseKeylineDeepLinkTarget("keyline://inbox"), { section: "inbox" });
  assert.deepEqual(parseKeylineDeepLinkTarget("keyline://agent/ag-1"), { section: "chat", agentId: "ag-1" });
  assert.equal(parseKeylineDeepLinkTarget("keyline://task/new?text=hi"), null);
  assert.equal(parseKeylineDeepLinkTarget("https://example.com"), null);

  assert.equal(replyHasTaskLink("已启动后台任务 [打开任务](keyline://task/matter-123)"), true);
  assert.equal(replyHasTaskLink("普通回答，没有创建任务。"), false);
});
