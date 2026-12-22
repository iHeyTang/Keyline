import assert from "node:assert/strict";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

const high = { inputTokens: 70_000, windowTokens: 200_000 };
const low = { inputTokens: 2_000, windowTokens: 200_000 };
const heading = "【本群历史节选】";

async function setup(t, { outboundPolicy } = {}) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "kl-group-context-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  const provider = store.workspace.upsertProvider({
    id: "rt:test", name: "Codex", preset: "codex", kind: "cli_process", command: process.execPath, available: true,
  });
  const org = store.workspace.upsertOrganization({ name: "示例空间" });
  const agent = store.workspace.upsertAgent({ name: "伙伴", orgId: org.id, runtimeProviderId: provider.id });
  const platform = "ext:group-context";
  const sentTexts = [];
  engine.connectors.registerPlugin({
    platform, capabilities: { outbound: { canReply: true, supportsThreads: true } },
    async send(_ctx, _target, message) {
      sentTexts.push(message.text);
      return { externalMessageId: "sent-" + sentTexts.length, chunksSent: 1 };
    },
  });
  const { binding, endpoint } = store.connectors.upsertPartnerConnector({
    platform, agentId: agent.id, label: "测试连接", modes: ["interactive"], externalAppId: "app-one",
    scope: { groupPolicy: "mention_only", typingReaction: false },
    outboundPolicy: outboundPolicy ?? "auto_in_allowlist",
  });
  store.connectors.updateEndpointIdentity(endpoint.id, { externalActorId: "bot-one" });
  await engine.connectors.registerDiscoveredChat(endpoint.id, {
    externalChatId: "chat-one", sourceKind: "group", title: "讨论群",
  });
  const channelLink = store.connectors.findChannelLinkByExternal(endpoint.id, "chat-one", "");
  const { channelId } = channelLink;
  const session = () => store.workspace.getActiveSession(channelId, agent.id)?.externalSessionId;
  engine.mcp.issueToken = async () => {};
  let sequence = 0;
  const turn = async (text, {
    usage = high, sent = true, fail, reply, thread, referencedContextMessages, attachments, desktopChannelId,
  } = {}) => {
    const id = ++sequence;
    const calls = [];
    engine.adapterFor = () => ({
      async run(launch, emit) {
        calls.push(launch);
        emit({ type: "session_bound", externalSessionId: launch.resumeSessionId ?? "session-" + id });
        emit({ type: "usage", usage: { inputTokens: 950_000, outputTokens: 1_000 } });
        if (usage) launch.onContextUsage?.(usage);
        if (fail) emit({ type: "failed", error: "simulated failure", recoverable: false });
        else emit({ type: "completed", finalText: reply ?? "回复第" + id + "轮" });
      },
    });
    const event = {
      platform, endpointId: endpoint.id, externalChatId: channelLink.externalChatId, externalMessageId: "msg-" + id,
      externalEventId: "event-" + id, sourceKind: "group", text, senderName: "群友", senderOpenId: "peer",
      mentions: [], mentionsBotSelf: true, mentionsAll: false, timestamp: Date.now(),
      ...(thread ? { externalThreadId: thread, replyContext: { inThread: true } } : {}),
    };
    if (desktopChannelId) {
      engine.handle("send", { requestId: "desktop-" + id, channelId: desktopChannelId, agentId: agent.id, text });
      assert.ok(await engine.waitForForegroundIdle(desktopChannelId, 5_000));
    } else if (outboundPolicy) {
      await engine.connectors.handleInboundEvent(event);
    } else {
      const outcome = await engine.runConnectorTrigger({
        channelId, agentId: agent.id, binding, endpoint: store.connectors.getEndpoint(endpoint.id), channelLink,
        event, eventRecord: { id: "record-" + id }, sameGroupPeers: [], referencedContextMessages, attachments,
      });
      assert.equal(outcome.replyText, fail ? undefined : reply ?? "回复第" + id + "轮");
      if (sent && !fail) outcome.onGroupReplySent();
    }
    assert.equal(calls.length, 1);
    return calls[0];
  };
  const resolve = (draft, { overrideText, reject = false } = {}) => {
    const approval = store.workspace.listApprovals({ channelId, status: "pending" }).find(item => item.detail.text === draft);
    assert.ok(approval, draft);
    return engine.handle("approval_resolve", {
      approvalId: approval.id, status: reject ? "rejected" : "approved",
      chosenOptionId: reject ? "reject" : "approve_send", overrideText,
    });
  };
  const changeActor = actor => store.connectors.updateEndpointIdentity(endpoint.id, { externalActorId: actor });
  const ambient = text => engine.connectors.handleInboundEvent({
    platform, endpointId: endpoint.id, externalChatId: channelLink.externalChatId, externalMessageId: text,
    externalEventId: text, sourceKind: "group", text, senderName: "群友", senderOpenId: "peer",
    mentions: [], mentionsBotSelf: false, mentionsAll: false, timestamp: Date.now(),
  });
  return { turn, session, changeActor, resolve, sentTexts, channelId, agentId: agent.id, engine, ambient };
}

