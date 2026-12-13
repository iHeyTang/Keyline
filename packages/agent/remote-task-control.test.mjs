import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildRemoteHandoffOptions,
  formatRemoteDigestSummary,
  formatRemoteMatterHandoffPrompt,
  formatRemotePlateSummary,
  parseOwnerHandoffReply,
  parseOwnerRemoteCommand,
} from "./connectors/remote-task-control.ts";
import { ConnectorManager } from "./connectors/connector-manager.ts";
import { AgentStore } from "./store.ts";

function makeMatter(overrides = {}) {
  const now = Date.now();
  return {
    task: {
      id: overrides.id ?? "matter-1",
      title: overrides.title ?? "重构登录鉴权模块",
      text: "重构登录鉴权模块",
      status: "completed",
      createdAt: now - 60_000,
      updatedAt: now,
    },
    ownerAgentId: overrides.ownerAgentId ?? "agent:dev",
    collaboratorIds: [],
    matterPhase: overrides.matterPhase ?? "completed",
    disposition: overrides.disposition ?? "needs_action",
    lastDeliveredAt: overrides.lastDeliveredAt ?? now,
    lastViewedAt: overrides.lastViewedAt,
    waitingMeta: overrides.waitingMeta,
    handoffBrief: overrides.handoffBrief ?? {
      currentState: "已完成鉴权路由重构并通过单元测试",
      readiness: "needs_next_step",
      nextActions: [
        { id: "run-e2e", label: "跑端到端集成测试", kind: "followup", prompt: "运行完整端到端测试", tone: "primary" },
      ],
      source: "agent_tool",
      generatedAt: now,
    },
    progressDone: 1,
    progressTotal: 1,
    bossSummary: "已完成鉴权路由重构",
    pendingDecisionCount: 0,
    subtaskCount: 0,
    artifactCount: 0,
  };
}

