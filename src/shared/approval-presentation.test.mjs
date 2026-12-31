import assert from "node:assert/strict";
import test from "node:test";
import {
  CUSTOM_DECISION_OPTION_ID,
  approvalDraftState,
  countPendingChatApprovalsByChannel,
  extractApprovalDetailSummary,
  formatApprovalDisplayTitle,
  formatApprovalTabLabel,
  formatInboxItemCompactLabel,
  formatResolvedApprovalOptionLabel,
  getSecretInputCopy,
  groupPendingInboxItems,
  isBrowserFileUploadApproval,
  normalizeApprovalRequests,
  orderDecisionChoicesForList,
  pickRemoteApproveOptionId,
  pickRemoteRejectOptionId,
  requiresFullApprovalDetails,
  resolveApprovalOptions,
  resolveInboxItemSource,
  selectChannelPendingApprovals,
  selectMatterPendingApprovals,
  shouldHideApprovalSummaryInExplainBlock,
} from "./approval-presentation.ts";

test("an edited outgoing message survives preview without falling back to the original or a private comment", () => {
  const meta = { isConnectorExternalSend: true, initialDraftText: "周一交付" };
  assert.deepEqual(approvalDraftState(meta, " 周三交付 ", "内部意见"), { empty: false, note: "周三交付" });
  assert.deepEqual(approvalDraftState(meta, "周一交付", "内部意见"), { empty: false, note: undefined });
  assert.deepEqual(approvalDraftState(meta, "  ", ""), { empty: true, note: undefined });
  assert.deepEqual(approvalDraftState({ ...meta, initialDraftText: "" }, "", ""), { empty: false, note: undefined });
  assert.deepEqual(approvalDraftState({ ...meta, isConnectorExternalSend: false }, "周三交付", " 备注 "), { empty: false, note: "备注" });
});

function makeApproval(overrides = {}) {
  return {
    id: "ap-1",
    channelId: "channel:direct:chief",
    agentId: "agent:chief",
    actionKind: "destructive_command",
    title: '允许 Codex 执行命令：/bin/zsh -lc "ps -axo pid,ppid,etime,comm"',
    summary: "Codex 请求在沙箱外执行此命令。",
    status: "pending",
    createdAt: 1000,
    detail: {
      source: "runtime_permission",
      engine: "Codex",
      command: '/bin/zsh -lc "ps -axo pid,ppid,etime,comm"',
      cwd: "/tmp/workspace",
    },
    ...overrides,
  };
}

test("the browser form summary stays visible when the approval has an AI explanation", () => {
  const form = makeApproval({
    actionKind: "external_send",
    title: "提交申请",
    summary: "目标页面：申请单\n已填写：申请理由\n已清空：备注",
    detail: {
      requestType: "browser_form_submit",
      aiCommandExplanation: { status: "ready", whatItDoes: "提交申请。" },
    },
  });
  assert.equal(shouldHideApprovalSummaryInExplainBlock(form, extractApprovalDetailSummary(form), form.summary), false);

  const regular = { ...form, detail: { aiCommandExplanation: form.detail.aiCommandExplanation } };
  assert.equal(shouldHideApprovalSummaryInExplainBlock(regular, extractApprovalDetailSummary(regular), regular.summary), true);
});

test("browser file upload approvals require full workspace details and expose all 10 files without truncation", () => {
  const filePaths = Array.from({ length: 10 }, (_, idx) => `/Users/test/workspace/batch-${idx + 1}/deep/path/report.png`);
  const fileNames = filePaths.map(() => "report.png");
  const fileSizes = filePaths.map((_, idx) => (idx + 1) * 1024);
  const upload = makeApproval({
    actionKind: "external_send",
    title: "允许伙伴向 https://upload.example 上传 10 个本地文件？",
    summary: "目标网站：https://upload.example",
    detail: {
      requestType: "browser_file_upload",
      toolName: "browser_upload_file",
      destinationOrigin: "https://upload.example",
      destinationUrl: "https://upload.example/media",
      formActionOrigin: "https://cdn-upload.example",
      elementLabel: "上传素材",
      ref: "e4",
      filePaths,
      fileNames,
      fileSizes,
      totalBytes: fileSizes.reduce((a, b) => a + b, 0),
      reapprovalReason: "目标网页或页面状态已变化",
      aiCommandExplanation: { status: "ready", whatItDoes: "上传文件。" },
    },
  });
  assert.equal(isBrowserFileUploadApproval(upload), true);
  assert.equal(requiresFullApprovalDetails(upload), true);
  const meta = extractApprovalDetailSummary(upload);
  assert.equal(shouldHideApprovalSummaryInExplainBlock(upload, meta, upload.summary), false);
  assert.ok(meta.browserFileUpload);
  assert.equal(meta.browserFileUpload.destinationOrigin, "https://upload.example");
  assert.equal(meta.browserFileUpload.destinationUrl, "https://upload.example/media");
  assert.equal(meta.browserFileUpload.formActionOrigin, "https://cdn-upload.example");
  assert.equal(meta.browserFileUpload.reapprovalReason, "目标网页或页面状态已变化");
  assert.equal(meta.browserFileUpload.files.length, 10);
  assert.deepEqual(meta.browserFileUpload.files.map((f) => f.path), filePaths);
  assert.deepEqual(meta.browserFileUpload.files.map((f) => f.size), fileSizes);
});

test("runtime review escalations expose the actual reason without replacing the operation explanation", () => {
  const reason = "推送会更新共享分支，请核对提交范围。";
  const detail = {
    source: "runtime_permission",
    aiAutoReview: { decision: "ask", outcome: "ai_escalated", riskLevel: "medium", reason },
    aiCommandExplanation: { status: "ready", whatItDoes: "提交并推送变更。", impact: "修改共享分支。", checkFocus: "核对目标分支。" },
  };
  const approval = makeApproval({ detail });
  const meta = extractApprovalDetailSummary(approval);
  assert.equal(meta.reviewEscalationReason, reason);
  assert.equal(meta.aiExplanation?.whatItDoes, "提交并推送变更。");
  assert.equal(meta.aiExplanation?.impact, "修改共享分支。");
  assert.equal(meta.aiExplanation?.checkFocus, "核对目标分支。");
  assert.equal(shouldHideApprovalSummaryInExplainBlock(approval, meta, reason), true);
  assert.equal(requiresFullApprovalDetails(approval), true);

  const upstream = makeApproval({ detail: { source: "runtime_permission", upstreamAutoReviewed: true, reason } });
  assert.equal(extractApprovalDetailSummary(upstream).reviewEscalationReason, reason);
  assert.equal(requiresFullApprovalDetails(upstream), true);

  const nuclear = makeApproval({ detail: { source: "runtime_permission", aiAutoReview: { decision: "ask", outcome: "nuclear_veto", reason } } });
  assert.equal(requiresFullApprovalDetails(nuclear), true);

  for (const unverifiedDetail of [
    { source: "runtime_permission", interceptionReason: reason },
    { ...detail, aiAutoReview: { decision: "ask", riskLevel: "low", reason } },
    { ...detail, aiAutoReview: { decision: "allow", riskLevel: "high", reason } },
    { ...detail, source: "connector" },
    { upstreamAutoReviewed: true, reason },
  ]) {
    const unverified = makeApproval({ detail: unverifiedDetail });
    assert.equal(extractApprovalDetailSummary(unverified).reviewEscalationReason, undefined);
    assert.equal(requiresFullApprovalDetails(unverified), false);
  }
});

