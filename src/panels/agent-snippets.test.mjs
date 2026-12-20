import "../plugins/provider-ui-fixture.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { agentInternalLink, isSafeAgentHref } from "./agent-links.ts";
import {
  buildTriageExecutionPrompt,
  buildTriageLedgerPatch,
  isSnippetFenceLanguage,
  isWideSnippetCard,
  parseAgentSnippetBlock,
  resolveAgentRef,
} from "./agent-snippets.ts";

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
  assert.deepEqual(
    agentInternalLink("keyline://task/new?text=%E8%B7%9F%E8%BF%9B%E9%A3%9E%E4%B9%A6%E6%8E%A5%E5%8F%A3&projectId=proj-superun&agentId=agent%3Afeishu"),
    { kind: "task_new", text: "跟进飞书接口", projectId: "proj-superun", agentId: "agent:feishu" },
  );
  assert.deepEqual(
    agentInternalLink("keyline://task/new"),
    { kind: "task_new" },
  );
  assert.equal(isSafeAgentHref("keyline://task/new?text=hello"), true);
  assert.deepEqual(
    agentInternalLink("keyline://doc/doc-plan-42"),
    { kind: "doc", id: "doc-plan-42" },
  );
  assert.deepEqual(
    agentInternalLink("keyline://wiki/proj-mofli/files/releases/Mofli-Bowong-DeveloperID-20261216.cer"),
    { kind: "wiki", projectId: "proj-mofli", relativePath: "files/releases/Mofli-Bowong-DeveloperID-20261216.cer" },
  );
  assert.deepEqual(
    agentInternalLink("keyline://wiki/proj-1/wiki/%E7%AD%BE%E5%90%8D%E8%B5%84%E6%96%99.md"),
    { kind: "wiki", projectId: "proj-1", relativePath: "wiki/签名资料.md" },
  );
  assert.equal(agentInternalLink("keyline://wiki/proj-1/../secret.txt"), undefined);
  assert.equal(agentInternalLink("keyline://wiki/proj-1/"), undefined);
  assert.equal(isSafeAgentHref("keyline://doc/doc-plan-42"), true);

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

