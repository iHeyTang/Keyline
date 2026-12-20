import { providerExports } from "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  MATTER_HANDOFF_CARD_ACTION as FEISHU_MATTER_HANDOFF_CARD_ACTION,
  buildRemoteHandoffOptions,
  formatRemoteDigestSummary,
  formatRemoteMatterHandoffPrompt,
  formatRemotePlateSummary,
  parseOwnerHandoffReply,
  parseOwnerRemoteCommand,
} from "./connectors/remote-task-control.ts";
import { ConnectorManager } from "./connectors/connector-manager.ts";
import { AgentStore } from "./store.ts";

const { buildFeishuMatterHandoffCard, parseFeishuCardActionEvent } = providerExports("feishu");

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
    progressDone: 1,
    progressTotal: 1,
    bossSummary: overrides.bossSummary ?? "已完成鉴权路由重构并通过单元测试",
    pendingDecisionCount: 0,
    subtaskCount: 0,
    artifactCount: 0,
  };
}

describe("remote mobile IM task control", () => {
  it("formats handoff prompts and parses numbered / keyword / free-text owner replies", () => {
    const matter = makeMatter({
      bossSummary: "已完成鉴权路由重构并通过单元测试",
    });
    const options = buildRemoteHandoffOptions();
    assert.equal(options.length, 2);
    assert.equal(options[0].kind, "close");
    assert.equal(options[1].kind, "wait");

    const prompt = formatRemoteMatterHandoffPrompt({ shortCode: "#T1", matter, agentName: "老码", options });
    assert.match(prompt, /\[待你处理 #T1\] 老码/);
    assert.match(prompt, /现况：已完成鉴权路由重构并通过单元测试/);
    assert.match(prompt, /1\. ✓ 标记完成/);
    assert.match(prompt, /2\. ⏸ 搁置等待/);

    const pending = [{
      shortCode: "#T1",
      rootTaskId: "matter-1",
      taskTitle: matter.task.title,
      agentName: "老码",
      options,
      createdAt: Date.now(),
    }];

    const pick1 = parseOwnerHandoffReply("1", pending);
    assert.equal(pick1?.kind, "close");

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
    const patchedCards = [];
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
        sentMessages.push({ target, text: content.text, format: content.format, cardPayload: content.cardPayload });
        return { externalMessageId: `om_handoff_${sentMessages.length}`, chunksSent: 1 };
      },
      updateMessage: async (_ctx, messageId, content) => {
        patchedCards.push({ messageId, content });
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

      // 1. Trigger away-from-desk handoff forwarding -> Feishu uses interactive Card JSON 2.0
      await manager.notifyMatterHandoffReady(matter);
      assert.equal(sentMessages.length, 1);
      assert.equal(sentMessages[0].format, "card");
      assert.equal(sentMessages[0].cardPayload?.schema, "2.0");
      assert.equal(sentMessages[0].cardPayload?.header?.template, "blue");
      assert.match(sentMessages[0].text, /\[待你处理 #T1\]/);
      assert.match(sentMessages[0].text, /优化首页加载速度/);

      // 2. Simulate owner DM reply "1" -> closes matter cleanly and patches original Feishu card in-place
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
      assert.deepEqual(actionsLog[0], { op: "disp", rootTaskId: "matter-remote-1", disposition: "closed", note: undefined });
      assert.match(sentMessages.at(-1).text, /标记完成/);
      assert.equal(patchedCards.length, 1);
      assert.equal(patchedCards[0].messageId, "om_handoff_1");
      assert.equal(patchedCards[0].content.cardPayload.header.template, "green");
      assert.equal(
        patchedCards[0].content.cardPayload.body.elements.filter((el) => el.tag === "button").length,
        0,
      );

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

  it("builds compact Feishu Card JSON 2.0 payloads for pending and resolved matter handoffs", () => {
    const pendingCard = buildFeishuMatterHandoffCard({
      shortCode: "#T1",
      rootTaskId: "matter-feishu-1",
      taskTitle: "跟进 superun 飞书待办需求",
      matterPhase: "completed",
      bossSummary: "「我的待办台账」的「来源」列现在可以直接点开。已为 34 条飞书事项补上定位指引，并读回核对。",
      agentName: "superun 飞书事务助理",
      totalPendingCount: 1,
      state: "pending",
    });

    assert.equal(pendingCard.schema, "2.0");
    assert.equal(pendingCard.config.update_multi, true);
    assert.equal(pendingCard.header.template, "blue");
    assert.equal(pendingCard.header.title.content, "待你处理 · superun 飞书事务助理");
    assert.equal(pendingCard.header.subtitle, undefined);
    assert.equal(pendingCard.header.text_tag_list[0].text.content, "#T1");
    assert.equal(pendingCard.body.elements.find((el) => el.tag === "collapsible_panel"), undefined);

    const buttons = pendingCard.body.elements.filter((el) => el.tag === "button");
    assert.equal(buttons.length, 2);
    assert.equal(buttons[0].type, "primary");
    assert.equal(buttons[0].size, "large");
    assert.equal(buttons[0].width, "fill");
    assert.equal(buttons[0].text.content, "✓ 标记完成");
    assert.deepEqual(buttons[0].behaviors[0].value, {
      kl_action: FEISHU_MATTER_HANDOFF_CARD_ACTION,
      root_task_id: "matter-feishu-1",
      short_code: "#T1",
      action_kind: "close",
      action_label: "标记完成",
    });
    assert.equal(buttons[1].type, "default");
    assert.equal(buttons[1].size, "large");
    assert.equal(buttons[1].text.content, "⏸ 搁置等待");
    assert.equal(buttons[1].behaviors[0].value.action_kind, "wait");

    const markdownBlocks = pendingCard.body.elements.filter((el) => el.tag === "markdown");
    assert.match(markdownBlocks[0].content, /\*\*跟进 superun 飞书待办需求\*\*/);
    assert.match(markdownBlocks.at(-1).content, /回复「#T1 你的补充要求」/);

    // Long multi-line summary tucks full detail into a collapsed panel + shows multi-pending subtitle
    const longCard = buildFeishuMatterHandoffCard({
      shortCode: "#T2",
      rootTaskId: "matter-feishu-2",
      taskTitle: "核对多端发布清单",
      matterPhase: "needs_boss",
      bossSummary: "第一行进度说明\n第二行详细指标核对完成\n第三行接口灰度验证通过\n第四行待你拍板是否立即放量发布到全量用户群组。",
      agentName: "发布助理",
      totalPendingCount: 3,
      state: "pending",
    });
    assert.equal(longCard.header.template, "orange");
    assert.equal(longCard.header.title.content, "待你确认 · 发布助理");
    assert.equal(longCard.header.subtitle?.content, "另有 2 项待处理");
    const detailPanel = longCard.body.elements.find((el) => el.tag === "collapsible_panel");
    assert.ok(detailPanel);
    assert.equal(detailPanel.expanded, false);
    assert.match(detailPanel.elements[0].content, /第四行待你拍板/);

    const interruptedCard = buildFeishuMatterHandoffCard({
      shortCode: "#T3",
      rootTaskId: "matter-feishu-3",
      taskTitle: "批量同步数据",
      matterPhase: "interrupted",
      agentName: "同步助理",
      state: "pending",
    });
    assert.equal(interruptedCard.header.template, "red");
    assert.equal(interruptedCard.header.title.content, "运行中断 · 同步助理");

    // Resolved states drop all action buttons and render compact single-line audit strips
    const closedCard = buildFeishuMatterHandoffCard({
      shortCode: "#T1",
      rootTaskId: "matter-feishu-1",
      taskTitle: "跟进 superun 飞书待办需求",
      agentName: "superun 飞书事务助理",
      state: "resolved",
      outcome: "close",
      source: "mobile",
    });
    assert.equal(closedCard.header.template, "green");
    assert.equal(closedCard.header.title.content, "已完成 · superun 飞书事务助理");
    assert.equal(closedCard.body.elements.filter((el) => el.tag === "button").length, 0);
    assert.match(closedCard.body.elements[0].content, /已标记完成.*（手机）/);

    const waitCard = buildFeishuMatterHandoffCard({
      shortCode: "#T1",
      rootTaskId: "matter-feishu-1",
      taskTitle: "跟进 superun 飞书待办需求",
      agentName: "superun 飞书事务助理",
      state: "resolved",
      outcome: "wait",
      source: "desktop",
      note: "等周五评审",
    });
    assert.equal(waitCard.header.template, "wathet");
    assert.equal(waitCard.header.title.content, "已搁置 · superun 飞书事务助理");
    assert.match(waitCard.body.elements[0].content, /已移入等待中.*（桌面）.*备注：等周五评审/);

    const viewedCard = buildFeishuMatterHandoffCard({
      shortCode: "#T1",
      rootTaskId: "matter-feishu-1",
      taskTitle: "跟进 superun 飞书待办需求",
      agentName: "superun 飞书事务助理",
      state: "resolved",
      outcome: "viewed",
      source: "desktop",
    });
    assert.equal(viewedCard.header.template, "grey");
    assert.equal(viewedCard.header.title.content, "已查看 · superun 飞书事务助理");
    assert.match(viewedCard.body.elements[0].content, /已在桌面端查看/);
  });

  it("handles Feishu handoff card button callbacks, owner auth, desktop sync, superseded cards, and non-card fallback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keyline-feishu-handoff-card-"));
    const agentStore = new AgentStore(dir);
    const store = agentStore.connectors;
    agentStore.workspace.upsertAgent({ id: "agent:dev", name: "飞书事务助理" });

    const sentMessages = [];
    const patchedCards = [];
    const actionsLog = [];
    let delayNextSend = null;

    const mockFeishuPlugin = {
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
      send: async (_ctx, target, content) => {
        if (delayNextSend) {
          const waiter = delayNextSend;
          delayNextSend = null;
          await waiter;
        }
        sentMessages.push({ platform: "feishu", target, content });
        return { externalMessageId: `om_card_${sentMessages.length}`, chunksSent: 1 };
      },
      updateMessage: async (_ctx, messageId, content) => {
        patchedCards.push({ messageId, content });
      },
    };

    const mockWeChatPlugin = {
      platform: "wechat",
      label: "微信",
      capabilities: {
        inboundStream: false,
        inboundPoll: false,
        outboundSend: true,
        supportsThreads: false,
        supportsMentions: false,
        supportsMarkdown: false,
        supportsGroups: false,
        supportsAttachments: false,
        maxMessageLength: 2000,
      },
      verify: async () => ({ ok: true, detail: "ok" }),
      send: async (_ctx, target, content) => {
        sentMessages.push({ platform: "wechat", target, content });
        return { externalMessageId: `wx_${sentMessages.length}`, chunksSent: 1 };
      },
    };

    const mattersById = new Map();
    let currentSettings = {
      mode: "auto",
      delaySeconds: 0,
      syncMatterHandoffs: true,
      handoffDelaySeconds: 0,
    };

    const manager = new ConnectorManager({
      store,
      getAgentName: () => "飞书事务助理",
      getAgentOrgId: () => undefined,
      ensureChannelRecord: () => {},
      hostSecretGet: async () => JSON.stringify({ appId: "cli_test", appSecret: "sec" }),
      hostSecretSet: async () => {},
      hostSecretDelete: async () => {},
      onTriggerPartnerTurn: async () => ({ replyText: "normal" }),
      onRequestExternalSendApproval: () => {},
      getRemoteApprovalSettings: () => currentSettings,
      getMatterSummary: (id) => mattersById.get(id) ?? null,
      listMattersForRemote: () => [...mattersById.values()],
      onSetMatterDisposition: (rootTaskId, disposition, note, source) => {
        actionsLog.push({ rootTaskId, disposition, note, source });
        const existing = mattersById.get(rootTaskId);
        if (existing) {
          mattersById.set(rootTaskId, { ...existing, disposition });
        }
      },
      getDesktopIdleSeconds: async () => 300,
      plugins: [mockFeishuPlugin, mockWeChatPlugin],
    });

    try {
      const feishuRec = await manager.upsertPartnerConnector({
        agentId: "agent:dev",
        platform: "feishu",
        label: "测试飞书",
        modes: ["interactive"],
        scope: { allowDm: true, dmPolicy: "owner_only", ownerCanonicalIds: ["ou_real_boss"] },
        config: { appId: "cli_test", ownerOpenIds: ["ou_real_boss"] },
        secrets: { appId: "cli_test", appSecret: "sec" },
      });
      agentStore.workspace.createChannel({
        id: "ext:feishu:boss",
        kind: "direct",
        title: "老板私聊",
        primaryAgentId: "agent:dev",
      });
      store.upsertChannelLink({
        endpointId: feishuRec.endpoint.id,
        agentId: "agent:dev",
        platform: "feishu",
        sourceKind: "owner_dm",
        trustScope: "owner",
        externalChatId: "oc_boss_dm",
        externalTitle: "老板私聊",
        channelId: "ext:feishu:boss",
      });

      // 1) Push handoff #T1 -> verify Feishu interactive card & stranger click rejection & owner button click
      const m1 = makeMatter({ id: "matter-btn-1", title: "跟进飞书待办需求", lastDeliveredAt: 1_000 });
      mattersById.set(m1.task.id, m1);
      await manager.notifyMatterHandoffReady(m1);

      assert.equal(sentMessages.length, 1);
      assert.equal(sentMessages[0].content.format, "card");
      const card1 = sentMessages[0].content.cardPayload;
      const closeBtnVal = card1.body.elements.find((e) => e.tag === "button").behaviors[0].value;
      assert.equal(closeBtnVal.kl_action, FEISHU_MATTER_HANDOFF_CARD_ACTION);
      assert.equal(closeBtnVal.root_task_id, "matter-btn-1");
      assert.equal(closeBtnVal.action_kind, "close");

      // Non-owner click must be blocked
      const strangerAction = parseFeishuCardActionEvent(feishuRec.endpoint.id, {
        schema: "2.0",
        header: { event_id: "ev_stranger", event_type: "card.action.trigger" },
        event: {
          operator: { open_id: "ou_stranger" },
          token: "tok-1",
          action: { tag: "button", value: closeBtnVal },
          context: { open_message_id: "om_card_1", open_chat_id: "oc_boss_dm" },
        },
      });
      assert.ok(strangerAction);
      const strangerRes = await manager.handleCardAction(strangerAction);
      assert.equal(strangerRes?.toast?.type, "warning");
      assert.equal(actionsLog.length, 0);

      // Owner clicks "标记完成" -> marks closed, updates card in-place to green
      const ownerCloseAction = parseFeishuCardActionEvent(feishuRec.endpoint.id, {
        schema: "2.0",
        header: { event_id: "ev_owner_close", event_type: "card.action.trigger" },
        event: {
          operator: { open_id: "ou_real_boss" },
          token: "tok-2",
          action: { tag: "button", value: closeBtnVal },
          context: { open_message_id: "om_card_1", open_chat_id: "oc_boss_dm" },
        },
      });
      const closeRes = await manager.handleCardAction(ownerCloseAction);
      assert.equal(closeRes?.toast?.type, "success");
      assert.match(closeRes?.toast?.content, /已标记完成/);
      assert.deepEqual(actionsLog[0], {
        rootTaskId: "matter-btn-1",
        disposition: "closed",
        note: undefined,
        source: "mobile",
      });
      assert.equal(patchedCards.length, 1);
      assert.equal(patchedCards[0].messageId, "om_card_1");
      assert.equal(patchedCards[0].content.cardPayload.header.template, "green");
      assert.equal(patchedCards[0].content.cardPayload.body.elements.filter((e) => e.tag === "button").length, 0);

      // Duplicate click returns calm info toast without mutating again
      const dupRes = await manager.handleCardAction(ownerCloseAction);
      assert.equal(dupRes?.toast?.type, "info");
      assert.equal(actionsLog.length, 1);

      // 2) Push handoff #T2 -> owner clicks "搁置等待" -> marks waiting, updates card to wathet
      const m2 = makeMatter({ id: "matter-btn-2", title: "同步客户反馈", lastDeliveredAt: 2_000 });
      mattersById.set(m2.task.id, m2);
      await manager.notifyMatterHandoffReady(m2);
      const card2 = sentMessages[1].content.cardPayload;
      const waitBtnVal = card2.body.elements.filter((e) => e.tag === "button")[1].behaviors[0].value;
      const waitAction = parseFeishuCardActionEvent(feishuRec.endpoint.id, {
        schema: "2.0",
        header: { event_id: "ev_owner_wait", event_type: "card.action.trigger" },
        event: {
          operator: { open_id: "ou_real_boss" },
          token: "tok-3",
          action: { tag: "button", value: waitBtnVal },
          context: { open_message_id: "om_card_2", open_chat_id: "oc_boss_dm" },
        },
      });
      const waitRes = await manager.handleCardAction(waitAction);
      assert.equal(waitRes?.toast?.type, "success");
      assert.match(waitRes?.toast?.content, /已移入等待中/);
      assert.equal(actionsLog[1].disposition, "waiting");
      assert.equal(patchedCards.at(-1).messageId, "om_card_2");
      assert.equal(patchedCards.at(-1).content.cardPayload.header.template, "wathet");

      // 3) Desktop viewed/handled updates pushed Feishu card in-place
      const m3 = makeMatter({ id: "matter-desk-3", title: "整理季度汇报", lastDeliveredAt: 3_000 });
      mattersById.set(m3.task.id, m3);
      await manager.notifyMatterHandoffReady(m3);
      await manager.notifyMatterHandoffHandled("matter-desk-3", { outcome: "viewed", source: "desktop" });
      assert.equal(patchedCards.at(-1).messageId, "om_card_3");
      assert.equal(patchedCards.at(-1).content.cardPayload.header.template, "grey");
      assert.match(patchedCards.at(-1).content.cardPayload.body.elements[0].content, /已在桌面端查看/);

      // 4) Newer turn for same matter supersedes older card in-place and blocks stale clicks on old card
      const m4v1 = makeMatter({ id: "matter-sup-4", title: "多轮交付任务", lastDeliveredAt: 4_000, bossSummary: "第一轮结果" });
      mattersById.set(m4v1.task.id, m4v1);
      await manager.notifyMatterHandoffReady(m4v1); // om_card_4
      const m4v2 = makeMatter({ id: "matter-sup-4", title: "多轮交付任务", lastDeliveredAt: 5_000, bossSummary: "第二轮结果" });
      mattersById.set(m4v2.task.id, m4v2);
      await manager.notifyMatterHandoffReady(m4v2); // om_card_5, patches om_card_4 to superseded
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(patchedCards.some((p) => p.messageId === "om_card_4" && p.content.cardPayload.header.template === "grey"));
      const staleClick = parseFeishuCardActionEvent(feishuRec.endpoint.id, {
        schema: "2.0",
        header: { event_id: "ev_stale_4", event_type: "card.action.trigger" },
        event: {
          operator: { open_id: "ou_real_boss" },
          token: "tok-4",
          action: {
            tag: "button",
            value: { kl_action: FEISHU_MATTER_HANDOFF_CARD_ACTION, root_task_id: "matter-sup-4", action_kind: "close" },
          },
          context: { open_message_id: "om_card_4", open_chat_id: "oc_boss_dm" },
        },
      });
      const staleRes = await manager.handleCardAction(staleClick);
      assert.equal(staleRes?.toast?.type, "info");
      assert.match(staleRes?.toast?.content, /已有更新/);

      // 5) Race guard: desktop handles matter while Feishu send() is in-flight -> immediately patches after send lands
      let releaseSend;
      delayNextSend = new Promise((resolve) => { releaseSend = resolve; });
      const m5 = makeMatter({ id: "matter-race-5", title: "并发查看测试", lastDeliveredAt: 6_000 });
      mattersById.set(m5.task.id, m5);
      const inflight = manager.notifyMatterHandoffReady(m5);
      await new Promise((r) => setTimeout(r, 10));
      mattersById.set(m5.task.id, { ...m5, lastViewedAt: 6_500 });
      await manager.notifyMatterHandoffHandled("matter-race-5", { outcome: "viewed", source: "desktop" });
      releaseSend();
      await inflight;
      assert.equal(patchedCards.at(-1).messageId, "om_card_6");
      assert.equal(patchedCards.at(-1).content.cardPayload.header.template, "grey");

      // 6) Non-Feishu platform (WeChat) keeps markdown/text format without Feishu cardPayload
      const wechatRec = await manager.upsertPartnerConnector({
        agentId: "agent:dev",
        platform: "wechat",
        label: "测试微信",
        modes: ["interactive"],
        scope: { allowDm: true, dmPolicy: "owner_only" },
        config: {},
        secrets: { botToken: "wx_tok" },
      });
      agentStore.workspace.createChannel({
        id: "ext:wechat:boss",
        kind: "direct",
        title: "微信私聊",
        primaryAgentId: "agent:dev",
      });
      store.upsertChannelLink({
        endpointId: wechatRec.endpoint.id,
        agentId: "agent:dev",
        platform: "wechat",
        sourceKind: "owner_dm",
        trustScope: "owner",
        externalChatId: "wx_boss_dm",
        externalTitle: "微信私聊",
        channelId: "ext:wechat:boss",
      });
      currentSettings = {
        mode: "connector",
        endpointId: wechatRec.endpoint.id,
        delaySeconds: 0,
        syncMatterHandoffs: true,
        handoffDelaySeconds: 0,
      };
      const m6 = makeMatter({ id: "matter-wx-6", title: "微信文本降级测试", lastDeliveredAt: 7_000 });
      mattersById.set(m6.task.id, m6);
      await manager.notifyMatterHandoffReady(m6);
      const wxMsg = sentMessages.at(-1);
      assert.equal(wxMsg.platform, "wechat");
      assert.equal(wxMsg.content.format, "markdown");
      assert.equal(wxMsg.content.cardPayload, undefined);
      assert.match(wxMsg.content.text, /\[待你处理 #T\d+\]/);
    } finally {
      manager.close();
      agentStore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