test("selectChannelPendingApprovals isolates channel chat approvals and excludes task approvals", () => {
  const approvals = [
    makeApproval({ id: "ap-chat-new", channelId: "ch-a", createdAt: 300 }),
    makeApproval({ id: "ap-chat-old", channelId: "ch-a", createdAt: 100 }),
    makeApproval({ id: "ap-task", channelId: "ch-a", rootTaskId: "task-1", createdAt: 200 }),
    makeApproval({ id: "ap-other-ch", channelId: "ch-b", createdAt: 50 }),
    makeApproval({ id: "ap-resolved", channelId: "ch-a", status: "approved", createdAt: 10 }),
  ];

  const scoped = selectChannelPendingApprovals(approvals, "ch-a");
  assert.deepEqual(scoped.map((a) => a.id), ["ap-chat-old", "ap-chat-new"]);

  const matterScoped = selectMatterPendingApprovals(approvals, "task-1");
  assert.deepEqual(matterScoped.map((a) => a.id), ["ap-task"]);

  const counts = countPendingChatApprovalsByChannel(approvals);
  assert.equal(counts.get("ch-a"), 2);
  assert.equal(counts.get("ch-b"), 1);
});

test("formatApprovalTabLabel strips shell wrapper for readable distinct command tabs", () => {
  const tab = formatApprovalTabLabel(makeApproval());
  assert.equal(tab.kindLabel, "命令执行确认");
  assert.equal(tab.shortKind, "命令");
  assert.match(tab.snippet, /^ps -axo/);
  assert.match(tab.tabLabel, /^命令 · ps -axo/);
});

test("resolveApprovalOptions orders destructive left and primary right and adds auto-send for external connectors", () => {
  const ap = makeApproval({
    actionKind: "external_send",
    options: [
      { id: "approve_send", label: "批准发送", tone: "primary" },
      { id: "reject", label: "取消发送", tone: "destructive" },
    ],
    detail: {
      endpointId: "ep-1",
      externalChatId: "oc_123",
      text: "你好，已处理完成。",
    },
  });

  const meta = extractApprovalDetailSummary(ap);
  assert.equal(meta.isConnectorExternalSend, true);
  assert.equal(meta.initialDraftText, "你好，已处理完成。");

  const opts = resolveApprovalOptions(ap);
  assert.deepEqual(opts.map((o) => o.id), ["reject", "approve_and_auto_send", "approve_send"]);
});

test("resolveApprovalOptions orders MCP elicitation persist choices cleanly and extracts elicitationUrl", () => {
  const ap = makeApproval({
    actionKind: "system_change",
    title: "允许 MCP 服务 cua_repl 继续操作",
    summary: 'Allow Computer Use to use "iPhone Mirroring"?',
    options: [
      { id: "accept", label: "允许本次", tone: "primary" },
      { id: "accept_session", label: "本会话放行", tone: "default" },
      { id: "accept_always", label: "始终允许", tone: "default" },
      { id: "decline", label: "拒绝", tone: "destructive" },
    ],
    detail: {
      requestType: "mcp_elicitation",
      toolName: "cua_repl",
      elicitationUrl: "https://example.com/auth",
    },
  });
  const meta = extractApprovalDetailSummary(ap);
  assert.equal(meta.elicitationUrl, "https://example.com/auth");
  const opts = resolveApprovalOptions(ap);
  assert.deepEqual(opts.map((o) => o.id), ["decline", "accept_session", "accept_always", "accept"]);
});

test("resolveInboxItemSource accurately resolves task, partner chat, external chat, and topic sources", () => {
  const agentsById = new Map([
    ["agent:chief", { id: "agent:chief", name: "幕僚长" }],
  ]);
  const channelsById = new Map([
    ["channel:direct:chief", { id: "channel:direct:chief", kind: "direct", title: "幕僚长", primaryAgentId: "agent:chief" }],
    ["ext:feishu:group1", { id: "ext:feishu:group1", kind: "direct", title: "[飞书] 产品研发群", primaryAgentId: "agent:chief" }],
    ["channel:topic:abc", { id: "channel:topic:abc", kind: "direct", title: "审批交互梳理", primaryAgentId: "agent:chief" }],
  ]);
  const externalChannelLinksById = new Map([
    ["ext:feishu:group1", { channelId: "ext:feishu:group1", platform: "feishu", sourceKind: "group", externalTitle: "产品研发群" }],
  ]);
  const mattersById = new Map([
    ["matter-1", { task: { id: "matter-1", title: "上线前安全巡检" }, ownerAgentId: "agent:chief" }],
  ]);
  const ctx = { channelsById, externalChannelLinksById, mattersById, agentsById };

  const taskSource = resolveInboxItemSource(
    { kind: "decision", channelId: "channel:direct:chief", rootTaskId: "matter-1", agentId: "agent:chief", approval: makeApproval({ id: "ap-t", rootTaskId: "matter-1" }) },
    ctx,
  );
  assert.equal(taskSource.kind, "task");
  assert.equal(taskSource.fullLabel, "任务 · 上线前安全巡检");
  assert.equal(taskSource.actionLabel, "前往任务");
  assert.deepEqual(taskSource.target, { type: "task", rootTaskId: "matter-1", approvalId: "ap-t" });

  const partnerSource = resolveInboxItemSource(
    { kind: "decision", channelId: "channel:direct:chief", agentId: "agent:chief", approval: makeApproval({ id: "ap-c" }) },
    ctx,
  );
  assert.equal(partnerSource.kind, "partner_chat");
  assert.equal(partnerSource.fullLabel, "伙伴对话 · 幕僚长");
  assert.equal(partnerSource.actionLabel, "前往对话");
  assert.deepEqual(partnerSource.target, { type: "channel", channelId: "channel:direct:chief", agentId: "agent:chief", approvalId: "ap-c" });

  const extSource = resolveInboxItemSource(
    { kind: "decision", channelId: "ext:feishu:group1", agentId: "agent:chief", approval: makeApproval({ id: "ap-e", channelId: "ext:feishu:group1" }) },
    ctx,
  );
  assert.equal(extSource.kind, "external_chat");
  assert.equal(extSource.fullLabel, "飞书群聊 · 产品研发群");
  assert.equal(extSource.platformKey, "feishu");
  assert.deepEqual(extSource.target, { type: "channel", channelId: "ext:feishu:group1", agentId: "agent:chief", approvalId: "ap-e" });

  const topicSource = resolveInboxItemSource(
    { kind: "plan_review", channelId: "channel:topic:abc", agentId: "agent:chief", document: { id: "doc-1" } },
    ctx,
  );
  assert.equal(topicSource.kind, "topic_chat");
  assert.equal(topicSource.fullLabel, "独立对话 · 审批交互梳理");
  assert.deepEqual(topicSource.target, { type: "channel", channelId: "channel:topic:abc", agentId: "agent:chief", documentId: "doc-1" });
});

