import assert from "node:assert/strict";
import test from "node:test";
import {
  buildGroupReplyJudgePrompts,
  judgeGroupReplyWithCompleter,
  parseGroupReplyJudgeOutput,
  precheckGroupSmartReply,
} from "./connectors/group-reply-judge.ts";
import { normalizeScopePolicy, resolveGroupReplyMode } from "./connectors/types.ts";

const sampleAgent = {
  id: "agent:feishu-helper",
  name: "飞书事务助理",
  slug: "feishushiwuzhuli",
  roleTitle: "飞书联络与代办",
  description: "在飞书接待同事提问，整理待办与排期",
  systemPrompt: "负责汇总项目待办、回答流程问题。",
};

test("precheckGroupSmartReply handles @bot, @all, @other, trivial acks, and open questions cleanly", () => {
  assert.equal(
    precheckGroupSmartReply({
      agent: sampleAgent,
      event: { text: "@飞书事务助理 帮我整理一下", mentions: [{ openId: "ou_bot", isBotSelf: true }], mentionsBotSelf: true, mentionsAll: false },
      triageLevel: "P1",
    }).decision,
    "reply",
  );

  assert.equal(
    precheckGroupSmartReply({
      agent: sampleAgent,
      event: { text: "@所有人 明天 10 点全员例会", mentions: [{ isAll: true }], mentionsBotSelf: false, mentionsAll: true },
      triageLevel: "P2",
    }).decision,
    "skip",
  );

  assert.equal(
    precheckGroupSmartReply({
      agent: sampleAgent,
      event: { text: "@张三 你看下这个 PR", mentions: [{ openId: "ou_zhangsan", name: "张三", isBotSelf: false }], mentionsBotSelf: false, mentionsAll: false },
      triageLevel: "P1",
    }).decision,
    "skip",
  );

  assert.equal(
    precheckGroupSmartReply({
      agent: sampleAgent,
      event: { text: "收到👍", mentions: [], mentionsBotSelf: false, mentionsAll: false },
      triageLevel: "P2",
    }).decision,
    "skip",
  );

  assert.equal(
    precheckGroupSmartReply({
      agent: sampleAgent,
      event: { text: "有人知道本周发布排期和待办清单在哪看吗？", mentions: [], mentionsBotSelf: false, mentionsAll: false },
      triageLevel: "P1",
    }).decision,
    "needs_llm",
  );
});

test("parseGroupReplyJudgeOutput parses raw/fenced JSON and fails closed on invalid output", () => {
  assert.deepEqual(parseGroupReplyJudgeOutput('{"reply": true, "reason": "提问命中待办职责"}'), {
    reply: true,
    reason: "提问命中待办职责",
  });
  assert.deepEqual(parseGroupReplyJudgeOutput('```json\n{"reply": false, "reason": "同事间闲聊"}\n```'), {
    reply: false,
    reason: "同事间闲聊",
  });
  assert.equal(parseGroupReplyJudgeOutput("not json at all").reply, false);
  assert.equal(parseGroupReplyJudgeOutput(null).reply, false);
});

test("judgeGroupReplyWithCompleter invokes LLM only when needed, includes recent context, and fails closed on error", async () => {
  let called = 0;
  let capturedUserPrompt = "";
  const completer = async (_sys, usr) => {
    called += 1;
    capturedUserPrompt = usr;
    return JSON.stringify({ reply: true, reason: "群内询问待办排期，属于事务助理职责" });
  };

  const baseInput = {
    agent: sampleAgent,
    triageLevel: "P1",
    chatTitle: "[飞书] 产品核心群",
    isOwner: false,
    recentEvents: [
      {
        id: "ev:1",
        endpointId: "ep:1",
        externalEventId: "ext:1",
        channelLinkId: "link:1",
        sourceKind: "group",
        senderName: "李四",
        text: "我们下午三点对一下发版清单",
        payload: {},
        triageLevel: "P2",
        createdAt: Date.now() - 60_000,
      },
    ],
    sameGroupPeers: [{ agentId: "agent:coder", agentName: "代码审查员" }],
  };

  // Trivial message skips LLM (0 calls)
  const skipped = await judgeGroupReplyWithCompleter(completer, {
    ...baseInput,
    event: {
      endpointId: "ep:1",
      platform: "feishu",
      externalEventId: "ext:2",
      externalChatId: "oc_1",
      sourceKind: "group",
      senderType: "user",
      senderName: "王五",
      text: "好的谢谢",
      mentions: [],
      mentionsBotSelf: false,
      mentionsAll: false,
      timestamp: Date.now(),
    },
  });
  assert.equal(skipped.reply, false);
  assert.equal(skipped.method, "precheck");
  assert.equal(called, 0);

  // Relevant open question invokes LLM with recent group context
  const judged = await judgeGroupReplyWithCompleter(completer, {
    ...baseInput,
    event: {
      endpointId: "ep:1",
      platform: "feishu",
      externalEventId: "ext:3",
      externalChatId: "oc_1",
      sourceKind: "group",
      senderType: "user",
      senderName: "王五",
      text: "谁能帮忙把刚才提到的发版待办整理一下？",
      mentions: [],
      mentionsBotSelf: false,
      mentionsAll: false,
      timestamp: Date.now(),
    },
  });
  assert.equal(judged.reply, true);
  assert.equal(judged.method, "llm");
  assert.equal(called, 1);
  assert.match(capturedUserPrompt, /我们下午三点对一下发版清单/);
  assert.match(capturedUserPrompt, /代码审查员/);

  // Completer error fails closed (reply=false)
  const failed = await judgeGroupReplyWithCompleter(
    async () => { throw new Error("timeout"); },
    {
      ...baseInput,
      event: {
        endpointId: "ep:1",
        platform: "feishu",
        externalEventId: "ext:4",
        externalChatId: "oc_1",
        sourceKind: "group",
        senderType: "user",
        senderName: "王五",
        text: "帮忙看下这个问题",
        mentions: [],
        mentionsBotSelf: false,
        mentionsAll: false,
        timestamp: Date.now(),
      },
    },
  );
  assert.equal(failed.reply, false);
  assert.equal(failed.method, "fallback");

  // Backward-compatible scope normalization for legacy all_messages & explicit groupReplyMode
  assert.equal(resolveGroupReplyMode(normalizeScopePolicy({ groupPolicy: "all_messages" })), "smart_judge");
  assert.equal(resolveGroupReplyMode(normalizeScopePolicy({ groupPolicy: "mention_only" })), "mention_only");
  assert.equal(resolveGroupReplyMode(normalizeScopePolicy({ groupPolicy: "allowlist", groupReplyMode: "smart_judge" })), "smart_judge");
  assert.ok(buildGroupReplyJudgePrompts({ ...baseInput, event: {
    endpointId: "ep:1", platform: "feishu", externalEventId: "ext:5", externalChatId: "oc_1",
    sourceKind: "group", senderType: "user", text: "test", mentions: [], mentionsBotSelf: false, mentionsAll: false, timestamp: Date.now(),
  } }).systemPrompt.includes("JSON"));
});
