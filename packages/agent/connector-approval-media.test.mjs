import { providerExports } from "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { ConnectorManager } from "./connectors/connector-manager.ts";
import {
  APPROVAL_CARD_ACTION as FEISHU_APPROVAL_CARD_ACTION,
  formatRemoteApprovalPrompt,
  formatRemoteApprovalResolutionNotice,
  parseOwnerApprovalReply,
} from "./connectors/remote-approval.ts";
import { AgentEngine } from "./engine.ts";
import { TeamOrchestrator } from "./orchestrator.ts";
import { AgentStore } from "./store.ts";

const { dingtalkPlugin, parseDingTalkBotCallback } = providerExports("dingtalk");
const {
  feishuPlugin,
  parseFeishuCardActionEvent,
  parseFeishuReceiveEvent,
  buildFeishuApprovalCard,
} = providerExports("feishu");
const { parseWeChatIlinkMessage, wechatPlugin } = providerExports("wechat");
const { parseWeComBotCallback, wecomPlugin } = providerExports("wecom");

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "keyline-im-approval-media-"));
  tempDirs.push(dir);
  return dir;
}

const SAMPLE_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41,
  0x54, 0x08, 0xd7, 0x63, 0xf8, 0xff, 0xff, 0x3f,
  0x00, 0x05, 0xfe, 0x02, 0xfe, 0xdc, 0xcc, 0x59,
  0xe7, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);

const SAMPLE_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n", "utf8");

function makeSampleApproval(overrides = {}) {
  return {
    id: overrides.id ?? "apr-1",
    channelId: overrides.channelId ?? "channel:general",
    agentId: overrides.agentId ?? "agent:general",
    actionKind: overrides.actionKind ?? "destructive_command",
    title: overrides.title ?? "执行生产环境数据库迁移脚本",
    summary: overrides.summary ?? "将在主库执行 v2.4 schema migration",
    options: overrides.options ?? [
      { id: "approve", label: "批准执行", description: "立即运行迁移", tone: "primary" },
      { id: "reject", label: "驳回取消", description: "暂停发布", tone: "destructive" },
    ],
    detail: overrides.detail ?? { command: "npm run db:migrate -- --env=prod" },
    status: overrides.status ?? "pending",
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    ...overrides,
  };
}