test("groupPendingInboxItems collapses same-channel and same-task pending items and keeps stable ordering", () => {
  const agentsById = new Map([
    ["agent:chief", { id: "agent:chief", name: "幕僚长" }],
  ]);
  const channelsById = new Map([
    ["channel:direct:chief", { id: "channel:direct:chief", kind: "direct", title: "幕僚长", primaryAgentId: "agent:chief" }],
    ["ext:feishu:group1", { id: "ext:feishu:group1", kind: "direct", title: "[飞书] 产品群", primaryAgentId: "agent:chief" }],
  ]);
  const externalChannelLinksById = new Map([
    ["ext:feishu:group1", { channelId: "ext:feishu:group1", platform: "feishu", sourceKind: "group", externalTitle: "产品群" }],
  ]);
  const mattersById = new Map([
    ["matter-1", { task: { id: "matter-1", title: "发布前巡检" }, ownerAgentId: "agent:chief" }],
  ]);
  const ctx = { channelsById, externalChannelLinksById, mattersById, agentsById };

  const items = [
    {
      id: "inbox:decision:ap-2",
      kind: "decision",
      title: '允许 Codex 执行命令：/bin/zsh -lc "swift -e print(1)"',
      summary: "Codex 请求执行",
      status: "pending",
      channelId: "channel:direct:chief",
      agentId: "agent:chief",
      approval: makeApproval({
        id: "ap-2",
        channelId: "channel:direct:chief",
        createdAt: 2000,
        detail: { command: '/bin/zsh -lc "swift -e print(1)"' },
      }),
      createdAt: 2000,
      updatedAt: 2000,
    },
    {
      id: "inbox:decision:ap-1",
      kind: "decision",
      title: '允许 Codex 执行命令：/bin/zsh -lc "date +%F"',
      summary: "Codex 请求执行",
      status: "pending",
      channelId: "channel:direct:chief",
      agentId: "agent:chief",
      approval: makeApproval({
        id: "ap-1",
        channelId: "channel:direct:chief",
        createdAt: 1000,
        detail: { command: '/bin/zsh -lc "date +%F"' },
      }),
      createdAt: 1000,
      updatedAt: 1000,
    },
    {
      id: "inbox:matter:matter-1",
      kind: "matter_completed",
      title: "已交付：发布前巡检报告",
      summary: "已完成巡检",
      status: "pending",
      channelId: "channel:direct:chief",
      rootTaskId: "matter-1",
      agentId: "agent:chief",
      createdAt: 1500,
      updatedAt: 1500,
    },
    {
      id: "inbox:decision:ap-task",
      kind: "decision",
      title: "允许写入外部配置",
      summary: "需要写入配置",
      status: "pending",
      channelId: "channel:direct:chief",
      rootTaskId: "matter-1",
      agentId: "agent:chief",
      approval: makeApproval({
        id: "ap-task",
        channelId: "channel:direct:chief",
        rootTaskId: "matter-1",
        actionKind: "outside_cwd_write",
        createdAt: 1200,
        detail: { paths: ["/etc/foo.conf"] },
      }),
      createdAt: 1200,
      updatedAt: 1200,
    },
    {
      id: "inbox:decision:ap-ext",
      kind: "decision",
      title: "外部发送确认",
      summary: "即将发送到飞书群",
      status: "pending",
      channelId: "ext:feishu:group1",
      agentId: "agent:chief",
      approval: makeApproval({
        id: "ap-ext",
        channelId: "ext:feishu:group1",
        actionKind: "external_send",
        createdAt: 900,
        detail: { endpointId: "ep-1", externalChatId: "oc_1", text: "收到" },
      }),
      createdAt: 900,
      updatedAt: 900,
    },
  ];

  const groups = groupPendingInboxItems(items, ctx);
  assert.equal(groups.length, 3);
  assert.deepEqual(groups.map((g) => g.id), [
    "channel:channel:direct:chief",
    "task:matter-1",
    "channel:ext:feishu:group1",
  ]);

  const chiefGroup = groups[0];
  assert.equal(chiefGroup.decisionCount, 2);
  assert.deepEqual(chiefGroup.items.map((i) => i.id), ["inbox:decision:ap-1", "inbox:decision:ap-2"]);
  assert.match(formatInboxItemCompactLabel(chiefGroup.items[0]), /^命令 · date/);

  const taskGroup = groups[1];
  assert.equal(taskGroup.decisionCount, 1);
  assert.equal(taskGroup.deliveryCount, 1);
  assert.deepEqual(taskGroup.items.map((i) => i.kind), ["decision", "matter_completed"]);
  assert.equal(taskGroup.source.kind, "task");
  assert.equal(taskGroup.source.target.approvalId, "ap-task");
});