function assertRotation(launch, ...markers) {
  assert.equal(launch.resumeSessionId, undefined);
  assert.equal(launch.turnContext.split(heading).length, 2, "history must appear exactly once");
  for (const marker of markers) assert.ok(launch.turnContext.includes(marker), marker);
  for (const text of [launch.prompt, launch.systemContext]) assert.ok(!text.includes(heading));
}

function assertExcluded(launch, ...markers) {
  for (const text of [launch.prompt, launch.turnContext, launch.systemContext, launch.resumeFallbackContext]) {
    for (const marker of markers) assert.ok(!text?.includes(marker), "unexpected context: " + marker);
  }
}

test("two group rotations rebuild visible history and preserve current references and attachments", async t => {
  const { turn, session } = await setup(t);
  await turn("首轮目标是确认北区采购", { reply: "已核实北区库存" });
  await turn("还在核对成本", { reply: "待审批的内部草稿", sent: false });
  await turn("下一步确认交期");
  const fourth = await turn("按本轮报价计算", {
    referencedContextMessages: [{
      role: "parent", externalMessageId: "quote", text: "原消息的报价", downloadedAttachmentNames: ["报价.csv"],
    }],
    attachments: [{ name: "报价.csv", mime: "text/csv", base64: Buffer.from("item,cost\nA,42").toString("base64") }],
    reply: "第四轮报价已确认",
  });
  assertRotation(fourth, "首轮目标是确认北区采购", "已核实北区库存", "下一步确认交期", "原消息的报价", "报价.csv", "安全边界");
  assertExcluded(fourth, "待审批的内部草稿");
  assert.ok(fourth.prompt.includes("按本轮报价计算"));
  assert.deepEqual(fourth.attachments.map(item => item.name), ["报价.csv"]);
  assert.equal(session(), "session-4");
  const fifth = await turn("已收到报价");
  assert.equal(fifth.resumeSessionId, "session-4");
  assert.ok(!fifth.turnContext.includes(heading));
  assert.equal((await turn("整理采购单")).resumeSessionId, "session-4");
  const seventh = await turn("现在到哪一步");
  assertRotation(seventh, "首轮目标是确认北区采购", "第四轮报价已确认", "整理采购单");
  assertExcluded(seventh, "待审批的内部草稿", "原消息的报价", fourth.attachments[0].id);
  assert.deepEqual(seventh.attachments, []);
  assert.equal(session(), "session-7");
});

test("a failed rotation keeps the old session binding for the next attempt", async t => {
  const { turn, session } = await setup(t);
  await turn("讨论南区目标");
  await turn("确认进度");
  await turn("请补充结论", { usage: { inputTokens: 26_000, windowTokens: 40_000 } });
  const failed = await turn("切换时中断", { fail: true });
  assertRotation(failed, "讨论南区目标");
  assert.equal(session(), "session-1");
  const retry = await turn("再次确认");
  assertRotation(retry, "讨论南区目标");
  assertExcluded(retry, "simulated failure");
  assert.equal(session(), "session-5");
});

test("an active command or wakeup in the group defers rotation until both have ended", async t => {
  const { engine, turn, channelId, agentId } = await setup(t);
  await turn("核验项目数据");
  await turn("查看变更");
  await turn("确认结果");
  const jobs = t.mock.method(engine.asyncCommands, "listActiveSummaries", filter =>
    filter?.channelId === channelId && filter?.agentId === agentId ? [{ jobId: "running" }] : []);
  const commandTurn = await turn("等待运行结果");
  assert.equal(commandTurn.resumeSessionId, "session-1");
  assertExcluded(commandTurn, heading);
  jobs.mock.restore();
  const watch = engine.asyncWakeups.create({
    channelId, agentId, kind: "webhook_signal", label: "数据同步", wakePrompt: "核对同步结果", config: {},
  });
  const waiting = await turn("等数据同步");
  assert.equal(waiting.resumeSessionId, "session-1");
  assertExcluded(waiting, heading);
  engine.asyncWakeups.cancel(watch.watchId);
  assertRotation(await turn("恢复讨论"), "核验项目数据", "等数据同步");
});

test("ordinary team conversations keep their session without external group rotation", async t => {
  const { engine, turn, agentId } = await setup(t);
  const team = engine.handle("channel_create", { kind: "team", title: "内部讨论", primaryAgentId: agentId });
  for (let i = 1; i <= 4; i++) {
    const launch = await turn("团队讨论第" + i + "轮", { desktopChannelId: team.id });
    assert.equal(launch.resumeSessionId, i === 1 ? undefined : "session-1");
    assertExcluded(launch, heading);
  }
});