async function withMockFetch(handler, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(new URL(urlStr), init);
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

describe("Part A: remote-approval pure formatting & parsing", () => {
  it("formats mobile-friendly approval prompt and resolution sync notices", () => {
    const approval = makeSampleApproval({
      detail: {
        command: "npm run db:migrate",
        url: "https://deploy.example.com/release/42",
      },
    });
    const prompt = formatRemoteApprovalPrompt({
      shortCode: "#A1",
      approval,
      agentName: "运维伙伴",
      totalPendingCount: 2,
    });
    assert.ok(prompt.includes("[待拍板 #A1]"));
    assert.ok(prompt.includes("运维伙伴"));
    assert.ok(prompt.includes("共 2 条待拍板"));
    assert.ok(prompt.includes("执行生产环境数据库迁移脚本"));
    assert.ok(prompt.includes("npm run db:migrate"));
    assert.ok(prompt.includes("https://deploy.example.com/release/42"));
    assert.ok(prompt.includes("1. 批准执行"));
    assert.ok(prompt.includes("2. 驳回取消"));
    assert.ok(prompt.includes("直接回复「批准」「驳回」或序号「1」"));

    const mobileNotice = formatRemoteApprovalResolutionNotice({
      shortCode: "#A1",
      approval: { ...approval, status: "approved", chosenOptionId: "approve", decisionNote: "先灰度" },
      source: "mobile",
    });
    assert.ok(mobileNotice.includes("✅ 已通过手机拍板"));
    assert.ok(mobileNotice.includes("批准执行"));
    assert.ok(mobileNotice.includes("先灰度"));

    const desktopNotice = formatRemoteApprovalResolutionNotice({
      shortCode: "#A1",
      approval: { ...approval, status: "rejected", chosenOptionId: "reject" },
      source: "desktop",
    });
    assert.ok(desktopNotice.includes("已在桌面端驳回"));
    assert.doesNotMatch(desktopNotice, /✅/);
    const rejected = formatRemoteApprovalResolutionNotice({
      shortCode: "#A2", approval: { ...approval, status: "rejected" }, source: "mobile", chosenLabel: "No",
    });
    assert.match(rejected, /手机端驳回.*No/);
    assert.doesNotMatch(rejected, /✅|已通过/);
    assert.ok(desktopNotice.includes("驳回取消"));
  });

  it("parses approve/reject words, option indices, #codes, trailing notes, and approve_and_auto_send", () => {
    const older = makeSampleApproval({
      id: "apr-old",
      actionKind: "external_send",
      title: "发送飞书群回复",
      options: [
        { id: "approve_send", label: "批准发送", tone: "primary" },
        { id: "approve_and_auto_send", label: "批准并以后自动发送", tone: "default" },
        { id: "reject", label: "取消发送", tone: "destructive" },
      ],
      createdAt: 1000,
    });
    const newer = makeSampleApproval({
      id: "apr-new",
      title: "部署新版本",
      createdAt: 2000,
    });
    const pending = [
      { shortCode: "#A1", approval: older },
      { shortCode: "#A2", approval: newer },
    ];

    // Bare approve -> targets newest (#A2)
    const r1 = parseOwnerApprovalReply("批准", pending);
    assert.equal(r1?.approvalId, "apr-new");
    assert.equal(r1?.status, "approved");
    assert.equal(r1?.chosenOptionId, "approve");

    // Explicit #A1 with note
    const r2 = parseOwnerApprovalReply("#A1 批准 顺便抄送销售组", pending);
    assert.equal(r2?.approvalId, "apr-old");
    assert.equal(r2?.shortCode, "#A1");
    assert.equal(r2?.status, "approved");
    assert.equal(r2?.note, "顺便抄送销售组");

    // #1 shorthand and A1 shorthand
    const r3 = parseOwnerApprovalReply("#1 驳回 措辞太硬", pending);
    assert.equal(r3?.approvalId, "apr-old");
    assert.equal(r3?.status, "rejected");
    assert.equal(r3?.chosenOptionId, "reject");
    assert.equal(r3?.note, "措辞太硬");

    const r4 = parseOwnerApprovalReply("A1 批准并自动发送", pending);
    assert.equal(r4?.approvalId, "apr-old");
    assert.equal(r4?.status, "approved");
    assert.equal(r4?.chosenOptionId, "approve_and_auto_send");

    // Option indices (bare targets newest; #code targets specific card; destructive option maps to rejected)
    const r5 = parseOwnerApprovalReply("2", pending);
    assert.equal(r5?.approvalId, "apr-new");
    assert.equal(r5?.status, "rejected");
    assert.equal(r5?.chosenOptionId, "reject");

    const r6 = parseOwnerApprovalReply("#A1 选 2", pending);
    assert.equal(r6?.approvalId, "apr-old");
    assert.equal(r6?.status, "approved");
    assert.equal(r6?.chosenOptionId, "approve_and_auto_send");

    const r7 = parseOwnerApprovalReply("#A1 第3个 暂时不发", pending);
    assert.equal(r7?.approvalId, "apr-old");
    assert.equal(r7?.status, "rejected");
    assert.equal(r7?.chosenOptionId, "reject");
    assert.equal(r7?.note, "暂时不发");

    // English keywords & soft words
    assert.equal(parseOwnerApprovalReply("approve looks great", pending)?.status, "approved");
    assert.equal(parseOwnerApprovalReply("approve looks great", pending)?.note, "looks great");
    assert.equal(parseOwnerApprovalReply("yes", pending)?.status, "approved");
    assert.equal(parseOwnerApprovalReply("ok", pending)?.status, "approved");
    assert.equal(parseOwnerApprovalReply("好的。", pending)?.status, "approved");
    assert.equal(parseOwnerApprovalReply("y", pending)?.status, "approved");
    assert.equal(parseOwnerApprovalReply("reject too risky", pending)?.status, "rejected");
    assert.equal(parseOwnerApprovalReply("deny", pending)?.status, "rejected");
    assert.equal(parseOwnerApprovalReply("cancel", pending)?.status, "rejected");
    assert.equal(parseOwnerApprovalReply("no", pending)?.status, "rejected");

    // Unknown code returns null (never silently applies to another card)
    assert.equal(parseOwnerApprovalReply("#A9 批准", pending), null);
  });

  it("never hijacks normal chat messages or questions", () => {
    const pending = [{ shortCode: "#A1", approval: makeSampleApproval() }];

    const nonReplies = [
      "帮我查一下昨天批准的合同",
      "确认一下明天的会议安排",
      "通过这个接口查一下销售数据",
      "好的，帮我查一下今天的天气和新闻？",
      "ok 帮我写个脚本处理日志",
      "ok?",
      "好的？",
      "A100显卡价格是多少",
      "1. 首先调研\n2. 然后写代码",
      "2个问题需要确认",
      "1点钟开会",
      "yesterday I approved the document",
      "no problem, thanks",
      "同意书模板在哪里下载",
      "取消订阅怎么做",
      "9",
      "",
    ];
    for (const msg of nonReplies) {
      assert.equal(parseOwnerApprovalReply(msg, pending), null, `should NOT hijack: ${msg}`);
    }
    assert.equal(parseOwnerApprovalReply("批准", []), null);
  });
});

describe("Part A+B: ConnectorManager + TeamOrchestrator end-to-end approval sync & outbound attachments", () => {
  it("pushes approval to owner DM, resolves from mobile without invoking LLM, and syncs desktop resolutions", async () => {
    const dir = makeTempDir();
    const store = new AgentStore(dir);
    const sentMessages = [];
    const llmTurns = [];

    const mockFeishuPlugin = {
      platform: "feishu",
      label: "Mock Feishu",
      capabilities: {
        ingestion: ["push_ws"],
        identities: ["bot"],
        outbound: {
          canReply: true,
          canSendProactive: true,
          supportsThreads: true,
          supportsInteractiveCard: false,
          maxTextChars: 3600,
        },
      },
      async verify() {
        return { ok: true, message: "ok", externalActorId: "ou_bot_1", externalActorName: "助手" };
      },
      async send(_ctx, target, message) {
        sentMessages.push({ target, message });
        return { externalMessageId: `om_sent_${sentMessages.length}`, chunksSent: 1 };
      },
    };

    let manager;
    const orchestrator = new TeamOrchestrator(store, {
      onStateChange: () => {},
      scheduleTick: () => {},
      onApprovalCreated: (approval) => {
        void manager.notifyApprovalCreated(approval);
      },
      onApprovalResolved: (approval, meta) => {
        void manager.notifyApprovalResolved(approval, meta?.source ?? "desktop");
      },
    });

    manager = new ConnectorManager({
      store: store.connectors,
      plugins: [mockFeishuPlugin],
      getRemoteApprovalSettings: () => ({ mode: "auto", delaySeconds: 0 }),
      getApproval: (id) => store.workspace.getApproval(id),
      getAgentName: (id) => {
        try { return store.workspace.getAgent(id).name; } catch { return id; }
      },
      getAgentOrgId: (id) => {
        try { return store.workspace.getAgent(id).orgId; } catch { return undefined; }
      },
      ensureChannelRecord: (input) => {
        try {
          store.workspace.getChannel(input.id);
        } catch {
          store.workspace.createChannel({
            id: input.id,
            orgId: input.orgId,
            kind: "direct",
            title: input.title,
            description: input.description,
            primaryAgentId: input.primaryAgentId,
          });
        }
      },
      onTriggerPartnerTurn: async (payload) => {
        llmTurns.push(payload);
        return { replyText: `收到普通消息：${payload.event.text}` };
      },
      onRequestExternalSendApproval: (input) => {
        const apr = store.workspace.createApproval({
          channelId: input.channelId,
          agentId: input.agentId,
          actionKind: "external_send",
          title: input.title,
          summary: input.summary,
          detail: input.detail,
        });
        void manager.notifyApprovalCreated(apr);
      },
      onResolveApproval: (approvalId, status, note, chosenOptionId, source) =>
        orchestrator.resolveApproval(approvalId, status, note, chosenOptionId, source ?? "mobile"),
    });

    try {
      const partner = store.workspace.upsertAgent({
        id: "agent:boss-assistant",
        slug: "boss-assistant",
        name: "全能助理",
        description: "远程拍板测试伙伴",
      });

      const conn = store.connectors.upsertPartnerConnector({
        agentId: partner.id,
        platform: "feishu",
        label: "飞书私聊",
        enabled: true,
        config: { ownerOpenIds: ["ou_boss"] },
        scope: { allowDm: true, dmPolicy: "owner_only" },
        outboundPolicy: "require_approval",
        triagePolicy: { enabled: true, notifyOnUrgency: "P0", syncApprovalsToOwnerDm: true },
      });

      // 1. Seed owner_dm channel link via an initial owner message
      const seedOk = await manager.handleInboundEvent({
        externalEventId: "ev-seed-1",
        externalMessageId: "om-seed-1",
        platform: "feishu",
        endpointId: conn.endpoint.id,
        sourceKind: "peer_dm",
        externalChatId: "oc_owner_dm",
        senderOpenId: "ou_boss",
        senderName: "老板",
        senderType: "user",
        text: "你好",
        mentions: [],
        mentionsBotSelf: true,
        mentionsAll: false,
        timestamp: Date.now(),
      });
      assert.equal(seedOk, true);
      assert.equal(llmTurns.length, 1);
      sentMessages.length = 0;

      // 2. Orchestrator requests an approval -> pushed to owner DM as [待拍板 #A1]
      const decisionPromise = orchestrator.requestApprovalDecision({
        channelId: "channel:general",
        agentId: partner.id,
        actionKind: "destructive_command",
        title: "运行线上迁移",
        summary: "需要老板确认后执行",
        options: [
          { id: "approve", label: "批准执行", tone: "primary" },
          { id: "reject", label: "驳回", tone: "destructive" },
        ],
        detail: { command: "npm run migrate" },
      });

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sentMessages.length, 1);
      assert.equal(sentMessages[0].target.externalChatId, "oc_owner_dm");
      assert.ok(sentMessages[0].message.text.includes("[待拍板 #A1]"));
      assert.ok(sentMessages[0].message.text.includes("运行线上迁移"));

      // 3. Owner replies from mobile -> resolves approval, avoids LLM turn, sends mobile confirmation
      const replyHandled = await manager.handleInboundEvent({
        externalEventId: "ev-approve-1",
        externalMessageId: "om-approve-1",
        platform: "feishu",
        endpointId: conn.endpoint.id,
        sourceKind: "peer_dm",
        externalChatId: "oc_owner_dm",
        senderOpenId: "ou_boss",
        senderName: "老板",
        senderType: "user",
        text: "#A1 批准 尽快执行",
        mentions: [],
        mentionsBotSelf: true,
        mentionsAll: false,
        timestamp: Date.now(),
      });
      assert.equal(replyHandled, true);
      assert.equal(llmTurns.length, 1, "approval reply must NOT start a normal LLM turn");

      const decision = await decisionPromise;
      assert.equal(decision.status, "approved");
      assert.equal(decision.chosenOptionId, "approve");
      assert.equal(decision.note, "尽快执行");

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sentMessages.length, 2);
      assert.ok(sentMessages[1].message.text.includes("✅ 已通过手机拍板"));
      assert.ok(sentMessages[1].message.text.includes("#A1"));

      // 4. Second approval resolved on DESKTOP -> sync notice pushed to owner DM
      const secondPromise = orchestrator.requestApprovalDecision({
        channelId: "channel:general",
        agentId: partner.id,
        actionKind: "plan_approval",
        title: "确认发布方案",
        summary: "方案 A：周五发布",
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sentMessages.length, 3);
      assert.ok(sentMessages[2].message.text.includes("[待拍板 #A2]"));

      const pendingList = store.workspace.listApprovals({ status: "pending" });
      assert.equal(pendingList.length, 1);
      orchestrator.resolveApproval(pendingList[0].id, "rejected", "改到下周一", undefined, "desktop");
      const secondDecision = await secondPromise;
      assert.equal(secondDecision.status, "rejected");

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sentMessages.length, 4);
      assert.ok(sentMessages[3].message.text.includes("已在桌面端驳回"));
      assert.ok(sentMessages[3].message.text.includes("#A2"));
      assert.ok(sentMessages[3].message.text.includes("改到下周一"));

      // 5. After resolution, saying "批准" is treated as normal chat again
      await manager.handleInboundEvent({
        externalEventId: "ev-chat-after",
        externalMessageId: "om-chat-after",
        platform: "feishu",
        endpointId: conn.endpoint.id,
        sourceKind: "peer_dm",
        externalChatId: "oc_owner_dm",
        senderOpenId: "ou_boss",
        senderName: "老板",
        senderType: "user",
        text: "批准",
        mentions: [],
        mentionsBotSelf: true,
        mentionsAll: false,
        timestamp: Date.now(),
      });
      assert.equal(llmTurns.length, 2);

      // 6. Disabling syncApprovalsToOwnerDm stops pushing new approval cards
      store.connectors.upsertPartnerConnector({
        bindingId: conn.binding.id,
        endpointId: conn.endpoint.id,
        agentId: partner.id,
        platform: "feishu",
        label: "飞书私聊",
        triagePolicy: { syncApprovalsToOwnerDm: false },
      });
      const countBefore = sentMessages.length;
      const thirdApr = store.workspace.createApproval({
        channelId: "channel:general",
        agentId: partner.id,
        actionKind: "destructive_command",
        title: "不应推送的审批",
      });
      await manager.notifyApprovalCreated(thirdApr);
      assert.equal(sentMessages.length, countBefore);
    } finally {
      orchestrator.close();
      manager.close();
      store.close();
    }
  });

  it("persists outbound attachment metadata in external_send approval and hydrates artifact bytes upon approval", async () => {
    const dir = makeTempDir();
    const store = new AgentStore(dir);
    const sentMessages = [];
    const createdApprovals = [];
    const artifactMap = new Map([
      ["art-chart-1", SAMPLE_PNG],
    ]);

    const mockPlugin = {
      platform: "feishu",
      label: "Mock Feishu",
      capabilities: {
        ingestion: ["push_ws"],
        identities: ["bot"],
        outbound: { canReply: true, canSendProactive: true, supportsThreads: true, supportsInteractiveCard: false, maxTextChars: 3600 },
      },
      async verify() {
        return { ok: true, message: "ok", externalActorId: "ou_bot_2" };
      },
      async downloadAttachment(_ctx, att) {
        return {
          name: att.name || "in.png",
          mime: "image/png",
          base64: SAMPLE_PNG.toString("base64"),
          sizeBytes: SAMPLE_PNG.byteLength,
        };
      },
      async send(_ctx, target, message) {
        sentMessages.push({ target, message });
        return { externalMessageId: `om_${sentMessages.length}`, chunksSent: 1 + (message.attachments?.length ?? 0) };
      },
    };

    const receivedInboundAttachments = [];
    const manager = new ConnectorManager({
      store: store.connectors,
      plugins: [mockPlugin],
      getAgentName: () => "图表伙伴",
      getAgentOrgId: () => undefined,
      ensureChannelRecord: (input) => {
        try {
          store.workspace.getChannel(input.id);
        } catch {
          store.workspace.createChannel({
            id: input.id,
            kind: "direct",
            title: input.title,
            description: input.description,
            primaryAgentId: input.primaryAgentId,
          });
        }
      },
      onTriggerPartnerTurn: async (payload) => {
        receivedInboundAttachments.push(...(payload.attachments ?? []));
        return {
          replyText: "图表已生成，请查收",
          attachments: [
            {
              kind: "image",
              name: "sales-chart.png",
              mime: "image/png",
              base64: SAMPLE_PNG.toString("base64"),
              sizeBytes: SAMPLE_PNG.byteLength,
              artifactId: "art-chart-1",
            },
          ],
        };
      },
      onRequestExternalSendApproval: (input) => {
        createdApprovals.push(input);
      },
      readOutboundAttachmentBytes: (artifactId) => artifactMap.get(artifactId) ?? null,
    });

    try {
      const partner = store.workspace.upsertAgent({
        id: "agent:chart-bot",
        slug: "chart-bot",
        name: "图表伙伴",
        description: "图片附件测试",
      });
      const conn = store.connectors.upsertPartnerConnector({
        agentId: partner.id,
        platform: "feishu",
        label: "飞书群",
        enabled: true,
        scope: { groupPolicy: "mention_only" },
        outboundPolicy: "require_approval",
      });

      await manager.handleInboundEvent({
        externalEventId: "ev-group-img-1",
        externalMessageId: "om-group-img-1",
        platform: "feishu",
        endpointId: conn.endpoint.id,
        sourceKind: "group",
        externalChatId: "oc_group_1",
        senderOpenId: "ou_colleague",
        senderName: "同事",
        senderType: "user",
        text: "[图片]",
        attachments: [{ kind: "image", name: "input.png", externalMediaKey: "img_v3_abc", messageId: "om-group-img-1" }],
        mentions: [{ openId: "ou_bot_2", isBotSelf: true }],
        mentionsBotSelf: true,
        mentionsAll: false,
        timestamp: Date.now(),
      });

      // Inbound image was downloaded and passed to onTriggerPartnerTurn
      assert.equal(receivedInboundAttachments.length, 1);
      assert.equal(receivedInboundAttachments[0].mime, "image/png");
      assert.equal(receivedInboundAttachments[0].base64, SAMPLE_PNG.toString("base64"));

      // Group reply requires approval; attachment metadata persisted (without bloating detail with raw base64)
      assert.equal(createdApprovals.length, 1);
      const detail = createdApprovals[0].detail;
      assert.equal(detail.attachments.length, 1);
      assert.equal(detail.attachments[0].artifactId, "art-chart-1");
      assert.equal(detail.attachments[0].base64, undefined);

      // Approving external_send hydrates bytes from artifact store and delivers both text and image!
      await manager.handleApprovedExternalSend(detail);
      assert.equal(sentMessages.length, 1);
      assert.equal(sentMessages[0].message.text, "图表已生成，请查收");
      assert.equal(sentMessages[0].message.attachments.length, 1);
      assert.equal(sentMessages[0].message.attachments[0].name, "sales-chart.png");
      assert.equal(sentMessages[0].message.attachments[0].base64, SAMPLE_PNG.toString("base64"));
    } finally {
      manager.close();
      store.close();
    }
  });
});