test("extractApprovalDetailSummary surfaces upward-management question kind, recommendation, and choice ordering", () => {
  const choiceApproval = makeApproval({
    id: "ap-choice",
    actionKind: "owner_escalation",
    title: "接口兼容策略选择",
    summary: "旧字段仍有 3% 调用量，需要确认是否保留兼容层。",
    options: [
      { id: "drop", label: "直接移除旧字段", description: "代码最干净，但老版本会报错" },
      { id: "compat", label: "保留兼容层两周", description: "零破坏上线，两周后自动清理", recommended: true, tone: "primary" },
      { id: "cancel", label: "暂缓发布", tone: "destructive" },
    ],
    detail: {
      questionKind: "choice",
      recommendation: "建议保留兼容层两周，平滑无痛迁移。",
      reversibility: "one_way",
      preferenceKey: "api_compat_window",
    },
  });

  const meta = extractApprovalDetailSummary(choiceApproval);
  assert.equal(meta.questionKind, "choice");
  assert.equal(meta.questionKindLabel, "选择题");
  assert.equal(meta.recommendation, "建议保留兼容层两周，平滑无痛迁移。");
  assert.equal(meta.reversibility, "one_way");
  assert.equal(meta.reversibilityLabel, "不可逆");
  assert.equal(meta.recommendedOptionId, "compat");
  assert.equal(meta.canRememberPreference, true);
  assert.equal(meta.shouldRenderChoiceList, true);

  const ordered = orderDecisionChoicesForList(choiceApproval.options, meta.recommendedOptionId);
  assert.deepEqual(ordered.map((o) => o.id), ["compat", "drop", "cancel"]);

  // Standard shell command approval stays in compact horizontal button mode (not choice list)
  const cmdMeta = extractApprovalDetailSummary(makeApproval());
  assert.equal(cmdMeta.shouldRenderChoiceList, false);
  assert.equal(cmdMeta.canRememberPreference, false);
});

test("extractApprovalDetailSummary parses secret_input metadata and suppresses preference memory", () => {
  const secretApproval = makeApproval({
    id: "ap-secret",
    actionKind: "secret_input",
    title: "配置 Mofli 官网下载统计令牌",
    summary: "将直接写入本机钥匙串，绝不进入上下文。",
    detail: {
      desktopOnly: true,
      targetSummary: "系统钥匙串 · Mofli Deskpet Stats / deskpet-stats",
      target: {
        kind: "keychain_generic",
        service: "Mofli Deskpet Stats",
        account: "deskpet-stats",
      },
      fields: [
        { id: "DESKPET_STATS_TOKEN", label: "官网统计主令牌", required: true },
      ],
    },
  });
  const meta = extractApprovalDetailSummary(secretApproval);
  assert.equal(meta.canRememberPreference, false);
  assert.equal(meta.shouldRenderChoiceList, false);
  assert.ok(meta.secretInput);
  assert.equal(meta.secretInput.targetKind, "keychain_generic");
  assert.equal(meta.secretInput.service, "Mofli Deskpet Stats");
  assert.equal(meta.secretInput.account, "deskpet-stats");
  assert.equal(meta.secretInput.fields.length, 1);
  assert.equal(formatApprovalTabLabel(secretApproval).shortKind, "机密");
});

test("extractApprovalDetailSummary parses capability_grant metadata and suppresses preference memory", () => {
  const capApproval = makeApproval({
    id: "ap-cap",
    actionKind: "capability_grant",
    title: "允许「superun 飞书事务助理」开启「Keyline 小工具与扩展」权限？",
    summary: "为你开发并原生安装「我的待办台账」Keyline 小工具。",
    options: [
      { id: "grant_capability", label: "一键开通并继续", tone: "primary", recommended: true },
      { id: "reject", label: "暂不开通", tone: "destructive" },
    ],
    detail: {
      capability: "extensions",
      capabilityLabel: "Keyline 小工具与扩展",
      capabilityDescription: "开发、沙箱自测、安装、运行和管理 Keyline 本地小工具",
      nextStep: "开发并原生安装「我的待办台账」Keyline 小工具",
      reversibility: "two_way",
    },
  });
  const meta = extractApprovalDetailSummary(capApproval);
  assert.equal(meta.canRememberPreference, false);
  assert.equal(meta.shouldRenderChoiceList, false);
  assert.ok(meta.capabilityGrant);
  assert.equal(meta.capabilityGrant.capability, "extensions");
  assert.equal(meta.capabilityGrant.capabilityLabel, "Keyline 小工具与扩展");
  assert.equal(meta.capabilityGrant.nextStep, "开发并原生安装「我的待办台账」Keyline 小工具");
  const tab = formatApprovalTabLabel(capApproval);
  assert.equal(tab.shortKind, "授权");
  assert.match(tab.tabLabel, /Keyline 小工具与扩展/);
});

test("extractApprovalDetailSummary extracts explicit actionUrl and falls back to bare URLs inside secret_input summary", () => {
  const fromSummary = extractApprovalDetailSummary(makeApproval({
    id: "ap-secret-url-fallback",
    actionKind: "secret_input",
    title: "配置 Mofli 下载统计的 GitHub 只读令牌",
    summary: "在 GitHub 的 Fine-grained personal access tokens 页面（github.com/settings/personal-access-tokens/new）创建令牌。",
    detail: {
      desktopOnly: true,
      target: {
        kind: "tool_secret",
        toolId: "tool-1",
        toolSlug: "mofli-download-stats",
        toolTitle: "Mofli 下载统计",
      },
      fields: [{ id: "github_read_token", label: "GitHub 只读令牌" }],
    },
  }));
  assert.equal(fromSummary.secretInput?.actionUrl, "https://github.com/settings/personal-access-tokens/new");

  const explicit = extractApprovalDetailSummary(makeApproval({
    id: "ap-secret-url-explicit",
    actionKind: "secret_input",
    title: "配置 OpenAI Key",
    summary: "请从控制台复制。",
    detail: {
      desktopOnly: true,
      actionUrl: "platform.openai.com/api-keys",
      actionLabel: "打开 OpenAI 控制台",
      guidanceMessageId: "msg-guide-1",
      target: {
        kind: "keychain_generic",
        service: "Demo",
        account: "acct",
      },
      fields: [{ id: "api_key", label: "API Key" }],
    },
  }));
  assert.equal(explicit.secretInput?.actionUrl, "https://platform.openai.com/api-keys");
  assert.equal(explicit.secretInput?.actionLabel, "打开 OpenAI 控制台");
  assert.equal(explicit.secretInput?.guidanceMessageId, "msg-guide-1");
});