test("a desktop turn in the same channel cannot be resumed or quoted by a later group message", async t => {
  const { turn, channelId } = await setup(t);
  await turn("发到群里的讨论");
  await turn("桌面私有内容", { desktopChannelId: channelId, reply: "仅在桌面回答" });
  const fresh = await turn("群内新讨论");
  assert.equal(fresh.resumeSessionId, undefined);
  assertExcluded(fresh, "桌面私有内容", "仅在桌面回答");
  await turn("项目进展");
  await turn("整理清单");
  const rotated = await turn("回顾群内内容");
  assertRotation(rotated, "群内新讨论");
  assertExcluded(rotated, "桌面私有内容", "仅在桌面回答");
});

test("thread and connector identity changes isolate both session reuse and group excerpts", async t => {
  const { turn, changeActor } = await setup(t);
  await turn("话题甲的预算", { thread: "topic-a" });
  const second = await turn("话题乙的交期", { thread: "topic-b" });
  assert.equal(second.resumeSessionId, undefined);
  assertExcluded(second, "话题甲的预算");
  assert.equal((await turn("接着讨论", { thread: "topic-b" })).resumeSessionId, "session-2");
  await turn("需要结论", { thread: "topic-b" });
  const rotated = await turn("延续话题乙", { thread: "topic-b" });
  assertRotation(rotated, "话题乙的交期", "reply_in_thread");
  assertExcluded(rotated, "话题甲的预算");
  changeActor("bot-two");
  const different = await turn("切换机器人", { thread: "topic-b" });
  assert.equal(different.resumeSessionId, undefined);
  assertExcluded(different, "话题乙的交期", "延续话题乙");
});

test("low current usage keeps the group session despite high cumulative usage", async t => {
  const { turn, session } = await setup(t);
  assert.equal((await turn("初次讨论")).resumeSessionId, undefined);
  assert.equal(session(), "session-1");
  assert.equal((await turn("第二轮")).resumeSessionId, "session-1");
  assert.equal((await turn("第三轮", { usage: low })).resumeSessionId, "session-1");
  const next = await turn("继续讨论");
  assert.equal(next.resumeSessionId, "session-1");
  assert.ok(!next.turnContext.includes(heading));
});

test("only a failed resume needs to read the scoped fallback with delivered replies", async t => {
  const { turn, engine } = await setup(t);
  const read = t.mock.method(engine.store, "groupContextSummary");
  await turn("本群目标", { reply: "首轮已完成" });
  const next = await turn("继续", { usage: low });
  assert.equal(read.mock.callCount(), 0);
  assert.doesNotMatch(next.turnContext, /本群目标/);
  assert.match(next.loadResumeFallbackContext(), /本群目标.*首轮已完成/);
  assert.equal(read.mock.callCount(), 1);
});

test("ambient messages cannot bypass group separation when the connected account changes", async t => {
  const { turn, ambient, changeActor } = await setup(t, { outboundPolicy: "auto_in_allowlist" });
  await ambient("旧账号旁听信息");
  changeActor("bot-two");
  await ambient("新账号旁听信息");
  const fresh = await turn("请结合最近讨论");
  assert.match(fresh.turnContext, /新账号旁听信息/);
  assertExcluded(fresh, "旧账号旁听信息");
});

test("a runtime without context readings rotates only after twenty completed turns", async t => {
  const { turn, sentTexts } = await setup(t, { outboundPolicy: "auto_in_allowlist" });
  for (let i = 1; i <= 20; i++) {
    const launch = await turn("无读数第" + i + "轮", { usage: null });
    assert.equal(launch.resumeSessionId, i === 1 ? undefined : "session-1", "turn " + i);
    assert.ok(!launch.turnContext.includes(heading));
  }
  assertRotation(await turn("第二十一轮", { usage: null }), "无读数第20轮", "回复第20轮");
  assert.equal(sentTexts.length, 21);
});

test("pending approvals defer rotation and only unchanged, delivered replies enter history", async t => {
  const { turn, resolve, sentTexts } = await setup(t, { outboundPolicy: "require_approval" });
  await turn("第一次询问", { reply: "原样发出的答复" });
  await resolve("原样发出的答复");
  await turn("第二次询问", { reply: "被编辑的草稿" });
  await resolve("被编辑的草稿", { overrideText: "改写后才发送" });
  await turn("第三次询问", { reply: "还未审批的草稿" });
  const deferred = await turn("继续追问", { reply: "被拒绝的草稿" });
  assert.equal(deferred.resumeSessionId, "session-1");
  assert.ok(!deferred.turnContext.includes(heading));
  await resolve("还未审批的草稿");
  await resolve("被拒绝的草稿", { reject: true });
  assert.deepEqual(sentTexts, ["原样发出的答复", "改写后才发送", "还未审批的草稿"]);
  const rotated = await turn("现在用哪版");
  assertRotation(rotated, "原样发出的答复", "还未审批的草稿");
  assertExcluded(rotated, "被编辑的草稿", "被拒绝的草稿");
});
