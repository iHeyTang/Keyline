import "../plugins/provider-ui-fixture.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanExternalChannelTitle,
  formatExternalChannelBadge,
  resolveExternalMessageDisplay,
} from "./external-message-origin.ts";

test("strips legacy duplicate Feishu DM prefix and hides raw open_id while keeping clean body text", () => {
  const res = resolveExternalMessageDisplay({
    text: "[飞书 · [飞书] 我的单聊 · 发送者: ou_94c5e647254fa4400f34cfa78fefc7d6]\n你好",
  });
  assert.equal(res.bodyText, "你好");
  assert.ok(res.badge);
  assert.equal(res.badge.platformKey, "feishu");
  assert.equal(res.badge.scopeKind, "dm");
  assert.equal(res.badge.scopeLabel, "飞书私聊");
  assert.equal(res.badge.chatName, undefined);
  assert.equal(res.badge.senderLabel, undefined);
});

test("renders structured group chat origin with group name and human sender cleanly", () => {
  const res = resolveExternalMessageDisplay({
    text: "@Moss 帮我整理一下今天群里讨论的待办",
    externalOrigin: {
      platform: "feishu",
      platformLabel: "飞书",
      sourceKind: "group",
      chatTitle: "产品研发核心群",
      senderName: "张明",
      senderId: "ou_1234567890",
      isOwner: false,
    },
  });
  assert.equal(res.bodyText, "@Moss 帮我整理一下今天群里讨论的待办");
  assert.ok(res.badge);
  assert.equal(res.badge.scopeKind, "group");
  assert.equal(res.badge.scopeLabel, "飞书群聊");
  assert.equal(res.badge.chatName, "产品研发核心群");
  assert.equal(res.badge.senderLabel, "张明");
});

test("parses legacy group chat message and strips redundant platform brackets", () => {
  const res = resolveExternalMessageDisplay({
    text: "[飞书 · [飞书] 研发项目群 · 发送者: 李雷]\n看看这个报错",
  });
  assert.equal(res.bodyText, "看看这个报错");
  assert.ok(res.badge);
  assert.equal(res.badge.scopeKind, "group");
  assert.equal(res.badge.scopeLabel, "飞书群聊");
  assert.equal(res.badge.chatName, "研发项目群");
  assert.equal(res.badge.senderLabel, "李雷");
});

test("parses legacy group relay message with handoff summary cleanly", () => {
  const res = resolveExternalMessageDisplay({
    text: "[飞书 群内接力 · 来自伙伴「幕僚长」· 第 1/2 跳]\n交接摘要：请核对接口字段\n\n帮我看下 PR #12",
  });
  assert.equal(res.bodyText, "帮我看下 PR #12");
  assert.ok(res.badge);
  assert.equal(res.badge.scopeKind, "relay");
  assert.equal(res.badge.scopeLabel, "飞书群接力");
  assert.equal(res.badge.senderLabel, "来自 幕僚长");
  assert.equal(res.badge.handoffSummary, "请核对接口字段");
});

test("leaves normal Keyline desktop messages untouched", () => {
  const res = resolveExternalMessageDisplay({ text: "帮我总结一下今天的日程" });
  assert.equal(res.badge, undefined);
  assert.equal(res.bodyText, "帮我总结一下今天的日程");
});