test("approval dock, blind secret form, and inbox cards enable text selection and clickable links while slimming dock secret summary", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { dirname, join } = await import("node:path");
  const here = dirname(fileURLToPath(import.meta.url));
  const dockSrc = readFileSync(join(here, "../panels/ComposerApprovalDock.tsx"), "utf8");
  const secretFormSrc = readFileSync(join(here, "../panels/SecretBlindInputForm.tsx"), "utf8");
  const paperclipSrc = readFileSync(join(here, "../panels/PaperclipViews.tsx"), "utf8");
  const inboxSrc = readFileSync(join(here, "../panels/InboxView.tsx"), "utf8");
  const railCss = readFileSync(join(here, "../panels/styles/desk-workbench-and-rail.css"), "utf8");
  const chatCss = readFileSync(join(here, "../panels/styles/desk-chat-and-matters.css"), "utf8");

  assert.match(dockSrc, /hideSecretSummary\s*=\s*true/);
  assert.match(dockSrc, /data-keyline-selectable=""/);
  assert.match(dockSrc, /<ApprovalRichText/);
  assert.match(dockSrc, /<ApprovalExternalUrlLink/);
  assert.match(secretFormSrc, /data-keyline-selectable=""/);
  assert.match(secretFormSrc, /pp-secret-action-link-row/);
  assert.match(secretFormSrc, /<ApprovalRichText/);
  assert.match(paperclipSrc, /<ApprovalRichText/);
  assert.match(inboxSrc, /<ApprovalRichText/);
  assert.match(railCss, /\.pp-approval-dock-scroll\s*\{[^}]*user-select:\s*text;/);
  assert.match(railCss, /\.pp-secret-blind-form\s*\{[^}]*user-select:\s*text;/);
  assert.match(chatCss, /\.pp-decision-summary\s*\{[^}]*user-select:\s*text;/);
});

test("approval cards stack metadata badges above full-width titles so badges never squeeze the description", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { dirname, join } = await import("node:path");
  const here = dirname(fileURLToPath(import.meta.url));
  const dockSrc = readFileSync(join(here, "../panels/ComposerApprovalDock.tsx"), "utf8");
  const paperclipSrc = readFileSync(join(here, "../panels/PaperclipViews.tsx"), "utf8");
  const railCss = readFileSync(join(here, "../panels/styles/desk-workbench-and-rail.css"), "utf8");
  const chatCss = readFileSync(join(here, "../panels/styles/desk-chat-and-matters.css"), "utf8");

  assert.match(railCss, /\.pp-approval-dock-heading\s*\{[^}]*flex-direction:\s*column;/);
  assert.ok(
    dockSrc.indexOf('className="pp-approval-dock-pills"') < dockSrc.indexOf('className="pp-approval-dock-title"'),
    "ComposerApprovalDock should place badge pills in a dedicated row above the title",
  );

  assert.match(chatCss, /\.pp-decision-head\s*\{[^}]*flex-direction:\s*column;/);
  assert.match(chatCss, /\.pp-decision-meta\s*\{[^}]*flex-wrap:\s*wrap;/);
  assert.ok(
    paperclipSrc.indexOf('className="pp-decision-meta"') < paperclipSrc.indexOf('className="pp-decision-title-wrap"'),
    "DecisionCard should place metadata badges in a dedicated row above the title",
  );
});

test("formatApprovalDisplayTitle and formatApprovalTabLabel omit redundant matter titles while preserving non-task brackets", async () => {
  const legacyFollowup = makeApproval({
    id: "ap-legacy-followup",
    actionKind: "owner_escalation",
    title: "「苹果审核被拒绝了，看下是什么情况」跟进执行受阻，待你拍板",
    summary: "ACP 执行超时。",
    detail: { questionKind: "choice" },
  });
  assert.equal(formatApprovalDisplayTitle(legacyFollowup), "跟进执行受阻，待你拍板");
  assert.equal(
    formatApprovalDisplayTitle(legacyFollowup, { contextTitle: "已改名后的新任务标题" }),
    "跟进执行受阻，待你拍板",
  );
  const legacyTab = formatApprovalTabLabel(legacyFollowup, { contextTitle: "苹果审核被拒绝了，看下是什么情况" });
  assert.equal(legacyTab.tabLabel, "拍板 · 跟进执行受阻");
  assert.equal(legacyTab.tooltip, "事项拍板 — 跟进执行受阻，待你拍板");

  const legacySubtask = makeApproval({
    id: "ap-legacy-subtask",
    actionKind: "owner_escalation",
    title: "「苹果审核被拒绝了」在「打包上传」受阻，待你拍板",
    summary: "多次重试失败",
    detail: {},
  });
  assert.equal(formatApprovalDisplayTitle(legacySubtask), "子步骤「打包上传」执行受阻，待你拍板");
  assert.equal(formatApprovalTabLabel(legacySubtask).tabLabel, "拍板 · 子步骤「打包上传」执行受阻");

  const customWithContext = makeApproval({
    id: "ap-custom-ctx",
    actionKind: "owner_escalation",
    title: "「苹果审核被拒绝了，看下是什么情况」是否允许重新提交审核？",
    summary: "请确认",
    detail: {},
  });
  assert.equal(
    formatApprovalDisplayTitle(customWithContext, { contextTitle: "苹果审核被拒绝了，看下是什么情况" }),
    "是否允许重新提交审核？",
  );
  assert.equal(
    formatApprovalDisplayTitle(customWithContext, { contextTitle: "其他任务" }),
    "「苹果审核被拒绝了，看下是什么情况」是否允许重新提交审核？",
  );

  const nonTaskBrackets = makeApproval({
    id: "ap-cap-keep",
    actionKind: "capability_grant",
    title: "允许「superun 飞书事务助理」开启「Keyline 小工具与扩展」权限？",
    summary: "需要开启权限",
    detail: {},
  });
  assert.equal(
    formatApprovalDisplayTitle(nonTaskBrackets, { contextTitle: "苹果审核被拒绝了，看下是什么情况" }),
    "允许「superun 飞书事务助理」开启「Keyline 小工具与扩展」权限？",
  );

  const exactContextOnly = makeApproval({
    id: "ap-exact-only",
    actionKind: "owner_escalation",
    title: "「苹果审核被拒绝了」",
    summary: "兜底不清空",
    detail: {},
  });
  assert.equal(
    formatApprovalDisplayTitle(exactContextOnly, { contextTitle: "苹果审核被拒绝了" }),
    "「苹果审核被拒绝了」",
  );

  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { dirname, join } = await import("node:path");
  const here = dirname(fileURLToPath(import.meta.url));
  const dockSrc = readFileSync(join(here, "../panels/ComposerApprovalDock.tsx"), "utf8");
  const xraySrc = readFileSync(join(here, "../panels/MatterXrayView.tsx"), "utf8");
  assert.match(dockSrc, /formatApprovalDisplayTitle\(current,\s*\{\s*contextTitle\s*\}\)/);
  assert.match(dockSrc, /formatApprovalTabLabel\(ap,\s*\{\s*contextTitle\s*\}\)/);
  assert.match(xraySrc, /contextTitle=\{matter\.task\.title\}/);
});