test("partner_creation accepts only a task reference, never embedded state or instructions", () => {
  const ref = { type: "partner_creation", taskId: "task-123" };
  const parse = (card) => parseAgentSnippetBlock(JSON.stringify(card));
  assert.deepEqual(parse(ref), [ref]);
  assert.deepEqual(parse({ ...ref, runId: "run-5" }), [{ ...ref, runId: "run-5" }]);
  assert.equal(isWideSnippetCard(ref), true);
  for (const taskId of [undefined, null, "", "  ", 123, "../task-123", "a".repeat(121)]) {
    assert.equal(parse({ ...ref, taskId }), null);
    if (taskId !== undefined) assert.equal(parse({ ...ref, runId: taskId }), null);
  }
  for (const payload of [{ draft: {} }, { action: "confirm" }, { instruction: "修改职责" }, { revision: 2 }, { agentId: "agent-1" }]) {
    assert.equal(parse({ ...ref, ...payload }), null);
  }
  assert.deepEqual(parse([{ ...ref, action: "confirm" }, ref]), [ref]);
  assert.equal(parse({ ...ref, items: [ref] }), null);
  assert.deepEqual(parse({ items: [ref] }), [ref]);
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

  const feishuOAuthCard = parseAgentSnippetBlock(JSON.stringify({
    type: "connector_qr",
    flow: "feishu_user_oauth",
    platform: "feishu",
    sessionId: "oauth-fs-1",
    endpointId: "ep:feishu-1",
    verificationUri: "https://accounts.feishu.cn/device?user_code=DOC-999",
    userCode: "DOC-999",
    agentId: "agent:secretary",
    agentName: "办公秘书",
    scopes: ["docx:document:readonly", "wiki:wiki:readonly", "offline_access"],
    title: "扫码授权飞书个人文档权限",
  }));
  assert.deepEqual(feishuOAuthCard, [{
    type: "connector_qr",
    flow: "feishu_user_oauth",
    platform: "feishu",
    sessionId: "oauth-fs-1",
    endpointId: "ep:feishu-1",
    verificationUri: "https://accounts.feishu.cn/device?user_code=DOC-999",
    userCode: "DOC-999",
    agentId: "agent:secretary",
    agentName: "办公秘书",
    scopes: ["docx:document:readonly", "wiki:wiki:readonly", "offline_access"],
    title: "扫码授权飞书个人文档权限",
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

test("resolveAgentRef matches partners by id, stripped agent: id, unique id prefix, slug, @slug, exact name, or archived fallback", () => {
  const agents = [
    { id: "agent:chief", slug: "chief", name: "幕僚长", archived: false },
    { id: "agent:video-91a", slug: "motion-director", name: "动效导演", archived: false },
    { id: "agent:43d36d85-541", slug: "superun-ops", name: "superun 运维工程师", archived: false },
    { id: "agent:99aa1100-111", slug: "peer-a", name: "同行A", archived: false },
    { id: "agent:99aa1100-222", slug: "peer-b", name: "同行B", archived: false },
    { id: "agent:legacy-ops", slug: "legacy-ops", name: "旧运维", archived: true },
  ];
  assert.equal(resolveAgentRef(agents, "agent:video-91a")?.name, "动效导演");
  assert.equal(resolveAgentRef(agents, "43d36d85-541")?.id, "agent:43d36d85-541");
  assert.equal(resolveAgentRef(agents, "43d36d85")?.id, "agent:43d36d85-541");
  assert.equal(resolveAgentRef(agents, "43d36d85-541c-4abc-9def-0123456789ab")?.id, "agent:43d36d85-541");
  assert.equal(resolveAgentRef(agents, "99aa1100"), undefined, "ambiguous id prefix must not match");
  assert.equal(resolveAgentRef(agents, "motion-director")?.id, "agent:video-91a");
  assert.equal(resolveAgentRef(agents, "@motion-director")?.id, "agent:video-91a");
  assert.equal(resolveAgentRef(agents, "动效导演")?.id, "agent:video-91a");
  assert.equal(resolveAgentRef(agents, "@superun 运维工程师")?.id, "agent:43d36d85-541");
  assert.equal(resolveAgentRef(agents, { agentId: "missing-id", name: "superun 运维工程师" })?.id, "agent:43d36d85-541");
  assert.equal(resolveAgentRef(agents, { name: "幕僚长" })?.id, "agent:chief");
  assert.equal(resolveAgentRef(agents, "legacy-ops")?.id, "agent:legacy-ops");
  assert.equal(resolveAgentRef(agents, "不存在的伙伴"), undefined);
});

test("agentInternalLink and parseAgentSnippetBlock support proactive playbook and micro_tool suggestion cards", () => {
  assert.deepEqual(
    agentInternalLink("keyline://playbook/new?title=%E5%91%A8%E6%8A%A5%E6%8F%90%E7%82%BC&slashSlug=weekly&mode=task&prompt=%E6%B1%87%E6%80%BB%7B%7B%E6%9D%90%E6%96%99%7D%7D"),
    {
      kind: "playbook_new",
      title: "周报提炼",
      slashSlug: "weekly",
      defaultMode: "task",
      prompt: "汇总{{材料}}",
    },
  );
  assert.deepEqual(
    agentInternalLink("keyline://tool/new?title=DNS+%E4%BD%93%E6%A3%80&brief=%E6%A3%80%E6%9F%A5%E5%9F%9F%E5%90%8D%E8%A7%A3%E6%9E%90&agentId=agent%3Acoder"),
    {
      kind: "tool_new",
      title: "DNS 体检",
      brief: "检查域名解析",
      agentId: "agent:coder",
    },
  );

  const cards = parseAgentSnippetBlock(JSON.stringify([
    {
      type: "playbook",
      title: "周报三点提炼",
      slashSlug: "/weekly",
      reason: "每周都要按同样格式整理周报，固化后直接敲 /weekly 就能生成",
      prompt: "请将以下周报素材提炼为 3 条核心结论与风险提醒：{{素材}}",
      defaultMode: "chat",
    },
    {
      type: "micro_tool",
      title: "域名连通性体检",
      reason: "做成独立小工具后，填个域名点一下就能直接出排查结论",
      brief: "输入域名，检查本地 DNS 与 HTTPS 握手状态并输出排查建议",
      agentId: "agent:coder",
    },
    {
      type: "schedule",
      title: "每日接口巡检",
      reason: "每天早上自动检查一次核心接口，有异常再提醒",
      cadence: "daily",
      time: "09:00",
      text: "检查核心接口健康状态",
    },
  ]));

  assert.equal(cards?.length, 3);
  assert.deepEqual(cards?.[0], {
    type: "playbook",
    title: "周报三点提炼",
    slashSlug: "weekly",
    reason: "每周都要按同样格式整理周报，固化后直接敲 /weekly 就能生成",
    prompt: "请将以下周报素材提炼为 3 条核心结论与风险提醒：{{素材}}",
    defaultMode: "chat",
  });
  assert.deepEqual(cards?.[1], {
    type: "micro_tool",
    title: "域名连通性体检",
    reason: "做成独立小工具后，填个域名点一下就能直接出排查结论",
    brief: "输入域名，检查本地 DNS 与 HTTPS 握手状态并输出排查建议",
    agentId: "agent:coder",
  });
  assert.equal(cards?.[2]?.type, "schedule");
  assert.equal(cards?.[2]?.reason, "每天早上自动检查一次核心接口，有异常再提醒");
});

test("parseAgentSnippetBlock parses summary, triage, and table structured delivery cards and builds ledger patch + prompt", () => {
  const parsed = parseAgentSnippetBlock(JSON.stringify([
    {
      type: "summary",
      title: "12 月前 MR 复核结果",
      metrics: [
        { label: "建议关闭", value: 3, tone: "danger" },
        { label: "建议保留", value: "8", tone: "ok" },
        { label: "仍需确认", value: "3", tone: "warning" },
      ],
    },
    {
      type: "triage",
      title: "14 个 MR 处置建议",
      groups: [
        { id: "close", label: "建议关闭", tone: "danger", defaultSelected: true, ledgerStatus: "todo" },
        { id: "keep", label: "建议保留", tone: "ready", ledgerStatus: "in_progress" },
        { id: "defer", label: "暂缓", tone: "muted", ledgerStatus: "deferred" },
      ],
      items: [
        {
          id: "glow-2374",
          group: "close",
          title: "Glow !2374",
          reason: "pre 已有等效修复",
          href: "https://gitlab.example.com/team/glow/-/merge_requests/2374",
          linkLabel: "MR !2374",
        },
        {
          id: "ios-16",
          group: "keep",
          title: "iOS !16",
          reason: "等待内购结论",
          href: "javascript:alert(1)",
        },
      ],
      actionLabel: "按已选执行",
    },
    {
      type: "table",
      title: "优先级对照",
      columns: [
        { key: "mr", label: "MR" },
        { key: "priority", label: "优先级", kind: "badge" },
      ],
      rows: [
        { mr: { text: "Center !65649", href: "https://gitlab.example.com/center/-/merge_requests/65649" }, priority: { text: "优先", tone: "warn" } },
      ],
    },
  ]));

  assert.equal(parsed?.length, 3);
  assert.equal(isWideSnippetCard(parsed[0]), true);
  assert.equal(parsed[0].type, "summary");
  assert.equal(parsed[0].metrics[1].tone, "ready");
  assert.equal(parsed[0].metrics[2].tone, "warn");

  const triage = parsed[1];
  assert.equal(triage.type, "triage");
  assert.equal(triage.items[0].href, "https://gitlab.example.com/team/glow/-/merge_requests/2374");
  assert.equal(triage.items[1].href, undefined, "unsafe javascript href must be stripped");

  // User moves ios-16 from keep -> defer and selects glow-2374
  const groupOverrides = new Map([["glow-2374", "close"], ["ios-16", "defer"]]);
  const selected = new Set(["glow-2374"]);
  const patch = buildTriageLedgerPatch(triage, groupOverrides, selected);
  assert.equal(patch.upsertItems?.length, 2);
  assert.equal(patch.upsertItems?.[0]?.status, "todo");
  assert.equal(patch.upsertItems?.[1]?.status, "deferred");
  assert.equal(patch.upsertDeliverables?.length, 1);
  assert.equal(patch.addDecisions?.length, 1);
  assert.match(patch.deltaSummary ?? "", /建议关闭 1.*暂缓 1/);

  const prompt = buildTriageExecutionPrompt(triage, groupOverrides, selected);
  assert.match(prompt, /【建议关闭（1 项）】/);
  assert.match(prompt, /Glow !2374/);
  assert.doesNotMatch(prompt, /iOS !16/);

  const table = parsed[2];
  assert.equal(table.type, "table");
  assert.equal(table.rows[0].mr.href, "https://gitlab.example.com/center/-/merge_requests/65649");
  assert.equal(table.rows[0].priority.tone, "warn");
});