test("cleans external channel titles and labels group vs dm badges for sidebar/header", () => {
  assert.equal(cleanExternalChannelTitle("[飞书] 我的单聊", "飞书"), "我的单聊");
  const groupBadge = formatExternalChannelBadge(
    { id: "ext:feishu:abc", title: "[飞书] 产品群" },
    {
      id: "link:1",
      channelId: "ext:feishu:abc",
      agentId: "agent:1",
      endpointId: "ep:1",
      platform: "feishu",
      externalChatId: "oc_123",
      sourceKind: "group",
      trustScope: "trusted_external",
      externalTitle: "[飞书] 产品群",
      metadata: {},
      createdAt: 0,
      lastMessageAt: 0,
    },
  );
  assert.equal(groupBadge.scopeKind, "group");
  assert.equal(groupBadge.scopeTag, "群聊");
  assert.equal(groupBadge.channelScopeLabel, "飞书群聊");
  assert.equal(groupBadge.cleanTitle, "产品群");
  assert.equal(groupBadge.isPlaceholderTitle, false);
  assert.equal(groupBadge.tooltip, "飞书群聊 · 产品群");

  const dmBadge = formatExternalChannelBadge(
    { id: "ext:feishu:dm1", title: "[飞书] 我的单聊" },
    {
      id: "link:dm1",
      channelId: "ext:feishu:dm1",
      agentId: "agent:1",
      endpointId: "ep:1",
      platform: "feishu",
      externalChatId: "oc_dm1",
      sourceKind: "owner_dm",
      trustScope: "owner",
      externalTitle: "[飞书] 我的单聊",
      metadata: {},
      createdAt: 0,
      lastMessageAt: 0,
    },
  );
  assert.equal(dmBadge.scopeKind, "dm");
  assert.equal(dmBadge.channelScopeLabel, "飞书私聊");
  assert.equal(dmBadge.cleanTitle, "我的单聊");
  assert.equal(dmBadge.isPlaceholderTitle, false);

  const placeholderGroup = formatExternalChannelBadge(
    { id: "ext:feishu:g2", title: "[飞书] 群聊 oc_09354df36" },
    {
      id: "link:g2",
      channelId: "ext:feishu:g2",
      agentId: "agent:1",
      endpointId: "ep:1",
      platform: "feishu",
      externalChatId: "oc_09354df36c00c9948469acb0e45fcc88",
      sourceKind: "group",
      trustScope: "owner",
      externalTitle: "[飞书] 群聊 oc_09354df36",
      metadata: {},
      createdAt: 0,
      lastMessageAt: 0,
    },
  );
  assert.equal(placeholderGroup.channelScopeLabel, "飞书群聊");
  assert.equal(placeholderGroup.isPlaceholderTitle, true);
  assert.match(placeholderGroup.tooltip, /oc_09354df36c00c9948469acb0e45fcc88/);

  const dingtalkGroup = formatExternalChannelBadge(
    { id: "ext:dingtalk:g1", title: "[钉钉] 项目讨论群" },
  );
  assert.equal(dingtalkGroup.platformKey, "dingtalk");
  assert.equal(dingtalkGroup.channelScopeLabel, "钉钉群聊");
  assert.equal(dingtalkGroup.cleanTitle, "项目讨论群");

  const wechatDm = formatExternalChannelBadge(
    { id: "ext:wechat:dm1", title: "[微信] 我的单聊" },
  );
  assert.equal(wechatDm.platformKey, "wechat");
  assert.equal(wechatDm.channelScopeLabel, "微信私聊");
  assert.equal(wechatDm.cleanTitle, "我的单聊");

  const wecomGroup = formatExternalChannelBadge(
    { id: "ext:wecom:g1", title: "[企业微信] 产品研发群" },
  );
  assert.equal(wecomGroup.platformKey, "wecom");
  assert.equal(wecomGroup.channelScopeLabel, "企业微信群聊");
  assert.equal(wecomGroup.cleanTitle, "产品研发群");
});

test("formats ext:agent-wechat and dynamic plugin channel badges with clean titles and localized labels", () => {
  assert.equal(cleanExternalChannelTitle("[微信插件] 余闲", "微信插件"), "余闲");
  assert.equal(cleanExternalChannelTitle("[自定义IM] 项目组", "自定义IM"), "项目组");

  const agentWechatWithMeta = formatExternalChannelBadge(
    { id: "ext:ext:agent-wechat:175e3b0d6d6b98", title: "[微信插件] 余闲" },
    {
      id: "extlink:wx1",
      channelId: "ext:ext:agent-wechat:175e3b0d6d6b98",
      agentId: "agent:1",
      endpointId: "ep:ext:agent-wechat:1",
      platform: "ext:agent-wechat",
      externalChatId: "wxid_7156541565211",
      sourceKind: "peer_dm",
      trustScope: "trusted_external",
      externalTitle: "[微信插件] 余闲",
      metadata: {},
      createdAt: 0,
      lastMessageAt: 0,
    },
    { shortName: "微信插件", name: "微信（Agent WeChat）" },
  );
  assert.equal(agentWechatWithMeta.platformKey, "ext:agent-wechat");
  assert.equal(agentWechatWithMeta.platformLabel, "微信插件");
  assert.equal(agentWechatWithMeta.channelScopeLabel, "微信插件私聊");
  assert.equal(agentWechatWithMeta.cleanTitle, "余闲");

  // Even without runtime platformMeta (e.g. plugin disabled), ext:agent-wechat does not leak raw slug
  const agentWechatFallback = formatExternalChannelBadge(
    { id: "ext:ext:agent-wechat:175e3b0d6d6b98", title: "[微信插件] 余闲" },
  );
  assert.equal(agentWechatFallback.platformKey, "ext:agent-wechat");
  assert.equal(agentWechatFallback.platformLabel, "微信插件");
  assert.equal(agentWechatFallback.channelScopeLabel, "微信插件私聊");
  assert.equal(agentWechatFallback.cleanTitle, "余闲");

  // Arbitrary community connector plugin uses its dynamic shortName
  const customPlugin = formatExternalChannelBadge(
    { id: "ext:ext:custom-im:abc", title: "[飞鸽] 协作群" },
    {
      id: "extlink:custom1",
      channelId: "ext:ext:custom-im:abc",
      agentId: "agent:1",
      endpointId: "ep:ext:custom-im:1",
      platform: "ext:custom-im",
      externalChatId: "room_1",
      sourceKind: "group",
      trustScope: "trusted_external",
      externalTitle: "[飞鸽] 协作群",
      metadata: {},
      createdAt: 0,
      lastMessageAt: 0,
    },
    { shortName: "飞鸽", name: "飞鸽即时通讯" },
  );
  assert.equal(customPlugin.platformKey, "ext:custom-im");
  assert.equal(customPlugin.platformLabel, "飞鸽");
  assert.equal(customPlugin.channelScopeLabel, "飞鸽群聊");
  assert.equal(customPlugin.cleanTitle, "协作群");
});