test("extractApprovalDetailSummary parses plain-language script explanation, risk signals, and grant UI wiring", async () => {
  const pendingExplain = makeApproval({
    id: "ap-explain-pending",
    actionKind: "external_send",
    title: "允许 Antigravity CLI 执行 lark-cli 外发脚本",
    summary: "该脚本将依次：通过 lark-cli 读取接口 → 运行内嵌 python3 脚本处理数据 → 通过 lark-cli 模拟执行发送。",
    detail: {
      engine: "Antigravity CLI",
      command: "lark-cli api GET /open-apis/im/v1/messages/om_1 --as user\nlark-cli im +messages-send --as user --dry-run",
      interceptionReason: "命中外发保护规则：脚本调用了 lark-cli 外发命令",
      instantSummary: "该脚本将依次：通过 lark-cli 读取接口 → 运行内嵌 python3 脚本处理数据 → 通过 lark-cli 模拟执行发送。",
      grantRuleLabel: "lark-cli 外发命令",
      riskSignals: [
        { label: "以你的个人身份执行 (--as user)", tone: "warn" },
        { label: "命令行含 --dry-run 模拟标记", tone: "info" },
      ],
      aiCommandExplanation: {
        status: "pending",
      },
    },
  });
  const pendingMeta = extractApprovalDetailSummary(pendingExplain);
  assert.equal(pendingMeta.interceptionReason, "命中外发保护规则：脚本调用了 lark-cli 外发命令");
  assert.equal(pendingMeta.grantRuleLabel, "lark-cli 外发命令");
  assert.equal(pendingMeta.riskSignals.length, 2);
  assert.equal(pendingMeta.riskSignals[0].tone, "warn");
  assert.equal(pendingMeta.aiExplanation?.status, "pending");

  const readyExplain = makeApproval({
    ...pendingExplain,
    detail: {
      ...pendingExplain.detail,
      aiCommandExplanation: {
        status: "ready",
        whatItDoes: "先读取示例飞书消息，再用 Python 组装内容并模拟发送。",
        impact: "使用你的个人身份，带 --dry-run 模拟标记。",
        checkFocus: "核对末行命令确实带 --dry-run。",
      },
    },
  });
  const readyMeta = extractApprovalDetailSummary(readyExplain);
  assert.equal(readyMeta.aiExplanation?.status, "ready");
  assert.equal(readyMeta.aiExplanation?.whatItDoes, "先读取示例飞书消息，再用 Python 组装内容并模拟发送。");
  assert.equal(readyMeta.aiExplanation?.checkFocus, "核对末行命令确实带 --dry-run。");

  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { dirname, join } = await import("node:path");
  const here = dirname(fileURLToPath(import.meta.url));
  const dockSrc = readFileSync(join(here, "../panels/ComposerApprovalDock.tsx"), "utf8");
  const securitySrc = readFileSync(join(here, "../settings/SecurityAuditSettings.tsx"), "utf8");
  assert.match(dockSrc, /pp-approval-explain-box/);
  assert.match(dockSrc, /pp-approval-signal-chip/);
  assert.match(securitySrc, /runtime_command_grants_list/);
  assert.match(securitySrc, /runtime_command_grant_revoke/);
  assert.match(securitySrc, /runtime_command_grants_clear/);
});

test("getSecretInputCopy adapts banner, labels, and button copy by targetKind and OS platform", async () => {
  const ephMac = getSecretInputCopy("ephemeral_secret", "macos");
  assert.equal(ephMac.isEphemeral, true);
  assert.equal(ephMac.targetRowLabel, "使用方式");
  assert.equal(ephMac.submitLabel, "安全提交（仅本次使用）");
  assert.equal(ephMac.cancelLabel, "暂不提供");
  assert.match(ephMac.privacyBanner, /仅本次临时使用/);
  assert.doesNotMatch(ephMac.privacyBanner, /钥匙串/);

  const kcMac = getSecretInputCopy("keychain_generic", "macos");
  assert.equal(kcMac.isEphemeral, false);
  assert.equal(kcMac.submitLabel, "安全保存至系统钥匙串");
  assert.match(kcMac.privacyBanner, /系统钥匙串直存/);

  const kcWin = getSecretInputCopy("keychain_generic", "windows");
  assert.equal(kcWin.submitLabel, "安全保存至系统凭据库");
  assert.match(kcWin.privacyBanner, /系统凭据库直存/);
  assert.doesNotMatch(kcWin.submitLabel, /钥匙串/);

  const toolCopy = getSecretInputCopy("tool_secret", "macos");
  assert.equal(toolCopy.submitLabel, "安全保存凭据");
  assert.match(toolCopy.privacyBanner, /本机加密直存/);
  assert.equal(toolCopy.resolvedLabel, "已安全保存至工具密钥库");

  const mcpCopy = getSecretInputCopy("mcp_secret", "windows");
  assert.equal(mcpCopy.submitLabel, "安全保存凭据");
  assert.equal(mcpCopy.resolvedLabel, "已安全保存至 MCP 密钥库");

  const connCopy = getSecretInputCopy("connector_secret", "macos");
  assert.equal(connCopy.submitLabel, "安全保存凭据");
  assert.equal(connCopy.resolvedLabel, "已安全保存至连接器密钥库");

  const ephApproval = makeApproval({
    id: "ap-secret-ephemeral",
    actionKind: "secret_input",
    title: "再试一次旧 Bowong 签名钥匙串",
    summary: "请输入解锁密码。",
    detail: {
      desktopOnly: true,
      target: {
        kind: "ephemeral_secret",
        purpose: "解锁旧 Bowong 签名钥匙串",
        ttlSeconds: 600,
      },
      fields: [{ id: "legacy_bowong_keychain_password", label: "解锁密码" }],
    },
  });
  const ephMeta = extractApprovalDetailSummary(ephApproval);
  assert.equal(ephMeta.secretInput?.targetKind, "ephemeral_secret");
  assert.equal(ephMeta.secretInput?.purpose, "解锁旧 Bowong 签名钥匙串");
  assert.equal(ephMeta.secretInput?.ttlSeconds, 600);
  assert.match(ephMeta.secretInput?.targetSummary ?? "", /临时安全文件.*10 分钟后自动销毁/);
  assert.match(formatApprovalTabLabel(ephApproval).tabLabel, /解锁旧 Bowong/);

  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { dirname, join } = await import("node:path");
  const here = dirname(fileURLToPath(import.meta.url));
  const secretFormSrc = readFileSync(join(here, "../panels/SecretBlindInputForm.tsx"), "utf8");
  const toolHostSrc = readFileSync(join(here, "../a2ui/ToolPanelHost.tsx"), "utf8");
  const inboxSrc = readFileSync(join(here, "../panels/InboxView.tsx"), "utf8");
  assert.doesNotMatch(secretFormSrc, /安全保存至本机钥匙串|本机钥匙串直存/);
  assert.doesNotMatch(toolHostSrc, /已安全保存至本机钥匙串|本机钥匙串直存/);
  assert.doesNotMatch(inboxSrc, /已安全保存至本机钥匙串/);
  assert.match(secretFormSrc, /getSecretInputCopy/);
});

