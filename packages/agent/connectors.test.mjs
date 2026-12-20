import { providerExports } from "./connectors/provider-test-fixture.mjs";
import { providerUI } from "./connectors/provider-runtime.ts";
import { setProviderUis } from "../../src/plugins/provider-ui.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { triageInboundEvent } from "./connectors/triage-engine.ts";
import { QrOnboardingService } from "./connectors/qr-onboarding.ts";
import { AgentEngine } from "./engine.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { AgentStore } from "./store.ts";

setProviderUis(providerUI());

const {
  decodePbbp2Frame,
  encodePbbp2Frame,
  getPbbp2Header,
  PBBP2_METHOD_DATA,
  Pbbp2ChunkAssembler,
  hasMarkdownTable,
  hasRichMarkdownSyntax,
  renderFeishuPayloads,
  feishuPlugin,
  parseFeishuChatMembershipEvent,
  parseFeishuReceiveEvent,
} = providerExports("feishu");
const { parseDingTalkBotCallback } = providerExports("dingtalk");
const { parseWeChatIlinkMessage, wechatPlugin } = providerExports("wechat");
const { parseWeComBotCallback, wecomPlugin } = providerExports("wecom");

async function startMockServer(handler) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      try {
        await handler(req, res, bodyText);
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(err) }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "keyline-connectors-test-"));
}

async function callMcp(url, token, method, params = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return res.json();
}