describe("remote mobile IM task control", () => {
  it("formats handoff prompts and parses numbered / keyword / free-text owner replies", () => {
    const matter = makeMatter({
      handoffBrief: {
        currentState: "已完成鉴权路由重构并通过单元测试",
        readiness: "needs_next_step",
        highlights: [
          { label: "单元测试", value: "全部 42 项通过", status: "done" },
        ],
        nextActions: [
          { id: "open-desktop", label: "打开工具台", kind: "open_link", href: "keyline://tools", tone: "primary" },
          { id: "run-e2e", label: "跑端到端集成测试", kind: "followup", prompt: "运行完整端到端测试", tone: "primary" },
        ],
        source: "agent_tool",
        generatedAt: Date.now(),
      },
    });
    const options = buildRemoteHandoffOptions(matter.handoffBrief);
    assert.equal(options.length, 3);
    assert.equal(options[0].kind, "next_action");
    assert.equal(options[0].actionId, "run-e2e");
    assert.equal(options[1].kind, "close");
    assert.equal(options[2].kind, "wait");

    const prompt = formatRemoteMatterHandoffPrompt({ shortCode: "#T1", matter, agentName: "老码", options });
    assert.match(prompt, /\[待你处理 #T1\] 老码/);
    assert.match(prompt, /✓ 单元测试：全部 42 项通过/);
    assert.match(prompt, /1\. ▶ 跑端到端集成测试/);
    assert.match(prompt, /2\. ✓ 标记完成/);
    assert.match(prompt, /3\. ⏸ 搁置等待/);

    const pending = [{
      shortCode: "#T1",
      rootTaskId: "matter-1",
      taskTitle: matter.task.title,
      agentName: "老码",
      options,
      createdAt: Date.now(),
    }];

    const pick1 = parseOwnerHandoffReply("1", pending);
    assert.equal(pick1?.kind, "next_action");
    assert.equal(pick1?.actionId, "run-e2e");

    const pickClose = parseOwnerHandoffReply("#T1 完成", pending);
    assert.equal(pickClose?.kind, "close");

    const pickWait = parseOwnerHandoffReply("搁置 等明天评审", pending);
    assert.equal(pickWait?.kind, "wait");
    assert.equal(pickWait?.note, "等明天评审");

    const pickFollowup = parseOwnerHandoffReply("#T1 顺便加上限流日志", pending);
    assert.equal(pickFollowup?.kind, "followup");
    assert.equal(pickFollowup?.note, "顺便加上限流日志");

    // Normal chat without #T code is NOT hijacked
    assert.equal(parseOwnerHandoffReply("帮我查一下今天的天气", pending), null);
  });

  it("parses mobile slash commands and formats plate / digest summaries", () => {
    assert.deepEqual(parseOwnerRemoteCommand("/盘面"), { kind: "status" });
    assert.deepEqual(parseOwnerRemoteCommand("／简报"), { kind: "digest" });
    assert.deepEqual(parseOwnerRemoteCommand("/停 登录重构"), { kind: "stop", query: "登录重构" });
    assert.deepEqual(parseOwnerRemoteCommand("/派 整理本周发布日志"), { kind: "create_task", text: "整理本周发布日志" });
    assert.equal(parseOwnerRemoteCommand("普通聊天消息"), null);

    const matters = [
      makeMatter({ id: "m1", title: "鉴权重构", disposition: "needs_action" }),
      makeMatter({ id: "m2", title: "数据看板", disposition: "in_progress", matterPhase: "running" }),
      makeMatter({ id: "m3", title: "上线发布", disposition: "waiting", waitingMeta: { reason: "等测试报告", setAt: Date.now() } }),
    ];
    const plate = formatRemotePlateSummary(matters, () => "老码", new Map([["m1", "#T1"]]));
    assert.match(plate, /待你处理 1 · 进行中 1 · 等待中 1/);
    assert.match(plate, /\[#T1\] 鉴权重构/);
    assert.match(plate, /上线发布：等测试报告/);

    const digest = formatRemoteDigestSummary(matters, () => "老码");
    assert.match(digest, /近 24 小时任务简报/);
    assert.match(digest, /鉴权重构/);
  });

  it("forwards unviewed handoffs to owner DM and executes mobile replies & commands via ConnectorManager", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keyline-remote-im-"));
    const agentStore = new AgentStore(dir);
    const store = agentStore.connectors;
    agentStore.workspace.upsertAgent({ id: "agent:dev", name: "老码" });

    const sentMessages = [];
    let emitInbound = null;
    const fakePlugin = {
      platform: "feishu",
      label: "飞书",
      capabilities: {
        inboundStream: true,
        inboundPoll: false,
        outboundSend: true,
        supportsThreads: true,
        supportsMentions: true,
        supportsMarkdown: true,
        supportsGroups: true,
        supportsAttachments: true,
        maxMessageLength: 4000,
      },
      verify: async () => ({ ok: true, detail: "ok" }),
      startStream: async (_ctx, emit, signal) => {
        emitInbound = emit;
        await new Promise((resolve) => {
          signal.addEventListener("abort", resolve, { once: true });
        });
      },
      send: async (_ctx, target, content) => {
        sentMessages.push({ target, text: content.text });
        return { externalMessageId: `msg-${sentMessages.length}`, chunksSent: 1 };
      },
    };

    const matter = makeMatter({ id: "matter-remote-1", title: "优化首页加载速度" });
    const actionsLog = [];

    const manager = new ConnectorManager({
      store,
      getAgentName: () => "老码",
      getAgentOrgId: () => undefined,
      ensureChannelRecord: () => {},
      hostSecretGet: async () => JSON.stringify({ appId: "cli_test", appSecret: "sec" }),
      hostSecretSet: async () => {},
      hostSecretDelete: async () => {},
      onTriggerPartnerTurn: async () => ({ replyText: "normal" }),
      onRequestExternalSendApproval: () => {},
      getRemoteApprovalSettings: () => ({
        mode: "auto",
        delaySeconds: 0,
        syncMatterHandoffs: true,
        handoffDelaySeconds: 0,
      }),
      getMatterSummary: () => matter,
      listMattersForRemote: () => [matter],
      onTriggerMatterNextAction: (rootTaskId, actionId) => {
        actionsLog.push({ op: "next", rootTaskId, actionId });
      },
      onSetMatterDisposition: (rootTaskId, disposition, note) => {
        actionsLog.push({ op: "disp", rootTaskId, disposition, note });
      },
      onInstructMatter: (rootTaskId, instruction) => {
        actionsLog.push({ op: "instruct", rootTaskId, instruction });
      },
      onCreateMobileTask: async ({ text }) => {
        actionsLog.push({ op: "create", text });
        return { taskId: "m-new", title: text, ownerName: "老码" };
      },
      onStopMatter: async (query) => {
        actionsLog.push({ op: "stop", query });
        return { stoppedTitle: "优化首页加载速度", message: "⏹ 已停止任务「优化首页加载速度」。" };
      },
      getDesktopIdleSeconds: async () => 300,
      plugins: [fakePlugin],
    });

    try {
      const rec = await manager.upsertPartnerConnector({
        agentId: "agent:dev",
        platform: "feishu",
        label: "测试飞书",
        modes: ["interactive"],
        scope: { allowDm: true, dmPolicy: "owner_only", ownerCanonicalIds: ["ou_owner"] },
        config: { appId: "cli_test", ownerOpenIds: ["ou_owner"] },
        secrets: { appId: "cli_test", appSecret: "sec" },
      });

      // Seed owner_dm channel & link and start stream
      agentStore.workspace.createChannel({
        id: "ext:feishu:owner",
        kind: "direct",
        title: "老板私聊",
        primaryAgentId: "agent:dev",
      });
      store.upsertChannelLink({
        endpointId: rec.endpoint.id,
        agentId: "agent:dev",
        platform: "feishu",
        sourceKind: "owner_dm",
        trustScope: "owner",
        externalChatId: "oc_owner_dm",
        externalTitle: "老板私聊",
        channelId: "ext:feishu:owner",
      });
      manager.startEndpoint(rec.endpoint.id);
      await new Promise((r) => setTimeout(r, 30));

      // 1. Trigger away-from-desk handoff forwarding
      await manager.notifyMatterHandoffReady(matter);
      assert.equal(sentMessages.length, 1);
      assert.match(sentMessages[0].text, /\[待你处理 #T1\]/);
      assert.match(sentMessages[0].text, /优化首页加载速度/);

      // 2. Simulate owner DM reply "1" -> triggers next_action
      await emitInbound({
        endpointId: rec.endpoint.id,
        platform: "feishu",
        sourceKind: "owner_dm",
        externalChatId: "oc_owner_dm",
        externalEventId: "ev-1",
        externalMessageId: "in-1",
        senderOpenId: "ou_owner",
        senderName: "老板",
        text: "1",
        mentions: [],
        mentionsBotSelf: false,
        mentionsAll: false,
        timestamp: Date.now(),
      });
      assert.deepEqual(actionsLog[0], { op: "next", rootTaskId: "matter-remote-1", actionId: "run-e2e" });
      assert.match(sentMessages.at(-1).text, /已.*执行下一步/);

      // 3. Simulate /盘面 command
      await emitInbound({
        endpointId: rec.endpoint.id,
        platform: "feishu",
        sourceKind: "owner_dm",
        externalChatId: "oc_owner_dm",
        externalEventId: "ev-2",
        externalMessageId: "in-2",
        senderOpenId: "ou_owner",
        senderName: "老板",
        text: "/盘面",
        mentions: [],
        mentionsBotSelf: false,
        mentionsAll: false,
        timestamp: Date.now(),
      });
      assert.match(sentMessages.at(-1).text, /任务概览/);

      // 4. Simulate /派 command
      await emitInbound({
        endpointId: rec.endpoint.id,
        platform: "feishu",
        sourceKind: "owner_dm",
        externalChatId: "oc_owner_dm",
        externalEventId: "ev-3",
        externalMessageId: "in-3",
        senderOpenId: "ou_owner",
        senderName: "老板",
        text: "/派 帮我整理周报",
        mentions: [],
        mentionsBotSelf: false,
        mentionsAll: false,
        timestamp: Date.now(),
      });
      assert.deepEqual(actionsLog.at(-1), { op: "create", text: "帮我整理周报" });
      assert.match(sentMessages.at(-1).text, /已新建后台任务/);
    } finally {
      manager.close();
      agentStore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