describe("Part B: Platform media parsing, download, and Feishu multipart upload", () => {
  it("parses Feishu image/file/audio/post attachments, downloads resources, and uploads outbound image & file", async () => {
    const uploadedMultipart = [];
    const sentApiMessages = [];
    const baseUrl = "https://mock.feishu.local";

    await withMockFetch(async (url, init) => {
      const headers = new Headers(init.headers ?? {});
      if (url.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: "t_mock_feishu", expire: 7200 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/open-apis/im/v1/messages/om_img_1/resources/img_key_123") {
        assert.equal(url.searchParams.get("type"), "image");
        assert.equal(headers.get("authorization"), "Bearer t_mock_feishu");
        return new Response(SAMPLE_PNG, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (url.pathname === "/open-apis/im/v1/messages/om_file_1/resources/file_key_456") {
        assert.equal(url.searchParams.get("type"), "file");
        return new Response(SAMPLE_PDF, { status: 200, headers: { "content-type": "application/pdf" } });
      }
      if (url.pathname === "/open-apis/im/v1/images") {
        assert.ok(init.body instanceof FormData, "image upload must use FormData");
        const imageBlob = init.body.get("image");
        uploadedMultipart.push({
          endpoint: "images",
          imageType: init.body.get("image_type"),
          fileName: imageBlob?.name,
          size: imageBlob?.size,
        });
        return new Response(JSON.stringify({ code: 0, data: { image_key: "img_uploaded_001" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/open-apis/im/v1/files") {
        assert.ok(init.body instanceof FormData, "file upload must use FormData");
        const fileBlob = init.body.get("file");
        uploadedMultipart.push({
          endpoint: "files",
          fileType: init.body.get("file_type"),
          fileName: init.body.get("file_name"),
          size: fileBlob?.size,
        });
        return new Response(JSON.stringify({ code: 0, data: { file_key: "file_uploaded_002" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/open-apis/im/v1/messages") {
        sentApiMessages.push(JSON.parse(String(init.body ?? "{}")));
        return new Response(JSON.stringify({ code: 0, data: { message_id: `om_out_${sentApiMessages.length}` } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }, async () => {
      // Inbound parsing: image, file, audio, post
      const imgEv = parseFeishuReceiveEvent("ep-fs", "ou_bot", {
        header: { event_type: "im.message.receive_v1", event_id: "ev_1" },
        event: {
          sender: { sender_id: { open_id: "ou_user" }, sender_type: "user" },
          message: {
            chat_id: "oc_1",
            chat_type: "p2p",
            message_id: "om_img_1",
            message_type: "image",
            content: JSON.stringify({ image_key: "img_key_123" }),
          },
        },
      });
      assert.equal(imgEv?.text, "[图片]");
      assert.equal(imgEv?.attachments?.length, 1);
      assert.equal(imgEv?.attachments?.[0].externalMediaKey, "img_key_123");
      assert.equal(imgEv?.attachments?.[0].kind, "image");

      const fileEv = parseFeishuReceiveEvent("ep-fs", "ou_bot", {
        header: { event_type: "im.message.receive_v1", event_id: "ev_2" },
        event: {
          sender: { sender_id: { open_id: "ou_user" }, sender_type: "user" },
          message: {
            chat_id: "oc_1",
            chat_type: "p2p",
            message_id: "om_file_1",
            message_type: "file",
            content: JSON.stringify({ file_key: "file_key_456", file_name: "Q4报告.pdf" }),
          },
        },
      });
      assert.equal(fileEv?.text, "[文件: Q4报告.pdf]");
      assert.equal(fileEv?.attachments?.[0].externalMediaKey, "file_key_456");
      assert.equal(fileEv?.attachments?.[0].name, "Q4报告.pdf");

      const audioEv = parseFeishuReceiveEvent("ep-fs", "ou_bot", {
        header: { event_type: "im.message.receive_v1", event_id: "ev_3" },
        event: {
          sender: { sender_id: { open_id: "ou_user" }, sender_type: "user" },
          message: {
            chat_id: "oc_1",
            chat_type: "p2p",
            message_id: "om_aud_1",
            message_type: "audio",
            content: JSON.stringify({ file_key: "aud_key_789" }),
          },
        },
      });
      assert.equal(audioEv?.attachments?.[0].kind, "audio");
      assert.equal(audioEv?.attachments?.[0].externalMediaKey, "aud_key_789");

      const postEv = parseFeishuReceiveEvent("ep-fs", "ou_bot", {
        header: { event_type: "im.message.receive_v1", event_id: "ev_4" },
        event: {
          sender: { sender_id: { open_id: "ou_user" }, sender_type: "user" },
          message: {
            chat_id: "oc_1",
            chat_type: "p2p",
            message_id: "om_post_1",
            message_type: "post",
            content: JSON.stringify({
              zh_cn: {
                title: "巡检截图",
                content: [[{ tag: "text", text: "看下图" }, { tag: "img", image_key: "img_post_99" }]],
              },
            }),
          },
        },
      });
      assert.equal(postEv?.attachments?.length, 1);
      assert.equal(postEv?.attachments?.[0].externalMediaKey, "img_post_99");

      const ctx = {
        endpoint: {
          id: "ep-fs",
          platform: "feishu",
          identityKind: "bot",
          label: "Feishu",
          credentialKey: "k",
          config: { domain: baseUrl },
          status: "connected",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        secrets: { appId: "cli_test_media", appSecret: "sec_test_media" },
        getCursor: () => null,
        setCursor: () => {},
      };

      // Download image & PDF
      const dlImg = await feishuPlugin.downloadAttachment(ctx, imgEv.attachments[0]);
      assert.equal(dlImg?.mime, "image/png");
      assert.equal(dlImg?.base64, SAMPLE_PNG.toString("base64"));

      const dlPdf = await feishuPlugin.downloadAttachment(ctx, fileEv.attachments[0]);
      assert.equal(dlPdf?.mime, "application/pdf");
      assert.equal(dlPdf?.name, "Q4报告.pdf");
      assert.equal(dlPdf?.base64, SAMPLE_PDF.toString("base64"));

      // Outbound send with text + image + file (multipart upload + 3 messages)
      const sendRes = await feishuPlugin.send(
        ctx,
        { externalChatId: "oc_1", sourceKind: "owner_dm" },
        {
          text: "附件如下：",
          format: "markdown",
          attachments: [
            { kind: "image", name: "chart.png", mime: "image/png", base64: SAMPLE_PNG.toString("base64"), sizeBytes: SAMPLE_PNG.byteLength },
            { kind: "file", name: "report.pdf", mime: "application/pdf", base64: SAMPLE_PDF.toString("base64"), sizeBytes: SAMPLE_PDF.byteLength },
          ],
        },
      );
      assert.equal(sendRes.chunksSent, 3);
      assert.equal(uploadedMultipart.length, 2);
      assert.equal(uploadedMultipart[0].endpoint, "images");
      assert.equal(uploadedMultipart[0].imageType, "message");
      assert.equal(uploadedMultipart[0].fileName, "chart.png");
      assert.equal(uploadedMultipart[0].size, SAMPLE_PNG.byteLength);

      assert.equal(uploadedMultipart[1].endpoint, "files");
      assert.equal(uploadedMultipart[1].fileType, "stream");
      assert.equal(uploadedMultipart[1].fileName, "report.pdf");
      assert.equal(uploadedMultipart[1].size, SAMPLE_PDF.byteLength);

      assert.equal(sentApiMessages.length, 3);
      assert.equal(sentApiMessages[0].msg_type, "text");
      assert.equal(sentApiMessages[1].msg_type, "image");
      assert.deepEqual(JSON.parse(sentApiMessages[1].content), { image_key: "img_uploaded_001" });
      assert.equal(sentApiMessages[2].msg_type, "file");
      assert.deepEqual(JSON.parse(sentApiMessages[2].content), { file_key: "file_uploaded_002" });
    });
  });

  it("parses and downloads WeChat (AES-128-ECB + plaintext), WeCom, and DingTalk attachments", async () => {
    const aesKeyBuf = randomBytes(16);
    const aesKeyHex = aesKeyBuf.toString("hex");
    const cipher = createCipheriv("aes-128-ecb", aesKeyBuf, null);
    cipher.setAutoPadding(true);
    const encryptedPng = Buffer.concat([cipher.update(SAMPLE_PNG), cipher.final()]);

    const dtDownloads = [];
    const wxSent = [];
    const baseUrl = "https://mock.im.local";

    await withMockFetch(async (url, init) => {
      const headers = new Headers(init.headers ?? {});
      if (url.pathname === "/wx/encrypted.bin") {
        return new Response(encryptedPng, { status: 200, headers: { "content-type": "application/octet-stream" } });
      }
      if (url.pathname === "/wx/plain.png") {
        return new Response(SAMPLE_PNG, { status: 200, headers: { "content-type": "application/octet-stream" } });
      }
      if (url.pathname === "/ilink/bot/sendmessage") {
        wxSent.push(JSON.parse(String(init.body ?? "{}")));
        return new Response(JSON.stringify({ ret: 0, errcode: 0 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/wecom/doc.pdf") {
        return new Response(SAMPLE_PDF, { status: 200, headers: { "content-type": "application/octet-stream" } });
      }
      if (url.pathname === "/v1.0/oauth2/accessToken") {
        return new Response(JSON.stringify({ accessToken: "dt_token_media", expireIn: 7200 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/v1.0/robot/messageFiles/download") {
        const parsed = JSON.parse(String(init.body ?? "{}"));
        dtDownloads.push(parsed);
        assert.equal(headers.get("x-acs-dingtalk-access-token"), "dt_token_media");
        return new Response(JSON.stringify({ downloadUrl: `${baseUrl}/dt/media/${parsed.downloadCode}` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/dt/media/dl_code_png") {
        return new Response(SAMPLE_PNG, { status: 200, headers: { "content-type": "image/png" } });
      }
      return new Response("not found", { status: 404 });
    }, async () => {
      // 1. WeChat inbound + AES decrypt + plaintext fallback + outbound fallback summary
      const wxEv = parseWeChatIlinkMessage("ep-wx", {
        message_id: "wx-m-1",
        from_user_id: "user@im.wechat",
        message_type: 1,
        context_token: "ctx-tok-1",
        item_list: [
          { type: 2, image_item: { url: `${baseUrl}/wx/encrypted.bin`, aeskey: aesKeyHex, mid_size: encryptedPng.byteLength } },
          { type: 4, file_item: { file_name: "合同.pdf", url: `${baseUrl}/wecom/doc.pdf`, media_id: "med-1" } },
        ],
      });
      assert.equal(wxEv?.attachments?.length, 2);
      assert.equal(wxEv?.attachments?.[0].aesKey, aesKeyHex);
      assert.equal(wxEv?.attachments?.[1].name, "合同.pdf");

      const wxCtx = {
        endpoint: {
          id: "ep-wx",
          platform: "wechat",
          identityKind: "bot",
          label: "WeChat",
          credentialKey: "k",
          config: { domain: baseUrl },
          status: "connected",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        secrets: { botToken: "wx_bot_token" },
        getCursor: () => null,
        setCursor: () => {},
      };

      const decryptedImg = await wechatPlugin.downloadAttachment(wxCtx, wxEv.attachments[0]);
      assert.equal(decryptedImg?.mime, "image/png");
      assert.equal(decryptedImg?.base64, SAMPLE_PNG.toString("base64"));

      // Already-plaintext PNG with an aesKey must not corrupt bytes
      const plainImg = await wechatPlugin.downloadAttachment(wxCtx, {
        kind: "image",
        name: "wechat-image.jpg",
        downloadUrl: `${baseUrl}/wx/plain.png`,
        aesKey: aesKeyHex,
      });
      assert.equal(plainImg?.mime, "image/png");
      assert.equal(plainImg?.base64, SAMPLE_PNG.toString("base64"));

      await wechatPlugin.send(
        wxCtx,
        { externalChatId: "user@im.wechat", replyContext: { contextToken: "ctx-tok-1" } },
        {
          text: "整理好了",
          attachments: [
            { kind: "file", name: "summary.pdf", mime: "application/pdf", sizeBytes: 2048 },
          ],
        },
      );
      assert.equal(wxSent.length, 1);
      assert.ok(wxSent[0].msg.item_list[0].text_item.text.includes("summary.pdf"));

      // 2. WeCom inbound (image, file, mixed) + download + protocol safety check
      const wecomMixed = parseWeComBotCallback("ep-wc", {
        cmd: "aibot_msg_callback",
        headers: { req_id: "req-1" },
        body: {
          msgid: "wc-m-1",
          chattype: "single",
          from: { userid: "zhangsan", name: "张三" },
          msgtype: "mixed",
          mixed: {
            msg_item: [
              { msgtype: "text", text: { content: "请分析这两份资料" } },
              { msgtype: "image", image: { url: `${baseUrl}/wx/plain.png` } },
              { msgtype: "file", file: { url: `${baseUrl}/wecom/doc.pdf`, filename: "财报.pdf" } },
            ],
          },
        },
      });
      assert.equal(wecomMixed?.attachments?.length, 2);
      assert.equal(wecomMixed?.attachments?.[1].name, "财报.pdf");

      const wcPdf = await wecomPlugin.downloadAttachment({}, wecomMixed.attachments[1]);
      assert.equal(wcPdf?.mime, "application/pdf");
      assert.equal(wcPdf?.name, "财报.pdf");
      assert.equal(wcPdf?.base64, SAMPLE_PDF.toString("base64"));

      // Reject non-HTTP URLs
      const blocked = await wecomPlugin.downloadAttachment({}, { kind: "file", downloadUrl: "file:///etc/passwd" });
      assert.equal(blocked, null);

      // 3. DingTalk inbound (picture, file) + download via /v1.0/robot/messageFiles/download
      const dtPic = parseDingTalkBotCallback("ep-dt", {
        conversationId: "cid-1",
        msgId: "dt-m-1",
        conversationType: "1",
        msgtype: "picture",
        content: { downloadCode: "dl_code_png" },
        senderStaffId: "staff-1",
        senderNick: "李四",
      });
      assert.equal(dtPic?.text, "[图片]");
      assert.equal(dtPic?.attachments?.length, 1);
      assert.equal(dtPic?.attachments?.[0].externalMediaKey, "dl_code_png");

      const dtFile = parseDingTalkBotCallback("ep-dt", {
        conversationId: "cid-1",
        msgId: "dt-m-2",
        conversationType: "1",
        msgtype: "file",
        content: { downloadCode: "dl_code_doc", fileName: "报价单.xlsx" },
        senderStaffId: "staff-1",
      });
      assert.equal(dtFile?.text, "[文件: 报价单.xlsx]");
      assert.equal(dtFile?.attachments?.[0].name, "报价单.xlsx");

      const dtCtx = {
        endpoint: {
          id: "ep-dt",
          platform: "dingtalk",
          identityKind: "bot",
          label: "DingTalk",
          credentialKey: "k",
          config: { domain: baseUrl, robotCode: "robot_media_01" },
          status: "connected",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        secrets: { clientId: "ding_app_media", clientSecret: "ding_sec_media", robotCode: "robot_media_01" },
        getCursor: () => null,
        setCursor: () => {},
      };

      const dtImg = await dingtalkPlugin.downloadAttachment(dtCtx, dtPic.attachments[0]);
      assert.equal(dtDownloads.length, 1);
      assert.equal(dtDownloads[0].downloadCode, "dl_code_png");
      assert.equal(dtDownloads[0].robotCode, "robot_media_01");
      assert.equal(dtImg?.mime, "image/png");
      assert.equal(dtImg?.base64, SAMPLE_PNG.toString("base64"));
    });
  });

  it("wires AgentEngine mobile approval for external_send with artifact hydration and approve_and_auto_send", async () => {
    const dir = makeTempDir();
    const store = new AgentStore(dir);
    const keychain = new Map();
    const sentFeishu = [];
    const patchedFeishu = [];
    const uploadedImages = [];
    const baseUrl = "https://mock.feishu-engine.local";

    const engine = new AgentEngine(
      store,
      async (method, args) => {
        if (method === "connector.secret_set") {
          keychain.set(args.key, args.value);
          return { ok: true };
        }
        if (method === "connector.secret_get") {
          return { value: keychain.get(args.key) ?? null };
        }
        if (method === "connector.secret_delete") {
          keychain.delete(args.key);
          return { ok: true };
        }
        return null;
      },
      () => {},
    );

    try {
      await withMockFetch(async (url, init) => {
        if (url.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: "t_eng_tok", expire: 7200 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.pathname === "/open-apis/im/v1/images") {
          assert.ok(init.body instanceof FormData);
          uploadedImages.push(init.body.get("image")?.name);
          return new Response(JSON.stringify({ code: 0, data: { image_key: "img_eng_999" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.pathname === "/open-apis/im/v1/messages") {
          sentFeishu.push(JSON.parse(String(init.body ?? "{}")));
          return new Response(JSON.stringify({ code: 0, data: { message_id: `om_eng_${sentFeishu.length}` } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.pathname.startsWith("/open-apis/im/v1/messages/") && init?.method === "PATCH") {
          const msgId = decodeURIComponent(url.pathname.slice("/open-apis/im/v1/messages/".length));
          patchedFeishu.push({ messageId: msgId, body: JSON.parse(String(init.body ?? "{}")) });
          return new Response(JSON.stringify({ code: 0, data: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ code: 0, data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }, async () => {
        const partner = store.workspace.upsertAgent({
          id: "agent:eng-remote",
          slug: "eng-remote",
          name: "飞书执行官",
          description: "引擎端到端测试",
        });

        const conn = await engine.connectors.upsertPartnerConnector({
          agentId: partner.id,
          platform: "feishu",
          label: "飞书引擎通道",
          enabled: false,
          config: { domain: baseUrl, ownerOpenIds: ["ou_eng_boss"] },
          secrets: { appId: "cli_eng_test", appSecret: "sec_eng_test" },
          scope: { allowDm: true, dmPolicy: "owner_only" },
          outboundPolicy: "require_approval",
          triagePolicy: { enabled: true, notifyOnUrgency: "P0", syncApprovalsToOwnerDm: true },
        });
        // Enable binding in store directly without starting live WS loop in test
        store.connectors.setBindingEnabled(conn.binding.id, true);

        // Register owner_dm channel link directly
        const ownerChId = "ext:feishu:eng-owner-dm";
        store.workspace.createChannel({
          id: ownerChId,
          kind: "direct",
          title: "[飞书] 我的单聊",
          primaryAgentId: partner.id,
        });
        store.connectors.upsertChannelLink({
          channelId: ownerChId,
          agentId: partner.id,
          endpointId: conn.endpoint.id,
          platform: "feishu",
          externalChatId: "oc_eng_boss_dm",
          sourceKind: "owner_dm",
          trustScope: "owner",
          externalTitle: "[飞书] 我的单聊",
        });

        // Store a real artifact in AgentStore
        const savedArt = store.putArtifact(null, "dashboard.png", "image/png", SAMPLE_PNG);

        // Configure immediate forwarding for this test (default production delay is 15s)
        await engine.handle("remote_approval_settings_update", { mode: "auto", delaySeconds: 0 });

        // Create an external_send approval via engine RPC (triggers notifyApprovalCreated!)
        const approval = await engine.handle("approval_create", {
          channelId: ownerChId,
          agentId: partner.id,
          actionKind: "external_send",
          title: "确认发送飞书回复：研发群",
          summary: "这是发往研发群的周报与截图",
          options: [
            { id: "approve_send", label: "批准发送", tone: "primary" },
            { id: "approve_and_auto_send", label: "批准并以后自动发送", tone: "default" },
            { id: "reject", label: "取消发送", tone: "destructive" },
          ],
          detail: {
            endpointId: conn.endpoint.id,
            bindingId: conn.binding.id,
            externalChatId: "oc_eng_dev_group",
            sourceKind: "group",
            text: "这是发往研发群的周报与截图",
            attachments: [
              { kind: "image", name: "dashboard.png", mime: "image/png", sizeBytes: SAMPLE_PNG.byteLength, artifactId: savedArt.id },
            ],
          },
        });

        await new Promise((r) => setTimeout(r, 30));
        assert.equal(sentFeishu.length, 1);
        assert.equal(sentFeishu[0].receive_id, "oc_eng_boss_dm");
        assert.equal(sentFeishu[0].msg_type, "interactive");
        const pushedCard = JSON.parse(sentFeishu[0].content);
        assert.equal(pushedCard.schema, "2.0");
        assert.equal(pushedCard.header.template, "orange");
        assert.equal(pushedCard.header.text_tag_list[0].text.content, "#A1");
        assert.ok(JSON.stringify(pushedCard.body).includes("dashboard.png"));

        // Boss replies "批准并自动发送" from mobile (text fallback STILL works alongside buttons!)
        await engine.connectors.handleInboundEvent({
          externalEventId: "ev-eng-mobile-approve",
          externalMessageId: "om-eng-mobile-approve",
          platform: "feishu",
          endpointId: conn.endpoint.id,
          sourceKind: "peer_dm",
          externalChatId: "oc_eng_boss_dm",
          senderOpenId: "ou_eng_boss",
          senderName: "老板",
          senderType: "user",
          text: "批准并自动发送",
          mentions: [],
          mentionsBotSelf: true,
          mentionsAll: false,
          timestamp: Date.now(),
        });

        await new Promise((r) => setTimeout(r, 40));

        // Approval is resolved, binding upgraded to auto_in_allowlist, group received BOTH text & uploaded image, and original Feishu card PATCHed in-place!
        const updatedBinding = store.connectors.getBinding(conn.binding.id);
        assert.equal(updatedBinding?.outboundPolicy, "auto_in_allowlist");
        assert.deepEqual(uploadedImages, ["dashboard.png"]);

        const groupMsgs = sentFeishu.filter((m) => m.receive_id === "oc_eng_dev_group");
        assert.equal(groupMsgs.length, 2);
        assert.equal(groupMsgs[0].msg_type, "text");
        assert.equal(JSON.parse(groupMsgs[0].content).text, "这是发往研发群的周报与截图");
        assert.equal(groupMsgs[1].msg_type, "image");
        assert.deepEqual(JSON.parse(groupMsgs[1].content), { image_key: "img_eng_999" });

        assert.equal(patchedFeishu.length, 1);
        assert.equal(patchedFeishu[0].messageId, "om_eng_1");
        const resolvedCard = JSON.parse(patchedFeishu[0].body.content);
        assert.equal(resolvedCard.header.template, "green");
        assert.ok(resolvedCard.header.title.content.includes("已批准"));
        assert.ok(!JSON.stringify(resolvedCard.body).includes('"tag":"button"'));
        assert.ok(approval.id);
      });
    } finally {
      engine.close();
      store.close();
    }
  });
});

describe("Part C: Feishu Interactive Approval Card (JSON 2.0) & Button Callbacks", () => {
  it("builds compact Feishu Card JSON 2.0 with collapsed detail panel, small callback buttons, and 1-line resolved strip", () => {
    const approval = {
      id: "apr-card-1",
      channelId: "ch:1",
      agentId: "agent:chief",
      actionKind: "destructive_command",
      title: '允许 Codex 执行命令：/bin/zsh -lc "pwd && ls -A"',
      summary: "Codex 请求在沙箱外或以更高权限执行此命令。",
      options: [
        { id: "allow_once", label: "允许本次", description: "仅放行这一次操作", tone: "primary" },
        { id: "allow_session", label: "本会话同类放行", description: "当前会话内自动放行同类操作", tone: "default" },
        { id: "reject", label: "拒绝", description: "拒绝本次操作", tone: "destructive" },
      ],
      detail: {
        command: '/bin/zsh -lc "pwd\nls -A /tmp\ncommand -v git"',
        cwd: "/Users/zhangdehui/Documents/uxarts/CodeRepo/superun",
      },
      status: "pending",
      createdAt: Date.now(),
    };

    const pendingCard = buildFeishuApprovalCard({
      shortCode: "#A1",
      approval,
      agentName: "幕僚长",
      totalPendingCount: 1,
      state: "pending",
    });

    assert.equal(pendingCard.schema, "2.0");
    assert.equal(pendingCard.config.update_multi, true);
    assert.equal(pendingCard.header.template, "orange");
    assert.equal(pendingCard.header.title.content, "待拍板 · 幕僚长");
    assert.equal(pendingCard.header.subtitle, undefined, "single pending item omits redundant subtitle");
    assert.equal(pendingCard.header.text_tag_list[0].text.content, "#A1");

    // Compact 2-line preview strips shell wrapper, shortens cwd, and drops boilerplate option prose
    const mdBlock = pendingCard.body.elements[0].content;
    assert.ok(mdBlock.includes("**Codex 执行命令**"));
    assert.ok(mdBlock.includes("~/…/CodeRepo/superun"));
    assert.ok(mdBlock.includes("`pwd`"));
    assert.ok(mdBlock.includes("(+2 行)"));
    assert.ok(!mdBlock.includes("/bin/zsh -lc"));
    assert.ok(!mdBlock.includes("仅放行这一次操作"));
    assert.equal(pendingCard.body.elements.find((el) => el.tag === "hr"), undefined);

    // Full multiline command & directory are tucked inside a collapsed Feishu 2.0 collapsible_panel
    const detailPanel = pendingCard.body.elements.find((el) => el.tag === "collapsible_panel");
    assert.ok(detailPanel);
    assert.equal(detailPanel.expanded, false);
    assert.equal(detailPanel.header.icon.token, "down-small-ccm_outlined");
    assert.ok(detailPanel.header.title.content.includes("共 3 行"));
    assert.ok(detailPanel.elements[0].content.includes("```sh\n/bin/zsh -lc"));
    assert.ok(detailPanel.elements[0].content.includes("~/Documents/uxarts/CodeRepo/superun"));

    // Multi-pending indicator appears in header subtitle only when > 1 pending
    const multiPendingCard = buildFeishuApprovalCard({
      shortCode: "#A2",
      approval,
      agentName: "幕僚长",
      totalPendingCount: 3,
      state: "pending",
    });
    assert.equal(multiPendingCard.header.subtitle?.content, "另有 2 条待确认");

    // Short single-line command without cwd omits collapsible panel completely
    const tinyCard = buildFeishuApprovalCard({
      shortCode: "#A3",
      approval: {
        ...approval,
        detail: { command: "git status" },
      },
      agentName: "幕僚长",
      totalPendingCount: 1,
      state: "pending",
    });
    assert.equal(tinyCard.body.elements.find((el) => el.tag === "collapsible_panel"), undefined);

    assert.equal(pendingCard.body.elements.find((el) => el.tag === "column_set"), undefined, "buttons render as uniform full-width rows instead of squeezed column_set");
    const buttons = pendingCard.body.elements.filter((el) => el.tag === "button");
    assert.equal(buttons.length, 3);
    assert.equal(buttons[0].size, "large");
    assert.equal(buttons[0].width, "fill");
    assert.equal(buttons[0].type, "primary");
    assert.equal(buttons[0].behaviors[0].type, "callback");
    assert.equal(buttons[0].behaviors[0].value.kl_action, FEISHU_APPROVAL_CARD_ACTION);
    assert.equal(buttons[0].behaviors[0].value.approval_id, "apr-card-1");
    assert.equal(buttons[0].behaviors[0].value.option_id, "allow_once");
    assert.equal(buttons[0].behaviors[0].value.status, "approved");
    assert.equal(buttons[1].size, "large");
    assert.equal(buttons[1].width, "fill");
    assert.equal(buttons[1].type, "default");
    assert.equal(buttons[1].behaviors[0].value.option_id, "allow_session");
    assert.equal(buttons[2].size, "large");
    assert.equal(buttons[2].width, "fill");
    assert.equal(buttons[2].type, "danger");
    assert.equal(buttons[2].behaviors[0].value.status, "rejected");

    // 4-option escalation card keeps every label completely untruncated in full-width rows
    // and surfaces matterTitle as compact context when approval.title omits the enclosing task title
    const escalationCard = buildFeishuApprovalCard({
      shortCode: "#A2",
      approval: {
        id: "apr-card-esc",
        channelId: "ch-1",
        agentId: "agent:liaison",
        actionKind: "owner_escalation",
        title: "跟进执行受阻，待你拍板",
        summary: "本地 CLI 执行超时。",
        status: "pending",
        createdAt: Date.now(),
        options: [
          { id: "retry", label: "补充要求后重试", description: "重新执行阻塞步骤", tone: "primary", recommended: true },
          { id: "reassign", label: "更换伙伴重做", description: "更换伙伴接手", tone: "default" },
          { id: "skip", label: "跳过此步骤继续", description: "放行下游任务", tone: "default" },
          { id: "cancel", label: "终止此事项", description: "停止推进", tone: "destructive" },
        ],
      },
      agentName: "飞书事务助理",
      matterTitle: "跟进需求",
      state: "pending",
    });
    const escPreview = escalationCard.body.elements.find((el) => el.tag === "markdown");
    assert.ok(escPreview?.content.includes("跟进执行受阻，待你拍板"));
    assert.ok(escPreview?.content.includes("任务：跟进需求"));
    const escButtons = escalationCard.body.elements.filter((el) => el.tag === "button");
    assert.equal(escButtons.length, 4);
    assert.deepEqual(
      escButtons.map((b) => ({ text: b.text.content, width: b.width })),
      [
        { text: "推荐 · 补充要求后重试", width: "fill" },
        { text: "更换伙伴重做", width: "fill" },
        { text: "跳过此步骤继续", width: "fill" },
        { text: "终止此事项", width: "fill" },
      ],
    );

    // Extra-long custom option labels elevate full option list into visible preview markdown so nothing is hidden
    const longOptionCard = buildFeishuApprovalCard({
      shortCode: "#A4",
      approval: {
        id: "apr-card-long",
        channelId: "ch-1",
        agentId: "agent:dev",
        actionKind: "owner_escalation",
        title: "数据库索引上线方案",
        summary: "请选择上线策略",
        status: "pending",
        createdAt: Date.now(),
        options: [
          {
            id: "opt-a",
            label: "方案 A：使用 CONCURRENTLY 在线创建索引并在低峰期回填历史数据",
            description: "零锁表，耗时略长",
            tone: "primary",
            recommended: true,
          },
          { id: "opt-b", label: "方案 B：维护窗口直接建索引", description: "更快但短时锁表", tone: "default" },
        ],
      },
      agentName: "研发伙伴",
      state: "pending",
    });
    assert.ok(longOptionCard.body.elements[0].content.includes("方案 A：使用 CONCURRENTLY 在线创建索引并在低峰期回填历史数据"));
    const longButtons = longOptionCard.body.elements.filter((el) => el.tag === "button");
    assert.equal(longButtons.length, 2);
    assert.equal(longButtons[0].width, "fill");
    assert.match(longButtons[0].text.content, /^推荐 · 1\. /);
    assert.equal(longButtons[1].text.content, "2. 方案 B：维护窗口直接建索引");

    const resolvedCard = buildFeishuApprovalCard({
      shortCode: "#A1",
      approval: { ...approval, status: "approved", chosenOptionId: "allow_session", decisionNote: "已核对" },
      agentName: "幕僚长",
      state: "resolved",
      source: "mobile",
    });
    assert.equal(resolvedCard.header.template, "green");
    assert.equal(resolvedCard.header.subtitle, undefined);
    assert.equal(resolvedCard.body.elements.length, 1);
    assert.ok(resolvedCard.body.elements[0].content.includes("✅ **本会话同类放行**（手机）"));
    assert.ok(resolvedCard.body.elements[0].content.includes("`pwd` (+2行)"));
    assert.ok(resolvedCard.body.elements[0].content.includes("已核对"));
    assert.equal(resolvedCard.body.elements.find((el) => el.tag === "button"), undefined);
    assert.equal(resolvedCard.body.elements.find((el) => el.tag === "column_set"), undefined);
    assert.equal(resolvedCard.body.elements.find((el) => el.tag === "collapsible_panel"), undefined);
  });

  it("parses Feishu card.action.trigger callback and resolves via ConnectorManager with owner guard & in-place PATCH", async () => {
    const dir = makeTempDir();
    const store = new AgentStore(dir);
    const patchedCards = [];
    const sentMessages = [];
    let resolvedCalls = [];

    const mockFeishuPlugin = {
      platform: "feishu",
      label: "飞书 Mock",
      capabilities: feishuPlugin.capabilities,
      async verify() {
        return { ok: true, message: "ok", externalActorId: "ou_bot_card" };
      },
      async send(_ctx, target, message) {
        sentMessages.push({ target, message });
        return { externalMessageId: `om_card_${sentMessages.length}`, chunksSent: 1 };
      },
      async updateMessage(_ctx, messageId, message) {
        patchedCards.push({ messageId, message });
      },
    };

    const orchestrator = new TeamOrchestrator(store, {
      onStateChange() {},
      scheduleTick() {},
      onApprovalCreated(ap) {
        void manager.notifyApprovalCreated(ap);
      },
      onApprovalResolved(ap, meta) {
        void manager.notifyApprovalResolved(ap, meta?.source ?? "desktop");
      },
    });

    const manager = new ConnectorManager({
      store: store.connectors,
      getRemoteApprovalSettings: () => ({ mode: "auto", delaySeconds: 0 }),
      getApproval: (id) => store.workspace.getApproval(id),
      getAgentName: () => "幕僚长",
      getAgentOrgId: () => "org:default",
      ensureChannelRecord: () => {},
      onTriggerPartnerTurn: async () => {},
      onRequestExternalSendApproval: () => {},
      onResolveApproval: async (approvalId, status, note, chosenOptionId, source) => {
        resolvedCalls.push({ approvalId, status, note, chosenOptionId, source });
        return orchestrator.resolveApproval(approvalId, status, note, chosenOptionId, source);
      },
      plugins: [mockFeishuPlugin],
    });

    try {
      const conn = await manager.upsertPartnerConnector({
        agentId: "agent:general",
        platform: "feishu",
        label: "飞书卡片测试",
        enabled: true,
        config: { ownerOpenIds: ["ou_real_boss"] },
        secrets: { appId: "cli_card", appSecret: "sec_card" },
        scope: { allowDm: true, dmPolicy: "owner_only" },
        triagePolicy: { enabled: true, notifyOnUrgency: "P0", syncApprovalsToOwnerDm: true },
      });

      store.workspace.createChannel({
        id: "ext:feishu:card-boss",
        kind: "direct",
        title: "[飞书] 我的单聊",
        primaryAgentId: "agent:general",
      });
      store.connectors.upsertChannelLink({
        channelId: "ext:feishu:card-boss",
        agentId: "agent:general",
        endpointId: conn.endpoint.id,
        platform: "feishu",
        externalChatId: "oc_card_boss_dm",
        sourceKind: "owner_dm",
        trustScope: "owner",
        externalTitle: "[飞书] 我的单聊",
      });

      // Trigger approval via orchestrator
      const decisionPromise = orchestrator.requestApprovalDecision({
        channelId: "channel:general",
        agentId: "agent:general",
        actionKind: "destructive_command",
        title: "允许执行 ls -la",
        summary: "测试交互卡片按钮回调",
        options: [
          { id: "allow_once", label: "允许本次", tone: "primary" },
          { id: "reject", label: "拒绝", tone: "destructive" },
        ],
      });

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sentMessages.length, 1);
      assert.equal(sentMessages[0].message.format, "card");
      const card = sentMessages[0].message.cardPayload;
      const approvalId = card.body.elements.find((e) => e.tag === "button").behaviors[0].value.approval_id;

      // 1) Non-owner click must be blocked cleanly!
      const badEnvelope = {
        schema: "2.0",
        header: { event_id: "ev_bad_1", event_type: "card.action.trigger" },
        event: {
          operator: { open_id: "ou_stranger" },
          token: "c-tok-1",
          action: {
            tag: "button",
            value: { kl_action: FEISHU_APPROVAL_CARD_ACTION, approval_id: approvalId, option_id: "allow_once", status: "approved" },
          },
          context: { open_message_id: "om_card_1", open_chat_id: "oc_card_boss_dm" },
        },
      };
      const badParsed = parseFeishuCardActionEvent(conn.endpoint.id, badEnvelope);
      assert.ok(badParsed);
      const badRes = await manager.handleCardAction(badParsed);
      assert.equal(badRes?.toast?.type, "warning");
      assert.equal(resolvedCalls.length, 0);

      // 2) Owner clicks "允许本次" button -> resolves approval, returns success toast, PATCHes card in-place!
      const goodEnvelope = {
        ...badEnvelope,
        header: { event_id: "ev_good_1", event_type: "card.action.trigger" },
        event: {
          ...badEnvelope.event,
          operator: { open_id: "ou_real_boss" },
        },
      };
      const goodParsed = parseFeishuCardActionEvent(conn.endpoint.id, goodEnvelope);
      const goodRes = await manager.handleCardAction(goodParsed);
      assert.equal(goodRes?.toast?.type, "success");
      assert.ok(goodRes?.toast?.content.includes("允许本次"));

      const decision = await decisionPromise;
      assert.equal(decision.status, "approved");
      assert.equal(decision.chosenOptionId, "allow_once");

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(patchedCards.length, 1);
      assert.equal(patchedCards[0].messageId, "om_card_1");
      assert.equal(patchedCards[0].message.cardPayload.header.template, "green");

      // 3) Duplicate click on already-resolved card returns calm info toast
      const dupRes = await manager.handleCardAction(goodParsed);
      assert.equal(dupRes?.toast?.type, "info");
    } finally {
      manager.close();
      store.close();
    }
  });
});

describe("Part D: Unified Delayed Single-Channel Remote Approval Routing", () => {
  it("notifies desktop first, suppresses IM if resolved before delay expires, and forwards after delay", async () => {
    const dir = makeTempDir();
    const store = new AgentStore(dir);
    const sentMessages = [];
    const patchedCards = [];
    let currentSettings = { mode: "auto", delaySeconds: 2 };

    const mockFeishuPlugin = {
      platform: "feishu",
      label: "飞书延时测试",
      capabilities: feishuPlugin.capabilities,
      async verify() {
        return { ok: true, message: "ok", externalActorId: "ou_bot_delay" };
      },
      async send(_ctx, target, message) {
        sentMessages.push({ target, message });
        return { externalMessageId: `om_delay_${sentMessages.length}`, chunksSent: 1 };
      },
      async updateMessage(_ctx, messageId, message) {
        patchedCards.push({ messageId, message });
      },
    };

    let manager;
    const orchestrator = new TeamOrchestrator(store, {
      onStateChange() {},
      scheduleTick() {},
      onApprovalCreated(ap) {
        void manager.notifyApprovalCreated(ap);
      },
      onApprovalResolved(ap, meta) {
        void manager.notifyApprovalResolved(ap, meta?.source ?? "desktop");
      },
    });

    manager = new ConnectorManager({
      store: store.connectors,
      plugins: [mockFeishuPlugin],
      getAgentName: () => "幕僚长",
      getAgentOrgId: () => "org:default",
      ensureChannelRecord: () => {},
      onTriggerPartnerTurn: async () => {},
      onRequestExternalSendApproval: () => {},
      getRemoteApprovalSettings: () => currentSettings,
      getApproval: (id) => store.workspace.getApproval(id),
      remoteApprovalDelayUnitMs: 25, // 2s => 50ms in test
    });

    try {
      const conn = store.connectors.upsertPartnerConnector({
        agentId: "agent:general",
        platform: "feishu",
        label: "公司飞书",
        enabled: true,
        config: { ownerOpenIds: ["ou_boss"] },
        scope: { allowDm: true, dmPolicy: "owner_only" },
      });
      store.workspace.createChannel({
        id: "ext:feishu:delay-dm",
        kind: "direct",
        title: "[飞书] 老板私聊",
        primaryAgentId: "agent:general",
      });
      store.connectors.upsertChannelLink({
        channelId: "ext:feishu:delay-dm",
        agentId: "agent:general",
        endpointId: conn.endpoint.id,
        platform: "feishu",
        externalChatId: "oc_delay_dm",
        sourceKind: "owner_dm",
        trustScope: "owner",
        externalTitle: "[飞书] 老板私聊",
      });

      // 1) Resolved on desktop BEFORE delay expires -> ZERO messages sent to Feishu!
      let fastApprovalId = "";
      const fastPromise = orchestrator.requestApprovalDecision(
        {
          channelId: "channel:general",
          agentId: "agent:general",
          actionKind: "destructive_command",
          title: "快速批准的命令",
          detail: { command: "git status" },
        },
        undefined,
        (ap) => { fastApprovalId = ap.id; },
      );
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(sentMessages.length, 0, "must not forward before delay expires");
      orchestrator.resolveApproval(fastApprovalId, "approved", undefined, undefined, "desktop");
      await fastPromise;

      await new Promise((r) => setTimeout(r, 70));
      assert.equal(sentMessages.length, 0, "must cancel pending forward when desktop resolves early");
      assert.equal(patchedCards.length, 0);

      // 2) Unresolved past delay -> forwarded to Feishu, then desktop resolution patches card in-place!
      let slowApprovalId = "";
      const slowPromise = orchestrator.requestApprovalDecision(
        {
          channelId: "channel:general",
          agentId: "agent:general",
          actionKind: "destructive_command",
          title: "超时未处理的命令",
          detail: { command: "npm run build" },
        },
        undefined,
        (ap) => { slowApprovalId = ap.id; },
      );
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(sentMessages.length, 0, "still waiting inside delay window");

      await new Promise((r) => setTimeout(r, 65));
      assert.equal(sentMessages.length, 1, "forwarded once delay elapsed");
      assert.equal(sentMessages[0].target.externalChatId, "oc_delay_dm");

      orchestrator.resolveApproval(slowApprovalId, "approved", "桌面补拍", undefined, "desktop");
      await slowPromise;
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(patchedCards.length, 1);
      assert.equal(patchedCards[0].messageId, "om_delay_1");
      assert.equal(patchedCards[0].message.cardPayload.header.template, "green");
    } finally {
      orchestrator.close();
      manager.close();
      store.close();
    }
  });

  it("never broadcasts across multiple Feishu bots in auto mode and routes exclusively to the designated single channel", async () => {
    const dir = makeTempDir();
    const store = new AgentStore(dir);
    const keychain = new Map();
    const sentFeishu = [];
    const baseUrl = "https://mock.feishu-multi.local";

    const engine = new AgentEngine(
      store,
      async (method, args) => {
        if (method === "connector.secret_set") {
          keychain.set(args.key, args.value);
          return { ok: true };
        }
        if (method === "connector.secret_get") {
          return { value: keychain.get(args.key) ?? null };
        }
        return null;
      },
      () => {},
    );

    try {
      await withMockFetch(async (url, init) => {
        if (url.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: "t_multi_tok", expire: 7200 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.pathname === "/open-apis/im/v1/messages") {
          sentFeishu.push(JSON.parse(String(init.body ?? "{}")));
          return new Response(JSON.stringify({ code: 0, data: { message_id: `om_m_${sentFeishu.length}` } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ code: 0, data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }, async () => {
        const chief = store.workspace.upsertAgent({
          id: "agent:chief-multi",
          slug: "chief-multi",
          name: "幕僚长",
          description: "主控",
        });
        const devPartner = store.workspace.upsertAgent({
          id: "agent:dev-multi",
          slug: "dev-multi",
          name: "研发伙伴",
          description: "研发",
        });
        const unboundPartner = store.workspace.upsertAgent({
          id: "agent:qa-unbound",
          slug: "qa-unbound",
          name: "测试伙伴",
          description: "无飞书绑定",
        });

        // Default setting starts at mode="auto", delaySeconds=15
        const initialSnap = await engine.handle("remote_approval_settings_get", {});
        assert.equal(initialSnap.settings.mode, "auto");
        assert.equal(initialSnap.settings.delaySeconds, 15);

        // Connect 2 separate Feishu bots (Company Feishu on 幕僚长 + Personal Feishu on 研发伙伴)
        const connA = await engine.connectors.upsertPartnerConnector({
          agentId: chief.id,
          platform: "feishu",
          label: "公司飞书",
          enabled: false,
          config: { domain: baseUrl, ownerOpenIds: ["ou_boss_a"] },
          secrets: { appId: "cli_a", appSecret: "sec_a" },
        });
        store.connectors.setBindingEnabled(connA.binding.id, true);
        store.workspace.createChannel({ id: "ext:feishu:dm-a", kind: "direct", title: "公司私聊", primaryAgentId: chief.id });
        store.connectors.upsertChannelLink({
          channelId: "ext:feishu:dm-a",
          agentId: chief.id,
          endpointId: connA.endpoint.id,
          platform: "feishu",
          externalChatId: "oc_company_dm",
          sourceKind: "owner_dm",
          trustScope: "owner",
          externalTitle: "公司私聊",
        });

        const connB = await engine.connectors.upsertPartnerConnector({
          agentId: devPartner.id,
          platform: "feishu",
          label: "个人飞书",
          enabled: false,
          config: { domain: baseUrl, ownerOpenIds: ["ou_boss_b"] },
          secrets: { appId: "cli_b", appSecret: "sec_b" },
        });
        store.connectors.setBindingEnabled(connB.binding.id, true);
        store.workspace.createChannel({ id: "ext:feishu:dm-b", kind: "direct", title: "个人私聊", primaryAgentId: devPartner.id });
        store.connectors.upsertChannelLink({
          channelId: "ext:feishu:dm-b",
          agentId: devPartner.id,
          endpointId: connB.endpoint.id,
          platform: "feishu",
          externalChatId: "oc_personal_dm",
          sourceKind: "owner_dm",
          trustScope: "owner",
          externalTitle: "个人私聊",
        });

        // Set delaySeconds=0 while staying in auto mode -> 2 bots MUST NOT broadcast!
        const multiSnap = await engine.handle("remote_approval_settings_update", { mode: "auto", delaySeconds: 0 });
        assert.equal(multiSnap.requiresExplicitSelection, true);
        assert.equal(multiSnap.effectiveCandidate, null);
        assert.equal(multiSnap.candidates.length, 2);

        await engine.handle("approval_create", {
          channelId: "channel:general",
          agentId: unboundPartner.id,
          actionKind: "destructive_command",
          title: "多渠道未指定时不得广播",
          detail: { command: "ls" },
        });
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(sentFeishu.length, 0, "auto mode with 2+ bots must never broadcast");

        // Designate ONLY Company Feishu (connA) with manual custom delay clamping check
        const clampedHigh = await engine.handle("remote_approval_settings_update", {
          mode: "connector",
          bindingId: connA.binding.id,
          delaySeconds: 9999,
        });
        assert.equal(clampedHigh.settings.delaySeconds, 600);
        assert.equal(clampedHigh.effectiveCandidate?.bindingId, connA.binding.id);

        const clampedLow = await engine.handle("remote_approval_settings_update", { delaySeconds: -5 });
        assert.equal(clampedLow.settings.delaySeconds, 0);
        assert.equal(clampedLow.settings.mode, "connector");
        assert.equal(clampedLow.settings.bindingId, connA.binding.id);

        // Approval from unbound QA partner routes EXCLUSIVELY to designated Company Feishu (never Personal Feishu!)
        await engine.handle("approval_create", {
          channelId: "channel:general",
          agentId: unboundPartner.id,
          actionKind: "destructive_command",
          title: "测试伙伴执行脚本",
          detail: { command: "npm test" },
        });
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(sentFeishu.length, 1);
        assert.equal(sentFeishu[0].receive_id, "oc_company_dm");

        // Manual custom delay value persists accurately
        const customDelaySnap = await engine.handle("remote_approval_settings_update", { delaySeconds: 42 });
        assert.equal(customDelaySnap.settings.delaySeconds, 42);

        // Disabling silences all remote forwarding
        const disabledSnap = await engine.handle("remote_approval_settings_update", { mode: "disabled", delaySeconds: 0 });
        assert.equal(disabledSnap.settings.mode, "disabled");
        assert.equal(disabledSnap.effectiveCandidate, null);

        await engine.handle("approval_create", {
          channelId: "channel:general",
          agentId: chief.id,
          actionKind: "destructive_command",
          title: "关闭后不再推送",
          detail: { command: "echo hi" },
        });
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(sentFeishu.length, 1);
      });
    } finally {
      engine.close();
      store.close();
    }
  });

  it("keeps external_send approval pending when outbound delivery fails and allows retrying approve_and_auto_send", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kl-ext-send-atomic-"));
    const dbPath = join(dir, "agent.sqlite");
    const store = new AgentStore(dbPath);
    const secrets = new Map();
    const engine = new AgentEngine(store, async (method, params) => {
      if (method === "connector.secret_set") { secrets.set(params.key, params.value); return; }
      if (method === "connector.secret_get") return secrets.get(params.key) ?? null;
      throw new Error("unused");
    }, () => {});
    try {
      let shouldFailSend = true;
      const sentFeishu = [];
      await withMockFetch(async (url, init) => {
        if (url.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: "tok_atomic", expire: 7200 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.pathname === "/open-apis/im/v1/messages") {
          if (shouldFailSend) {
            return new Response(JSON.stringify({ code: 40001, msg: "idempotency_key_required" }), {
              status: 400,
              headers: { "content-type": "application/json" },
            });
          }
          sentFeishu.push(JSON.parse(String(init?.body ?? "{}")));
          return new Response(JSON.stringify({ code: 0, data: { message_id: `om_atomic_${sentFeishu.length}` } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ code: 0, data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }, async () => {
        const partner = store.workspace.listAgents(false)[0];
        const conn = await engine.connectors.upsertPartnerConnector({
          agentId: partner.id,
          platform: "feishu",
          identityKind: "bot",
          label: "飞书原子重试通道",
          enabled: false,
          config: { domain: "https://open.feishu.cn", ownerOpenIds: ["ou_boss"] },
          secrets: { appId: "cli_atomic", appSecret: "sec_atomic" },
          scope: { allowDm: true, dmPolicy: "open" },
          outboundPolicy: "require_approval",
        });

        // Enable the binding without starting a network stream in this fixture.
        store.connectors.setBindingEnabled(conn.binding.id,true);
        const approval = await engine.handle("approval_create", {
          channelId: "channel:general",
          agentId: partner.id,
          actionKind: "external_send",
          title: "确认发送回复：余闲",
          summary: "你好，有什么可以帮你？",
          options: [
            { id: "approve_send", label: "批准发送", tone: "primary" },
            { id: "approve_and_auto_send", label: "批准并以后自动发送", tone: "default" },
            { id: "reject", label: "取消发送", tone: "destructive" },
          ],
          detail: {
            endpointId: conn.endpoint.id,
            bindingId: conn.binding.id,
            externalChatId: "oc_peer_dm",
            sourceKind: "peer_dm",
            text: "你好，有什么可以帮你？",
          },
        });

        // 1. First attempt fails -> error propagates, approval MUST stay pending, binding stays require_approval
        await assert.rejects(
          () => engine.handle("approval_resolve", {
            approvalId: approval.id,
            status: "approved",
            chosenOptionId: "approve_and_auto_send",
          }),
          /idempotency_key_required|400/,
        );
        const afterFailure = store.workspace.getApproval(approval.id);
        assert.equal(afterFailure.status, "pending", "failed external send must not finalize approval as approved");
        assert.equal(store.connectors.getBinding(conn.binding.id)?.outboundPolicy, "require_approval");

        // 2. Retry after send recovers -> delivers, resolves approval, and enables auto_in_allowlist
        shouldFailSend = false;
        const retryResult = await engine.handle("approval_resolve", {
          approvalId: approval.id,
          status: "approved",
          chosenOptionId: "approve_and_auto_send",
        });
        assert.equal(retryResult.status, "approved");
        assert.equal(retryResult.chosenOptionId, "approve_and_auto_send");
        assert.equal(retryResult.delivery?.autoSendEnabled, true);
        assert.equal(sentFeishu.length, 1);
        assert.equal(store.workspace.getApproval(approval.id).status, "approved");
        assert.equal(store.connectors.getBinding(conn.binding.id)?.outboundPolicy, "auto_in_allowlist");

        // 3. Also verify channel_workspace_bundle includes connectorPlatforms metadata
        const bundle = await engine.handle("channel_workspace_bundle", { channelId: "channel:general" });
        assert.ok(Array.isArray(bundle.connectorPlatforms), "channel_workspace_bundle must expose connectorPlatforms");
        assert.ok(bundle.connectorPlatforms.some((m) => m.platform === "feishu"));
      });
    } finally {
      engine.close();
      store.close();
    }
  });
});