describe("Partner Multi-Platform Connectors", () => {
  const tempDirs = [];
  after(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("encodes/decodes Feishu PBBP2 protobuf frames and reassembles multi-chunk payloads", () => {
    const payload = Buffer.from(JSON.stringify({ event: "im.message.receive_v1", ok: true }), "utf8");
    const encoded = encodePbbp2Frame({
      seqId: 9007199254740995n,
      logId: 424242n,
      service: 1001,
      method: PBBP2_METHOD_DATA,
      headers: [
        { key: "type", value: "event" },
        { key: "message_id", value: "msg-001" },
      ],
      payloadEncoding: "json",
      payloadType: "event",
      payload,
      logIdNew: "trace-xyz-99",
    });

    const decoded = decodePbbp2Frame(encoded);
    assert.equal(decoded.seqId, 9007199254740995n);
    assert.equal(decoded.logId, 424242n);
    assert.equal(decoded.service, 1001);
    assert.equal(decoded.method, PBBP2_METHOD_DATA);
    assert.equal(getPbbp2Header(decoded, "type"), "event");
    assert.equal(getPbbp2Header(decoded, "message_id"), "msg-001");
    assert.equal(decoded.payloadEncoding, "json");
    assert.equal(decoded.logIdNew, "trace-xyz-99");
    assert.equal(Buffer.from(decoded.payload).toString("utf8"), payload.toString("utf8"));

    // Out-of-order chunk reassembly
    const assembler = new Pbbp2ChunkAssembler(5_000);
    assert.equal(assembler.push("chunked-1", 3, 2, Buffer.from("CCC")), null);
    assert.equal(assembler.push("chunked-1", 3, 0, Buffer.from("AAA")), null);
    // Duplicate chunk should not prematurely finish
    assert.equal(assembler.push("chunked-1", 3, 0, Buffer.from("AAA")), null);
    const full = assembler.push("chunked-1", 3, 1, Buffer.from("BBB"));
    assert.ok(full);
    assert.equal(Buffer.from(full).toString("utf8"), "AAABBBCCC");
  });

  it("supports N:M bindings (1 partner across Feishu+DingTalk+Webhook AND 2 partners with 2 Feishu bots) with keychain secret isolation", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const keychain = new Map();
    const sentFeishuMessages = [];
    const sentDingTalkMessages = [];

    const mockServer = await startMockServer(async (req, res, bodyText) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, tenant_access_token: "t-feishu-token", expire: 7200 }));
        return;
      }
      if (url.pathname === "/open-apis/bot/v3/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, bot: { open_id: "ou_bot_verified", app_name: "测试飞书伙伴" } }));
        return;
      }
      if (url.pathname === "/open-apis/im/v1/messages") {
        sentFeishuMessages.push(JSON.parse(bodyText));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { message_id: `om_sent_${sentFeishuMessages.length}` } }));
        return;
      }
      if (url.pathname === "/v1.0/oauth2/accessToken") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ accessToken: "dt-token-123", expireIn: 7200 }));
        return;
      }
      if (url.pathname === "/dt-session-webhook") {
        sentDingTalkMessages.push(JSON.parse(bodyText));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ errcode: 0, errmsg: "ok" }));
        return;
      }
      if (url.pathname === "/webhook-push") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url.pathname === "/webhook-feed") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          items: [
            {
              id: "wh_item_002",
              title: "Urgent: New Local Agent Runtime Benchmark",
              text: "Urgent: New Local Agent Runtime Benchmark — Testing multi-platform connector polling.",
              author: "alice_dev",
              url: "https://example.com/feed/002",
            },
            {
              id: "wh_item_001",
              title: "Weekly Discussion Thread",
              text: "Weekly Discussion Thread — Share your local LLM setups.",
              author: "bob_ml",
              url: "https://example.com/feed/001",
            },
          ],
        }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found", path: url.pathname }));
    });

    const store = new AgentStore(dir);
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
      const partnerA = store.workspace.upsertAgent({
        id: "agent:partner-a",
        slug: "partner-a",
        name: "产品伙伴 A",
        description: "负责需求分析与跨平台动态跟踪",
      });
      const partnerB = store.workspace.upsertAgent({
        id: "agent:partner-b",
        slug: "partner-b",
        name: "研发伙伴 B",
        description: "负责代码排查与技术评估",
      });

      // Partner A connects to Feishu + DingTalk + Webhook simultaneously (enabled=false so no live WS loop interferes)
      const fsA = await engine.handle("connector_upsert", {
        agentId: partnerA.id,
        platform: "feishu",
        label: "A 的飞书机器人",
        enabled: false,
        config: { domain: mockServer.baseUrl, ownerCanonicalIds: ["on_boss_001"] },
        secrets: { appId: "cli_app_a", appSecret: "sec_super_secret_a" },
        modes: ["interactive", "observe_and_digest"],
        outboundPolicy: "require_approval",
      });
      const dtA = await engine.handle("connector_upsert", {
        agentId: partnerA.id,
        platform: "dingtalk",
        label: "A 的钉钉机器人",
        enabled: false,
        config: { domain: mockServer.baseUrl, ownerCanonicalIds: ["staff_boss_001"] },
        secrets: { clientId: "ding_client_a", clientSecret: "ding_secret_a" },
        modes: ["interactive"],
        outboundPolicy: "auto_in_allowlist",
      });
      const whA = await engine.handle("connector_upsert", {
        agentId: partnerA.id,
        platform: "webhook",
        label: "A 的 Webhook 订阅",
        enabled: false,
        config: { webhookUrl: `${mockServer.baseUrl}/webhook-push`, pollUrl: `${mockServer.baseUrl}/webhook-feed` },
        modes: ["observe_and_digest"],
        outboundPolicy: "read_only",
      });

      // Partner B simultaneously has its OWN Feishu Bot
      const fsB = await engine.handle("connector_upsert", {
        agentId: partnerB.id,
        platform: "feishu",
        label: "B 的飞书机器人",
        enabled: false,
        config: { domain: mockServer.baseUrl, ownerCanonicalIds: ["on_boss_001"] },
        secrets: { appId: "cli_app_b", appSecret: "sec_super_secret_b" },
        modes: ["interactive"],
        outboundPolicy: "auto_in_allowlist",
      });

      const listA = await engine.handle("connectors_list", { agentId: partnerA.id });
      const listB = await engine.handle("connectors_list", { agentId: partnerB.id });
      assert.equal(listA.length, 3);
      assert.equal(listB.length, 1);
      assert.equal(listA[0].endpoint.hasSecret, true);
      // Verify secrets are strictly in keychain map, never serialized into endpoint records
      assert.equal(JSON.stringify(listA).includes("sec_super_secret_a"), false);
      assert.ok(keychain.get(fsA.endpoint.credentialKey)?.includes("sec_super_secret_a"));

      // Test verify() against mock Feishu, DingTalk, and Reddit RSS endpoints
      const verifyFeishu = await engine.handle("connector_test", { bindingId: fsA.binding.id });
      assert.equal(verifyFeishu.ok, true);
      assert.equal(verifyFeishu.externalActorId, "ou_bot_verified");

      const verifyDingTalk = await engine.handle("connector_test", { bindingId: dtA.binding.id });
      assert.equal(verifyDingTalk.ok, true);

      await assert.rejects(engine.handle("connector_test", { bindingId: whA.binding.id }), /停用/);
      store.connectors.setBindingEnabled(whA.binding.id, true);
      const verifyWebhook = await engine.handle("connector_test", { bindingId: whA.binding.id });
      assert.equal(verifyWebhook.ok, true);

      // Test DingTalk chunked send (>2000 chars splits cleanly into 2 chunks)
      const longText = "这是一段很长的钉钉回复内容。\n".repeat(180);
      await assert.rejects(engine.connectors.sendViaEndpoint(dtA.endpoint.id,
        { externalChatId: "disabled" }, {text:"must not send"}), /停用/);
      store.connectors.setBindingEnabled(dtA.binding.id, true);
      const dtSend = await engine.connectors.sendViaEndpoint(
        dtA.endpoint.id,
        {
          externalChatId: "cid_dt_1",
          replyContext: { sessionWebhook: `${mockServer.baseUrl}/dt-session-webhook` },
        },
        { text: longText, format: "markdown" },
      );
      assert.equal(dtSend.chunksSent, 2);
      assert.equal(sentDingTalkMessages.length, 2);

      // Test Webhook feed poll + cursor dedup + digest generation
      store.connectors.setBindingEnabled(whA.binding.id, true);
      const firstPollCount = await engine.connectors.pollEndpointOnce(whA.endpoint.id);
      assert.equal(firstPollCount, 2);
      // Second poll with same feed must ingest 0 duplicates (cursor + idempotent DB)
      const secondPollCount = await engine.connectors.pollEndpointOnce(whA.endpoint.id);
      assert.equal(secondPollCount, 0);

      const digest = engine.handle("connector_digest_now", { agentId: partnerA.id, markDigested: true });
      assert.equal(digest.eventCount, 2);
      assert.ok(digest.markdown.includes("Webhook"));
      assert.ok(digest.markdown.includes("Urgent: New Local Agent Runtime Benchmark"));
      const digestAgain = engine.handle("connector_digest_now", { agentId: partnerA.id, markDigested: true });
      assert.equal(digestAgain.eventCount, 0);

      // Test approval_resolve("external_send") actually delivers outbound Feishu message
      const approval = store.workspace.createApproval({
        channelId: "channel:general",
        agentId: partnerA.id,
        actionKind: "external_send",
        title: "确认发送飞书回复",
        summary: "这是待审批的飞书回复草稿",
        detail: {
          endpointId: fsA.endpoint.id,
          externalChatId: "oc_dev_group",
          text: "这是待审批的飞书回复草稿",
        },
      });
      await assert.rejects(engine.handle("approval_resolve", {approvalId: approval.id, status:"approved"}), /停用/);
      assert.equal(sentFeishuMessages.length, 0);
      store.connectors.setBindingEnabled(fsA.binding.id,true);
      const resolved = await engine.handle("approval_resolve", {
        approvalId: approval.id,
        status: "approved",
        chosenOptionId: "approve_send",
      });
      assert.equal(resolved.status, "approved");
      assert.equal(sentFeishuMessages.length, 1);
      assert.equal(sentFeishuMessages[0].receive_id, "oc_dev_group");
      assert.ok(fsB.endpoint.id !== fsA.endpoint.id);
    } finally {
      engine.close();
      store.close();
      await mockServer.close();
    }
  });

  it("enforces separate per-platform conversations, shared memory, and trust-scope privacy matrix for cross-channel history", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const store = new AgentStore(dir);
    const approvalRequests = [];
    let approvalDecision = "rejected";

    const mcp = new LocalMcpBridge(store, {
      hostCall: async () => null,
      onTaskCreated: () => {},
      onMailSent: () => {},
      onSubmitReview: () => ({}),
      requestApproval: async (input) => {
        approvalRequests.push(input);
        return approvalDecision;
      },
      listRunningAgentCounts: () => ({}),
    });

    try {
      const partner = store.workspace.upsertAgent({
        id: "agent:multi-chan",
        slug: "multi-chan",
        name: "全渠道伙伴",
        description: "多平台独立会话测试",
        memoryMode: "read_global_write_private",
      });

      const connFs = store.connectors.upsertPartnerConnector({
        agentId: partner.id,
        platform: "feishu",
        label: "飞书Bot",
        enabled: false,
      });
      const connRd = store.connectors.upsertPartnerConnector({
        agentId: partner.id,
        platform: "ext:keyline-connector-reddit",
        label: "Reddit",
        enabled: false,
      });

      // Create 3 distinct channels for the SAME partner: Desktop, Feishu Group, External Reddit Plugin Thread
      const desktopCh = store.workspace.createChannel({
        id: "channel:dm:multi-chan",
        kind: "direct",
        title: "全渠道伙伴",
        primaryAgentId: partner.id,
      });
      const feishuGroupCh = store.workspace.createChannel({
        id: "ext:feishu:group1",
        kind: "direct",
        title: "[飞书] 研发项目群",
        primaryAgentId: partner.id,
      });
      const redditCh = store.workspace.createChannel({
        id: "ext:ext:keyline-connector-reddit:thread1",
        kind: "direct",
        title: "[Reddit] r/LocalLLaMA",
        primaryAgentId: partner.id,
      });

      const fsLink = store.connectors.upsertChannelLink({
        channelId: feishuGroupCh.id,
        agentId: partner.id,
        endpointId: connFs.endpoint.id,
        platform: "feishu",
        externalChatId: "oc_proj_1",
        sourceKind: "group",
        trustScope: "trusted_external",
        externalTitle: "[飞书] 研发项目群",
      });
      const rdLink = store.connectors.upsertChannelLink({
        channelId: redditCh.id,
        agentId: partner.id,
        endpointId: connRd.endpoint.id,
        platform: "ext:keyline-connector-reddit",
        externalChatId: "r/LocalLLaMA",
        externalThreadId: "t3_xyz",
        sourceKind: "forum_thread",
        trustScope: "untrusted_external",
        externalTitle: "[Reddit] r/LocalLLaMA",
      });

      // Seed distinct turns into Desktop and Feishu Group
      const seedTurn = (channelId, reqText, ansText) => {
        const sub = store.begin({
          requestId: `req-${Math.random().toString(36).slice(2)}`,
          text: reqText,
          channelId,
          agentId: partner.id,
          connection: { provider: "openai", model: "mock", baseUrl: "", apiKey: null, primaryLanguage: "zh-CN" },
        }, reqText);
        store.saveAssistant(sub.id, sub.assistantId, ansText);
        store.finish(sub.id, "completed");
      };
      seedTurn(desktopCh.id, "老板私密薪资预算方案是 120 万", "已记录私密预算方案。");
      seedTurn(feishuGroupCh.id, "项目群讨论：周五上线 v2.1 接口", "收到，周五上线 v2.1。");

      const baseGrant = {
        runId: "run-test-1",
        agentId: partner.id,
        role: "leader",
        agent: partner,
        taskDir: dir,
        cwd: dir,
      };

      // 1. Desktop (owner): sees ALL threads & can search Feishu + Desktop history
      const ownerIssued = await mcp.issueToken({
        ...baseGrant,
        channelId: desktopCh.id,
        externalTrustScope: "owner",
      });
      const ownerThreads = await callMcp(ownerIssued.url, ownerIssued.token, "tools/call", {
        name: "partner_list_channel_threads",
        arguments: {},
      });
      const parsedOwnerThreads = JSON.parse(ownerThreads.result.content[0].text);
      assert.equal(parsedOwnerThreads.threads.length, 3);

      const ownerSearch = await callMcp(ownerIssued.url, ownerIssued.token, "tools/call", {
        name: "partner_search_channel_history",
        arguments: { query: "周五上线" },
      });
      const parsedOwnerSearch = JSON.parse(ownerSearch.result.content[0].text);
      assert.equal(parsedOwnerSearch.total, 1);
      assert.equal(parsedOwnerSearch.turns[0].platform, "feishu");

      // 2. Reddit (untrusted_external): memory_propose hidden, cross-channel search HARD BLOCKED
      const redditIssued = await mcp.issueToken({
        ...baseGrant,
        channelId: redditCh.id,
        externalTrustScope: "untrusted_external",
        externalLink: rdLink,
      });
      const rdTools = await callMcp(redditIssued.url, redditIssued.token, "tools/list", {});
      assert.equal(rdTools.result.tools.some((t) => t.name === "memory_propose"), false);

      const rdLeakAttempt = await callMcp(redditIssued.url, redditIssued.token, "tools/call", {
        name: "partner_search_channel_history",
        arguments: { query: "薪资预算", includeOtherChannels: true },
      });
      assert.ok(rdLeakAttempt.error, "Untrusted external channel must not query other channels");

      // 3. Feishu Group (trusted_external): memory_propose hidden; current group OK; cross-channel REQUIRES approval!
      const groupIssued = await mcp.issueToken({
        ...baseGrant,
        channelId: feishuGroupCh.id,
        externalTrustScope: "trusted_external",
        externalLink: fsLink,
      });
      const groupTools = await callMcp(groupIssued.url, groupIssued.token, "tools/list", {});
      assert.equal(groupTools.result.tools.some((t) => t.name === "memory_propose"), false);

      // Same-group search works directly without approval
      const groupLocal = await callMcp(groupIssued.url, groupIssued.token, "tools/call", {
        name: "partner_search_channel_history",
        arguments: { query: "周五上线" },
      });
      assert.equal(JSON.parse(groupLocal.result.content[0].text).total, 1);
      assert.equal(approvalRequests.length, 0);

      // Cross-channel search from group asks approval -> rejected blocks leak!
      approvalDecision = "rejected";
      const groupCrossRejected = await callMcp(groupIssued.url, groupIssued.token, "tools/call", {
        name: "partner_search_channel_history",
        arguments: { query: "薪资预算", platform: "desktop" },
      });
      assert.equal(approvalRequests.length, 1);
      assert.equal(approvalRequests[0].actionKind, "cross_channel_history");
      assert.equal(JSON.parse(groupCrossRejected.result.content[0].text).approved, false);

      // Once approved by Boss, cross-channel lookup succeeds
      approvalDecision = "approved";
      const groupCrossApproved = await callMcp(groupIssued.url, groupIssued.token, "tools/call", {
        name: "partner_search_channel_history",
        arguments: { query: "薪资预算", platform: "desktop" },
      });
      const approvedData = JSON.parse(groupCrossApproved.result.content[0].text);
      assert.equal(approvedData.approved, true);
      assert.equal(approvedData.total, 1);
      assert.ok(approvedData.turns[0].request.includes("120 万"));
    } finally {
      await mcp.close();
      store.close();
    }
  });

  it("enforces same-group multi-partner bounded relay hops, Feishu app-scoped @mention aliases, cycle guard, and zero un-tokenized bot loops", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const store = new AgentStore(dir);
    const sentPayloads = [];
    const triggeredTurns = [];

    const mockServer = await startMockServer(async (req, res, bodyText) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, tenant_access_token: "t-relay-token", expire: 7200 }));
        return;
      }
      if (url.pathname === "/open-apis/im/v1/messages") {
        const parsed = JSON.parse(bodyText);
        sentPayloads.push(parsed);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { message_id: `om_relay_${sentPayloads.length}` } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const { ConnectorManager } = await import("./connectors/connector-manager.ts");
    const manager = new ConnectorManager({
      store: store.connectors,
      getAgentName: (id) => store.workspace.getAgent(id).name,
      getAgentOrgId: (id) => store.workspace.getAgent(id).orgId,
      ensureChannelRecord: (input) => {
        try { store.workspace.getChannel(input.id); } catch {
          store.workspace.createChannel({ id: input.id, orgId: input.orgId, kind: "direct", title: input.title, description: input.description, primaryAgentId: input.primaryAgentId });
        }
      },
      onTriggerPartnerTurn: async (payload) => {
        triggeredTurns.push({
          agentId: payload.agentId,
          channelId: payload.channelId,
          relayContext: payload.relayContext,
          sameGroupPeers: payload.sameGroupPeers,
          text: payload.event.text,
        });
        return { replyText: `${payload.agentId} handled` };
      },
      onRequestExternalSendApproval: () => {},
    });

    const mcp = new LocalMcpBridge(store, {
      hostCall: async () => null,
      onTaskCreated: () => {},
      onMailSent: () => {},
      onSubmitReview: () => ({}),
      requestApproval: async () => "approved",
      listRunningAgentCounts: () => ({}),
      onExecuteGroupRelay: (params) => manager.executeGroupRelay(params),
    });

    try {
      const partnerA = store.workspace.upsertAgent({ id: "agent:a", slug: "alpha", name: "产品伙伴A", description: "产品" });
      const partnerB = store.workspace.upsertAgent({ id: "agent:b", slug: "beta", name: "研发伙伴B", description: "研发" });
      const partnerC = store.workspace.upsertAgent({ id: "agent:c", slug: "gamma", name: "测试伙伴C", description: "测试" });

      const connA = await manager.upsertPartnerConnector({
        agentId: partnerA.id, platform: "feishu", label: "BotA", enabled: false,
        config: { domain: mockServer.baseUrl }, secrets: { appId: "cli_a", appSecret: "sec_a" },
        modes: ["interactive"], outboundPolicy: "read_only",
        relayPolicy: { allowInternalCollab: true, allowInGroupRelay: true, maxGroupRelayHops: 2, cooldownMs: 0 },
      });
      const connB = await manager.upsertPartnerConnector({
        agentId: partnerB.id, platform: "feishu", label: "BotB", enabled: false,
        config: { domain: mockServer.baseUrl }, secrets: { appId: "cli_b", appSecret: "sec_b" },
        modes: ["interactive"], outboundPolicy: "read_only",
        relayPolicy: { allowInternalCollab: true, allowInGroupRelay: true, maxGroupRelayHops: 2, cooldownMs: 0 },
      });
      const connC = await manager.upsertPartnerConnector({
        agentId: partnerC.id, platform: "feishu", label: "BotC", enabled: false,
        config: { domain: mockServer.baseUrl }, secrets: { appId: "cli_c", appSecret: "sec_c" },
        modes: ["interactive"], outboundPolicy: "read_only",
        relayPolicy: { allowInternalCollab: true, allowInGroupRelay: true, maxGroupRelayHops: 2, cooldownMs: 0 },
      });

      // Enable bindings in DB without opening real network WS
      store.connectors.setBindingEnabled(connA.binding.id, true);
      store.connectors.setBindingEnabled(connB.binding.id, true);
      store.connectors.setBindingEnabled(connC.binding.id, true);

      // Set each bot's own open_id + cross-app aliases in viewer apps (Feishu open_id differs per app!)
      store.connectors.updateEndpointIdentity(connA.endpoint.id, { externalActorId: "ou_botA_self" });
      store.connectors.updateEndpointIdentity(connB.endpoint.id, { externalActorId: "ou_botB_self" });
      store.connectors.updateEndpointIdentity(connC.endpoint.id, { externalActorId: "ou_botC_self" });
      // In App A's view, Bot B has open_id "ou_botB_in_appA"
      store.connectors.upsertActorAlias({
        platform: "feishu", endpointId: connA.endpoint.id, externalOpenId: "ou_botB_in_appA",
        managedAgentId: partnerB.id, displayName: "研发伙伴B",
      });
      // In App B's view, Bot A has open_id "ou_botA_in_appB" and Bot C has "ou_botC_in_appB"
      store.connectors.upsertActorAlias({
        platform: "feishu", endpointId: connB.endpoint.id, externalOpenId: "ou_botA_in_appB",
        managedAgentId: partnerA.id, displayName: "产品伙伴A",
      });
      store.connectors.upsertActorAlias({
        platform: "feishu", endpointId: connB.endpoint.id, externalOpenId: "ou_botC_in_appB",
        managedAgentId: partnerC.id, displayName: "测试伙伴C",
      });
      // In App C's view, Bot B has open_id "ou_botB_in_appC"
      store.connectors.upsertActorAlias({
        platform: "feishu", endpointId: connC.endpoint.id, externalOpenId: "ou_botB_in_appC",
        managedAgentId: partnerB.id, displayName: "研发伙伴B",
      });

      // All 3 partners are present in the SAME Feishu group "oc_shared_dev"
      const humanTriggerA = parseFeishuReceiveEvent(connA.endpoint.id, "ou_botA_self", {
        header: { event_id: "ev_human_1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_human_in_A", union_id: "on_boss_001" }, sender_type: "user" },
          message: {
            message_id: "om_human_1", chat_id: "oc_shared_dev", chat_type: "group", message_type: "text",
            content: JSON.stringify({ text: "@_user_1 请先拆解需求再让研发伙伴评估" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_botA_self" }, name: "产品伙伴A" }],
          },
        },
      });
      // Seed B and C group presence links
      for (const [ag, ep] of [[partnerB, connB.endpoint], [partnerC, connC.endpoint]]) {
        const cid = `ext:feishu:seed:${ag.slug}`;
        store.workspace.createChannel({ id: cid, kind: "direct", title: `[飞书] 研发群`, primaryAgentId: ag.id });
        store.connectors.upsertChannelLink({
          channelId: cid, agentId: ag.id, endpointId: ep.id, platform: "feishu",
          externalChatId: "oc_shared_dev", sourceKind: "group", trustScope: "trusted_external",
          externalTitle: "[飞书] 研发群",
        });
      }

      // 1. Human @mentions Partner A -> Partner A wakes up and sees B & C as sameGroupPeers
      await manager.handleInboundEvent(humanTriggerA);
      assert.equal(triggeredTurns.length, 1);
      assert.equal(triggeredTurns[0].agentId, partnerA.id);
      assert.equal(triggeredTurns[0].sameGroupPeers.length, 2);

      // 2. Un-tokenized peer-bot message from Bot A to Bot B MUST BE BLOCKED (zero accidental loop!)
      const unAuthorizedEchoToB = parseFeishuReceiveEvent(connB.endpoint.id, "ou_botB_self", {
        header: { event_id: "ev_echo_unauth", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_botA_in_appB" }, sender_type: "app" },
          message: {
            message_id: "om_echo_unauth", chat_id: "oc_shared_dev", chat_type: "group", message_type: "text",
            content: JSON.stringify({ text: "@_user_1 随便聊一句" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_botB_self" }, name: "研发伙伴B" }],
          },
        },
      });
      await manager.handleInboundEvent(unAuthorizedEchoToB);
      assert.equal(triggeredTurns.length, 1, "Un-tokenized peer bot message must NEVER trigger Partner B");

      // 3. Partner A executes authorized Hop 1 relay -> Partner B (uses App A's open_id alias for Bot B!)
      const hop1 = await manager.executeGroupRelay({
        fromAgentId: partnerA.id,
        fromChannelId: triggeredTurns[0].channelId,
        toAgentId: partnerB.id,
        message: "需求已拆解完毕，请评估技术方案",
        handoffSummary: "需求聚焦接口兼容性与数据库迁移",
        rootHumanMessageId: "om_human_1",
      });
      assert.equal(hop1.hopCount, 1);
      assert.equal(hop1.remainingHops, 1);
      const sentBody = JSON.parse(sentPayloads[0].content);
      assert.ok(sentBody.text.includes('<at user_id="ou_botB_in_appA">研发伙伴B</at>'));

      // Now Feishu delivers Bot A's relay message to Bot B -> LoopGuard consumes relay_token and wakes Partner B!
      const authorizedRelayToB = parseFeishuReceiveEvent(connB.endpoint.id, "ou_botB_self", {
        header: { event_id: "ev_relay_hop1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_botA_in_appB" }, sender_type: "app" },
          message: {
            message_id: hop1.externalMessageId, chat_id: "oc_shared_dev", chat_type: "group", message_type: "text",
            content: JSON.stringify({ text: "@_user_1 需求已拆解完毕，请评估技术方案" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_botB_self" }, name: "研发伙伴B" }],
          },
        },
      });
      await manager.handleInboundEvent(authorizedRelayToB);
      assert.equal(triggeredTurns.length, 2);
      assert.equal(triggeredTurns[1].agentId, partnerB.id);
      assert.equal(triggeredTurns[1].relayContext.hopCount, 1);
      assert.equal(triggeredTurns[1].relayContext.remainingHops, 1);

      // 4. Cycle guard: Partner B CANNOT bounce back to Partner A (already visited!)
      await assert.rejects(
        () => manager.executeGroupRelay({
          fromAgentId: partnerB.id,
          fromChannelId: triggeredTurns[1].channelId,
          toAgentId: partnerA.id,
          message: "踢回给 A",
          activeRelay: triggeredTurns[1].relayContext,
        }),
        /防死循环已拦截回跳/,
      );

      // 5. Partner B executes Hop 2 (final hop) -> Partner C
      const hop2 = await manager.executeGroupRelay({
        fromAgentId: partnerB.id,
        fromChannelId: triggeredTurns[1].channelId,
        toAgentId: partnerC.id,
        message: "技术方案已定，请补充测试计划",
        activeRelay: triggeredTurns[1].relayContext,
      });
      assert.equal(hop2.hopCount, 2);
      assert.equal(hop2.remainingHops, 0);

      const authorizedRelayToC = parseFeishuReceiveEvent(connC.endpoint.id, "ou_botC_self", {
        header: { event_id: "ev_relay_hop2", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_botB_in_appC" }, sender_type: "app" },
          message: {
            message_id: hop2.externalMessageId, chat_id: "oc_shared_dev", chat_type: "group", message_type: "text",
            content: JSON.stringify({ text: "@_user_1 技术方案已定，请补充测试计划" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_botC_self" }, name: "测试伙伴C" }],
          },
        },
      });
      await manager.handleInboundEvent(authorizedRelayToC);
      assert.equal(triggeredTurns.length, 3);
      assert.equal(triggeredTurns[2].agentId, partnerC.id);
      assert.equal(triggeredTurns[2].relayContext.remainingHops, 0);

      // 6. On final hop (remainingHops === 0), LocalMcpBridge PHYSICALLY HIDES external_group_relay!
      const linkC = store.connectors.findChannelLinkByChannelId(triggeredTurns[2].channelId);
      const issuedC = await mcp.issueToken({
        runId: "run-hop-final",
        channelId: triggeredTurns[2].channelId,
        agentId: partnerC.id,
        role: "worker",
        agent: partnerC,
        taskDir: dir,
        cwd: dir,
        externalTrustScope: "trusted_external",
        externalLink: linkC,
        relayContext: triggeredTurns[2].relayContext,
        sameGroupPeers: triggeredTurns[2].sameGroupPeers,
      });
      const toolsOnFinalHop = await callMcp(issuedC.url, issuedC.token, "tools/list", {});
      assert.equal(
        toolsOnFinalHop.result.tools.some((t) => t.name === "external_group_relay"),
        false,
        "external_group_relay must be hidden when remainingHops === 0",
      );

      // Direct DingTalk parser unit sanity check
      const dtEv = parseDingTalkBotCallback("ep:dt:1", {
        conversationId: "cid_1",
        conversationType: "2",
        conversationTitle: "钉钉研发群",
        msgId: "dt_msg_1",
        senderStaffId: "staff_1",
        senderNick: "张三",
        text: { content: "帮我看看日志" },
      });
      assert.equal(dtEv.platform, "dingtalk");
      assert.equal(dtEv.sourceKind, "group");
      assert.equal(dtEv.text, "帮我看看日志");
    } finally {
      manager.close();
      await mcp.close();
      store.close();
      await mockServer.close();
    }
  });

  it("handles Feishu and DingTalk QR device-authorization onboarding end to end", async () => {
    const feishuCalls = [];
    const mockFeishuFetch = async (url, init) => {
      const body = String(init?.body ?? "");
      feishuCalls.push({ url: String(url), body });
      if (body.includes("action=init")) {
        return new Response(JSON.stringify({ supported_auth_methods: ["client_secret"] }), { status: 200 });
      }
      if (body.includes("action=begin")) {
        return new Response(JSON.stringify({
          device_code: "dev_fs_123",
          verification_uri_complete: "https://accounts.feishu.cn/oauth/v1/device?user_code=FS123",
          interval: 4,
          expire_in: 600,
        }), { status: 200 });
      }
      if (body.includes("action=poll")) {
        const pollCount = feishuCalls.filter((c) => c.body.includes("action=poll")).length;
        if (pollCount === 1) {
          return new Response(JSON.stringify({ error: "authorization_pending" }), { status: 400 });
        }
        if (pollCount === 2) {
          return new Response(JSON.stringify({ error: "slow_down" }), { status: 400 });
        }
        return new Response(JSON.stringify({
          client_id: "cli_qr_created_1",
          client_secret: "sec_qr_created_1",
          user_info: { open_id: "ou_owner_qr_1", tenant_brand: "feishu" },
        }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    const feishuQr = new QrOnboardingService(mockFeishuFetch);
    const fsStart = await feishuQr.begin({ platform: "feishu", feishuRegion: "feishu" });
    assert.equal(fsStart.platform, "feishu");
    assert.match(fsStart.verificationUri, /from=onboard/);
    assert.equal(fsStart.intervalSeconds, 4);

    let savedFeishuPayload = null;
    const upsertMock = async (payload) => {
      savedFeishuPayload = payload;
      return { endpoint: { id: "ep-1" }, binding: { id: "bd-1" }, channelCount: 0, undigestedCount: 0 };
    };
    const p1 = await feishuQr.poll({ sessionId: fsStart.sessionId, agentId: "ag-1", agentName: "幕僚长" }, upsertMock);
    assert.equal(p1.status, "pending");
    const p2 = await feishuQr.poll({ sessionId: fsStart.sessionId, agentId: "ag-1", agentName: "幕僚长" }, upsertMock);
    assert.equal(p2.status, "pending");
    assert.equal(p2.intervalSeconds, 9);
    const p3 = await feishuQr.poll({ sessionId: fsStart.sessionId, agentId: "ag-1", agentName: "幕僚长" }, upsertMock);
    assert.equal(p3.status, "success");
    assert.equal(savedFeishuPayload.externalAppId, "cli_qr_created_1");
    assert.equal(savedFeishuPayload.secrets.appSecret, "sec_qr_created_1");
    assert.deepEqual(savedFeishuPayload.scope.ownerCanonicalIds, ["ou_owner_qr_1"]);
    assert.deepEqual(savedFeishuPayload.config.ownerOpenIds, ["ou_owner_qr_1"]);
    assert.equal(savedFeishuPayload.scope.dmPolicy, "owner_only");

    // DingTalk QR Device Flow
    let dtPolls = 0;
    const mockDingtalkFetch = async (url) => {
      const target = String(url);
      if (target.endsWith("/app/registration/init")) {
        return new Response(JSON.stringify({ errcode: 0, errmsg: "ok", nonce: "nr_123" }), { status: 200 });
      }
      if (target.endsWith("/app/registration/begin")) {
        return new Response(JSON.stringify({
          errcode: 0,
          device_code: "dev_dt_123",
          verification_uri_complete: "https://oapi.dingtalk.com/app/reg?code=DT123",
          interval: 3,
          expires_in: 300,
        }), { status: 200 });
      }
      if (target.endsWith("/app/registration/poll")) {
        dtPolls += 1;
        if (dtPolls === 1) {
          return new Response(JSON.stringify({ errcode: 0, status: "WAITING" }), { status: 200 });
        }
        return new Response(JSON.stringify({
          errcode: 0,
          status: "SUCCESS",
          client_id: "ding_qr_app_1",
          client_secret: "ding_qr_sec_1",
        }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    const dtQr = new QrOnboardingService(mockDingtalkFetch);
    const dtStart = await dtQr.begin({ platform: "dingtalk" });
    assert.equal(dtStart.verificationUri, "https://oapi.dingtalk.com/app/reg?code=DT123");

    let savedDtPayload = null;
    const dtUpsert = async (payload) => {
      savedDtPayload = payload;
      return { endpoint: { id: "ep-dt" }, binding: { id: "bd-dt" }, channelCount: 0, undigestedCount: 0 };
    };
    const dtP1 = await dtQr.poll({ sessionId: dtStart.sessionId, agentId: "ag-1", agentName: "幕僚长" }, dtUpsert);
    assert.equal(dtP1.status, "pending");
    const dtP2 = await dtQr.poll({ sessionId: dtStart.sessionId, agentId: "ag-1", agentName: "幕僚长" }, dtUpsert);
    assert.equal(dtP2.status, "success");
    assert.equal(savedDtPayload.externalAppId, "ding_qr_app_1");
    assert.equal(savedDtPayload.secrets.clientSecret, "ding_qr_sec_1");
  });

  it("auto-replies in owner_dm, ignores legacy draft_and_approve conflicts, and supports approve_and_auto_send", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const store = new AgentStore(dir);
    const sentFeishuMessages = [];
    const approvalInputs = [];

    const mockServer = await startMockServer(async (req, res, bodyText) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, tenant_access_token: "t-policy-token", expire: 7200 }));
        return;
      }
      if (url.pathname === "/open-apis/im/v1/messages" || /^\/open-apis\/im\/v1\/messages\/[^/]+\/reply$/.test(url.pathname)) {
        const parsed = JSON.parse(bodyText);
        sentFeishuMessages.push({ pathname: url.pathname, ...parsed });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { message_id: `om_pol_${sentFeishuMessages.length}` } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const keychain = new Map();
    const hostCall = async (method, args) => {
      if (method === "connector.secret_set") { keychain.set(args.key, args.value); return { ok: true }; }
      if (method === "connector.secret_get") return { value: keychain.get(args.key) ?? null };
      if (method === "connector.secret_delete") { keychain.delete(args.key); return { ok: true }; }
      return null;
    };
    const engine = new AgentEngine(store, hostCall, () => {});
    const { ConnectorManager } = await import("./connectors/connector-manager.ts");

    const manager = new ConnectorManager({
      store: store.connectors,
      getAgentName: (id) => store.workspace.getAgent(id).name,
      getAgentOrgId: (id) => store.workspace.getAgent(id).orgId,
      ensureChannelRecord: (input) => {
        try { store.workspace.getChannel(input.id); } catch {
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
      hostSecretGet: async (key) => keychain.get(key) ?? null,
      hostSecretSet: async (key, value) => { keychain.set(key, value); },
      hostSecretDelete: async (key) => { keychain.delete(key); },
      onTriggerPartnerTurn: async (payload) => ({ replyText: `回复：${payload.event.text}` }),
      onRequestExternalSendApproval: (input) => {
        approvalInputs.push(input);
        store.workspace.createApproval({
          channelId: input.channelId,
          agentId: input.agentId,
          actionKind: "external_send",
          title: input.title,
          summary: input.summary,
          options: [
            { id: "approve_send", label: "批准发送", tone: "primary" },
            { id: "approve_and_auto_send", label: "批准并以后自动发送", tone: "default" },
            { id: "reject", label: "取消发送", tone: "destructive" },
          ],
          detail: input.detail,
        });
      },
    });

    try {
      const partner = store.workspace.upsertAgent({
        id: "agent:feishu-assistant",
        slug: "feishu-assistant",
        name: "飞书事务助理",
        description: "飞书消息与待办处理",
      });

      // Owner open_id stored in ownerCanonicalIds (matching QR onboarding & manual UI input)
      // Legacy draft_and_approve mode present alongside require_approval
      const conn = await manager.upsertPartnerConnector({
        agentId: partner.id,
        platform: "feishu",
        label: "飞书事务助理 · 飞书",
        enabled: false,
        config: { domain: mockServer.baseUrl, ownerCanonicalIds: ["ou_owner_open_1"] },
        secrets: { appId: "cli_pol", appSecret: "sec_pol" },
        modes: ["interactive", "draft_and_approve"],
        scope: { allowDm: true, dmPolicy: "owner_only", ownerCanonicalIds: ["ou_owner_open_1"], groupPolicy: "mention_only" },
        outboundPolicy: "require_approval",
      });
      store.connectors.setBindingEnabled(conn.binding.id, true);
      store.connectors.updateEndpointIdentity(conn.endpoint.id, { externalActorId: "ou_bot_pol" });

      // 1. Owner 1:1 DM (matched via senderOpenId against ownerCanonicalIds) MUST reply directly without approval!
      const ownerDmEvent = parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_pol", {
        header: { event_id: "ev_owner_dm_1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_owner_open_1", union_id: "on_different_union" }, sender_type: "user" },
          message: {
            message_id: "om_owner_dm_1",
            chat_id: "oc_owner_dm",
            chat_type: "p2p",
            message_type: "text",
            content: JSON.stringify({ text: "帮我看看今天有什么事" }),
          },
        },
      });
      await manager.handleInboundEvent(ownerDmEvent);
      assert.equal(approvalInputs.length, 0, "owner_dm must reply directly without approval");
      assert.equal(sentFeishuMessages.length, 1);
      assert.equal(sentFeishuMessages[0].pathname, "/open-apis/im/v1/messages/om_owner_dm_1/reply");

      // 2. Owner 1:1 DM under read_only MUST NOT send and MUST NOT create approval
      store.connectors.setBindingOutboundPolicy(conn.binding.id, "read_only");
      const ownerDmReadOnly = parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_pol", {
        header: { event_id: "ev_owner_dm_ro", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_owner_open_1" }, sender_type: "user" },
          message: {
            message_id: "om_owner_dm_ro",
            chat_id: "oc_owner_dm",
            chat_type: "p2p",
            message_type: "text",
            content: JSON.stringify({ text: "只读测试" }),
          },
        },
      });
      await manager.handleInboundEvent(ownerDmReadOnly);
      assert.equal(sentFeishuMessages.length, 1);
      assert.equal(approvalInputs.length, 0);

      // 3. Group @mention under require_approval MUST create external_send approval
      store.connectors.upsertPartnerConnector({
        bindingId: conn.binding.id,
        endpointId: conn.endpoint.id,
        agentId: partner.id,
        platform: "feishu",
        label: "飞书事务助理 · 飞书",
        enabled: true,
        modes: ["interactive", "draft_and_approve"],
        outboundPolicy: "require_approval",
      });
      const groupEvent1 = parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_pol", {
        header: { event_id: "ev_group_1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_colleague_1" }, sender_type: "user" },
          message: {
            message_id: "om_group_1",
            chat_id: "oc_team_group",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: "@_user_1 同步一下进度" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_pol" }, name: "飞书事务助理" }],
          },
        },
      });
      await manager.handleInboundEvent(groupEvent1);
      assert.equal(approvalInputs.length, 1);
      assert.equal(sentFeishuMessages.length, 1);

      // 4. Resolving approval with approve_and_auto_send + note override sends custom text AND enables auto-send
      const pendingApprovals = store.workspace.listApprovals({ status: "pending" });
      assert.equal(pendingApprovals.length, 1);
      assert.ok(pendingApprovals[0].options.some((o) => o.id === "approve_and_auto_send"));

      const resolved = await engine.handle("approval_resolve", {
        approvalId: pendingApprovals[0].id,
        status: "approved",
        chosenOptionId: "approve_and_auto_send",
        note: "改写后的群回复正文",
      });
      assert.equal(resolved.status, "approved");
      assert.equal(resolved.delivery.autoSendEnabled, true);
      assert.equal(sentFeishuMessages.length, 2);
      assert.equal(sentFeishuMessages[1].pathname, "/open-apis/im/v1/messages/om_group_1/reply");
      assert.ok(sentFeishuMessages[1].content.includes("改写后的群回复正文"));

      const updatedBinding = store.connectors.getBinding(conn.binding.id);
      assert.equal(updatedBinding.outboundPolicy, "auto_in_allowlist");
      assert.equal(updatedBinding.modes.includes("draft_and_approve"), false);
      assert.equal(updatedBinding.modes.includes("interactive"), true);

      // 5. Subsequent group message sends directly without approval!
      const groupEvent2 = parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_pol", {
        header: { event_id: "ev_group_2", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_colleague_1" }, sender_type: "user" },
          message: {
            message_id: "om_group_2",
            chat_id: "oc_team_group",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: "@_user_1 再确认下明天时间" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_pol" }, name: "飞书事务助理" }],
          },
        },
      });
      await manager.handleInboundEvent(groupEvent2);
      assert.equal(approvalInputs.length, 1, "No new approval after switching to auto_in_allowlist");
      assert.equal(sentFeishuMessages.length, 3);
      assert.equal(sentFeishuMessages[2].pathname, "/open-apis/im/v1/messages/om_group_2/reply");
    } finally {
      manager.close();
      engine.close();
      store.close();
      await mockServer.close();
    }
  });

  it("recovers stale botOpenId, parses rich-text post @mentions, resolves real group names, queues concurrent group turns, and falls back when reply target is recalled", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const store = new AgentStore(dir);
    const sentFeishuMessages = [];
    const turnOrder = [];
    let inFlight = 0;
    let maxConcurrency = 0;

    const mockServer = await startMockServer(async (req, res, bodyText) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, tenant_access_token: "t-group-bugfix", expire: 7200 }));
        return;
      }
      if (url.pathname === "/open-apis/bot/v3/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, bot: { open_id: "ou_bot_late", app_name: "Moss" } }));
        return;
      }
      if (url.pathname === "/open-apis/im/v1/chats/oc_issue_group") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { name: "问题群" } }));
        return;
      }
      if (url.pathname === "/open-apis/im/v1/messages/om_recalled/reply") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 230011, msg: "message was recalled" }));
        return;
      }
      if (url.pathname === "/open-apis/im/v1/messages" || /^\/open-apis\/im\/v1\/messages\/[^/]+\/reply$/.test(url.pathname)) {
        const parsed = JSON.parse(bodyText);
        sentFeishuMessages.push({ pathname: url.pathname, ...parsed });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { message_id: `om_g_${sentFeishuMessages.length}` } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const keychain = new Map();
    const { ConnectorManager } = await import("./connectors/connector-manager.ts");
    const manager = new ConnectorManager({
      store: store.connectors,
      getAgentName: (id) => store.workspace.getAgent(id).name,
      getAgentOrgId: (id) => store.workspace.getAgent(id).orgId,
      ensureChannelRecord: (input) => {
        try {
          const existing = store.workspace.getChannel(input.id);
          if (existing.title !== input.title) store.workspace.updateChannel(input.id, { title: input.title });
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
      hostSecretGet: async (key) => keychain.get(key) ?? null,
      hostSecretSet: async (key, value) => { keychain.set(key, value); },
      hostSecretDelete: async (key) => { keychain.delete(key); },
      onTriggerPartnerTurn: async (payload) => {
        inFlight += 1;
        maxConcurrency = Math.max(maxConcurrency, inFlight);
        turnOrder.push(`start:${payload.event.externalMessageId}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
        turnOrder.push(`end:${payload.event.externalMessageId}`);
        inFlight -= 1;
        return { replyText: `已收到：${payload.event.text}` };
      },
      onRequestExternalSendApproval: () => {},
    });

    try {
      const partner = store.workspace.upsertAgent({
        id: "agent:moss-group",
        slug: "moss-group",
        name: "飞书事务助理",
        description: "群聊测试",
      });

      const conn = await manager.upsertPartnerConnector({
        agentId: partner.id,
        platform: "feishu",
        label: "Moss 群聊测试",
        enabled: false,
        config: { domain: mockServer.baseUrl },
        secrets: { appId: "cli_moss", appSecret: "sec_moss" },
        modes: ["interactive"],
        scope: { allowDm: true, dmPolicy: "open", groupPolicy: "mention_only" },
        outboundPolicy: "auto_in_allowlist",
      });
      store.connectors.setBindingEnabled(conn.binding.id, true);
      // Notice: externalActorId is intentionally NOT set yet (simulating stale startup snapshot!)

      // 1. Text @mention parsed with undefined botOpenId -> manager resolves bot/v3/info, sets mentionsBotSelf, resolves real group name!
      const staleEvent = parseFeishuReceiveEvent(conn.endpoint.id, undefined, {
        header: { event_id: "ev_stale_1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_member_1" }, sender_type: "user" },
          message: {
            message_id: "om_stale_1",
            chat_id: "oc_issue_group",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: "@_user_1 看看线上报错" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_late" }, name: "Moss" }],
          },
        },
      });
      assert.equal(staleEvent.mentionsBotSelf, false, "Parser alone had stale undefined botOpenId");
      await manager.handleInboundEvent(staleEvent);
      assert.equal(sentFeishuMessages.length, 1, "Manager must recover botOpenId and wake partner");
      const link = store.connectors.findChannelLinkByExternal(conn.endpoint.id, "oc_issue_group", "");
      assert.equal(link.externalTitle, "[飞书] 问题群", "Real group title must be resolved via Feishu chat API");

      // 2. Rich-text ("post") message with @bot ONLY inside content[].tag="at" (empty message.mentions)
      const postEvent = parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_late", {
        header: { event_id: "ev_post_1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_member_2" }, sender_type: "user" },
          message: {
            message_id: "om_post_1",
            chat_id: "oc_issue_group",
            chat_type: "group",
            message_type: "post",
            content: JSON.stringify({
              zh_cn: {
                title: "问题反馈",
                content: [[
                  { tag: "at", user_id: "ou_bot_late", user_name: "Moss" },
                  { tag: "text", text: " 帮我跟进一下这个问题" },
                ]],
              },
            }),
          },
        },
      });
      assert.equal(postEvent.mentionsBotSelf, true, "Rich-text post @mention must set mentionsBotSelf");

      // 3. Concurrent messages in the same group (including one whose original message gets recalled before reply!)
      const recalledEvent = parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_late", {
        header: { event_id: "ev_recalled_1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_member_3" }, sender_type: "user" },
          message: {
            message_id: "om_recalled",
            chat_id: "oc_issue_group",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: "@_user_1 顺便查一下日志" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_late" }, name: "Moss" }],
          },
        },
      });

      await Promise.all([
        manager.handleInboundEvent(postEvent),
        manager.handleInboundEvent(recalledEvent),
      ]);

      assert.equal(maxConcurrency, 1, "Same-group turns must be serialized, never overlapping or dropped");
      assert.deepEqual(turnOrder.slice(-4), [
        "start:om_post_1",
        "end:om_post_1",
        "start:om_recalled",
        "end:om_recalled",
      ]);
      assert.equal(sentFeishuMessages.length, 3);
      assert.equal(sentFeishuMessages[1].pathname, "/open-apis/im/v1/messages/om_post_1/reply");
      // The recalled message reply fell back cleanly to chat-level message post!
      assert.equal(sentFeishuMessages[2].pathname, "/open-apis/im/v1/messages");
      assert.equal(sentFeishuMessages[2].receive_id, "oc_issue_group");
    } finally {
      manager.close();
      store.close();
      await mockServer.close();
    }
  });

  it("proactively backfills legacy placeholder Feishu group titles on startup including chats-list fallback", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const store = new AgentStore(dir);

    const mockServer = await startMockServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, tenant_access_token: "t-backfill", expire: 7200 }));
        return;
      }
      if (url.pathname === "/open-apis/im/v1/chats/oc_legacy_09354df36") {
        // Simulate direct single-chat lookup failure so /open-apis/im/v1/chats list fallback is exercised
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 99991672, msg: "no permission" }));
        return;
      }
      if (url.pathname === "/open-apis/im/v1/chats") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          code: 0,
          data: {
            items: [
              { chat_id: "oc_legacy_09354df36", name: "Keyline 产品核心群" },
            ],
          },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const secrets = new Map();
    const notices = [];
    const { ConnectorManager } = await import("./connectors/connector-manager.ts");
    const manager = new ConnectorManager({
      store: store.connectors,
      getAgentName: (id) => store.workspace.getAgent(id).name,
      getAgentOrgId: (id) => store.workspace.getAgent(id).orgId,
      ensureChannelRecord: (input) => {
        try {
          const existing = store.workspace.getChannel(input.id);
          if (existing.title !== input.title) {
            store.workspace.updateChannel(input.id, { title: input.title });
          }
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
      hostSecretGet: async (k) => secrets.get(k) ?? null,
      hostSecretSet: async (k, v) => { secrets.set(k, v); },
      hostSecretDelete: async (k) => { secrets.delete(k); },
      onTriggerPartnerTurn: async () => ({ replyText: "ok" }),
      onRequestExternalSendApproval: async () => {},
      onNotifyUser: (notice) => notices.push(notice),
    });

    try {
      const org = store.workspace.upsertOrganization({ name: "Test Org" });
      const agent = store.workspace.upsertAgent({
        orgId: org.id,
        name: "飞书事务助理",
        description: "测试",
      });
      const conn = await manager.upsertPartnerConnector({
        agentId: agent.id,
        platform: "feishu",
        identityKind: "bot",
        label: "飞书机器人",
        enabled: false,
        externalAppId: "cli_backfill",
        config: { domain: mockServer.baseUrl },
        secrets: { appId: "cli_backfill", appSecret: "sec_backfill" },
      });

      const channelId = "ext:feishu:legacy-group-1";
      store.workspace.createChannel({
        id: channelId,
        orgId: org.id,
        kind: "direct",
        title: "[飞书] 群聊 oc_legacy_0935",
        description: "飞书 外部独立对话",
        primaryAgentId: agent.id,
      });
      store.connectors.upsertChannelLink({
        channelId,
        agentId: agent.id,
        endpointId: conn.endpoint.id,
        platform: "feishu",
        externalChatId: "oc_legacy_09354df36",
        sourceKind: "group",
        trustScope: "owner",
        externalTitle: "[飞书] 群聊 oc_legacy_0935",
        lastMessageAt: 1_796_900_000_000,
      });

      const updated = await manager.backfillPlaceholderGroupTitles(conn.endpoint.id);
      assert.equal(updated, 1);

      const linkAfter = store.connectors.findChannelLinkByChannelId(channelId);
      assert.equal(linkAfter.externalTitle, "[飞书] Keyline 产品核心群");
      assert.equal(linkAfter.lastMessageAt, 1_796_900_000_000, "Backfill must not disturb lastMessageAt ordering");
      assert.equal(store.workspace.getChannel(channelId).title, "[飞书] Keyline 产品核心群");
      assert.equal(notices.some((n) => n.channelId === channelId && n.title === "[飞书] Keyline 产品核心群"), true);
    } finally {
      manager.close();
      store.close();
      await mockServer.close();
    }
  });

  it("ingests all group messages as context and supports mention_only vs smart_judge reply modes (including with allowlist + observe_and_digest)", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const store = new AgentStore(dir);
    const secrets = new Map();
    const judgedRequests = [];
    const triggeredPayloads = [];

    const { ConnectorManager } = await import("./connectors/connector-manager.ts");
    const manager = new ConnectorManager({
      store: store.connectors,
      getAgentName: (id) => store.workspace.getAgent(id).name,
      getAgentOrgId: (id) => store.workspace.getAgent(id).orgId,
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
      hostSecretGet: async (k) => secrets.get(k) ?? null,
      hostSecretSet: async (k, v) => { secrets.set(k, v); },
      hostSecretDelete: async (k) => { secrets.delete(k); },
      onJudgeGroupReply: async (req) => {
        judgedRequests.push(req);
        if (req.event.text.includes("待办清单")) {
          return { reply: true, reason: "群内询问待办清单，属于助理职责" };
        }
        return { reply: false, reason: "同事闲聊，保持安静" };
      },
      onTriggerPartnerTurn: async (payload) => {
        triggeredPayloads.push(payload);
        return { replyText: `回复：${payload.event.text}`, alreadySentExternally: true };
      },
      onRequestExternalSendApproval: async () => {},
    });

    try {
      const org = store.workspace.upsertOrganization({ name: "Smart Group Org" });
      const agent = store.workspace.upsertAgent({
        orgId: org.id,
        name: "飞书事务助理",
        description: "负责待办与排期",
      });

      // 1. Start in mention_only mode: non-@ messages are ingested as context, never trigger reply,
      //    and become available in recentGroupEvents when @mentioned later.
      const conn = await manager.upsertPartnerConnector({
        agentId: agent.id,
        platform: "feishu",
        identityKind: "bot",
        label: "飞书机器人",
        enabled: false,
        externalAppId: "cli_smart",
        config: {},
        secrets: { appId: "cli_smart", appSecret: "sec_smart" },
        modes: ["interactive", "observe_and_digest"],
        scope: {
          allowDm: true,
          dmPolicy: "open",
          groupPolicy: "allowlist",
          groupReplyMode: "mention_only",
          allowChatIds: ["oc_team_group"],
        },
        outboundPolicy: "auto_in_allowlist",
      });
      store.connectors.setBindingEnabled(conn.binding.id, true);
      store.connectors.updateEndpointIdentity(conn.endpoint.id, { externalActorId: "ou_bot_smart" });

      const ambient1 = parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_smart", {
        header: { event_id: "ev_amb_1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_alice" }, sender_type: "user" },
          message: {
            message_id: "om_amb_1",
            chat_id: "oc_team_group",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: "今天下午三点要评审新版发版方案" }),
          },
        },
      });
      await manager.handleInboundEvent({ ...ambient1, externalTitle: "产品核心群", senderName: "Alice" });
      assert.equal(judgedRequests.length, 0, "mention_only must not invoke smart judge");
      assert.equal(triggeredPayloads.length, 0, "mention_only must not reply to non-@ message");

      const mention1 = parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_smart", {
        header: { event_id: "ev_men_1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_alice" }, sender_type: "user" },
          message: {
            message_id: "om_men_1",
            chat_id: "oc_team_group",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: "@_user_1 记一下刚才说的评审时间" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_smart" }, name: "飞书事务助理" }],
          },
        },
      });
      await manager.handleInboundEvent({ ...mention1, externalTitle: "产品核心群", senderName: "Alice" });
      assert.equal(triggeredPayloads.length, 1);
      assert.equal(triggeredPayloads[0].recentGroupEvents?.some((ev) => ev.text.includes("下午三点要评审")), true);

      // 2. Switch to allowlist + smart_judge (with observe_and_digest still enabled!):
      await manager.upsertPartnerConnector({
        endpointId: conn.endpoint.id,
        agentId: agent.id,
        platform: "feishu",
        identityKind: "bot",
        label: "飞书机器人",
        enabled: false,
        externalAppId: "cli_smart",
        config: {},
        modes: ["interactive", "observe_and_digest"],
        scope: {
          allowDm: true,
          dmPolicy: "open",
          groupPolicy: "allowlist",
          groupReplyMode: "smart_judge",
          allowChatIds: ["oc_team_group"],
        },
        outboundPolicy: "auto_in_allowlist",
      });
      store.connectors.setBindingEnabled(conn.binding.id, true);

      // 2a. Casual non-@ message -> judge says false -> recorded but silent
      const chitchat = parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_smart", {
        header: { event_id: "ev_chat_2", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_bob" }, sender_type: "user" },
          message: {
            message_id: "om_chat_2",
            chat_id: "oc_team_group",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: "中午一起去吃拉面吗？" }),
          },
        },
      });
      await manager.handleInboundEvent({ ...chitchat, externalTitle: "产品核心群", senderName: "Bob" });
      assert.equal(judgedRequests.length, 1);
      assert.equal(triggeredPayloads.length, 1, "Judge rejected chitchat, so partner stays silent");

      // 2b. Relevant non-@ question -> judge says true -> partner wakes with smartJudgeReason + recent context!
      const relevant = parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_smart", {
        header: { event_id: "ev_rel_3", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_alice" }, sender_type: "user" },
          message: {
            message_id: "om_rel_3",
            chat_id: "oc_team_group",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: "谁能帮忙整理一下今天发版的待办清单？" }),
          },
        },
      });
      await manager.handleInboundEvent({ ...relevant, externalTitle: "产品核心群", senderName: "Alice" });
      assert.equal(judgedRequests.length, 2);
      assert.equal(triggeredPayloads.length, 2, "Judge approved relevant question, waking partner even with observe_and_digest enabled");
      assert.match(triggeredPayloads[1].smartJudgeReason ?? "", /待办清单/);

      // 2c. Explicit @mention in smart_judge mode STILL wakes directly without calling judge!
      const directMention = parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_smart", {
        header: { event_id: "ev_men_4", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_bob" }, sender_type: "user" },
          message: {
            message_id: "om_men_4",
            chat_id: "oc_team_group",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: "@_user_1 帮我确认下会议室" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_smart" }, name: "飞书事务助理" }],
          },
        },
      });
      await manager.handleInboundEvent({ ...directMention, externalTitle: "产品核心群", senderName: "Bob" });
      assert.equal(judgedRequests.length, 2, "Explicit @mention bypasses judge and always replies");
      assert.equal(triggeredPayloads.length, 3);
    } finally {
      manager.close();
      store.close();
    }
  });

  it("attaches Feishu OnIt reaction when starting work, clears it on finish or error, and respects typingReaction=false", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const store = new AgentStore(dir);
    const secrets = new Map();
    const apiEvents = [];
    let reactionCounter = 0;
    let shouldFailTurn = false;

    const mockServer = await startMockServer(async (req, res, bodyText) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, tenant_access_token: "t-typing", expire: 7200 }));
        return;
      }
      const addReactionMatch = url.pathname.match(/^\/open-apis\/im\/v1\/messages\/([^/]+)\/reactions$/);
      if (req.method === "POST" && addReactionMatch) {
        reactionCounter += 1;
        const parsed = JSON.parse(bodyText);
        const reactionId = `react_typing_${reactionCounter}`;
        apiEvents.push({
          op: "add_reaction",
          messageId: decodeURIComponent(addReactionMatch[1]),
          emojiType: parsed?.reaction_type?.emoji_type,
          reactionId,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { reaction_id: reactionId } }));
        return;
      }
      const delReactionMatch = url.pathname.match(/^\/open-apis\/im\/v1\/messages\/([^/]+)\/reactions\/([^/]+)$/);
      if (req.method === "DELETE" && delReactionMatch) {
        apiEvents.push({
          op: "delete_reaction",
          messageId: decodeURIComponent(delReactionMatch[1]),
          reactionId: decodeURIComponent(delReactionMatch[2]),
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: {} }));
        return;
      }
      if (req.method === "POST" && /^\/open-apis\/im\/v1\/messages\/[^/]+\/reply$/.test(url.pathname)) {
        apiEvents.push({ op: "send_reply", pathname: url.pathname });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { message_id: "om_reply_typing" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const { ConnectorManager } = await import("./connectors/connector-manager.ts");
    const manager = new ConnectorManager({
      store: store.connectors,
      getAgentName: (id) => store.workspace.getAgent(id).name,
      getAgentOrgId: (id) => store.workspace.getAgent(id).orgId,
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
      hostSecretGet: async (k) => secrets.get(k) ?? null,
      hostSecretSet: async (k, v) => { secrets.set(k, v); },
      hostSecretDelete: async (k) => { secrets.delete(k); },
      onTriggerPartnerTurn: async (payload) => {
        // Brief pause so concurrent add_reaction completes before reply
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (shouldFailTurn) throw new Error("simulated turn error");
        return { replyText: `完成：${payload.event.text}` };
      },
      onRequestExternalSendApproval: async () => {},
    });

    try {
      const org = store.workspace.upsertOrganization({ name: "Typing Org" });
      const agent = store.workspace.upsertAgent({
        orgId: org.id,
        name: "飞书助理",
        description: "测试敲键盘状态",
      });

      // Default config: typingReaction defaults to true
      const conn = await manager.upsertPartnerConnector({
        agentId: agent.id,
        platform: "feishu",
        identityKind: "bot",
        label: "飞书机器人",
        enabled: false,
        externalAppId: "cli_typing",
        config: { domain: mockServer.baseUrl, ownerOpenIds: ["ou_owner_t"] },
        secrets: { appId: "cli_typing", appSecret: "sec_typing" },
        modes: ["interactive"],
        scope: { allowDm: true, dmPolicy: "open", groupPolicy: "mention_only" },
        outboundPolicy: "auto_in_allowlist",
      });
      store.connectors.setBindingEnabled(conn.binding.id, true);
      store.connectors.updateEndpointIdentity(conn.endpoint.id, { externalActorId: "ou_bot_t" });
      assert.equal(conn.binding.scope.typingReaction, true, "typingReaction should default to true");

      // 1. Normal owner DM -> add Typing reaction, send reply, then delete Typing reaction
      const dmEvent = parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_t", {
        header: { event_id: "ev_type_1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_owner_t" }, sender_type: "user" },
          message: {
            message_id: "om_typing_1",
            chat_id: "oc_dm_t",
            chat_type: "p2p",
            message_type: "text",
            content: JSON.stringify({ text: "帮我总结一下今天进展" }),
          },
        },
      });
      await manager.handleInboundEvent(dmEvent);
      assert.deepEqual(
        apiEvents.map((e) => e.op),
        ["add_reaction", "send_reply", "delete_reaction"],
      );
      assert.equal(apiEvents[0].messageId, "om_typing_1");
      assert.equal(apiEvents[0].emojiType, "OnIt");
      assert.equal(apiEvents[2].messageId, "om_typing_1");
      assert.equal(apiEvents[2].reactionId, apiEvents[0].reactionId);

      // 2. Non-@ group message in mention_only mode -> partner does not wake -> zero reaction calls
      const countBeforeIgnored = apiEvents.length;
      const ignoredGroup = parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_t", {
        header: { event_id: "ev_type_ignored", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_owner_t" }, sender_type: "user" },
          message: {
            message_id: "om_typing_ignored",
            chat_id: "oc_group_t",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: "只是随便聊聊" }),
          },
        },
      });
      await manager.handleInboundEvent({ ...ignoredGroup, externalTitle: "测试群" });
      assert.equal(apiEvents.length, countBeforeIgnored, "Ignored group message must not add Typing reaction");

      // 3. Turn error -> Typing reaction is STILL cleaned up in finally!
      shouldFailTurn = true;
      const errEvent = parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_t", {
        header: { event_id: "ev_type_err", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_owner_t" }, sender_type: "user" },
          message: {
            message_id: "om_typing_err",
            chat_id: "oc_dm_t",
            chat_type: "p2p",
            message_type: "text",
            content: JSON.stringify({ text: "触发错误测试" }),
          },
        },
      });
      await assert.rejects(() => manager.handleInboundEvent(errEvent), /simulated turn error/);
      const errOps = apiEvents.slice(countBeforeIgnored);
      assert.deepEqual(errOps.map((e) => e.op), ["add_reaction", "delete_reaction"]);
      assert.equal(errOps[1].messageId, "om_typing_err");
      assert.equal(errOps[1].reactionId, errOps[0].reactionId);

      // 4. Disable typingReaction in config -> zero reaction API calls
      shouldFailTurn = false;
      await manager.upsertPartnerConnector({
        endpointId: conn.endpoint.id,
        agentId: agent.id,
        platform: "feishu",
        identityKind: "bot",
        label: "飞书机器人",
        enabled: false,
        externalAppId: "cli_typing",
        config: { domain: mockServer.baseUrl, ownerOpenIds: ["ou_owner_t"] },
        modes: ["interactive"],
        scope: { allowDm: true, dmPolicy: "open", groupPolicy: "mention_only", typingReaction: false },
        outboundPolicy: "auto_in_allowlist",
      });
      store.connectors.setBindingEnabled(conn.binding.id, true);

      const countBeforeDisabled = apiEvents.length;
      const dmDisabled = parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_t", {
        header: { event_id: "ev_type_off", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_owner_t" }, sender_type: "user" },
          message: {
            message_id: "om_typing_off",
            chat_id: "oc_dm_t",
            chat_type: "p2p",
            message_type: "text",
            content: JSON.stringify({ text: "关闭敲键盘后测试" }),
          },
        },
      });
      await manager.handleInboundEvent(dmDisabled);
      const offOps = apiEvents.slice(countBeforeDisabled);
      assert.deepEqual(offOps.map((e) => e.op), ["send_reply"]);
    } finally {
      manager.close();
      store.close();
      await mockServer.close();
    }
  });

  it("supports agent-controlled group reply modes (reply_message, reply_in_thread, new_topic), thread defaults, approval preservation, and endpointId on threads", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const store = new AgentStore(dir);
    const secrets = new Map();
    const sentRequests = [];
    const approvals = [];
    let failThreadOnce = false;
    let nextReplyDecision = undefined;

    const mockServer = await startMockServer(async (req, res, bodyText) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, tenant_access_token: "t-reply-mode", expire: 7200 }));
        return;
      }
      if (req.method === "POST" && (/^\/open-apis\/im\/v1\/messages\/[^/]+\/reply$/.test(url.pathname) || url.pathname === "/open-apis/im/v1/messages")) {
        const parsed = JSON.parse(bodyText);
        if (failThreadOnce && parsed.reply_in_thread === true) {
          failThreadOnce = false;
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 230001, msg: "thread unsupported in test" }));
          return;
        }
        sentRequests.push({ pathname: url.pathname, search: url.search, body: parsed });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { message_id: `om_out_${sentRequests.length}` } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, data: {} }));
    });

    const { ConnectorManager } = await import("./connectors/connector-manager.ts");
    const manager = new ConnectorManager({
      store: store.connectors,
      getAgentName: (id) => store.workspace.getAgent(id).name,
      getAgentOrgId: (id) => store.workspace.getAgent(id).orgId,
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
      hostSecretGet: async (k) => secrets.get(k) ?? null,
      hostSecretSet: async (k, v) => { secrets.set(k, v); },
      hostSecretDelete: async (k) => { secrets.delete(k); },
      onTriggerPartnerTurn: async (payload) => {
        const decision = nextReplyDecision;
        nextReplyDecision = undefined;
        return {
          replyText: decision?.text ?? `答复：${payload.event.text}`,
          ...(decision?.replyMode ? { replyMode: decision.replyMode } : {}),
          ...(decision?.replyModeReason ? { replyModeReason: decision.replyModeReason } : {}),
        };
      },
      onRequestExternalSendApproval: async (input) => {
        approvals.push(input);
      },
    });

    try {
      const org = store.workspace.upsertOrganization({ name: "ReplyMode Org" });
      const agent = store.workspace.upsertAgent({
        orgId: org.id,
        name: "群聊助理",
        description: "测试群聊回复模式",
      });
      const conn = await manager.upsertPartnerConnector({
        agentId: agent.id,
        platform: "feishu",
        identityKind: "bot",
        label: "飞书测试号",
        enabled: false,
        externalAppId: "cli_rm",
        config: { domain: mockServer.baseUrl, ownerOpenIds: ["ou_owner_rm"] },
        secrets: { appId: "cli_rm", appSecret: "sec_rm" },
        modes: ["interactive"],
        scope: { allowDm: true, dmPolicy: "open", groupPolicy: "mention_only", typingReaction: false },
        outboundPolicy: "auto_in_allowlist",
      });
      store.connectors.setBindingEnabled(conn.binding.id, true);
      store.connectors.updateEndpointIdentity(conn.endpoint.id, { externalActorId: "ou_bot_rm" });

      const makeGroupEvent = (id, text, extraMsg = {}) => parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_rm", {
        header: { event_id: `ev_${id}`, event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_owner_rm" }, sender_type: "user" },
          message: {
            message_id: `om_${id}`,
            chat_id: "oc_group_rm",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: `@_user_1 ${text}` }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_rm" }, name: "群聊助理" }],
            ...extraMsg,
          },
        },
      });

      // Verify parseFeishuReceiveEvent distinguishes real thread_id vs quote-reply root_id
      const quotedEvent = makeGroupEvent("quoted", "引用回复测试", { root_id: "om_prev", parent_id: "om_prev" });
      assert.equal(quotedEvent.replyContext.inThread, undefined, "quote-reply root_id must not be marked inThread");
      const threadEventParsed = makeGroupEvent("inthread_check", "话题内消息", { thread_id: "omt_999", root_id: "om_root" });
      assert.equal(threadEventParsed.replyContext.inThread, true);
      assert.equal(threadEventParsed.replyContext.feishuThreadId, "omt_999");

      // 1. Default on main timeline -> flat reply_message (no reply_in_thread)
      await manager.handleInboundEvent({ ...quotedEvent, externalTitle: "测试群" });
      assert.equal(sentRequests.length, 1);
      assert.equal(sentRequests[0].pathname, "/open-apis/im/v1/messages/om_quoted/reply");
      assert.equal(sentRequests[0].body.reply_in_thread, undefined);

      // Verify listPartnerChannelThreads includes endpointId for per-connection modal filtering
      const threads = store.listPartnerChannelThreads(agent.id);
      assert.ok(threads.some((t) => t.externalChatId === "oc_group_rm" && t.endpointId === conn.endpoint.id));

      // 2. Agent chooses reply_in_thread with multi-chunk long text -> ALL chunks stay in thread
      const longReply = `${"第一段分析内容。".repeat(320)}\n\n${"第二段排查方案。".repeat(320)}`;
      nextReplyDecision = { replyMode: "reply_in_thread", text: longReply };
      await manager.handleInboundEvent({ ...makeGroupEvent("thread_start", "帮我做个长篇分析"), externalTitle: "测试群" });
      const threadReqs = sentRequests.slice(1);
      assert.ok(threadReqs.length >= 2, `Expected multi-chunk reply, got ${threadReqs.length}`);
      for (const r of threadReqs) {
        assert.equal(r.pathname, "/open-apis/im/v1/messages/om_thread_start/reply");
        assert.equal(r.body.reply_in_thread, true, "All chunks in reply_in_thread must carry reply_in_thread=true");
      }

      // 3. Agent chooses new_topic -> posts directly to /im/v1/messages?receive_id_type=chat_id (NO /reply)
      const beforeNewTopic = sentRequests.length;
      nextReplyDecision = { replyMode: "new_topic", text: "【群公告】下周迭代计划如下" };
      await manager.handleInboundEvent({ ...makeGroupEvent("announce", "帮我在群里发一条公告"), externalTitle: "测试群" });
      assert.equal(sentRequests.length, beforeNewTopic + 1);
      assert.equal(sentRequests[beforeNewTopic].pathname, "/open-apis/im/v1/messages");
      assert.equal(sentRequests[beforeNewTopic].search, "?receive_id_type=chat_id");
      assert.equal(sentRequests[beforeNewTopic].body.receive_id, "oc_group_rm");

      // 4. Inbound message ALREADY inside a Feishu thread (omt_...) -> defaults to reply_in_thread without explicit override
      const beforeInThread = sentRequests.length;
      await manager.handleInboundEvent({ ...makeGroupEvent("in_omt", "话题内追问", { thread_id: "omt_abc123" }), externalTitle: "测试群" });
      assert.equal(sentRequests.length, beforeInThread + 1);
      assert.equal(sentRequests[beforeInThread].pathname, "/open-apis/im/v1/messages/om_in_omt/reply");
      assert.equal(sentRequests[beforeInThread].body.reply_in_thread, true);

      // 5. Fallback when reply_in_thread fails -> degrades gracefully to flat reply without failing turn
      const beforeFallback = sentRequests.length;
      failThreadOnce = true;
      nextReplyDecision = { replyMode: "reply_in_thread", text: "尝试话题回复失败后自动回退" };
      await manager.handleInboundEvent({ ...makeGroupEvent("thread_fb", "测试回退"), externalTitle: "测试群" });
      assert.equal(sentRequests.length, beforeFallback + 1);
      assert.equal(sentRequests[beforeFallback].pathname, "/open-apis/im/v1/messages/om_thread_fb/reply");
      assert.equal(sentRequests[beforeFallback].body.reply_in_thread, undefined);

      // 6. require_approval preserves agent-chosen replyMode (new_topic & reply_in_thread) across approval resolution
      store.connectors.setBindingOutboundPolicy(conn.binding.id, "require_approval");
      nextReplyDecision = { replyMode: "new_topic", replyModeReason: "独立新话题公告", text: "审批后新开话题内容" };
      await manager.handleInboundEvent({ ...makeGroupEvent("approval_nt", "发个需审批的新话题"), externalTitle: "测试群" });
      assert.equal(approvals.length, 1);
      assert.match(approvals[0].title, /群内新话题/);
      assert.equal(approvals[0].detail.replyMode, "new_topic");
      assert.equal(approvals[0].detail.replyToMessageId, undefined);
      const beforeApprovedSend = sentRequests.length;
      await manager.handleApprovedExternalSend(approvals[0].detail);
      assert.equal(sentRequests.length, beforeApprovedSend + 1);
      assert.equal(sentRequests[beforeApprovedSend].pathname, "/open-apis/im/v1/messages");
      assert.equal(sentRequests[beforeApprovedSend].body.receive_id, "oc_group_rm");
    } finally {
      manager.close();
      store.close();
      await mockServer.close();
    }
  });

  it("exposes external_group_set_reply_mode MCP tool on inbound group runs only and classifies it safe in ACP", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const store = new AgentStore(dir);
    const recordedCalls = [];
    const { LocalMcpBridge } = await import("./mcp-bridge.ts");
    const { classifyAcpPermissionRequest } = await import("./runtime-adapter.ts");

    const bridge = new LocalMcpBridge(store, {
      hostCall: async () => ({}),
      onTaskCreated: () => {},
      onMailSent: () => {},
      onSubmitReview: () => ({}),
      requestApproval: async () => "approved",
      listRunningAgentCounts: () => ({}),
      onSetExternalReplyMode: (params) => { recordedCalls.push(params); },
    });

    try {
      const org = store.workspace.upsertOrganization({ name: "MCP ReplyMode Org" });
      const agent = store.workspace.upsertAgent({ orgId: org.id, name: "飞书助手", description: "test" });

      const groupLink = {
        id: "link-1",
        channelId: "ch-group-1",
        agentId: agent.id,
        endpointId: "ep-1",
        platform: "feishu",
        externalChatId: "oc_group_1",
        sourceKind: "group",
        trustScope: "trusted_external",
        externalTitle: "[飞书] 测试群",
        metadata: {},
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      const groupGrant = await bridge.issueToken({
        runId: "run-grp-1",
        channelId: "ch-group-1",
        agentId: agent.id,
        role: "leader",
        agent,
        taskDir: dir,
        cwd: dir,
        externalTrustScope: "trusted_external",
        externalLink: groupLink,
        externalInboundMessageId: "om_123",
        externalInboundInThread: false,
        externalSupportsThreads: true,
      });

      const mcpRpc = async (url, token, method, params = {}) => {
        const res = await fetch(url, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        return res.json();
      };

      const toolsRes = await mcpRpc(groupGrant.url, groupGrant.token, "tools/list");
      const toolNames = toolsRes.result.tools.map((t) => t.name);
      assert.ok(toolNames.includes("external_group_set_reply_mode"));

      const callRes = await mcpRpc(groupGrant.url, groupGrant.token, "tools/call", {
        name: "external_group_set_reply_mode",
        arguments: { mode: "reply_in_thread", reason: "长篇方案避免刷屏" },
      });
      const payload = JSON.parse(callRes.result.content[0].text);
      assert.equal(payload.ok, true);
      assert.equal(payload.mode, "reply_in_thread");
      assert.deepEqual(recordedCalls, [{
        runId: "run-grp-1",
        channelId: "ch-group-1",
        mode: "reply_in_thread",
        reason: "长篇方案避免刷屏",
      }]);

      // DM run must NOT expose external_group_set_reply_mode
      const dmGrant = await bridge.issueToken({
        runId: "run-dm-1",
        channelId: "ch-dm-1",
        agentId: agent.id,
        role: "leader",
        agent,
        taskDir: dir,
        cwd: dir,
        externalTrustScope: "owner",
        externalLink: { ...groupLink, id: "link-2", channelId: "ch-dm-1", sourceKind: "owner_dm" },
        externalInboundMessageId: "om_dm_1",
        externalSupportsThreads: true,
      });
      const dmToolsRes = await mcpRpc(dmGrant.url, dmGrant.token, "tools/list");
      assert.ok(!dmToolsRes.result.tools.some((t) => t.name === "external_group_set_reply_mode"));

      // ACP permission classifier allows external_group_set_reply_mode even in readonly mode
      const acpDecision = classifyAcpPermissionRequest(
        "mcp__keyline__external_group_set_reply_mode",
        { input: { mode: "new_topic", reason: "feishu new topic" } },
        "readonly",
      );
      assert.equal(acpDecision.decision, "allow");
    } finally {
      await bridge.close();
      store.close();
    }
  });

  it("supports personal WeChat iLink QR onboarding with scanned state and completed session cache", async () => {
    const statusSequence = [
      { status: "wait" },
      { status: "scaned" },
      {
        status: "confirmed",
        bot_token: "ilink-token-xyz",
        ilink_bot_id: "bot_888@im.bot",
        baseurl: "https://ilinkai.weixin.qq.com",
        ilink_user_id: "owner_123@im.wechat",
      },
    ];
    let statusCalls = 0;
    const fakeFetch = async (url) => {
      const u = String(url);
      if (u.includes("/ilink/bot/get_bot_qrcode")) {
        return new Response(JSON.stringify({
          qrcode: "qr_token_001",
          qrcode_img_content: "https://liteapp.weixin.qq.com/q/test001",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (u.includes("/ilink/bot/get_qrcode_status")) {
        const payload = statusSequence[Math.min(statusCalls, statusSequence.length - 1)];
        statusCalls += 1;
        return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const qr = new QrOnboardingService(fakeFetch);
    const begun = await qr.begin({ platform: "wechat" });
    assert.equal(begun.platform, "wechat");
    assert.equal(begun.verificationUri, "https://liteapp.weixin.qq.com/q/test001");

    const savedPayloads = [];
    const saveConnector = async (payload) => {
      savedPayloads.push(payload);
      return {
        binding: { id: "bind:wx1", agentId: payload.agentId, endpointId: "ep:wx1", enabled: true },
        endpoint: { id: "ep:wx1", platform: "wechat", label: payload.label, status: "connected" },
        channelCount: 0,
        undigestedCount: 0,
      };
    };

    const p1 = await qr.poll({ sessionId: begun.sessionId, agentId: "agent:a1", agentName: "个人助理" }, saveConnector);
    assert.equal(p1.status, "pending");
    assert.ok(!p1.scanned);

    const p2 = await qr.poll({ sessionId: begun.sessionId, agentId: "agent:a1", agentName: "个人助理" }, saveConnector);
    assert.equal(p2.status, "pending");
    assert.equal(p2.scanned, true);

    const p3 = await qr.poll({ sessionId: begun.sessionId, agentId: "agent:a1", agentName: "个人助理" }, saveConnector);
    assert.equal(p3.status, "success");
    assert.equal(savedPayloads.length, 1);
    assert.equal(savedPayloads[0].platform, "wechat");
    assert.equal(savedPayloads[0].secrets.botToken, "ilink-token-xyz");
    assert.equal(savedPayloads[0].externalAppId, "bot_888@im.bot");
    assert.deepEqual(savedPayloads[0].scope.ownerCanonicalIds, ["owner_123@im.wechat"]);
    assert.equal(savedPayloads[0].scope.groupPolicy, "disabled");

    // Repeated poll after completion returns cached success instead of expired
    const p4 = await qr.poll({ sessionId: begun.sessionId, agentId: "agent:a1", agentName: "个人助理" }, saveConnector);
    assert.equal(p4.status, "success");
    assert.equal(savedPayloads.length, 1);
  });

  it("parses WeChat iLink messages and sends replies + typing indicators with proper headers", async () => {
    const parsed = parseWeChatIlinkMessage("ep:wx-test", {
      message_id: "wxmsg-1",
      from_user_id: "alice@im.wechat",
      to_user_id: "bot@im.bot",
      message_type: 1,
      create_time_ms: 1700000000000,
      context_token: "ctx_tok_999",
      item_list: [
        {
          type: 1,
          text_item: { text: "帮我整理今天日程" },
          ref_msg: { title: "周一会议纪要" },
        },
      ],
    });
    assert.ok(parsed);
    assert.equal(parsed.platform, "wechat");
    assert.equal(parsed.sourceKind, "peer_dm");
    assert.equal(parsed.senderCanonicalId, "alice@im.wechat");
    assert.match(parsed.text, /引用：周一会议纪要/);
    assert.match(parsed.text, /帮我整理今天日程/);
    assert.equal(parsed.replyContext?.contextToken, "ctx_tok_999");

    // Bot echo (message_type === 2) must be ignored
    assert.equal(parseWeChatIlinkMessage("ep:wx-test", {
      message_id: "wxmsg-echo",
      from_user_id: "bot@im.bot",
      message_type: 2,
      item_list: [{ type: 1, text_item: { text: "echo" } }],
    }), null);

    const calls = [];
    const server = await startMockServer((req, res, bodyText) => {
      calls.push({
        url: req.url,
        headers: req.headers,
        body: bodyText ? JSON.parse(bodyText) : null,
      });
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/ilink/bot/getconfig") {
        res.end(JSON.stringify({ ret: 0, typing_ticket: "ticket_abc" }));
      } else {
        res.end(JSON.stringify({ ret: 0 }));
      }
    });

    try {
      const ctx = {
        endpoint: {
          id: "ep:wx-test",
          platform: "wechat",
          identityKind: "bot",
          label: "微信测试",
          credentialKey: "connector:ep:wx-test",
          config: { domain: server.baseUrl },
          status: "connected",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        secrets: { botToken: "tok_secret_123" },
        getCursor: () => undefined,
        setCursor: () => {},
        onStatus: () => {},
      };

      const handle = await wechatPlugin.beginTypingIndicator(ctx, {
        externalChatId: "alice@im.wechat",
        externalMessageId: "wxmsg-1",
        replyContext: { contextToken: "ctx_tok_999" },
      });
      assert.equal(handle, "ticket_abc");

      const sent = await wechatPlugin.send(
        ctx,
        {
          externalChatId: "alice@im.wechat",
          sourceKind: "owner_dm",
          replyContext: { contextToken: "ctx_tok_999" },
        },
        { text: "## 今日日程\n- **10:00** 产品评审", format: "markdown" },
      );
      assert.ok(sent.externalMessageId);

      await wechatPlugin.endTypingIndicator(ctx, {
        externalChatId: "alice@im.wechat",
        externalMessageId: "wxmsg-1",
        handle,
      });

      const sendCall = calls.find((c) => c.url === "/ilink/bot/sendmessage");
      assert.ok(sendCall);
      assert.equal(sendCall.headers.authorizationtype, "ilink_bot_token");
      assert.equal(sendCall.headers.authorization, "Bearer tok_secret_123");
      assert.ok(sendCall.headers["x-wechat-uin"]);
      assert.equal(sendCall.body.msg.to_user_id, "alice@im.wechat");
      assert.equal(sendCall.body.msg.context_token, "ctx_tok_999");
      assert.match(sendCall.body.msg.item_list[0].text_item.text, /今日日程/);

      const typingCalls = calls.filter((c) => c.url === "/ilink/bot/sendtyping");
      assert.equal(typingCalls.length, 2);
      assert.equal(typingCalls[0].body.status, 1);
      assert.equal(typingCalls[1].body.status, 2);
    } finally {
      await server.close();
    }
  });

  it("parses WeCom callbacks and handles WebSocket subscribe, stream reply, and proactive push", async () => {
    const dmEvent = parseWeComBotCallback("ep:wecom-ws-1", {
      cmd: "aibot_msg_callback",
      headers: { req_id: "req_001" },
      body: {
        msgid: "wc_msg_1",
        chattype: "single",
        from: { userid: "ZhangSan", name: "张三" },
        msgtype: "text",
        text: { content: "帮我看下本周指标" },
      },
    });
    assert.ok(dmEvent);
    assert.equal(dmEvent.platform, "wecom");
    assert.equal(dmEvent.sourceKind, "peer_dm");
    assert.equal(dmEvent.externalChatId, "ZhangSan");
    assert.equal(dmEvent.replyContext?.wecomReqId, "req_001");

    const groupEvent = parseWeComBotCallback("ep:wecom-ws-1", {
      cmd: "aibot_msg_callback",
      headers: { req_id: "req_002" },
      body: {
        msgid: "wc_msg_2",
        chatid: "wrGroup001",
        chattype: "group",
        from: { userid: "LiSi" },
        msgtype: "text",
        text: { content: "@研发助理 汇总下今日告警" },
        quote: { msgtype: "text", text: { content: "Redis 延迟升高" } },
      },
    });
    assert.ok(groupEvent);
    assert.equal(groupEvent.sourceKind, "group");
    assert.equal(groupEvent.mentionsBotSelf, true);
    assert.match(groupEvent.text, /引用：Redis 延迟升高/);
    assert.match(groupEvent.text, /汇总下今日告警/);

    // Mock global WebSocket to verify full WeCom WS protocol without external network
    const sentFrames = [];
    const OriginalWebSocket = globalThis.WebSocket;
    let lastSocket = null;
    class FakeWeComWebSocket {
      static OPEN = 1;
      readyState = 0;
      listeners = new Map();
      constructor(url) {
        this.url = url;
        lastSocket = this;
        queueMicrotask(() => {
          this.readyState = 1;
          this.emit("open", {});
        });
      }
      addEventListener(type, fn) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      emit(type, ev) {
        for (const fn of this.listeners.get(type) ?? []) fn(ev);
      }
      send(raw) {
        const frame = JSON.parse(String(raw));
        sentFrames.push(frame);
        if (frame.headers?.req_id) {
          queueMicrotask(() => {
            this.emit("message", {
              data: JSON.stringify({ headers: { req_id: frame.headers.req_id }, errcode: 0, errmsg: "ok" }),
            });
          });
        }
      }
      close() {
        this.readyState = 3;
        this.emit("close", { code: 1000, reason: "" });
      }
    }
    globalThis.WebSocket = FakeWeComWebSocket;

    try {
      const ctx = {
        endpoint: {
          id: "ep:wecom-ws-1",
          platform: "wecom",
          identityKind: "bot",
          label: "企微测试",
          credentialKey: "connector:ep:wecom-ws-1",
          externalAppId: "aibot_test_1",
          config: { domain: "wss://openws.work.weixin.qq.com" },
          status: "idle",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        secrets: { botId: "aibot_test_1", botSecret: "sec_wecom_123" },
        getCursor: () => undefined,
        setCursor: () => {},
        onStatus: () => {},
      };

      const abort = new AbortController();
      const receivedEvents = [];
      const streamPromise = wecomPlugin.startStream(ctx, (ev) => receivedEvents.push(ev), abort.signal);

      try {
        // Wait for open + subscribe ack
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(sentFrames[0]?.cmd, "aibot_subscribe");
        assert.equal(sentFrames[0]?.body?.bot_id, "aibot_test_1");

        // Push inbound callback event from server
        lastSocket.emit("message", {
          data: JSON.stringify({
            cmd: "aibot_msg_callback",
            headers: { req_id: "cb_req_99" },
            body: {
              msgid: "wc_in_99",
              chattype: "single",
              from: { userid: "Boss01" },
              msgtype: "text",
              text: { content: "发我日报" },
            },
          }),
        });
        assert.equal(receivedEvents.length, 1);
        assert.equal(receivedEvents[0].replyContext?.wecomReqId, "cb_req_99");

        // Verify while active reuses live connection (no duplicate subscribe)
        const beforeVerifyCount = sentFrames.length;
        const verified = await wecomPlugin.verify(ctx);
        assert.equal(verified.ok, true);
        assert.equal(sentFrames.length, beforeVerifyCount);

        // Typing indicator starts a stream (finish: false), then send completes the same stream (finish: true)
        const typingHandle = await wecomPlugin.beginTypingIndicator(ctx, {
          externalChatId: "Boss01",
          externalMessageId: "wc_in_99",
          replyContext: { wecomReqId: "cb_req_99" },
        });
        assert.equal(typingHandle, "cb_req_99");

        await wecomPlugin.send(
          ctx,
          { externalChatId: "Boss01", sourceKind: "owner_dm", replyContext: { wecomReqId: "cb_req_99" } },
          { text: "今日日报已完成", format: "markdown" },
        );

        const respondFrames = sentFrames.filter((f) => f.cmd === "aibot_respond_msg");
        assert.equal(respondFrames.length, 2);
        assert.ok(respondFrames[0].body.stream.id);
        assert.equal(respondFrames[0].body.stream.finish, false);
        assert.equal(respondFrames[1].body.stream.id, respondFrames[0].body.stream.id);
        assert.equal(respondFrames[1].body.stream.finish, true);
        assert.equal(respondFrames[1].body.stream.content, "今日日报已完成");

        // Proactive send without replyContext uses aibot_send_msg
        await wecomPlugin.send(
          ctx,
          { externalChatId: "wrGroup001", sourceKind: "group" },
          { text: "定时告警推送", format: "markdown" },
        );
        const proactiveFrame = sentFrames.find((f) => f.cmd === "aibot_send_msg");
        assert.ok(proactiveFrame);
        assert.equal(proactiveFrame.body.chatid, "wrGroup001");
        assert.equal(proactiveFrame.body.markdown.content, "定时告警推送");
      } finally {
        abort.abort();
        await streamPromise;
      }
    } finally {
      globalThis.WebSocket = OriginalWebSocket;
    }
  });

  it("exposes agent-first connector MCP tools (QR card, upsert, test, delete) and classifies them safely in ACP", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const store = new AgentStore(dir);
    const { parseAgentSnippetBlock } = await import("../../src/panels/agent-snippets.ts");
    const { classifyAcpPermissionRequest } = await import("./runtime-adapter.ts");

    const upsertedInputs = [];
    const testedParams = [];
    const deletedIds = [];

    const bridge = new LocalMcpBridge(store, {
      hostCall: async () => ({}),
      onTaskCreated: () => {},
      onMailSent: () => {},
      onSubmitReview: () => ({}),
      requestApproval: async () => "approved",
      listRunningAgentCounts: () => ({}),
      onConnectorQrBegin: async ({ platform }) => ({
        sessionId: "qr-sess-wx-1",
        platform,
        verificationUri: "https://liteapp.weixin.qq.com/q/mcp123",
        expiresInSeconds: 300,
        intervalSeconds: 2,
      }),
      onConnectorUpsert: async (input) => {
        upsertedInputs.push(input);
        return {
          binding: {
            id: "bind:wc-mcp-1",
            agentId: input.agentId,
            endpointId: "ep:wc-mcp-1",
            enabled: input.enabled ?? true,
            modes: input.modes ?? ["interactive"],
            scope: input.scope ?? { allowDm: true, dmPolicy: "owner_only", groupPolicy: "mention_only" },
            outboundPolicy: input.outboundPolicy ?? "require_approval",
            relayPolicy: { allowInternalCollab: true, allowInGroupRelay: true, maxGroupRelayHops: 2 },
            triagePolicy: { enabled: true, notifyOnUrgency: "P0" },
          },
          endpoint: {
            id: "ep:wc-mcp-1",
            platform: input.platform,
            identityKind: "bot",
            label: input.label,
            credentialKey: "connector:ep:wc-mcp-1",
            externalAppId: input.externalAppId,
            hasSecret: true,
            config: input.config ?? {},
            status: "connecting",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          channelCount: 0,
          undigestedCount: 0,
        };
      },
      onConnectorTest: async (params) => {
        testedParams.push(params);
        return { ok: true, message: "企业微信智能机器人长连接鉴权成功" };
      },
      onConnectorDelete: async (bindingId) => {
        deletedIds.push(bindingId);
        return { ok: true };
      },
    });

    try {
      const org = store.workspace.upsertOrganization({ name: "Connector Admin Org" });
      const adminAgent = store.workspace.upsertAgent({
        orgId: org.id,
        name: "大管家",
        description: "管理员",
        mcpPolicy: { partnerAdmin: true },
      });
      const grant = await bridge.issueToken({
        runId: "run-admin-1",
        channelId: "channel:general",
        agentId: adminAgent.id,
        role: "leader",
        agent: adminAgent,
        taskDir: dir,
        cwd: dir,
      });

      const mcpRpc = async (method, params = {}) => {
        const res = await fetch(grant.url, {
          method: "POST",
          headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        return res.json();
      };

      // Connectors live in on-demand `connectors` toolset by default, inspectable via keyline_toolset_help
      const toolsList = await mcpRpc("tools/list");
      const names = toolsList.result.tools.map((t) => t.name);
      assert.ok(names.includes("keyline_toolset_help"));
      const helpRes = await mcpRpc("tools/call", {
        name: "keyline_toolset_help",
        arguments: { toolset: "connectors" },
      });
      const helpPayload = JSON.parse(helpRes.result.content[0].text);
      const connectorToolNames = helpPayload.tools.map((t) => t.name);
      for (const expected of ["connector_list", "connector_qr", "connector_upsert", "connector_test", "connector_delete"]) {
        assert.ok(connectorToolNames.includes(expected), `Expected connector MCP tool ${expected}`);
      }

      // 1. connector_qr_begin returns a valid keyline-card snippet for WeChat
      const qrRes = await mcpRpc("tools/call", {
        name: "connector_qr_begin",
        arguments: { platform: "wechat", agentId: adminAgent.id },
      });
      const qrPayload = JSON.parse(qrRes.result.content[0].text);
      assert.equal(qrPayload.platform, "wechat");
      assert.equal(qrPayload.keylineCard.type, "connector_qr");
      assert.equal(qrPayload.keylineCard.sessionId, "qr-sess-wx-1");
      assert.match(qrPayload.cardSnippet, /^```keyline-card\n/);
      const innerJson = qrPayload.cardSnippet.replace(/^```keyline-card\n/, "").replace(/\n```$/, "");
      const parsedCards = parseAgentSnippetBlock(innerJson);
      assert.equal(parsedCards?.length, 1);
      assert.equal(parsedCards[0].type, "connector_qr");
      assert.equal(parsedCards[0].platform, "wechat");

      // 2. connector_upsert saves WeCom credentials and NEVER echoes secret back
      const upsertRes = await mcpRpc("tools/call", {
        name: "connector_upsert",
        arguments: {
          agentId: adminAgent.id,
          platform: "wecom",
          secrets: { botId: "aibot_live_9", botSecret: "super_secret_value" },
        },
      });
      const upsertText = upsertRes.result.content[0].text;
      assert.ok(!upsertText.includes("super_secret_value"), "Secret must never be echoed in MCP tool output");
      const upsertPayload = JSON.parse(upsertText);
      assert.equal(upsertPayload.platform, "wecom");
      assert.equal(upsertPayload.externalAppId, "aibot_live_9");
      assert.equal(upsertedInputs[0].secrets.botSecret, "super_secret_value");

      // 3. connector_test + connector_delete
      const testRes = await mcpRpc("tools/call", {
        name: "connector_test",
        arguments: { bindingId: "bind:wc-mcp-1" },
      });
      assert.equal(JSON.parse(testRes.result.content[0].text).ok, true);
      assert.equal(testedParams[0].bindingId, "bind:wc-mcp-1");

      const delRes = await mcpRpc("tools/call", {
        name: "connector_delete",
        arguments: { bindingId: "bind:wc-mcp-1" },
      });
      assert.equal(JSON.parse(delRes.result.content[0].text).ok, true);
      assert.deepEqual(deletedIds, ["bind:wc-mcp-1"]);

      // 4. ACP classifier permits connector onboarding tools without false external_send blocks
      assert.equal(
        classifyAcpPermissionRequest("mcp__keyline__connector_qr_begin", { input: { platform: "wechat" } }, "workspace_write").decision,
        "allow",
      );
      assert.equal(
        classifyAcpPermissionRequest("mcp__keyline__connector_upsert", { input: { platform: "wecom" } }, "workspace_write").decision,
        "allow",
      );
      assert.equal(
        classifyAcpPermissionRequest("Send WeChat message", { input: { text: "hi" } }, "full_auto").decision,
        "ask",
      );
    } finally {
      await bridge.close();
      store.close();
    }
  });

  it("supports manual single-message outbound send to external chat channels with proper metadata and guards", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const store = new AgentStore(dir);
    const { ConnectorManager } = await import("./connectors/connector-manager.ts");
    const sentCalls = [];
    const makeStubPlugin = (platform) => ({
      platform,
      label: platform,
      capabilities: {
        ingestion: ["push_ws"],
        identities: ["bot"],
        outbound: { canReply: true, canSendProactive: true, supportsThreads: false, supportsInteractiveCard: false, maxTextChars: 2000 },
      },
      async verify() { return { ok: true, message: "ok" }; },
      async send(_ctx, target, message) {
        sentCalls.push({ platform, target, message });
        return { externalMessageId: `out-${platform}-${sentCalls.length}`, chunksSent: 1 };
      },
    });

    const manager = new ConnectorManager({
      store: store.connectors,
      getAgentName: () => "助理",
      getAgentOrgId: () => undefined,
      ensureChannelRecord: () => {},
      onTriggerPartnerTurn: async () => undefined,
      onRequestExternalSendApproval: () => {},
      plugins: [makeStubPlugin("feishu"), makeStubPlugin("wechat"), makeStubPlugin("wecom"), makeStubPlugin("webhook")],
    });

    try {
      const org = store.workspace.upsertOrganization({ name: "Manual Send Org" });
      const agent = store.workspace.upsertAgent({ orgId: org.id, name: "助理", description: "test" });

      const wxCh = store.workspace.createChannel({
        id: "ext:wechat:dm1",
        kind: "direct",
        title: "[微信] 我的单聊",
        primaryAgentId: agent.id,
      });
      const wcCh = store.workspace.createChannel({
        id: "ext:wecom:g1",
        kind: "direct",
        title: "[企业微信] 产品讨论群",
        primaryAgentId: agent.id,
      });

      const wxRec = store.connectors.upsertPartnerConnector({
        agentId: agent.id,
        platform: "wechat",
        label: "微信机器人",
        enabled: true,
        config: {},
      });
      store.connectors.upsertChannelLink({
        channelId: wxCh.id,
        agentId: agent.id,
        endpointId: wxRec.endpoint.id,
        platform: "wechat",
        externalChatId: "u1@im.wechat",
        sourceKind: "owner_dm",
        trustScope: "owner",
        externalTitle: "[微信] 我的单聊",
        metadata: { contextToken: "ctx_wx_live" },
        lastMessageAt: Date.now(),
      });

      const wcRec = store.connectors.upsertPartnerConnector({
        agentId: agent.id,
        platform: "wecom",
        label: "企微机器人",
        enabled: true,
        config: {},
      });
      store.connectors.upsertChannelLink({
        channelId: wcCh.id,
        agentId: agent.id,
        endpointId: wcRec.endpoint.id,
        platform: "wecom",
        externalChatId: "wr_group_1",
        sourceKind: "group",
        trustScope: "trusted_external",
        externalTitle: "[企业微信] 产品讨论群",
        metadata: { wecomReqId: "stale_req_id_123", chatid: "wr_group_1" },
        lastMessageAt: Date.now(),
      });

      const wxRes = await manager.sendManualMessageToChannel({
        channelId: "ext:wechat:dm1",
        text: "这是微信定稿回复",
      });
      assert.equal(wxRes.ok, true);
      assert.equal(wxRes.platform, "wechat");
      assert.equal(sentCalls[0].target.externalChatId, "u1@im.wechat");
      assert.equal(sentCalls[0].target.replyContext?.contextToken, "ctx_wx_live");

      const wcRes = await manager.sendManualMessageToChannel({
        channelId: "ext:wecom:g1",
        text: "这是发回企微群的定稿",
      });
      assert.equal(wcRes.ok, true);
      assert.equal(wcRes.platform, "wecom");
      assert.equal(sentCalls[1].target.externalChatId, "wr_group_1");
      assert.equal(sentCalls[1].target.replyContext?.wecomReqId, undefined);
      assert.equal(sentCalls[1].target.replyContext?.chatid, "wr_group_1");

      // Disabled binding must reject
      store.connectors.setBindingEnabled(wcRec.binding.id, false);
      await assert.rejects(
        () => manager.sendManualMessageToChannel({ channelId: "ext:wecom:g1", text: "不应发出" }),
        /已停用/,
      );

      // Unknown / local channel must reject
      await assert.rejects(
        () => manager.sendManualMessageToChannel({ channelId: "channel:general", text: "不应发出" }),
        /未关联/,
      );
    } finally {
      manager.close();
      store.close();
    }
  });

  it("auto-registers newly joined Feishu groups via bot-added events and paginated listChats sync without waiting for messages", async () => {
    // 1. Real-time Feishu bot-added & chat-updated event parsers
    const added = parseFeishuChatMembershipEvent({
      header: { event_type: "im.chat.member.bot.added_v1", event_id: "ev_add_1" },
      event: { chat_id: "oc_new_grp_1", name: "项目冲刺群", external: false },
    });
    assert.deepEqual(added, {
      externalChatId: "oc_new_grp_1",
      title: "项目冲刺群",
      sourceKind: "group",
      metadata: { chatId: "oc_new_grp_1", chatType: "group", external: false },
    });

    const addedI18n = parseFeishuChatMembershipEvent({
      header: { event_type: "im.chat.member.bot.added_v1" },
      event: { chat_id: "oc_new_grp_2", i18n_names: { zh_cn: "设计评审群" } },
    });
    assert.equal(addedI18n?.title, "设计评审群");

    const renamed = parseFeishuChatMembershipEvent({
      header: { event_type: "im.chat.updated_v1" },
      event: { chat_id: "oc_new_grp_1", after_change: { name: "项目冲刺群 V2" } },
    });
    assert.equal(renamed?.title, "项目冲刺群 V2");

    // 2. Paginated feishuPlugin.listChats + ConnectorManager.syncJoinedChats
    let listRequests = 0;
    const server = await startMockServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/open-apis/auth/v3/tenant_access_token/internal") {
        res.end(JSON.stringify({ code: 0, tenant_access_token: "t-feishu-sync", expire: 7200 }));
        return;
      }
      if (req.url?.startsWith("/open-apis/im/v1/chats")) {
        listRequests += 1;
        if (!req.url.includes("page_token=p2")) {
          res.end(JSON.stringify({
            code: 0,
            data: {
              items: [
                { chat_id: "oc_sync_1", name: "产品需求群", chat_status: "normal" },
                { chat_id: "oc_dissolved", name: "已解散旧群", chat_status: "dissolved" },
              ],
              has_more: true,
              page_token: "p2",
            },
          }));
        } else {
          res.end(JSON.stringify({
            code: 0,
            data: {
              items: [
                { chat_id: "oc_sync_2", name: "研发值班群", chat_status: "normal" },
              ],
              has_more: false,
            },
          }));
        }
        return;
      }
      res.end(JSON.stringify({ code: 0, data: {} }));
    });

    const dir = makeTempDir();
    tempDirs.push(dir);
    const store = new AgentStore(dir);
    const { ConnectorManager } = await import("./connectors/connector-manager.ts");
    const createdChannels = new Map();
    const notices = [];
    let triggeredTurns = 0;

    const manager = new ConnectorManager({
      store: store.connectors,
      getAgentName: () => "飞书事务助理",
      getAgentOrgId: () => undefined,
      ensureChannelRecord: (input) => {
        createdChannels.set(input.id, input);
        try {
          const existing = store.workspace.getChannel(input.id);
          if (existing.title !== input.title) {
            store.workspace.updateChannel(input.id, { title: input.title });
          }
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
      onTriggerPartnerTurn: async () => {
        triggeredTurns += 1;
        return undefined;
      },
      onRequestExternalSendApproval: () => {},
      onNotifyUser: (notice) => { notices.push(notice); },
      plugins: [feishuPlugin],
    });

    try {
      const org = store.workspace.upsertOrganization({ name: "Feishu Group Sync Org" });
      const agent = store.workspace.upsertAgent({ orgId: org.id, name: "飞书事务助理", description: "test" });

      const rec = await manager.upsertPartnerConnector({
        agentId: agent.id,
        platform: "feishu",
        label: "飞书机器人",
        enabled: false, // keep stream stopped so test controls sync deterministically
        config: { domain: server.baseUrl },
        secrets: { appId: "cli_sync_test", appSecret: "sec_sync_test" },
        scope: { allowDm: true, dmPolicy: "open", groupPolicy: "mention_only" },
      });
      store.connectors.setBindingEnabled(rec.binding.id, true);

      // Sync discovers both active groups across 2 pages and skips dissolved group
      const sync1 = await manager.syncJoinedChats(rec.endpoint.id);
      assert.equal(listRequests, 2);
      assert.equal(sync1.discoveredCount, 2);
      assert.equal(sync1.changedCount, 2);
      assert.equal(triggeredTurns, 0);

      const links1 = store.connectors.listChannelLinksForAgent(agent.id, "feishu");
      assert.equal(links1.length, 2);
      assert.deepEqual(
        links1.map((l) => l.externalTitle).sort(),
        ["[飞书] 产品需求群", "[飞书] 研发值班群"],
      );
      const firstLinkTs = links1.find((l) => l.externalChatId === "oc_sync_1").lastMessageAt;
      assert.ok(notices.some((n) => n.title === "[飞书] 产品需求群" && n.channelId));

      // Re-syncing unchanged groups reports 0 changes and preserves lastMessageAt
      const sync2 = await manager.syncJoinedChats(rec.endpoint.id);
      assert.equal(sync2.discoveredCount, 2);
      assert.equal(sync2.changedCount, 0);
      const links2 = store.connectors.listChannelLinksForAgent(agent.id, "feishu");
      assert.equal(links2.find((l) => l.externalChatId === "oc_sync_1").lastMessageAt, firstLinkTs);

      // Real-time rename event updates both channel title and channel link title
      const renameChanges = await manager.registerDiscoveredChat(rec.endpoint.id, {
        externalChatId: "oc_sync_1",
        title: "产品需求群（已改名）",
        sourceKind: "group",
      });
      assert.equal(renameChanges, 1);
      const renamedLink = store.connectors.listChannelLinksForAgent(agent.id, "feishu")
        .find((l) => l.externalChatId === "oc_sync_1");
      assert.equal(renamedLink?.externalTitle, "[飞书] 产品需求群（已改名）");
      assert.equal(store.workspace.getChannel(renamedLink.channelId).title, "[飞书] 产品需求群（已改名）");

      // Disabled groupPolicy skips registering newly joined groups
      store.connectors.upsertPartnerConnector({
        endpointId: rec.endpoint.id,
        agentId: agent.id,
        platform: "feishu",
        label: "飞书机器人",
        enabled: true,
        config: { domain: server.baseUrl },
        scope: { allowDm: true, dmPolicy: "open", groupPolicy: "disabled" },
      });
      const skipped = await manager.registerDiscoveredChat(rec.endpoint.id, {
        externalChatId: "oc_ignored_when_disabled",
        title: "禁群测试",
        sourceKind: "group",
      });
      assert.equal(skipped, 0);
    } finally {
      manager.close();
      store.close();
      await server.close();
    }
  });

  it("renders Feishu Markdown replies as post(md) bubbles, upgrades tables to Card 2.0, keeps plain text lightweight, and falls back to text if post fails", async () => {
    // 1. Plain short reply -> lightweight text message
    const plain = renderFeishuPayloads({ text: "好的，已收到，稍后同步你。", format: "markdown" });
    assert.equal(plain.length, 1);
    assert.equal(plain[0].msg_type, "text");
    assert.deepEqual(JSON.parse(plain[0].content), { text: "好的，已收到，稍后同步你。" });

    // 2. Typical AI Markdown reply (bold + bullet list) -> Feishu rich-text post with tag: "md"
    const richText = [
      "我是你在 Keyline 个人空间的「飞书事务助理」。我可以帮你做三类事。",
      "",
      "- **汇总飞书消息**：找出点名你的事项",
      "- **联系同事**：跟进进度或同步消息",
    ].join("\n");
    const rich = renderFeishuPayloads({
      text: richText,
      format: "markdown",
      mentions: [{ openId: "ou_user_1", name: "德辉" }],
    });
    assert.equal(rich.length, 1);
    assert.equal(rich[0].msg_type, "post");
    const parsedPost = JSON.parse(rich[0].content);
    assert.equal(parsedPost.zh_cn.title, undefined);
    assert.equal(parsedPost.zh_cn.content[0][0].tag, "md");
    assert.ok(parsedPost.zh_cn.content[0][0].text.startsWith('<at user_id="ou_user_1">德辉</at>'));
    assert.ok(parsedPost.zh_cn.content[0][0].text.includes("- **汇总飞书消息**"));

    // 3. Markdown table -> auto-upgrades to Schema 2.0 interactive card (with Card 2.0 <at id=...> syntax)
    const tableMd = [
      "今日待办：",
      "",
      "| 事项 | 来源 | 截止 |",
      "| --- | --- | --- |",
      "| 评审方案 | 产品群 | 18:00 |",
    ].join("\n");
    assert.equal(hasMarkdownTable(tableMd), true);
    assert.equal(hasRichMarkdownSyntax("3 * 4 = 12"), false);
    const tablePayloads = renderFeishuPayloads({
      text: tableMd,
      format: "markdown",
      mentions: [{ openId: "ou_user_1", name: "德辉" }],
    });
    assert.equal(tablePayloads.length, 1);
    assert.equal(tablePayloads[0].msg_type, "interactive");
    const parsedCard = JSON.parse(tablePayloads[0].content);
    assert.equal(parsedCard.schema, "2.0");
    assert.equal(parsedCard.body.elements[0].tag, "markdown");
    assert.ok(parsedCard.body.elements[0].content.startsWith("<at id=ou_user_1></at>"));
    assert.ok(parsedCard.body.elements[0].content.includes("| 事项 | 来源 | 截止 |"));

    // 4. Explicit format: "text" preserves msg_type: "text" even when asterisks/dashes appear
    const forcedText = renderFeishuPayloads({ text: "- **原始文本**", format: "text" });
    assert.equal(forcedText[0].msg_type, "text");

    // 5. Runtime fallback: if Feishu rejects msg_type: "post" with a format error, feishuPlugin retries as plain text
    const sentRequests = [];
    const server = await startMockServer((req, res, bodyText) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, tenant_access_token: "t_md_fallback", expire: 7200 }));
        return;
      }
      if (url.pathname.endsWith("/reply") || url.pathname === "/open-apis/im/v1/messages") {
        const parsed = JSON.parse(bodyText);
        sentRequests.push({ path: url.pathname, msg_type: parsed.msg_type, content: parsed.content });
        if (parsed.msg_type === "post") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 230001, msg: "invalid post content" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { message_id: "om_fallback_ok" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      const res = await feishuPlugin.send(
        {
          endpoint: {
            id: "ep:feishu:md-fallback",
            platform: "feishu",
            label: "飞书助手",
            config: { domain: server.baseUrl },
          },
          secrets: { appId: "cli_md_test", appSecret: "sec_md_test" },
          log: () => {},
        },
        { externalChatId: "oc_md_chat", replyToMessageId: "om_origin_1", replyMode: "reply_message" },
        { text: "- **项目汇总**\n- 已完成验证", format: "markdown" },
      );
      assert.equal(res.externalMessageId, "om_fallback_ok");
      assert.equal(sentRequests.some((r) => r.msg_type === "post"), true);
      const last = sentRequests[sentRequests.length - 1];
      assert.equal(last.msg_type, "text");
      assert.equal(last.path, "/open-apis/im/v1/messages/om_origin_1/reply");
      assert.ok(JSON.parse(last.content).text.includes("**项目汇总**"));
    } finally {
      await server.close();
    }
  });

  it("never triggers inbound connector_alert notifications for the owner's own DM or group messages, while still alerting on external P0/P1 messages", async () => {
    const baseScope = { allowDm: true, dmPolicy: "owner_only", groupPolicy: "open", groupReplyMode: "mention_only" };
    const baseTriage = { enabled: true, notifyOnUrgency: "P1", urgentKeywords: [] };

    // 1. Owner DM (even with urgent/action keywords) keeps P0 priority for triage logs, but never self-notifies
    const ownerDmDecision = triageInboundEvent({
      event: {
        externalEventId: "ev_owner_1",
        externalMessageId: "om_owner_1",
        platform: "feishu",
        endpointId: "ep:feishu:1",
        externalChatId: "oc_dm_owner",
        sourceKind: "owner_dm",
        senderOpenId: "ou_owner",
        senderName: "张德辉",
        senderType: "user",
        text: "这个表格也需要你去实时跟进它，紧急处理一下",
        mentions: [],
        mentionsBotSelf: true,
        mentionsAll: false,
        timestamp: Date.now(),
      },
      scope: baseScope,
      triage: baseTriage,
      isOwner: true,
      isLocalPeerBot: false,
    });
    assert.equal(ownerDmDecision.drop, false);
    assert.equal(ownerDmDecision.level, "P0");
    assert.equal(ownerDmDecision.shouldNotify, false);

    // 2. Owner speaking in a group mentioning the bot never self-notifies either
    const ownerGroupDecision = triageInboundEvent({
      event: {
        externalEventId: "ev_owner_2",
        externalMessageId: "om_owner_2",
        platform: "feishu",
        endpointId: "ep:feishu:1",
        externalChatId: "oc_group_1",
        sourceKind: "group",
        senderOpenId: "ou_owner",
        senderName: "张德辉",
        senderType: "user",
        text: "@飞书事务助理 帮我跟进一下这个需求",
        mentions: [{ openId: "ou_bot", name: "飞书事务助理", isBotSelf: true, isAll: false }],
        mentionsBotSelf: true,
        mentionsAll: false,
        timestamp: Date.now(),
      },
      scope: baseScope,
      triage: baseTriage,
      isOwner: true,
      isLocalPeerBot: false,
    });
    assert.equal(ownerGroupDecision.shouldNotify, false);

    // 3. External colleague mentioning the bot in a group STILL notifies the owner!
    const colleagueGroupDecision = triageInboundEvent({
      event: {
        externalEventId: "ev_colleague_1",
        externalMessageId: "om_colleague_1",
        platform: "feishu",
        endpointId: "ep:feishu:1",
        externalChatId: "oc_group_1",
        sourceKind: "group",
        senderOpenId: "ou_colleague",
        senderName: "产品同学",
        senderType: "user",
        text: "@飞书事务助理 请帮忙确认一下发版时间",
        mentions: [{ openId: "ou_bot", name: "飞书事务助理", isBotSelf: true, isAll: false }],
        mentionsBotSelf: true,
        mentionsAll: false,
        timestamp: Date.now(),
      },
      scope: baseScope,
      triage: baseTriage,
      isOwner: false,
      isLocalPeerBot: false,
    });
    assert.equal(colleagueGroupDecision.level, "P1");
    assert.equal(colleagueGroupDecision.shouldNotify, true);
  });

  it("enforces non-owner trustScope in group chats even when the owner speaks, heals legacy group rows, and keeps owner_dm privileged", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const store = new AgentStore(dir);
    const secrets = new Map();
    const triggered = [];
    const alerts = [];

    const { ConnectorManager } = await import("./connectors/connector-manager.ts");
    const manager = new ConnectorManager({
      store: store.connectors,
      getAgentName: (id) => store.workspace.getAgent(id).name,
      getAgentOrgId: (id) => store.workspace.getAgent(id).orgId,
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
      hostSecretGet: async (k) => secrets.get(k) ?? null,
      hostSecretSet: async (k, v) => { secrets.set(k, v); },
      hostSecretDelete: async (k) => { secrets.delete(k); },
      onTriggerPartnerTurn: async (payload) => {
        triggered.push(payload);
        return { replyText: "收到，已在群内回复。" };
      },
      onRequestExternalSendApproval: async () => {},
      onNotifyUser: (notice) => { alerts.push(notice); },
    });

    try {
      const org = store.workspace.upsertOrganization({ name: "Group Isolation Org" });
      const partner = store.workspace.upsertAgent({
        orgId: org.id,
        name: "群助理伙伴",
        slug: "group-liaison-hard-iso",
        memoryMode: "shared_global",
        mcpPolicy: {
          team: false,
          artifacts: false,
          memoryRead: true,
          memoryWrite: true,
          extensions: false,
          partnerAdmin: false,
        },
      });
      const rec = await manager.upsertPartnerConnector({
        agentId: partner.id,
        platform: "feishu",
        label: "飞书群助理机器人",
        enabled: true,
        externalAppId: "cli_group_iso",
        config: { domain: "https://open.feishu.cn", ownerCanonicalIds: ["on_owner_canon"] },
        secrets: { appId: "cli_group_iso", appSecret: "sec_group_iso" },
        modes: ["interactive"],
        scope: {
          allowDm: true,
          dmPolicy: "owner_only",
          ownerCanonicalIds: ["on_owner_canon"],
          groupPolicy: "mention_only",
          groupReplyMode: "mention_only",
        },
        outboundPolicy: "read_only",
      });

      // 1. Owner @mentions the bot in a colleague group chat -> MUST be isolated as trusted_external!
      const groupHandled = await manager.handleInboundEvent({
        externalEventId: "ev_grp_owner_iso_1",
        externalMessageId: "om_grp_owner_iso_1",
        platform: "feishu",
        endpointId: rec.endpoint.id,
        externalChatId: "oc_company_all_hands",
        externalTitle: "公司大群",
        sourceKind: "group",
        senderOpenId: "ou_owner_1",
        senderCanonicalId: "on_owner_canon",
        senderName: "主人",
        senderType: "user",
        text: "@群助理伙伴 帮我查一下这份文档",
        mentions: [{ openId: "ou_bot_self", name: "群助理伙伴", isBotSelf: true, isAll: false }],
        mentionsBotSelf: true,
        mentionsAll: false,
        timestamp: Date.now(),
      });
      assert.equal(groupHandled, true);
      assert.equal(triggered.length, 1);
      assert.equal(triggered[0].channelLink.sourceKind, "group");
      assert.equal(triggered[0].channelLink.trustScope, "trusted_external", "Owner speaking in a group must NEVER elevate group trustScope to owner");
      assert.equal(triggered[0].senderIsOwner, true, "Sender identity remains known for UI badge & self-notify suppression");
      assert.equal(alerts.some((a) => a.kind === "connector_alert"), false, "Owner speaking in a group must still not self-notify");

      // 2. Owner 1:1 DM still promotes to owner_dm with owner trustScope
      const dmHandled = await manager.handleInboundEvent({
        externalEventId: "ev_dm_owner_iso_1",
        externalMessageId: "om_dm_owner_iso_1",
        platform: "feishu",
        endpointId: rec.endpoint.id,
        externalChatId: "oc_owner_dm_1",
        sourceKind: "peer_dm",
        senderOpenId: "ou_owner_1",
        senderCanonicalId: "on_owner_canon",
        senderName: "主人",
        senderType: "user",
        text: "给我看今天的私人简报",
        mentions: [],
        mentionsBotSelf: false,
        mentionsAll: false,
        timestamp: Date.now(),
      });
      assert.equal(dmHandled, true);
      assert.equal(triggered.length, 2);
      assert.equal(triggered[1].channelLink.sourceKind, "owner_dm");
      assert.equal(triggered[1].channelLink.trustScope, "owner");

      // 3. MCP bridge with that group turn's trustScope blocks owner-only Feishu tools, global memory, and forces bot-only doc reads
      store.memoryUpdate("global", "owner_secret_plan", "个人私人安排与预算", "user");
      store.memoryUpdate(`agent:${partner.id}`, "public_release_faq", "发版说明模板在团队公共空间", `agent:${partner.id}`);

      const docReadCalls = [];
      const mcp = new LocalMcpBridge(store, {
        delegateTask: () => { throw new Error("unused"); },
        createMatter: () => { throw new Error("unused"); },
        handoffTask: () => { throw new Error("unused"); },
        requestApproval: async () => "approved",
        reviewSubtask: () => { throw new Error("unused"); },
        onFeishuDocRead: async (params) => {
          docReadCalls.push(params);
          return { ok: true, identityUsed: params.authMode, allowUserIdentity: params.allowUserIdentity };
        },
        onFeishuDocSearch: async () => ({ ok: true, items: [] }),
        onFeishuOAuthBegin: async () => ({ ok: true }),
      });

      try {
        const groupLink = triggered[0].channelLink;
        const issued = await mcp.issueToken({
          runId: "run_grp_owner_iso",
          channelId: groupLink.channelId,
          agentId: partner.id,
          role: "leader",
          agent: partner,
          taskDir: dir,
          cwd: dir,
          externalTrustScope: groupLink.trustScope,
          externalLink: groupLink,
        });
        const listed = await callMcp(issued.url, issued.token, "tools/list", {});
        const names = listed.result.tools.map((t) => t.name);
        assert.equal(names.includes("feishu_doc_read"), true);
        assert.equal(names.includes("feishu_doc_search"), false);
        assert.equal(names.includes("feishu_oauth_begin"), false);
        assert.equal(names.includes("memory_propose"), false);

        await callMcp(issued.url, issued.token, "tools/call", {
          name: "feishu_doc_read",
          arguments: { urlOrToken: "https://demo.feishu.cn/docx/abc123", authMode: "user" },
        });
        assert.equal(docReadCalls.length, 1);
        assert.equal(docReadCalls[0].allowUserIdentity, false);
        assert.equal(docReadCalls[0].authMode, "bot");

        const memRes = await callMcp(issued.url, issued.token, "tools/call", {
          name: "memory_search",
          arguments: { query: "" },
        });
        const memKeys = JSON.parse(memRes.result.content[0].text).items.map((i) => i.key);
        assert.equal(memKeys.includes("owner_secret_plan"), false);
        assert.equal(memKeys.includes("public_release_faq"), true);
      } finally {
        mcp.close();
      }

      // 4. Legacy DB rows with source_kind='group' & trust_scope='owner' are healed automatically on reopen
      store.db.prepare("UPDATE external_channel_links SET trust_scope = 'owner' WHERE channel_id = ?")
        .run(triggered[0].channelLink.channelId);
      store.db.exec("PRAGMA user_version = 10;");
    } finally {
      manager.close();
      store.close();
    }

    const reopened = new AgentStore(dir);
    try {
      const healed = reopened.connectors.findChannelLinkByChannelId(triggered[0].channelLink.channelId);
      assert.equal(healed?.sourceKind, "group");
      assert.equal(healed?.trustScope, "trusted_external");
      const rawRow = reopened.db.prepare("SELECT trust_scope FROM external_channel_links WHERE channel_id = ?")
        .get(triggered[0].channelLink.channelId);
      assert.equal(rawRow.trust_scope, "trusted_external");
    } finally {
      reopened.close();
    }
  });

  it("auto-hydrates Feishu thread/root/recent context and image attachments (local cache + REST fallback)", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const store = new AgentStore(dir);
    const secrets = new Map();
    const triggered = [];
    const restCalls = [];
    // Minimal 1x1 PNG bytes
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );

    const mockServer = await startMockServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      restCalls.push(`${req.method} ${url.pathname}${url.search}`);
      if (url.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, tenant_access_token: "t-ctx-token", expire: 7200 }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/open-apis/im/v1/messages" && url.searchParams.get("container_id_type") === "thread") {
        const containerId = url.searchParams.get("container_id");
        if (containerId === "omt_remote_2") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            code: 0,
            data: {
              items: [
                {
                  message_id: "om_root_remote",
                  chat_id: "oc_ctx_group",
                  thread_id: "omt_remote_2",
                  msg_type: "post",
                  create_time: String(Date.now() - 120_000),
                  sender: { id: "ou_guanguan", id_type: "open_id", sender_type: "user" },
                  body: {
                    content: JSON.stringify({
                      zh_cn: {
                        content: [
                          [{ tag: "img", image_key: "img_remote_root" }],
                          [{ tag: "text", text: "远端根消息：应用市场封面错位了" }],
                        ],
                      },
                    }),
                  },
                },
                {
                  message_id: "om_reply_remote_mid",
                  chat_id: "oc_ctx_group",
                  thread_id: "omt_remote_2",
                  root_id: "om_root_remote",
                  parent_id: "om_root_remote",
                  msg_type: "text",
                  create_time: String(Date.now() - 60_000),
                  sender: { id: "ou_guanguan", id_type: "open_id", sender_type: "user" },
                  body: { content: JSON.stringify({ text: "仔细看左右都是不对称的" }) },
                },
              ],
            },
          }));
          return;
        }
      }
      if (req.method === "GET" && /^\/open-apis\/im\/v1\/messages\/[^/]+\/resources\/[^/]+$/.test(url.pathname)) {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(pngBytes);
        return;
      }
      if (req.method === "GET" && url.pathname === "/open-apis/im/v1/chats/oc_ctx_group/members") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          code: 0,
          data: {
            items: [
              { member_id: "ou_guanguan", name: "馆馆(安羽)" },
              { member_id: "ou_dehui", name: "张德辉" },
            ],
          },
        }));
        return;
      }
      if (req.method === "POST" && /^\/open-apis\/im\/v1\/messages\/[^/]+\/reply$/.test(url.pathname)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { message_id: "om_bot_out" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, data: {} }));
    });

    const { ConnectorManager } = await import("./connectors/connector-manager.ts");
    const manager = new ConnectorManager({
      store: store.connectors,
      getAgentName: (id) => store.workspace.getAgent(id).name,
      getAgentOrgId: (id) => store.workspace.getAgent(id).orgId,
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
      hostSecretGet: async (k) => secrets.get(k) ?? null,
      hostSecretSet: async (k, v) => { secrets.set(k, v); },
      hostSecretDelete: async (k) => { secrets.delete(k); },
      onTriggerPartnerTurn: async (payload) => {
        triggered.push(payload);
        return { replyText: "已看图核对完成" };
      },
      onRequestExternalSendApproval: async () => {},
    });

    try {
      const org = store.workspace.upsertOrganization({ name: "Feishu Ctx Org" });
      const agent = store.workspace.upsertAgent({
        orgId: org.id,
        name: "Moss",
        description: "飞书事务助理",
      });
      const conn = await manager.upsertPartnerConnector({
        agentId: agent.id,
        platform: "feishu",
        identityKind: "bot",
        label: "Moss 飞书机器人",
        enabled: false,
        externalAppId: "cli_ctx_test",
        config: { domain: mockServer.baseUrl, ownerOpenIds: ["ou_dehui"] },
        secrets: { appId: "cli_ctx_test", appSecret: "sec_ctx_test" },
        modes: ["interactive"],
        scope: { allowDm: true, dmPolicy: "open", groupPolicy: "mention_only", typingReaction: false },
        outboundPolicy: "auto_in_allowlist",
      });
      store.connectors.setBindingEnabled(conn.binding.id, true);
      store.connectors.updateEndpointIdentity(conn.endpoint.id, { externalActorId: "ou_bot_moss" });

      const baseNow = Date.now();

      // Case A: Local cached non-@ post message with image -> thread reply @Moss pulls root text + image
      const rootLocal = parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_moss", {
        header: { event_id: "ev_ctx_root_1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_guanguan" }, sender_type: "user" },
          message: {
            message_id: "om_root_local",
            chat_id: "oc_ctx_group",
            chat_type: "group",
            message_type: "post",
            create_time: String(baseNow - 60_000),
            content: JSON.stringify({
              zh_cn: {
                content: [
                  [{ tag: "img", image_key: "img_local_root" }],
                  [{ tag: "text", text: "这里错位了 " }, { tag: "at", user_id: "ou_dehui", user_name: "张德辉" }],
                ],
              },
            }),
          },
        },
      });
      await manager.handleInboundEvent({ ...rootLocal, externalTitle: "产品反馈群", senderName: "馆馆(安羽)" });
      assert.equal(triggered.length, 0, "non-@ root message should stay silent");

      const threadMention = parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_moss", {
        header: { event_id: "ev_ctx_reply_1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_dehui" }, sender_type: "user" },
          message: {
            message_id: "om_reply_local",
            root_id: "om_root_local",
            parent_id: "om_root_local",
            thread_id: "omt_local_1",
            chat_id: "oc_ctx_group",
            chat_type: "group",
            message_type: "text",
            create_time: String(baseNow - 30_000),
            content: JSON.stringify({ text: "@_user_1 看下这个问题，是bug还是什么情况" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_moss" }, name: "Moss" }],
          },
        },
      });
      assert.equal(threadMention.rootMessageId, "om_root_local");
      assert.equal(threadMention.parentMessageId, "om_root_local");
      await manager.handleInboundEvent({ ...threadMention, externalTitle: "产品反馈群", senderName: "张德辉" });

      assert.equal(triggered.length, 1);
      assert.equal(triggered[0].attachments?.length, 1, "must auto-download screenshot from thread root message");
      assert.equal(triggered[0].attachments[0].mime, "image/png");
      const localRootCtx = triggered[0].referencedContextMessages?.find((m) => m.externalMessageId === "om_root_local");
      assert.ok(localRootCtx, "referencedContextMessages must include local root message");
      assert.equal(localRootCtx.role, "root");
      assert.ok(localRootCtx.text.includes("这里错位了"));
      assert.equal(localRootCtx.downloadedAttachmentNames?.length, 1);

      // Case B: Uncached remote thread -> REST fallback fetches thread root + replies + downloads root image
      const remoteMention = parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_moss", {
        header: { event_id: "ev_ctx_remote_1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_dehui" }, sender_type: "user" },
          message: {
            message_id: "om_reply_remote_trigger",
            root_id: "om_root_remote",
            parent_id: "om_reply_remote_mid",
            thread_id: "omt_remote_2",
            chat_id: "oc_ctx_group",
            chat_type: "group",
            message_type: "text",
            create_time: String(baseNow - 10_000),
            content: JSON.stringify({ text: "@_user_1 帮我核对上面截图" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_moss" }, name: "Moss" }],
          },
        },
      });
      await manager.handleInboundEvent({ ...remoteMention, externalTitle: "产品反馈群", senderName: "张德辉" });

      assert.equal(triggered.length, 2);
      assert.equal(triggered[1].attachments?.length, 1, "must download screenshot from REST-fetched thread root");
      const remoteRootCtx = triggered[1].referencedContextMessages?.find((m) => m.externalMessageId === "om_root_remote");
      assert.ok(remoteRootCtx, "referencedContextMessages must include REST-fetched root message");
      assert.equal(remoteRootCtx.role, "root");
      assert.equal(remoteRootCtx.senderName, "馆馆(安羽)");
      assert.ok(remoteRootCtx.text.includes("远端根消息"));
      assert.ok(triggered[1].referencedContextMessages?.some((m) => m.externalMessageId === "om_reply_remote_mid" && m.role === "parent"));
      assert.ok(restCalls.some((c) => c.includes("container_id_type=thread&container_id=omt_remote_2")));

      // Case C: Non-reply group @mention after a recent unhandled image -> picks up recent image automatically
      const recentImg = parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_moss", {
        header: { event_id: "ev_ctx_recent_img", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_guanguan" }, sender_type: "user" },
          message: {
            message_id: "om_recent_img",
            chat_id: "oc_ctx_group",
            chat_type: "group",
            message_type: "image",
            create_time: String(baseNow - 5_000),
            content: JSON.stringify({ image_key: "img_recent_ambient" }),
          },
        },
      });
      await manager.handleInboundEvent({ ...recentImg, externalTitle: "产品反馈群", senderName: "馆馆(安羽)" });

      const flatMention = parseFeishuReceiveEvent(conn.endpoint.id, "ou_bot_moss", {
        header: { event_id: "ev_ctx_flat_mention", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_dehui" }, sender_type: "user" },
          message: {
            message_id: "om_flat_mention",
            chat_id: "oc_ctx_group",
            chat_type: "group",
            message_type: "text",
            create_time: String(baseNow),
            content: JSON.stringify({ text: "@_user_1 看下上面刚发的图" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_moss" }, name: "Moss" }],
          },
        },
      });
      await manager.handleInboundEvent({ ...flatMention, externalTitle: "产品反馈群", senderName: "张德辉" });

      assert.equal(triggered.length, 3);
      assert.equal(triggered[2].attachments?.length, 1, "must pick up recent unhandled ambient image on flat group @mention");
      assert.ok(triggered[2].referencedContextMessages?.some((m) => m.externalMessageId === "om_recent_img" && m.role === "recent"));
    } finally {
      manager.close();
      await mockServer.close();
      store.close();
    }
  });

  it("exposes attachment artifactIds, observed group messages, and materialize hint in partner_search_channel_history", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const store = new AgentStore(dir);
    const mcp = new LocalMcpBridge(store, {
      delegateTask: () => { throw new Error("unused"); },
      createMatter: () => { throw new Error("unused"); },
      handoffTask: () => { throw new Error("unused"); },
      requestApproval: async () => "approved",
      reviewSubtask: () => { throw new Error("unused"); },
    });

    try {
      const org = store.workspace.upsertOrganization({ name: "History Att Org" });
      const agent = store.workspace.upsertAgent({ orgId: org.id, name: "飞书事务助理", description: "排查群问题" });
      const desktopCh = store.workspace.createChannel({
        orgId: org.id,
        kind: "direct",
        title: "桌面主对话",
        primaryAgentId: agent.id,
      });
      const feishuCh = store.workspace.createChannel({
        orgId: org.id,
        kind: "direct",
        title: "[飞书] 研发群",
        primaryAgentId: agent.id,
      });
      const ep = store.connectors.upsertEndpoint({
        platform: "feishu",
        identityKind: "bot",
        label: "研发群机器人",
        credentialKey: "keyline.connector.hist_att",
        config: {},
      });
      const link = store.connectors.upsertChannelLink({
        channelId: feishuCh.id,
        agentId: agent.id,
        endpointId: ep.id,
        platform: "feishu",
        externalChatId: "oc_hist_att",
        sourceKind: "group",
        trustScope: "trusted_external",
        externalTitle: "[飞书] 研发群",
      });

      const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const sub = store.begin({
        requestId: "req_hist_img",
        text: "@Moss\n[图片]",
        channelId: feishuCh.id,
        agentId: agent.id,
        externalOrigin: {
          platform: "feishu",
          platformLabel: "飞书",
          sourceKind: "group",
          chatTitle: "研发群",
          senderName: "张德辉",
          senderId: "ou_dehui_hist",
          externalChatId: "oc_hist_att",
          externalMessageId: "om_turn_1",
          externalThreadId: "omt_hist_1",
          rootMessageId: "om_obs_1",
          parentMessageId: "om_obs_1",
        },
        attachments: [{ name: "context-1-image.png", mimeType: "image/png", base64: pngBase64 }],
        connection: { provider: "compatible", model: "m", baseUrl: "", apiKey: null },
      }, "@Moss\n[图片]");
      store.finish(sub.id, "done", "已记录截图反馈。");

      // Also record an unhandled silent observed group message linked via actor alias (legacy-compatible senderId resolution)
      const alias = store.connectors.upsertActorAlias({
        platform: "feishu",
        endpointId: ep.id,
        externalOpenId: "ou_guanguan_obs",
        displayName: "馆馆(安羽)",
      });
      store.connectors.recordEventIdempotent({
        endpointId: ep.id,
        externalEventId: "ev_obs_1",
        channelLinkId: link.id,
        actorAliasId: alias.id,
        sourceKind: "group",
        senderName: "馆馆(安羽)",
        text: "[图片]\n这里错位了 @张德辉",
        payload: {
          externalMessageId: "om_obs_1",
          externalChatId: "oc_hist_att",
          externalThreadId: "omt_hist_1",
          attachments: [{ kind: "image", externalMediaKey: "img_obs_1", messageId: "om_obs_1" }],
        },
        triageLevel: "P2",
      });

      const issued = await mcp.issueToken({
        runId: "run_desktop_lookup",
        channelId: desktopCh.id,
        agentId: agent.id,
        role: "leader",
        agent,
        taskDir: dir,
        cwd: dir,
        externalTrustScope: "owner",
      });

      const searchRes = await callMcp(issued.url, issued.token, "tools/call", {
        name: "partner_search_channel_history",
        arguments: { query: "", platform: "feishu" },
      });
      const parsed = JSON.parse(searchRes.result.content[0].text);
      assert.equal(parsed.total, 1);
      assert.equal(parsed.turns[0].senderName, "张德辉");
      assert.equal(parsed.turns[0].senderId, "ou_dehui_hist");
      assert.equal(parsed.turns[0].externalChatId, "oc_hist_att");
      assert.equal(parsed.turns[0].externalMessageId, "om_turn_1");
      assert.equal(parsed.turns[0].externalThreadId, "omt_hist_1");
      assert.equal(parsed.turns[0].rootMessageId, "om_obs_1");
      assert.equal(parsed.turns[0].attachments?.length, 1);
      assert.equal(parsed.turns[0].attachments[0].name, "context-1-image.png");
      assert.equal(parsed.turns[0].attachments[0].mimeType, "image/png");
      assert.ok(parsed.attachmentHint && parsed.attachmentHint.includes("artifact_materialize"));
      assert.equal(parsed.observedMessages?.length, 1);
      assert.equal(parsed.observedMessages[0].senderName, "馆馆(安羽)");
      assert.equal(parsed.observedMessages[0].senderId, "ou_guanguan_obs");
      assert.equal(parsed.observedMessages[0].externalChatId, "oc_hist_att");
      assert.equal(parsed.observedMessages[0].externalMessageId, "om_obs_1");
      assert.equal(parsed.observedMessages[0].externalThreadId, "omt_hist_1");
      assert.equal(parsed.observedMessages[0].hasAttachments, true);
      assert.equal(parsed.observedMessages[0].attachmentCount, 1);

      // Verify returned artifactId can be materialized directly into workspace
      const matRes = await callMcp(issued.url, issued.token, "tools/call", {
        name: "artifact_materialize",
        arguments: { artifactId: parsed.turns[0].attachments[0].artifactId },
      });
      const matParsed = JSON.parse(matRes.result.content[0].text);
      assert.ok(matParsed.path && matParsed.path.endsWith("context-1-image.png"));
    } finally {
      await mcp.close();
      store.close();
    }
  });

  it("invalidates stale Feishu tenant_access_token and retries once on 230027 when fetching messages/threads/attachments", async () => {
    let tokenIssueCount = 0;
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const mockServer = await startMockServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
        tokenIssueCount += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, tenant_access_token: `tok_${tokenIssueCount}`, expire: 7200 }));
        return;
      }
      const auth = req.headers.authorization || "";
      if (url.pathname === "/open-apis/im/v1/messages/om_retry_root") {
        if (auth === "Bearer tok_1") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 230027, msg: "Lack of necessary permissions" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          code: 0,
          data: {
            items: [{
              message_id: "om_retry_root",
              chat_id: "oc_retry_chat",
              msg_type: "text",
              create_time: String(Date.now()),
              sender: { id: "ou_retry_user", id_type: "open_id", sender_type: "user" },
              body: { content: JSON.stringify({ text: "刷新 token 后成功读取原消息" }) },
            }],
          },
        }));
        return;
      }
      if (url.pathname === "/open-apis/im/v1/messages/om_retry_root/resources/img_retry_1") {
        if (auth === "Bearer tok_2") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 230027, msg: "Lack of necessary permissions" }));
          return;
        }
        res.writeHead(200, { "content-type": "image/png" });
        res.end(pngBytes);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, data: {} }));
    });

    try {
      const { feishuPlugin } = providerExports("feishu");
      const ctx = {
        endpoint: {
          id: "ep_retry_230027",
          platform: "feishu",
          identityKind: "bot",
          label: "Retry Bot",
          enabled: true,
          credentialKey: "k_retry",
          externalAppId: "cli_retry_230027_unique",
          config: { domain: mockServer.baseUrl },
          status: "connected",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        secrets: { appId: "cli_retry_230027_unique", appSecret: "sec_retry" },
        getCursor: () => null,
        setCursor: () => {},
      };
      const fetched = await feishuPlugin.fetchMessage(ctx, "om_retry_root", { externalChatId: "oc_retry_chat" });
      assert.ok(fetched, "fetchMessage must retry with fresh token after 230027");
      assert.equal(fetched.text, "刷新 token 后成功读取原消息");
      assert.equal(tokenIssueCount, 2, "must have invalidated tok_1 and fetched tok_2");

      const downloaded = await feishuPlugin.downloadAttachment(ctx, {
        kind: "image",
        name: "image.png",
        mime: "image/png",
        externalMediaKey: "img_retry_1",
        messageId: "om_retry_root",
        metadata: { resourceType: "image" },
      });
      assert.ok(downloaded && downloaded.sizeBytes > 0, "downloadAttachment must retry with fresh token after 230027");
      assert.equal(tokenIssueCount, 3, "must have invalidated tok_2 and fetched tok_3");
    } finally {
      await mockServer.close();
    }
  });

  it("matches peer_dm allowlist against scope.allowChatIds in addition to allowSenderIds", async () => {
    const { ConnectorManager } = await import("./connectors/connector-manager.ts");
    const dir = makeTempDir();
    const store = new AgentStore(dir);
    const partner = store.workspace.listAgents()[0];
    const triggered = [];
    const manager = new ConnectorManager({
      store: store.connectors,
      getAgentName: (id) => store.workspace.getAgent(id).name,
      getAgentOrgId: (id) => store.workspace.getAgent(id).orgId,
      ensureChannelRecord: (input) => {
        try {
          store.workspace.getChannel(input.id);
        } catch {
          store.workspace.createChannel({
            id: input.id,
            orgId: input.orgId,
            kind: "direct",
            title: input.title,
            primaryAgentId: input.primaryAgentId,
          });
        }
      },
      onTriggerPartnerTurn: async (payload) => {
        triggered.push(payload);
        return { replyText: "" };
      },
      onRequestExternalSendApproval: () => {},
    });

    try {
      const conn = await manager.upsertPartnerConnector({
        agentId: partner.id,
        platform: "feishu",
        label: "Allowlist Bot",
        enabled: false,
        modes: ["interactive"],
        outboundPolicy: "read_only",
        scope: {
          allowDm: true,
          dmPolicy: "allowlist",
          ownerCanonicalIds: ["ou_owner"],
          allowChatIds: ["oc_dm_allowed"],
          groupPolicy: "disabled",
        },
      });
      store.connectors.setBindingEnabled(conn.binding.id, true);

      await manager.handleInboundEvent({
        externalEventId: "ev_dm_deny",
        externalMessageId: "om_dm_deny",
        endpointId: conn.endpoint.id,
        platform: "feishu",
        sourceKind: "peer_dm",
        externalChatId: "oc_dm_other",
        senderOpenId: "ou_other",
        senderName: "Other",
        text: "hello",
        mentions: [],
        mentionsBotSelf: false,
        mentionsAll: false,
        timestamp: Date.now(),
      });
      assert.equal(triggered.length, 0);

      await manager.handleInboundEvent({
        externalEventId: "ev_dm_allow",
        externalMessageId: "om_dm_allow",
        endpointId: conn.endpoint.id,
        platform: "feishu",
        sourceKind: "peer_dm",
        externalChatId: "oc_dm_allowed",
        senderOpenId: "ou_peer",
        senderName: "Peer",
        text: "hello allowed",
        mentions: [],
        mentionsBotSelf: false,
        mentionsAll: false,
        timestamp: Date.now(),
      });
      assert.equal(triggered.length, 1);
      assert.equal(triggered[0].channelLink.trustScope, "trusted_external");
    } finally {
      manager.close();
      store.close();
    }
  });
});
