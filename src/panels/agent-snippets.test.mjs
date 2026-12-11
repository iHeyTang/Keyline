import assert from "node:assert/strict";
import test from "node:test";
import { agentInternalLink, isSafeAgentHref } from "./agent-links.ts";
import { isSnippetFenceLanguage, parseAgentSnippetBlock, resolveAgentRef } from "./agent-snippets.ts";

test("agentInternalLink parses partner chat/config links, prefill prompts, tasks, inbox, and blocks unsafe paths", () => {
  assert.deepEqual(
    agentInternalLink("keyline://agent/agent:motion-director"),
    { kind: "agent", id: "agent:motion-director", view: "chat" },
  );
  assert.deepEqual(
    agentInternalLink("keyline://partner/motion-director/config"),
    { kind: "agent", id: "motion-director", view: "config" },
  );
  assert.deepEqual(
    agentInternalLink("keyline://agent/%E5%8A%A8%E6%95%88%E5%AF%BC%E6%BC%94?prefill=%E5%81%9A%E4%B8%80%E4%B8%AA5%E7%A7%92%E7%89%87%E5%A4%B4"),
    { kind: "agent", id: "动效导演", view: "chat", prefill: "做一个5秒片头" },
  );
  assert.deepEqual(agentInternalLink("keyline://inbox"), { kind: "inbox" });
  assert.deepEqual(agentInternalLink("keyline://tools"), { kind: "tool" });
  assert.deepEqual(agentInternalLink("keyline://tool/tool:superun-branches"), { kind: "tool", id: "tool:superun-branches" });
  assert.equal(agentInternalLink("keyline://tool/.."), undefined);
  assert.equal(isSafeAgentHref("keyline://tool/tool:superun-branches"), true);
  assert.deepEqual(
    agentInternalLink("keyline://task/01967289-7940-7800-8000-1aee34da0001"),
    { kind: "task", id: "01967289-7940-7800-8000-1aee34da0001" },
  );

  // Reject path traversal & unsupported schemes
  assert.equal(agentInternalLink("keyline://agent/.."), undefined);
  assert.equal(agentInternalLink("javascript:alert(1)"), undefined);
  assert.equal(isSafeAgentHref("javascript:alert(1)"), false);
  assert.equal(isSafeAgentHref("file:///etc/passwd"), false);
  assert.equal(isSafeAgentHref("keyline://agent/motion-director"), true);
  assert.equal(isSafeAgentHref("https://example.com/docs"), true);
});

test("parseAgentSnippetBlock parses partner, task, and action cards safely and tolerates trailing commas", () => {
  assert.equal(isSnippetFenceLanguage("keyline-card"), true);
  assert.equal(isSnippetFenceLanguage("keyline"), true);
  assert.equal(isSnippetFenceLanguage("json"), false);

  const single = parseAgentSnippetBlock(`{
    "type": "partner",
    "agentId": "agent:motion",
    "name": "动效导演",
    "role": "视频动效与剪辑",
    "summary": "擅长纯代码动效渲染与素材剪辑",
    "tags": ["代码动效", "视频剪辑"],
    "actionLabel": "开始对话",
    "prefill": "帮我做一个 5 秒竖屏片头",
  }`);
  assert.deepEqual(single, [{
    type: "partner",
    agentId: "agent:motion",
    name: "动效导演",
    role: "视频动效与剪辑",
    summary: "擅长纯代码动效渲染与素材剪辑",
    tags: ["代码动效", "视频剪辑"],
    actionLabel: "开始对话",
    prefill: "帮我做一个 5 秒竖屏片头",
    showConfig: true,
  }]);

  const multi = parseAgentSnippetBlock(JSON.stringify([
    { type: "task", taskId: "task-123", title: "生成片头", summary: "渲染中" },
    {
      type: "action",
      title: "快捷入口",
      actions: [
        { label: "找动效导演", href: "keyline://agent/motion" },
        { label: "恶意链接", href: "javascript:alert(1)" },
        { label: "查看收件箱", href: "keyline://inbox" },
      ],
    },
  ]));
  assert.equal(multi?.length, 2);
  assert.equal(multi?.[0]?.type, "task");
  assert.deepEqual(multi?.[1], {
    type: "action",
    title: "快捷入口",
    actions: [
      { label: "找动效导演", href: "keyline://agent/motion", tone: "primary" },
      { label: "查看收件箱", href: "keyline://inbox", tone: "secondary" },
    ],
  });

  assert.equal(parseAgentSnippetBlock("not valid json"), null);
});

test("parseAgentSnippetBlock parses connector_qr cards and rejects unsafe URLs or unknown platforms", () => {
  const wechatQr = parseAgentSnippetBlock(JSON.stringify({
    type: "connector_qr",
    platform: "wechat",
    sessionId: "qr-session-1",
    verificationUri: "https://liteapp.weixin.qq.com/q/abc123",
    agentId: "agent:secretary",
    agentName: "办公秘书",
    title: "扫码接入微信",
    description: "请用手机微信扫码确认",
    expiresAt: 1900000000000,
  }));
  assert.deepEqual(wechatQr, [{
    type: "connector_qr",
    platform: "wechat",
    sessionId: "qr-session-1",
    verificationUri: "https://liteapp.weixin.qq.com/q/abc123",
    agentId: "agent:secretary",
    agentName: "办公秘书",
    title: "扫码接入微信",
    description: "请用手机微信扫码确认",
    expiresAt: 1900000000000,
  }]);

  const feishuAlias = parseAgentSnippetBlock(JSON.stringify({
    type: "qr",
    platform: "feishu",
    session_id: "qr-fs-1",
    verification_uri: "https://accounts.feishu.cn/device?code=XYZ",
    user_code: "XYZ-123",
    feishuRegion: "lark",
  }));
  assert.deepEqual(feishuAlias, [{
    type: "connector_qr",
    platform: "feishu",
    sessionId: "qr-fs-1",
    verificationUri: "https://accounts.feishu.cn/device?code=XYZ",
    userCode: "XYZ-123",
    feishuRegion: "lark",
  }]);

  // Unsafe URI or unsupported platform must be rejected
  assert.equal(parseAgentSnippetBlock(JSON.stringify({
    type: "connector_qr",
    platform: "wechat",
    sessionId: "bad",
    verificationUri: "javascript:alert(1)",
  })), null);
  assert.equal(parseAgentSnippetBlock(JSON.stringify({
    type: "connector_qr",
    platform: "wecom",
    sessionId: "bad",
    verificationUri: "https://work.weixin.qq.com/qr",
  })), null);
});

test("resolveAgentRef matches partners by id, slug, @slug, or exact Chinese name", () => {
  const agents = [
    { id: "agent:chief", slug: "chief", name: "幕僚长", archived: false },
    { id: "agent:video-91a", slug: "motion-director", name: "动效导演", archived: false },
  ];
  assert.equal(resolveAgentRef(agents, "agent:video-91a")?.name, "动效导演");
  assert.equal(resolveAgentRef(agents, "motion-director")?.id, "agent:video-91a");
  assert.equal(resolveAgentRef(agents, "@motion-director")?.id, "agent:video-91a");
  assert.equal(resolveAgentRef(agents, "动效导演")?.id, "agent:video-91a");
  assert.equal(resolveAgentRef(agents, { name: "幕僚长" })?.id, "agent:chief");
  assert.equal(resolveAgentRef(agents, "不存在的伙伴"), undefined);
});