test("normalizeApprovalRequests backfills id from cloud approvalId and ensures detail object", () => {
  const normalized = normalizeApprovalRequests([
    {
      approvalId: "appr_cloud_42",
      channelId: "channel:general",
      agentId: "agent:chief",
      actionKind: "destructive_command",
      title: "执行构建命令",
      summary: "npm run build",
      status: "pending",
      createdAt: 1234,
    },
    {
      id: "appr_local_1",
      channelId: "channel:general",
      agentId: "agent:chief",
      actionKind: "plan_approval",
      title: "确认方案",
      detail: { planId: "p1" },
      status: "pending",
      createdAt: 1235,
    },
  ]);

  assert.equal(normalized.length, 2);
  assert.equal(normalized[0]?.id, "appr_cloud_42");
  assert.deepEqual(normalized[0]?.detail, {});
  assert.equal(normalized[1]?.id, "appr_local_1");
  assert.deepEqual(normalized[1]?.detail, { planId: "p1" });
});

test("pickRemoteApproveOptionId never selects destructive option at index 0 and pickRemoteRejectOptionId picks matching reject option", () => {
  const options = [
    { id: "decline", label: "拒绝", tone: "destructive" },
    { id: "accept_session", label: "本会话放行", tone: "default" },
    { id: "accept", label: "允许本次", tone: "primary" },
  ];
  assert.equal(pickRemoteApproveOptionId(options), "accept");
  assert.equal(pickRemoteRejectOptionId(options), "decline");

  const withRecommended = [
    { id: "cancel", label: "取消", tone: "destructive" },
    { id: "opt_a", label: "方案 A", tone: "default" },
    { id: "opt_b", label: "方案 B", tone: "default", recommended: true },
  ];
  assert.equal(pickRemoteApproveOptionId(withRecommended), "opt_b");
  assert.equal(pickRemoteRejectOptionId(withRecommended), "cancel");

  assert.equal(pickRemoteApproveOptionId(undefined), undefined);
  assert.equal(pickRemoteRejectOptionId(undefined), "cancel");
});

test("owner_escalation unifies all decisions as options + built-in Other and formats resolved labels accurately", async () => {
  const simpleDecision = makeApproval({
    id: "ap-simple-decision",
    actionKind: "owner_escalation",
    title: "是否允许隔离预发配置？",
    summary: "确认变更范围。",
    options: [
      { id: "iso_only", label: "仅允许隔离预发", description: "限原项目实测", tone: "primary", recommended: true },
      { id: "reject", label: "暂不采用", description: "先不执行", tone: "destructive" },
    ],
    detail: { questionKind: "judgment" },
  });
  const meta = extractApprovalDetailSummary(simpleDecision);
  assert.equal(meta.supportsCustomDecision, true);
  assert.equal(meta.shouldRenderChoiceList, true);

  // Even a compact owner_escalation without descriptions uses the unified choice list + Other card
  const minimalDecision = makeApproval({
    id: "ap-minimal-decision",
    actionKind: "owner_escalation",
    title: "是否继续发布？",
    summary: "确认发布动作。",
    options: [
      { id: "yes", label: "继续发布" },
      { id: "no", label: "暂缓", tone: "destructive" },
    ],
    detail: {},
  });
  assert.equal(extractApprovalDetailSummary(minimalDecision).shouldRenderChoiceList, true);
  assert.equal(extractApprovalDetailSummary(minimalDecision).supportsCustomDecision, true);

  // formatResolvedApprovalOptionLabel handles custom_input and distinguishes external_send reject vs generic reject
  assert.equal(
    formatResolvedApprovalOptionLabel({ ...simpleDecision, chosenOptionId: CUSTOM_DECISION_OPTION_ID }),
    "自定义拍板指示",
  );
  assert.equal(
    formatResolvedApprovalOptionLabel({
      actionKind: "owner_escalation",
      chosenOptionId: "reject",
      options: [],
      detail: {},
    }),
    "暂不采用",
  );
  assert.equal(
    formatResolvedApprovalOptionLabel({
      actionKind: "external_send",
      chosenOptionId: "reject",
      options: [],
      detail: {},
    }),
    "取消发送",
  );

  // Structural guarantees: both desktop surfaces share the choice list, no exam-type questionKind badge,
  // DecisionCard surfaces inline errors, SecretBlindInputForm keeps non-overlapping scrollable body + footer.
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { dirname, join } = await import("node:path");
  const here = dirname(fileURLToPath(import.meta.url));
  const dockSrc = readFileSync(join(here, "../panels/ComposerApprovalDock.tsx"), "utf8");
  const paperclipSrc = readFileSync(join(here, "../panels/PaperclipViews.tsx"), "utf8");
  const secretFormSrc = readFileSync(join(here, "../panels/SecretBlindInputForm.tsx"), "utf8");
  const inboxSrc = readFileSync(join(here, "../panels/InboxView.tsx"), "utf8");
  const railCss = readFileSync(join(here, "../panels/styles/desk-workbench-and-rail.css"), "utf8");

  const choicesSrc = readFileSync(join(here, "../panels/DecisionChoices.tsx"), "utf8");

  assert.match(dockSrc, /pp-approval-dock-choices/);
  assert.match(dockSrc, /<DecisionChoices/);
  assert.match(dockSrc, /CUSTOM_DECISION_OPTION_ID/);
  assert.match(choicesSrc, /createImeCompositionGuard/);
  assert.match(choicesSrc, /DECLINE_PROPOSALS_OPTION_ID/);
  assert.match(choicesSrc, /busyOptionId === option\.id/);
  assert.doesNotMatch(dockSrc, /questionKindLabel/);

  assert.match(paperclipSrc, /<DecisionChoices/);
  assert.match(paperclipSrc, /CUSTOM_DECISION_OPTION_ID/);
  assert.match(paperclipSrc, /pp-decision-card-error/);
  assert.doesNotMatch(paperclipSrc, /questionKindLabel/);

  assert.match(secretFormSrc, /createImeCompositionGuard/);
  assert.match(secretFormSrc, /pp-secret-progress/);
  assert.match(secretFormSrc, /pp-secret-body/);
  assert.match(secretFormSrc, /pp-secret-footer/);
  assert.match(railCss, /\.pp-approval-dock-panel\[data-secret="true"\]\s+\.pp-secret-body\s*\{[^}]*overflow-y:\s*auto;/);
  assert.match(railCss, /\.pp-approval-dock-panel\[data-secret="true"\]\s+\.pp-secret-footer\s*\{[^}]*border-top:/);
  assert.match(railCss, /\.pp-approval-dock-choices\s*\{[^}]*overflow-y:\s*auto;/);
  assert.match(inboxSrc, /formatResolvedApprovalOptionLabel/);
  assert.match(inboxSrc, /isCustomDecisionOptionId/);
});

test("side-chat approvals are excluded from Partner Chat counts and resolve to parent task side_chat source", () => {
  const sideChatApproval = makeApproval({
    id: "ap-side-1",
    channelId: "sidechat:aabbccddeeff",
    agentId: "agent:hey",
    detail: {
      sideChatParentTaskId: "matter-7",
      sideChatChannelTitle: "排查扣费明细",
    },
  });
  const directApproval = makeApproval({
    id: "ap-direct-1",
    channelId: "channel:direct:hey",
    agentId: "agent:hey",
  });

  // Partner nav counts must NEVER include side-chat approvals
  const counts = countPendingChatApprovalsByChannel([sideChatApproval, directApproval]);
  assert.equal(counts.get("sidechat:aabbccddeeff"), undefined);
  assert.equal(counts.get("channel:direct:hey"), 1);

  const agentsById = new Map([["agent:hey", { id: "agent:hey", name: "Hey 研发" }]]);
  const channelsById = new Map([
    ["channel:direct:hey", { id: "channel:direct:hey", kind: "direct", title: "Hey 研发", primaryAgentId: "agent:hey" }],
  ]);
  const mattersById = new Map([
    ["matter-7", { task: { id: "matter-7", title: "现在，把那个7天免费额度的，去了吧" }, ownerAgentId: "agent:hey" }],
  ]);
  const ctx = {
    channelsById,
    externalChannelLinksById: new Map(),
    mattersById,
    agentsById,
  };

  // Even when bundle.channels omits sidechat:*, detail.sideChatParentTaskId resolves cleanly to side_chat
  const source = resolveInboxItemSource(
    {
      kind: "decision",
      channelId: "sidechat:aabbccddeeff",
      agentId: "agent:hey",
      approval: sideChatApproval,
    },
    ctx,
  );
  assert.equal(source.kind, "side_chat");
  assert.equal(source.typeLabel, "侧边对话");
  assert.equal(source.fullLabel, "侧边对话 · 现在，把那个7天免费额度的，去了吧");
  assert.equal(source.actionLabel, "前往侧边对话");
  assert.deepEqual(source.target, {
    type: "task",
    rootTaskId: "matter-7",
    sideChatChannelId: "sidechat:aabbccddeeff",
    approvalId: "ap-side-1",
  });

  // Legacy side-chat approvals without detail.sideChatParentTaskId still resolve via sideChatChannels map
  const legacyApproval = makeApproval({
    id: "ap-side-legacy",
    channelId: "sidechat:112233445566",
    agentId: "agent:hey",
    detail: {},
  });
  const ctxWithSideChat = {
    ...ctx,
    channelsById: new Map([
      ...channelsById,
      ["sidechat:112233445566", { id: "sidechat:112233445566", kind: "direct", parentTaskId: "matter-7", title: "旧侧边对话", primaryAgentId: "agent:hey" }],
    ]),
  };
  const legacySource = resolveInboxItemSource(
    {
      kind: "decision",
      channelId: "sidechat:112233445566",
      agentId: "agent:hey",
      approval: legacyApproval,
    },
    ctxWithSideChat,
  );
  assert.equal(legacySource.kind, "side_chat");
  assert.deepEqual(legacySource.target, {
    type: "task",
    rootTaskId: "matter-7",
    sideChatChannelId: "sidechat:112233445566",
    approvalId: "ap-side-legacy",
  });
});

test("recovery escalation cards disable rememberPreference and redundant custom decision input", () => {
  const newRecoveryCard = makeApproval({
    id: "ap-rec-new",
    actionKind: "owner_escalation",
    title: "子步骤「联调测试」受阻，待你确认",
    summary: "已自动排查 2 次仍未恢复",
    options: [
      { id: "retry", label: "重试该步骤", tone: "primary", recommended: true },
      { id: "skip", label: "跳过此步骤继续", tone: "default" },
      { id: "cancel", label: "结束此任务", tone: "destructive" },
    ],
    detail: { recoveryEscalation: true, failedTaskId: "task-sub-1" },
  });
  const newSummary = extractApprovalDetailSummary(newRecoveryCard);
  assert.equal(newSummary.canRememberPreference, false);
  assert.equal(newSummary.supportsCustomDecision, false);

  // Legacy persisted recovery cards already in user DB also drop rememberPreference & custom box
  const legacyRecoveryCard = makeApproval({
    id: "ap-rec-legacy",
    actionKind: "owner_escalation",
    title: "执行受阻，待你拍板",
    summary: "本地 CLI 执行失败: workspace routing discovery timed out",
    options: [
      { id: "retry", label: "补充要求后重试", tone: "primary", recommended: true },
      { id: "cancel", label: "终止此事项", tone: "destructive" },
    ],
    detail: { rootTaskId: "matter-1", failedTaskId: "matter-1", questionKind: "choice" },
  });
  const legacySummary = extractApprovalDetailSummary(legacyRecoveryCard);
  assert.equal(legacySummary.canRememberPreference, false);
  assert.equal(legacySummary.supportsCustomDecision, false);
});




