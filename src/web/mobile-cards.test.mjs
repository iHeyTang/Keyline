import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { createElement as h } from "react";
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server";

// Exercise react-markdown, the lazy mobile host and the real shared card renderer together.
const bundle = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL(".", import.meta.url)),
    contents: `
      export { MobileCardInteraction, MobileCardWorkspace } from "./mobile/mobile-card-context.ts";
      export { MobileMarkdown } from "./mobile/MobilePrimitives.tsx";
      export { MobileApprovalCard, MobileApprovalDeck } from "./mobile/MobileApprovalCard.tsx";
      export { MobileTasksTab } from "./mobile/MobileTasksTab.tsx";
      export { MobilePartnersTab } from "./mobile/MobilePartnersTab.tsx";
      export { MobileMatterThread } from "./mobile/MobileMatterDetail.tsx";
      export { MobilePartnerChatStream } from "./mobile/MobilePartnerChat.tsx";
      export { MobileExecutionTrace } from "./mobile/MobileExecutionTrace.tsx";
      export { MobileAsyncCommandDock, MobileQueueTray, MobileWakeupWatchDock } from "./mobile/MobileLiveDocks.tsx";
      export { MobileMatterOverviewLedger } from "./mobile/MobileMatterOverview.tsx";
      export { MobileDocumentSheet, MobileInlineDocCard, MobileThreadReceiptRow, getMobileDocStatusMeta } from "./mobile/MobileThreadExtras.tsx";
      export { isMobilePreviewableArtifact } from "./mobile/MobileArtifactPreview.tsx";
      export { mobileCardSummary, normalizeMobileNewTaskProjectId, isMobileChannelUnread } from "./mobile/mobile-helpers.ts";
      export { buildMatterThreadModel } from "../shared/matter-thread-order.ts";
      export { collectFoldedRunApprovals, groupMatterDocsByThreadEntry } from "../shared/matter-thread-presentation.ts";
      export { buildMatterThreadReceipts } from "../shared/matter-thread-receipts.ts";
      export { extractMatterQueueDockState } from "../shared/matter-queue-dock.ts";
      export { AI_ACCOUNT_LIMIT } from "../../packages/agent/service-entitlements.ts";
    `,
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  loader: { ".css": "empty", ".svg": "empty", ".png": "empty" },
  plugins: [{
    name: "mobile-markdown-ssr",
    setup(ctx) {
      ctx.onResolve({ filter: /^(react|react\/jsx-runtime|react-dom|react-markdown|remark-gfm|remend)$/ },
        ({ path }) => ({ path: import.meta.resolve(path), external: true }));
      ctx.onResolve({ filter: /agent-(diagram|chart)-renderer/ }, ({ path }) => ({ path, external: true }));
    },
  }],
});
const {
  MobileApprovalCard,
  MobileApprovalDeck,
  MobileMarkdown,
  MobileCardInteraction,
  MobileCardWorkspace,
  MobileMatterThread,
  MobilePartnerChatStream,
  MobileExecutionTrace,
  MobileAsyncCommandDock,
  MobileQueueTray,
  MobileWakeupWatchDock,
  MobileMatterOverviewLedger,
  MobileDocumentSheet,
  MobileInlineDocCard,
  MobileThreadReceiptRow,
  getMobileDocStatusMeta,
  isMobilePreviewableArtifact,
  mobileCardSummary,
  normalizeMobileNewTaskProjectId,
  isMobileChannelUnread,
  MobileTasksTab,
  MobilePartnersTab,
  buildMatterThreadModel,
  collectFoldedRunApprovals,
  groupMatterDocsByThreadEntry,
  buildMatterThreadReceipts,
  extractMatterQueueDockState,
  AI_ACCOUNT_LIMIT,
} = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

test("mobile approvals default to one send and show the actual message and attachments without a comment field", () => {
  const store = { agentsById: new Map(), bridge: { devices: [] }, workstationOnline: true };
  const approval = {
    id: "a", title: "供应商回复", actionKind: "external_send", createdAt: 100,
    summary: "已截短的摘要",
    options: [
      { id: "approve_send", label: "批准发送", tone: "primary" },
      { id: "approve_and_auto_send", label: "以后自动发送", recommended: true },
      { id: "reject", label: "取消发送", tone: "destructive" },
    ],
    detail: { endpointId: "ep", externalChatId: "chat", text: "完整正文见附件", attachments: [{ name: "报价.pdf" }, { name: "清单.csv" }] },
  };
  const html = renderToStaticMarkup(h(MobileApprovalCard, { store, approval }));
  assert.match(html, /完整正文见附件/);
  assert.match(html, /<ul[^>]*aria-label="(?:附件|Attachments)"[^>]*><li>.*报价\.pdf.*<\/li><li>.*清单\.csv.*<\/li><\/ul>/s);
  assert.doesNotMatch(html, /已截短的摘要|添加说明/);
  const choices = [...html.matchAll(/role="radio" aria-checked="(true|false)"[^>]*>(.*?)<\/button>/gs)];
  assert.equal(choices.length, 2);
  assert.equal(choices[0][1], "true");
  assert.match(choices[0][2], /批准发送/);
  assert.equal(choices[1][1], "false");
  assert.match(choices[1][2], /以后自动发送/);
  assert.match(html, /仅发送这次/);
  const standard = renderToStaticMarkup(h(MobileApprovalCard, { store, approval: {
    ...approval, actionKind: "destructive_command", options: [], detail: { command: "rm -rf tmp" },
  } }));
  assert.match(standard, /添加说明/);

  // Unified owner_escalation decision card shows recommendation + preset options + built-in Other choice
  const decisionChoice = renderToStaticMarkup(h(MobileApprovalCard, { store, approval: {
    id: "ap-m-choice",
    title: "是否隔离预发环境？",
    actionKind: "owner_escalation",
    createdAt: 100,
    summary: "确认隔离变更范围",
    options: [
      { id: "iso", label: "仅允许隔离预发", description: "限原项目实测", tone: "primary", recommended: true },
      { id: "reject", label: "暂不采用", tone: "destructive" },
    ],
    detail: { recommendation: "建议先在隔离预发验证。" },
  } }));
  assert.match(decisionChoice, /推荐建议/);
  assert.match(decisionChoice, /建议先在隔离预发验证/);
  assert.match(decisionChoice, /按自己的想法填写/);
  assert.doesNotMatch(decisionChoice, /添加说明/);

  // Even a legacy owner_escalation with empty options still surfaces the unified Other option + input
  const legacyEmpty = renderToStaticMarkup(h(MobileApprovalCard, { store, approval: {
    id: "ap-m-empty",
    title: "补充压测账号",
    actionKind: "owner_escalation",
    createdAt: 100,
    summary: "请填写测试账号",
    options: [],
    detail: {},
  } }));
  assert.match(legacyEmpty, /按自己的想法填写/);
  assert.match(legacyEmpty, /class="m-approval-note-input"/);
});

test("mobile task rows show the project independently of plain file summaries", () => {
  const project = { id: "campaign", name: "春季活动", color: "#0f766e" };
  const store = {
    workstationOnline: true, agentsById: new Map(), pendingApprovals: [], projects: [project],
    matters: [project.id, undefined].map((projectId, i) => ({
      task: { id: String(i), title: "准备素材", projectId, status: "completed", updatedAt: 10 },
      disposition: "needs_action", matterPhase: "completed", pendingDecisionCount: 0,
      latestDeliverable: { kind: "artifact", id: "file", name: "图册.html" },
    })),
  };
  const html = renderToStaticMarkup(h(MobileTasksTab, { store }));
  // Project opens a dialog, independently of which task status is selected.
  assert.match(html, /aria-haspopup="dialog"[^>]*>.*role="tablist"/);
  assert.doesNotMatch(html.split('role="tablist"')[1].split('</div>')[0], /aria-haspopup="dialog"/);
  assert.equal(html.match(/class="task-project-label"/g)?.length, 1);
  assert.match(html, /class="m-task-owner"><span class="task-project-label"[^>]*--task-project-color:#0f766e[^>]*>春季活动<\/span>/);
  assert.equal(html.match(/<p class="m-task-summary">图册\.html<\/p>/g)?.length, 2);
});

test("task rows keep a distinct summary while avoiding a repeated request", () => {
  const store = {
    workstationOnline: true, agentsById: new Map(), pendingApprovals: [], projects: [],
    matters: ["核对报价", "整理名单"].map((title, i) => ({
      task: { id: String(i), title, text: i ? "分地区整理" : title, status: "completed", updatedAt: 1 },
      disposition: "needs_action", matterPhase: "completed", pendingDecisionCount: 0,
    })),
  };
  const html = renderToStaticMarkup(h(MobileTasksTab, { store }));
  assert.equal(html.match(/核对报价/g)?.length, 1);
  assert.match(html, /<p class="m-task-summary">分地区整理<\/p>/);
});

async function render(text, props = {}) {
  const errors = [];
  const stream = await renderToReadableStream(
    h(MobileCardInteraction.Provider, { value: { onPrefillPrompt: () => {} } },
      h(MobileMarkdown, { text, ...props })),
    { onError: error => errors.push(String(error)) },
  );
  await stream.allReady;
  const html = await new Response(stream).text();
  assert.deepEqual(errors, []);
  return html;
}

const fence = (value, lang = "a2ui") => ["```" + lang, JSON.stringify(value), "```"].join("\n");
const list = { type: "KeyValue", layout: "list", title: "三仓 MR 远端回读状态",
  items: [{ label: "superun-fde-ios", value: "MR !1 → main", tone: "success" }, { label: "uxa-center", value: "MR !71178" }] };
const column = { type: "Column", children: [
  list,
  { type: "TextField", autoFocus: true, value: { path: "/note" }, placeholder: "复核备注" },
  { type: "Button", label: "预填追问", action: { name: "prefill_prompt", context: { prompt: "检查 {{note}}" } } },
  { type: "Button", label: "复制", action: { name: "copy_text", context: { text: "摘要" } } },
] };

test("mobile reports render both A2UI fence names, KeyValue and nested Column without taking keyboard focus", async () => {
  const html = await render(["## MR 汇总", fence(list), fence(column, "keyline-a2ui")].join("\n\n"));
  assert.equal(html.match(/class="a2ui-kv"/g)?.length, 2);
  assert.match(html, /三仓 MR 远端回读状态/);
  assert.match(html, /MR !71178/);
  assert.match(html, /placeholder="复核备注"/);
  assert.match(html, /data-action-kind="prefill"/);
  assert.doesNotMatch(html, /autoFocus|m-md-code-card|&quot;type&quot;/i);
  assert.match(mobileCardSummary(fence(list)), /MR !71178/);
  assert.doesNotMatch(mobileCardSummary(fence(list)), /a2ui|KeyValue/);
});

test("mobile checks streaming fences before automatic Markdown completion, previews progressive A2UI, and locks earlier actions", async () => {
  // Early unclosed fragment (< 16 chars / no meaningful content) and non-a2ui rich fences stay in status state
  for (const early of ['```a2ui\n{"type":"C', '```mermaid\ngraph TD\n  A-->B']) {
    const partial = await render(early, { streaming: true });
    assert.match(partial, /role="status"/);
    assert.doesNotMatch(partial, /m-md-code-card|a2ui-root/);
  }
  // Substantive unclosed a2ui prefix progressively renders via parseStreamingA2UIBlock with streaming lock
  const open = fence(column).split("\n").slice(0, -1).join("\n");
  for (const text of [open, open.slice(0, -12)]) {
    const partial = await render(text, { streaming: true });
    assert.match(partial, /data-streaming="true"/);
    assert.match(partial, /role="status"/);
    assert.match(partial, /三仓 MR 远端回读状态/);
    assert.doesNotMatch(partial, /m-md-code-card/);
  }
  for (const props of [{ streaming: true }, { superseded: true }]) {
    const old = await render(fence(column), props);
    assert.match(old, /data-superseded="true"/);
    const buttons = old.match(/<button[^>]*>/g);
    assert.match(buttons[0], /disabled/);
    assert.doesNotMatch(buttons[1], /disabled/);
    assert.match(buttons[1], /data-action-kind="copy"/);
  }
});

test("malformed cards and ordinary code stay copyable while adjacent cards still render", async () => {
  const html = await render(["```a2ui\n{broken\n```", fence(list, "json"), fence(list)].join("\n\n"));
  assert.equal(html.match(/m-md-code-copy/g)?.length, 2);
  assert.match(html, /\{broken/);
  assert.equal(html.match(/class="a2ui-kv"/g)?.length, 1);
  assert.equal(mobileCardSummary(fence(list, "json")), fence(list, "json"));
});

test("mobile renders structured summary snippets and presents a readable tool handoff", async () => {
  const html = await render([fence({ type: "summary", title: "概况", metrics: list.items }, "keyline-card"),
    fence({ type: "Tool", toolId: "example", title: "核对工具", summary: "两项待核对" }, "a2ui-tool")].join("\n\n"));
  assert.match(html, /概况/);
  assert.match(html, /两项待核对/);
  assert.doesNotMatch(html, /m-md-code-card/);
});

test("mobile strips private suggestions in completed and streaming messages, including summaries", async () => {
  const suggestion = fence({ type: "proactive", title: "internal suggestion" }, "keyline-card");
  assert.equal(mobileCardSummary(suggestion), "");
  assert.doesNotMatch(await render(suggestion), /internal suggestion|m-md-code-card/);
  assert.doesNotMatch(await render('```keyline-card\n{"type":"proac', { streaming: true }), /proac|m-md-code-card/);
});

test("mobile markdown supports <details> disclosures and clickable keyline:// internal links", async () => {
  const md = [
    "先看结论，点 [查看任务](keyline://task/task-42) 或 [下载报告](keyline://artifact/11111111-2222-3333-4444-555555555555) 以及 [危险脚本](javascript:alert(1))。",
    "",
    "<details>",
    "<summary>展开排查明细</summary>",
    "",
    "- 第 1 项核查",
    "- 第 2 项核查",
    "</details>",
    "",
    "<details open>",
    "<summary>默认展开项</summary>",
    "",
    "已展开正文内容",
    "</details>",
  ].join("\n");
  const html = await render(md);
  assert.doesNotMatch(html, /\bnode=/);
  assert.match(html, /href="keyline:\/\/task\/task-42"[^>]*class="m-md-internal-link"/);
  assert.match(html, /href="keyline:\/\/artifact\/11111111-2222-3333-4444-555555555555"[^>]*class="m-md-internal-link"/);
  assert.doesNotMatch(html, /javascript:alert/);
  assert.match(html, /class="m-md-disclosure"/);
  assert.match(html, /aria-expanded="false"[^>]*>.*展开排查明细/s);
  assert.doesNotMatch(html, /第 1 项核查/);
  assert.match(html, /aria-expanded="true"[^>]*>.*默认展开项/s);
  assert.match(html, /已展开正文内容/);
});

test("mobile matter thread classifies synthetic wakeups, hides internal followup titles, renders subtask replies, and deduplicates approvals/artifacts", () => {
  const lead = { id: "ag_lead", name: "Hey 研发" };
  const reviewer = { id: "ag_rev", name: "superun 代码审查" };
  const store = {
    workstationOnline: true,
    agentsById: new Map([[lead.id, lead], [reviewer.id, reviewer]]),
    bridge: { devices: [] },
    downloadArtifact: () => {},
  };
  const matter = {
    task: {
      id: "task-root",
      title: "排查云控制台移动端问题",
      text: "请全面排查移动端界面漏洞",
      status: "completed",
      ownerAgentId: lead.id,
      assigneeAgentId: lead.id,
      createdAt: 1000,
      updatedAt: 9000,
      finishedAt: 2000,
      result: {
        text: "首轮排查已完成。",
        artifacts: [
          { id: "art-1", name: "report.md", mimeType: "text/markdown", size: 512, createdAt: 2000 },
          { id: "art-2", name: "report.md", mimeType: "text/markdown", size: 512, createdAt: 2001 },
        ],
      },
    },
    ownerAgentId: lead.id,
    collaboratorIds: [reviewer.id],
    matterPhase: "completed",
    disposition: "needs_action",
    bossSummary: "已更新至新版本，已自动续跑",
    pendingDecisionCount: 0,
    progressDone: 1,
    progressTotal: 1,
    subtaskCount: 1,
    artifactCount: 2,
  };
  const foldedApproval = {
    id: "ap-folded",
    taskId: "task-root",
    rootTaskId: "task-root",
    runId: "run-root",
    agentId: lead.id,
    actionKind: "destructive_command",
    title: "允许执行测试命令",
    summary: "npm test",
    detail: {},
    status: "approved",
    createdAt: 1500,
    resolvedAt: 1600,
  };
  const rawTimeline = [
    // Background command completion notification -> must become system_notice, NEVER user bubble
    {
      id: "mail-async-cmd",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "task-root",
      title: "后台命令完成通知",
      body: "【Keyline 异步后台命令完成通知】\n- 任务标签：Build web bundle（jobId: acmd_1）\n- 完整日志：/tmp/acmd_1.log",
      at: 3000,
      metadata: { triggerKind: "async_command_completed", triggerLabel: "后台命令已完成：Build web bundle" },
    },
    // Async wakeup watch trigger -> must become system_notice, NEVER user bubble
    {
      id: "mail-wakeup",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "task-root",
      title: "监听命中",
      body: "【Keyline 长周期异步唤醒通知】CI 检查已通过",
      at: 3500,
      metadata: { triggerKind: "async_wakeup_triggered", triggerLabel: "CI 监听命中，已自动续跑" },
    },
    // Genuine user follow-up -> MUST remain user bubble
    {
      id: "mail-real-user",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "task-root",
      title: "补充要求",
      body: "顺便把收尾卡片按钮居中一下",
      at: 4000,
    },
    // Running follow-up with empty body & internal title -> must NOT leak "跟进响应：..."
    {
      id: "followup-running-empty",
      kind: "followup",
      subKind: "followup_running",
      taskId: "task-f1",
      fromAgentId: lead.id,
      title: "跟进响应：排查云控制台移动端问题",
      body: "",
      at: 4100,
      metadata: { status: "running" },
    },
    // Stopped follow-up with empty body & internal title -> must show stopped status, NEVER "跟进响应：..."
    {
      id: "followup-stopped-empty",
      kind: "followup",
      subKind: "followup_stopped",
      taskId: "task-f2",
      fromAgentId: lead.id,
      title: "跟进响应：排查云控制台移动端问题",
      body: "",
      at: 4500,
      metadata: { status: "stopped" },
    },
    // Collaborator subtask_event reply -> MUST render as assistant message with full body
    {
      id: "subtask-rev-1",
      kind: "subtask_event",
      subKind: "review_completed",
      taskId: "task-sub-1",
      fromAgentId: reviewer.id,
      title: "代码复核结论",
      body: "已核对 6 项 P0 修复，未发现回归风险。",
      at: 5000,
      metadata: { status: "completed", taskKind: "review" },
    },
    // Resolved in-run approval folded into root run -> must be hidden
    {
      id: "decision:ap-folded",
      kind: "decision",
      subKind: "approved",
      taskId: "task-root",
      title: "允许执行测试命令",
      body: "",
      at: 1600,
      metadata: { approvalId: "ap-folded", actionKind: "destructive_command" },
    },
    // Queued follow-up + paired mail -> extracted to queueDock, NEVER shown as "等待上线" user bubble
    {
      id: "mail-queued-user",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "task-root",
      title: "排队消息",
      body: "完成后顺便跑一下 build:web",
      at: 6000,
      metadata: { followupTaskId: "task-f-queued" },
    },
    {
      id: "followup-queued-1",
      kind: "followup",
      subKind: "followup_queued",
      taskId: "task-f-queued",
      fromAgentId: lead.id,
      title: "跟进响应：排查云控制台移动端问题",
      body: "",
      at: 6001,
      metadata: { status: "queued" },
    },
  ];
  const runsByTask = {
    "task-root": { runId: "run-root", taskId: "task-root", agentId: lead.id, status: "completed", startedAt: 1000, updatedAt: 2000, finishedAt: 2000, tools: [], cliLogCount: 0 },
  };
  const queueDock = extractMatterQueueDockState({ timeline: rawTimeline, runsByTask });
  assert.equal(queueDock.queuedItems.length, 1);
  assert.equal(queueDock.queuedItems[0].displaySummary, "完成后顺便跑一下 build:web");

  const threadModel = buildMatterThreadModel({ matter, timeline: queueDock.visibleTimeline, runsByTask, includeRoot: true });
  const foldedApprovals = collectFoldedRunApprovals({
    matter,
    decisions: [foldedApproval],
    runsByTask,
    timeline: queueDock.visibleTimeline,
    hasRenderedRootTurn: true,
  });
  const presentationCtx = {
    rootTaskId: matter.task.id,
    matterTitle: matter.task.title,
    decisions: [foldedApproval],
    timeline: queueDock.visibleTimeline,
    foldedDecisionIds: foldedApprovals.foldedDecisionIds,
    agentsById: store.agentsById,
  };
  const xray = {
    matter,
    timeline: rawTimeline,
    runsByTask,
    decisions: [foldedApproval],
    artifacts: matter.task.result.artifacts,
    inputArtifacts: [],
    documents: [],
    subtasks: [],
  };
  const html = renderToStaticMarkup(
    h(MobileCardWorkspace.Provider, { value: { agents: [lead, reviewer], matters: [matter], onOpenLink: () => {} } },
      h(MobileMatterThread, {
        taskId: matter.task.id,
        matter,
        xray,
        threadModel,
        presentationCtx,
        inputArtifactsById: new Map(),
        artifactsById: new Map(matter.task.result.artifacts.map((a) => [a.id, a])),
        pendingDecisions: [],
        interactionState: "needs_review",
        queued: false,
        isRunning: false,
        summary: matter.bossSummary,
        store,
      })),
  );

  // 1. Background command & wakeup are rendered as system notices, NEVER inside .m-bubble-user
  assert.match(html, /class="m-sys-notice"[^>]*>.*后台命令已完成：Build web bundle/s);
  assert.match(html, /class="m-sys-notice"[^>]*>.*CI 监听命中，已自动续跑/s);
  const userBubbles = [...html.matchAll(/class="m-bubble-user">([\s\S]*?)<\/div>/g)].map((m) => m[1]);
  assert.equal(userBubbles.length, 2, "only the root prompt and genuine user follow-up should be user bubbles");
  assert.match(userBubbles[0], /请全面排查移动端界面漏洞/);
  assert.match(userBubbles[1], /顺便把收尾卡片按钮居中一下/);
  assert.doesNotMatch(userBubbles.join("\n"), /异步后台命令|长周期异步唤醒|等待上线|跟进响应/);

  // 2. Internal "跟进响应：..." title NEVER leaks anywhere in the rendered thread
  assert.doesNotMatch(html, /跟进响应：排查云控制台移动端问题/);
  assert.doesNotMatch(html, /等待上线/);
  assert.match(html, /正在处理中…/);

  // 3. Subtask / review reply renders as assistant message with full body and reviewer name
  assert.match(html, /superun 代码审查/);
  assert.match(html, /已核对 6 项 P0 修复，未发现回归风险。/);

  // 4. Folded in-run approval is not duplicated in thread, and duplicate report.md collapses to 1 chip
  assert.doesNotMatch(html, /允许执行测试命令/);
  assert.equal(html.match(/report\.md/g)?.length, 1);
});

test("mobile partner chat renders generic failed, interrupted, and stopped run recovery cards with retry actions", () => {
  const agent = { id: "ag_1", name: "Hey 研发" };
  const store = {
    workstationOnline: true,
    agentsById: new Map([[agent.id, agent]]),
    downloadArtifact: () => {},
  };
  const target = { channelId: "ch_1", agentId: agent.id, title: agent.name };

  for (const scenario of [
    { status: "failed", error: "network_error: socket hang up", expectTitle: /网络连接异常/, expectBtn: /继续重试/ },
    { status: "interrupted", error: "应用关闭或重启", expectTitle: /本次运行已中断/, expectBtn: /继续运行/ },
    { status: "stopped", error: "", expectTitle: /已停止/, expectBtn: /重试/ },
    { status: "failed", error: AI_ACCOUNT_LIMIT, expectTitle: /剩余额度不足/, expectBtn: /继续重试/ },
    { status: "failed", error: "unexpected crash 500", expectTitle: /本次运行未能完成/, expectBtn: /继续重试/ },
  ]) {
    const run = {
      id: `run-${scenario.status}`,
      status: scenario.status,
      error: scenario.error,
      createdAt: 1000,
      updatedAt: 2000,
      tools: [],
      artifacts: [],
    };
    const messages = [
      { id: "m1", runId: run.id, role: "user", text: "帮我检查构建状态", attachments: [], createdAt: 1000, channelId: target.channelId },
    ];
    const html = renderToStaticMarkup(
      h(MobilePartnerChatStream, {
        target,
        agent,
        store,
        messages,
        runsById: new Map([[run.id, run]]),
        latestRun: run,
        latestRunId: run.id,
        activeRuns: [],
        channelApprovals: [],
        isRunning: false,
        hasOptimistic: false,
        onRecoverRun: () => {},
      }),
    );
    assert.match(html, /class="m-recovery-card/);
    assert.match(html, scenario.expectTitle);
    assert.match(html, scenario.expectBtn);
  }
});

test("mobile user messages parse protocol directives, external origins, and scope root vs follow-up attachments", () => {
  const lead = { id: "ag_lead", name: "Hey 研发", slug: "hey-dev" };
  const store = {
    workstationOnline: true,
    agents: [lead],
    agentsById: new Map([[lead.id, lead]]),
    bridge: { devices: [] },
    downloadArtifact: () => {},
  };
  const rootAtt = { id: "att-root", name: "spec.pdf", mimeType: "application/pdf", size: 2048, createdAt: 1000 };
  const followupAtt = { id: "att-f1", name: "patch.diff", mimeType: "text/plain", size: 512, createdAt: 2000 };
  const matter = {
    task: {
      id: "task-p1-msg",
      title: "验证协议标记与附件隔离",
      text: "[指令 /plan：制定方案]\n[调用技能：systematic-debugging]\n请 @Hey 研发 查看方案\n[附件：spec.pdf]",
      attachmentIds: [rootAtt.id],
      status: "completed",
      ownerAgentId: lead.id,
      createdAt: 1000,
      updatedAt: 3000,
    },
    ownerAgentId: lead.id,
    collaboratorIds: [],
    matterPhase: "completed",
    disposition: "needs_action",
    bossSummary: "",
    pendingDecisionCount: 0,
    progressDone: 0,
    progressTotal: 0,
    subtaskCount: 0,
    artifactCount: 0,
  };
  const timeline = [
    {
      id: "mail-f1",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: matter.task.id,
      title: "追问",
      body: "[参考文档：mobile-audit.md (docId: doc-1)]\n补充这份补丁\n[附件：patch.diff]",
      artifactIds: [followupAtt.id],
      at: 2000,
    },
    {
      id: "mail-f2-names",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: matter.task.id,
      title: "追问2",
      body: "再核对一下截图",
      metadata: { attachmentNames: ["ios-safari.png"] },
      at: 2500,
    },
  ];
  const xray = {
    matter,
    timeline,
    runsByTask: {},
    decisions: [],
    artifacts: [],
    inputArtifacts: [rootAtt, followupAtt],
    documents: [],
    subtasks: [],
  };
  const threadModel = buildMatterThreadModel({ matter, timeline, runsByTask: {}, includeRoot: true });
  const html = renderToStaticMarkup(
    h(MobileCardWorkspace.Provider, { value: { agents: [lead], matters: [matter], onOpenLink: () => {} } },
      h(MobileMatterThread, {
        taskId: matter.task.id,
        matter,
        xray,
        threadModel,
        presentationCtx: { rootTaskId: matter.task.id, timeline, agentsById: store.agentsById },
        inputArtifactsById: new Map([[rootAtt.id, rootAtt], [followupAtt.id, followupAtt]]),
        artifactsById: new Map([[rootAtt.id, rootAtt], [followupAtt.id, followupAtt]]),
        pendingDecisions: [],
        interactionState: "needs_review",
        queued: false,
        isRunning: false,
        summary: "",
        store,
      })),
  );

  // Directives render as structured chips and raw [指令 /...] / [附件：...] markers are stripped from visible text
  const visibleText = html.replace(/<[^>]+>/g, " ");
  assert.match(html, /class="m-user-directive-chip"[^>]*data-kind="command"/);
  assert.match(html, /class="m-user-directive-chip"[^>]*data-kind="skill"/);
  assert.match(html, /class="m-user-directive-chip"[^>]*data-kind="doc"/);
  assert.match(html, /systematic-debugging/);
  assert.match(html, /mobile-audit\.md/);
  assert.doesNotMatch(visibleText, /\[指令 \/plan|\[调用技能：|\[参考文档：|docId:|\[附件：spec\.pdf\]|\[附件：patch\.diff\]/);
  assert.doesNotMatch(html, /\[附件：spec\.pdf\]|\[附件：patch\.diff\]/);
  // Root attachment appears ONLY once (not polluted by followupAtt), and fallback attachmentNames renders
  assert.equal(html.match(/spec\.pdf/g)?.length, 1);
  assert.equal(html.match(/patch\.diff/g)?.length, 1);
  assert.match(html, /ios-safari\.png/);
});

test("mobile partner chat parses external origin badges and renders run artifacts, docs, and spawned matters", () => {
  const agent = { id: "ag_1", name: "Hey 研发", slug: "hey-dev" };
  const store = {
    workstationOnline: true,
    agents: [agent],
    agentsById: new Map([[agent.id, agent]]),
    downloadArtifact: () => {},
  };
  const target = { channelId: "ch_ext", agentId: agent.id, title: agent.name };
  const run = {
    id: "run-p1",
    status: "completed",
    createdAt: 1000,
    updatedAt: 2000,
    tools: [],
    artifacts: [
      { id: "art-run-1", name: "audit-bundle.zip", mimeType: "application/zip", size: 4096, createdAt: 2000 },
    ],
  };
  const doc = {
    id: "doc-p1",
    docKey: "plan",
    title: "P1 实施方案",
    kind: "plan",
    format: "markdown",
    content: "# Plan",
    status: "draft",
    currentRevision: 2,
    sourceRunId: run.id,
    createdAt: 1900,
    updatedAt: 1950,
  };
  const spawnedMatter = {
    task: {
      id: "task-spawn-1",
      title: "落地 P1 移动端修复",
      text: "执行 P1",
      status: "running",
      sourceRunId: run.id,
      ownerAgentId: agent.id,
      createdAt: 1800,
      updatedAt: 1990,
    },
    ownerAgentId: agent.id,
    collaboratorIds: [],
    matterPhase: "running",
    disposition: "in_progress",
    bossSummary: "正在推进第二批修复",
    pendingDecisionCount: 0,
    progressDone: 1,
    progressTotal: 3,
    subtaskCount: 3,
    artifactCount: 0,
  };
  const messages = [
    {
      id: "m-ext-u",
      runId: run.id,
      role: "user",
      text: "[飞书 · 研发讨论群 · 发送者: 阿明]\n帮我整理一份 P1 方案并拉起任务",
      attachments: [],
      createdAt: 1000,
      channelId: target.channelId,
    },
    {
      id: "m-ext-a",
      runId: run.id,
      role: "assistant",
      text: "方案已写好，任务也已同步派发。",
      attachments: [],
      createdAt: 2000,
      channelId: target.channelId,
    },
  ];

  const html = renderToStaticMarkup(
    h(MobilePartnerChatStream, {
      target,
      agent,
      store,
      messages,
      runsById: new Map([[run.id, run]]),
      runDocsByRunId: new Map([[run.id, [doc]]]),
      runMattersByRunId: new Map([[run.id, [spawnedMatter]]]),
      latestRun: run,
      latestRunId: run.id,
      activeRuns: [],
      channelApprovals: [],
      isRunning: false,
      hasOptimistic: false,
      onOpenDocument: () => {},
      onOpenMatter: () => {},
    }),
  );

  // External origin pill parsed cleanly without leaking raw bracket prefix
  assert.match(html, /class="m-origin-pill"/);
  assert.match(html, /研发讨论群/);
  assert.match(html, /阿明/);
  assert.doesNotMatch(html, /\[飞书 · 研发讨论群/);
  // Run docs, spawned matters, and run artifacts all render
  assert.match(html, /P1 实施方案/);
  assert.match(html, /v2/);
  assert.match(html, /落地 P1 移动端修复/);
  assert.match(html, /子任务 1\/3/);
  assert.match(html, /audit-bundle\.zip/);
});

test("mobile live docks render interactive queue tray, active async commands, and wakeup watches", () => {
  const agent = { id: "ag_1", name: "Hey 研发" };
  const queueHtml = renderToStaticMarkup(h(MobileQueueTray, {
    items: [
      {
        taskId: "f-1",
        followupItemId: "tl-1",
        text: "顺便检查 Safari 键盘弹起",
        rawText: "顺便检查 Safari 键盘弹起",
        displaySummary: "顺便检查 Safari 键盘弹起",
        attachments: [],
        attachmentNames: ["keyboard.png"],
        createdAt: 1000,
        interveningAgentId: agent.id,
        isSynthetic: false,
        canRestoreToComposer: true,
      },
      {
        taskId: "f-2",
        followupItemId: "tl-2",
        text: "后台命令完成",
        rawText: "【Keyline 异步后台命令完成通知】...",
        displaySummary: "Run UI tests",
        sourceBadge: { label: "命令完成", tone: "accent" },
        metaHint: "耗时 12s",
        attachments: [],
        attachmentNames: [],
        createdAt: 2000,
        isSynthetic: true,
        canRestoreToComposer: false,
      },
    ],
    agentsById: new Map([[agent.id, agent]]),
    workstationOnline: true,
    onPrioritize: () => {},
    onEditItem: () => {},
    onCancel: () => {},
  }));
  assert.match(queueHtml, /待发队列 \(2\)/);
  assert.match(queueHtml, /@Hey 研发/);
  assert.match(queueHtml, /keyboard\.png/);
  assert.match(queueHtml, /立即发送/);
  assert.match(queueHtml, /回填编辑/);
  assert.match(queueHtml, /立即续跑/);
  assert.match(queueHtml, /取消排队/);

  const asyncHtml = renderToStaticMarkup(h(MobileAsyncCommandDock, {
    commands: [{
      jobId: "acmd_99",
      label: "npm run build:web",
      command: "npm run build:web",
      cwd: "/repo",
      agentId: agent.id,
      channelId: "ch_1",
      startedAt: Date.now() - 8_000,
      timeoutSec: 300,
      logPath: "/tmp/acmd_99.log",
      outputBytes: 1024,
      wakeOnComplete: true,
    }],
    partnerName: agent.name,
    workstationOnline: true,
    onCancelCommand: () => {},
    onFetchStatus: async () => null,
  }));
  assert.match(asyncHtml, /class="m-live-dock is-async-cmd"/);
  assert.match(asyncHtml, /npm run build:web/);
  assert.match(asyncHtml, /完成后自动唤醒Hey 研发/);

  const watchHtml = renderToStaticMarkup(h(MobileWakeupWatchDock, {
    watches: [{
      watchId: "watch_1",
      kind: "http_poll",
      status: "active",
      label: "等待 CI 绿灯",
      agentId: agent.id,
      targetAgentId: agent.id,
      channelId: "ch_1",
      maxTriggers: 1,
      triggerCount: 0,
      checkCount: 3,
      consecutiveErrors: 0,
      maxConsecutiveErrors: 5,
      nextCheckAt: Date.now() + 45_000,
      onTimeout: "wake",
      cancelGroupOnTrigger: false,
      wakePrompt: "CI 已通过，继续发布",
      configSummary: "GET https://ci.example/status",
      createdAt: Date.now() - 120_000,
      updatedAt: Date.now() - 15_000,
    }],
    partnerName: agent.name,
    workstationOnline: true,
    onCheckWatchNow: async () => null,
    onTriggerWatchNow: () => {},
    onCancelWatch: () => {},
  }));
  assert.match(watchHtml, /class="m-live-dock is-wakeup-watch"/);
  assert.match(watchHtml, /等待 CI 绿灯/);
  assert.match(watchHtml, /立即检测/);
});

test("mobile rich blocks render Grid, Drawer, Select, CheckboxGroup, RadioGroup, Slider, JsonTree, DiffView, and CodeBlock safely", async () => {
  const richSurface = {
    type: "Column",
    children: [
      {
        type: "Grid",
        columns: 3,
        children: [
          { type: "Badge", label: "项 1", tone: "ok" },
          { type: "Badge", label: "项 2", tone: "warn" },
          { type: "Badge", label: "项 3", tone: "accent" },
        ],
      },
      {
        type: "Select",
        label: "目标环境",
        showLabel: true,
        searchable: true,
        multiple: true,
        values: { path: "/envs" },
        options: [{ value: "dev", label: "开发" }, { value: "prod", label: "生产" }],
        changeAction: { name: "send_prompt", context: { prompt: "should-strip" } },
      },
      {
        type: "CheckboxGroup",
        label: "验收范围",
        values: { path: "/checks" },
        options: [{ value: "ios", label: "iOS Safari" }, { value: "android", label: "Android PWA" }],
        changeAction: { name: "send_prompt", context: { prompt: "should-strip" } },
      },
      {
        type: "RadioGroup",
        label: "发布策略",
        value: { path: "/mode" },
        options: [{ value: "canary", label: "灰度" }, { value: "full", label: "全量" }],
        changeAction: { name: "send_prompt", context: { prompt: "should-strip" } },
      },
      {
        type: "Slider",
        label: "并发数",
        value: { path: "/conc" },
        min: 1,
        max: 8,
        unit: "x",
        changeAction: { name: "send_prompt", context: { prompt: "should-strip" } },
      },
      { type: "JsonTree", data: { status: "ok", items: [1, 2] }, rootLabel: "payload" },
      { type: "DiffView", before: "line A\nline B", after: "line A\nline C", mode: "side-by-side" },
      { type: "DiffView", before: "alpha\nbeta", after: "alpha\ngamma", beforeLabel: "旧", afterLabel: "新" },
      { type: "CodeBlock", language: "ts", title: "示例", code: "export const ok = true;" },
      {
        type: "Drawer",
        open: true,
        title: "明细抽屉",
        side: "right",
        closeAction: { name: "send_prompt", context: { prompt: "should-strip" } },
        children: [{ type: "Text", text: "抽屉正文内容" }],
      },
    ],
  };

  const html = await render(fence(richSurface));
  assert.match(html, /class="a2ui-grid/);
  assert.match(html, /class="a2ui-select-trigger"/);
  assert.match(html, /iOS Safari/);
  assert.match(html, /Android PWA/);
  assert.match(html, /灰度/);
  assert.match(html, /class="a2ui-slider-input"/);
  assert.match(html, /class="a2ui-json-tree"/);
  // Static side-by-side DiffView switches to unified layout on mobile for narrow readability
  assert.match(html, /class="a2ui-diff-uni-line"/);
  assert.doesNotMatch(html, /class="a2ui-diff-side-table"/);
  // Bare auto DiffView on mobile defaults to unified while keeping the built-in mode switcher
  assert.match(html, /class="a2ui-diff-head"/);
  assert.match(html, /class="a2ui-diff-mode-switch"/);
  assert.match(html, /data-mode="unified" aria-pressed="true"/);

  // Explicit side-by-side with allowModeSwitch=true preserves requested initial split mode on mobile
  const explicitSwitchSplitHtml = await render(fence({
    type: "DiffView",
    before: "old 1\nold 2",
    after: "new 1\nold 2",
    mode: "side-by-side",
    allowModeSwitch: true,
  }));
  assert.match(explicitSwitchSplitHtml, /class="a2ui-diff"[^>]*data-mode="side-by-side"/);
  assert.match(explicitSwitchSplitHtml, /class="a2ui-diff-side-table"/);
  assert.match(explicitSwitchSplitHtml, /class="a2ui-diff-mode-switch"/);
  assert.match(html, /class="a2ui-codeblock"/);
  // Drawer forced to bottom presentation on mobile
  assert.match(html, /class="a2ui-drawer-backdrop"[^>]*data-side="bottom"/);
  assert.match(html, /抽屉正文内容/);
});

test("mobile approvals support draft edit, rememberPreference, escalation/interception details, and multi-approval deck", () => {
  const store = { agentsById: new Map(), bridge: { devices: [] }, workstationOnline: true };
  const ap1 = {
    id: "ap-escalate",
    title: "确认执行生产发布脚本",
    actionKind: "owner_escalation",
    createdAt: 100,
    summary: "自动审查提示需确认",
    attempted: ["已核对 git status 干净", "已运行单测通过"],
    options: [
      { id: "go", label: "批准发布", tone: "primary", recommended: true },
      { id: "decline", label: "暂不发布", tone: "destructive" },
    ],
    detail: {
      source: "runtime_permission",
      aiAutoReview: { decision: "ask", riskLevel: "high", reason: "涉及生产环境变更，需主人确认" },
      interceptionReason: "命中高风险发布护栏规则",
      aiCommandExplanation: { status: "pending" },
      preferenceKey: "prod_deploy_guard",
    },
  };
  const ap2 = {
    id: "ap-send",
    title: "发送飞书群通知",
    actionKind: "external_send",
    createdAt: 200,
    summary: "外发确认",
    options: [
      { id: "approve_send", label: "批准发送", tone: "primary" },
      { id: "reject", label: "取消发送", tone: "destructive" },
    ],
    detail: { endpointId: "ep1", externalChatId: "oc_1", text: "各位同学，P1 已上线" },
  };

  const singleHtml = renderToStaticMarkup(h(MobileApprovalCard, { store, approval: ap1 }));
  assert.match(singleHtml, /为什么需要你确认/);
  assert.match(singleHtml, /涉及生产环境变更，需主人确认/);
  assert.match(singleHtml, /拦截原因/);
  assert.match(singleHtml, /命中高风险发布护栏规则/);
  assert.match(singleHtml, /AI 深度解读中…/);
  assert.match(singleHtml, /负责人已尝试 2 次排查恢复/);
  assert.match(singleHtml, /记住我的选择，以后同类情况默认按此处理/);

  const sendHtml = renderToStaticMarkup(h(MobileApprovalCard, { store, approval: ap2 }));
  assert.match(sendHtml, /待发送正文/);
  assert.match(sendHtml, /aria-label="(?:编辑发送正文|Edit message)"/);

  const deckHtml = renderToStaticMarkup(h(MobileApprovalDeck, {
    approvals: [ap1, ap2],
    store,
    focusedApprovalId: ap2.id,
  }));
  assert.match(deckHtml, /class="m-approval-deck-bar"/);
  assert.match(deckHtml, /2\/2/);
  assert.match(deckHtml, /各位同学，P1 已上线/);
});

test("mobile tasks tab exposes attention.target and overview ledger renders structured workingLedger", () => {
  const store = {
    workstationOnline: true,
    agentsById: new Map(),
    pendingApprovals: [{ id: "ap-jump-1", rootTaskId: "m-jump", status: "pending", title: "确认方案", actionKind: "owner_escalation", createdAt: 10, detail: {} }],
    projects: [],
    matters: [{
      task: { id: "m-jump", title: "移动端整改", text: "修复 P1", status: "running", updatedAt: 10 },
      disposition: "needs_action",
      matterPhase: "needs_boss",
      pendingDecisionCount: 1,
    }],
  };
  const tasksHtml = renderToStaticMarkup(h(MobileTasksTab, { store, onOpenMatter: () => {}, onOpenNewTask: () => {} }));
  assert.match(tasksHtml, /data-attention-target="approval"/);

  const ledgerHtml = renderToStaticMarkup(h(MobileMatterOverviewLedger, {
    ledger: {
      version: 3,
      goalSummary: "完成云控制台移动端 P1 体验补齐与回归验证",
      items: [
        { id: "it-1", title: "接入活动队列与异步监听托盘", status: "in_progress", summary: "支持立即发送与取消" },
        { id: "it-2", title: "排查真机 iOS 键盘兼容", status: "blocked", summary: "待线上部署后复测" },
        { id: "it-3", title: "清理用户消息协议标记", status: "done" },
        { id: "it-4", title: "P2 语法高亮增强", status: "deferred" },
      ],
      deliverables: [
        { id: "mr-1", kind: "mr", label: "Keyline !108 P1 Fixes", scope: "Keyline", status: "open", href: "https://example.com/mr/108" },
      ],
      decisions: [
        { id: "dec-1", kind: "decided", title: "先合并本地 dev 再统一发布线上", detail: "与用户确认节奏一致" },
      ],
      turnDeltas: [],
      scopeDrift: {
        id: "drift-1",
        suggestedTitle: "独立优化桌面端侧栏性能",
        reason: "超出本次移动端控制台排查主线",
        suggestedBrief: "优化桌面端侧栏渲染性能",
        itemIds: ["it-2"],
        detectedAt: 1000,
      },
      curatedBy: { providerName: "Keyline AI", model: "gemini-3", curatedAt: 2000 },
      updatedAt: 2000,
    },
    workstationOnline: true,
    canSendPrompt: true,
    onPatchLedger: async () => {},
    onReconcileLedger: async () => {},
    onContinueItem: () => {},
    onSplitDrift: () => {},
    onSendVerifyPrompt: () => {},
    onOpenDeliverable: () => {},
  }));
  assert.match(ledgerHtml, /完成云控制台移动端 P1 体验补齐与回归验证/);
  assert.match(ledgerHtml, /检测到支线偏离/);
  assert.match(ledgerHtml, /独立优化桌面端侧栏性能/);
  assert.match(ledgerHtml, /事项清单 \(2 待办\)/);
  assert.match(ledgerHtml, /接入活动队列与异步监听托盘/);
  assert.match(ledgerHtml, /排查真机 iOS 键盘兼容/);
  assert.match(ledgerHtml, /已完成 \(1\)/);
  assert.match(ledgerHtml, /已暂缓 \(1\)/);
  assert.match(ledgerHtml, /Keyline !108 P1 Fixes/);
  assert.match(ledgerHtml, /核对远端/);
  assert.match(ledgerHtml, /决策记录 \(1\)/);
});

test("P2-1 & P2-4: mobile matter thread renders inline docs, plan status, receipts, consistent user meta, and classifies previewable artifacts", () => {
  const lead = { id: "ag_lead", name: "Hey 研发", slug: "hey-dev" };
  const store = {
    workstationOnline: true,
    agents: [lead],
    agentsById: new Map([[lead.id, lead]]),
    bridge: { devices: [] },
    downloadArtifact: () => {},
  };
  const matter = {
    task: {
      id: "task-p2-1",
      title: "P2 内联文档与回执验证",
      text: "制定方案并更新项目资料库",
      status: "completed",
      ownerAgentId: lead.id,
      assigneeAgentId: lead.id,
      projectId: "proj-1",
      createdAt: 1000,
      updatedAt: 5000,
      finishedAt: 2000,
      result: { text: "方案已起草完成，请审批。", artifacts: [] },
    },
    ownerAgentId: lead.id,
    collaboratorIds: [],
    matterPhase: "completed",
    disposition: "needs_action",
    bossSummary: "",
    pendingDecisionCount: 0,
    progressDone: 1,
    progressTotal: 1,
    subtaskCount: 0,
    artifactCount: 0,
  };
  const planDoc = {
    id: "doc-plan-1",
    docKey: "plan",
    title: "P2 实施计划",
    kind: "plan",
    format: "markdown",
    content: "# 执行计划\n\n1. 落地 P2 全部 8 项",
    status: "proposed",
    currentRevision: 2,
    sourceRunId: "run-root-p2",
    createdAt: 1800,
    updatedAt: 1900,
  };
  const reviewDoc = {
    id: "doc-review-1",
    docKey: "audit.md",
    title: "排查报告",
    kind: "review",
    format: "markdown",
    content: "# 排查报告",
    status: "proposed",
    currentRevision: 1,
    sourceRunId: "run-root-p2",
    createdAt: 1850,
    updatedAt: 1950,
  };
  const timeline = [
    {
      id: "mail-f-p2",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: matter.task.id,
      title: "补充",
      body: "确认方案并顺便归档 wiki",
      at: 3000,
    },
  ];
  const runsByTask = {
    "task-p2-1": {
      runId: "run-root-p2",
      taskId: "task-p2-1",
      agentId: lead.id,
      status: "completed",
      startedAt: 1000,
      updatedAt: 2000,
      finishedAt: 2000,
      durationMs: 12_500,
      model: "gemini-2.5-pro",
      usage: { inputTokens: 1200, outputTokens: 800, costUsd: 0.02 },
      tools: [],
      cliLogCount: 0,
    },
  };
  const threadModel = buildMatterThreadModel({ matter, timeline, runsByTask, includeRoot: true });
  const presentationCtx = { rootTaskId: matter.task.id, timeline, agentsById: store.agentsById };
  const entryDocsById = groupMatterDocsByThreadEntry({
    documents: [planDoc, reviewDoc],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: "run-root-p2",
    runsByTask,
    presentationCtx,
  });
  const receipts = buildMatterThreadReceipts({
    projectId: "proj-1",
    revisions: [{
      seq: 12,
      projectId: "proj-1",
      matterId: matter.task.id,
      actorType: "agent",
      reason: "同步移动端架构说明",
      changes: [{ relativePath: "wiki/mobile.md", action: "modified", linesAdded: 18, linesRemoved: 3 }],
      createdAt: 2500,
    }],
    executedActions: [{
      id: "sa-1",
      orgId: "org-1",
      matterId: matter.task.id,
      actionType: "git_create_pr",
      title: "创建移动端 P2 PR",
      status: "executed",
      params: { branch: "feat/mobile-console-p2-fixes" },
      result: { prUrl: "https://github.com/example/pr/42" },
      createdAt: 3500,
      updatedAt: 3600,
      executedAt: 3600,
    }],
    threadEntryTimes: [1000, 3000],
  });

  const html = renderToStaticMarkup(
    h(MobileCardWorkspace.Provider, { value: { agents: [lead], matters: [matter], onOpenLink: () => {} } },
      h(MobileMatterThread, {
        taskId: matter.task.id,
        matter,
        xray: {
          matter,
          timeline,
          runsByTask,
          decisions: [],
          artifacts: [],
          inputArtifacts: [],
          documents: [planDoc, reviewDoc],
          subtasks: [],
        },
        threadModel,
        presentationCtx,
        inputArtifactsById: new Map(),
        artifactsById: new Map(),
        entryDocsById,
        receipts,
        pendingDecisions: [],
        interactionState: "needs_review",
        queued: false,
        isRunning: false,
        summary: "",
        store,
        onOpenLink: () => {},
        onFetchWikiDiff: async () => ({ unified: "@@ -1 +1 @@\n-old\n+new" }),
        onRollbackWiki: async () => ({ ok: true, conflicts: [], rolledBackPaths: [], skippedAssetPaths: [] }),
      })),
  );

  // Inline PLAN & DOC cards render with correct status semantics (plan shows 待批准, review doc does NOT)
  assert.match(html, /class="m-inline-doc-card is-plan"/);
  assert.match(html, /P2 实施计划/);
  assert.match(html, /待批准/);
  assert.match(html, /排查报告/);
  assert.equal(getMobileDocStatusMeta(planDoc)?.label, "待批准");
  assert.equal(getMobileDocStatusMeta(reviewDoc), null);

  // Interleaved wiki update & staged action receipts render inline
  assert.match(html, /class="m-thread-receipt" data-kind="wiki_update"/);
  assert.match(html, /wiki\/mobile\.md/);
  assert.match(html, /\+18/);
  assert.match(html, /-3/);
  assert.match(html, /查看变更/);
  assert.match(html, /撤销改动/);
  assert.match(html, /class="m-thread-receipt" data-kind="staged_action"/);
  assert.match(html, /创建移动端 P2 PR/);
  assert.match(html, /查看 PR ↗/);

  // P2-4: Root user prompt and follow-up user bubble share identical <strong>你</strong> + <time> meta
  const youMetaCount = html.match(/<div class="m-msg-meta"><strong>(?:你|You)<\/strong><time>/g)?.length ?? 0;
  assert.equal(youMetaCount, 2);

  // Previewable artifact classification
  assert.equal(isMobilePreviewableArtifact({ name: "shot.png", mimeType: "image/png", size: 120_000 }), true);
  assert.equal(isMobilePreviewableArtifact({ name: "notes.md", mimeType: "text/markdown", size: 4_096 }), true);
  assert.equal(isMobilePreviewableArtifact({ name: "config.json", mimeType: "application/json", size: 2_048 }), true);
  assert.equal(isMobilePreviewableArtifact({ name: "installer.dmg", mimeType: "application/octet-stream", size: 4_096 }), false);
  assert.equal(isMobilePreviewableArtifact({ name: "huge.log", mimeType: "text/plain", size: 5 * 1024 * 1024 }), false);
});

test("P2-5: mobile markdown highlights code, auto-formats compact JSON/SQL with toggle, and detects unfenced code inside disclosures", async () => {
  const md = [
    "```json",
    '{"name":"keyline","mobile":true,"surface":"cloud-console","items":["p0","p1","p2"]}',
    "```",
    "",
    "```json",
    '{"short":true,"ok":1}',
    "```",
    "",
    "```sql",
    "select id, title, status, updated_at from matters where status = 'completed' and archived = 0 order by updated_at desc limit 20",
    "```",
    "",
    "<details open>",
    "<summary>SQL 查询</summary>",
    "",
    "SELECT id FROM tasks WHERE active = 1;",
    "</details>",
  ].join("\n");
  const html = await render(md);
  assert.match(html, /kl-tok-prop|kl-tok-str|kl-tok-kw/);
  // Compact JSON (>=60 chars) & SQL (>=90 chars) default to formatted view with Raw ("原文") toggle
  assert.match(html, /class="m-md-code-format">原文<\/button>/);
  // Short single-line JSON (<60 chars) stays compact by default with manual Format ("格式化") toggle
  assert.match(html, /class="m-md-code-format">格式化<\/button>/);
  assert.match(html, /data-language="json"/);
  assert.match(html, /data-language="sql"/);
  // Unfenced SQL inside <details> is upgraded to a highlighted SQL code card
  assert.match(html, /class="m-md-disclosure-body"><div class="m-md-code-card" data-language="sql">/);
});

test("P2-6: mobile execution trace renders folded approvals, tool steps, and model/duration/token stats", () => {
  const html = renderToStaticMarkup(h(MobileExecutionTrace, {
    runId: "run-trace-p2",
    scope: { taskId: "t-1" },
    status: "completed",
    createdAt: 1000,
    updatedAt: 16_000,
    durationMs: 15_000,
    model: "claude-sonnet-4",
    usage: { inputTokens: 2400, outputTokens: 600, costUsd: 0.03 },
    tools: [
      {
        id: "tc-1",
        name: "run_command",
        label: "npm test",
        status: "completed",
        input: JSON.stringify({ command: "npm test" }),
        output: "all 42 tests passed",
        startedAt: 2000,
        finishedAt: 5000,
      },
    ],
    approvals: [
      {
        id: "ap-fold-1",
        channelId: "ch-1",
        agentId: "ag-1",
        actionKind: "destructive_command",
        title: "执行构建脚本",
        summary: "npm run build:web",
        detail: {},
        status: "approved",
        createdAt: 1500,
        resolvedAt: 1800,
      },
    ],
  }));
  // Trigger summarizes tool & folded approval cleanly
  assert.match(html, /class="m-trace-toggle"/);
  assert.match(html, /运行 1 条命令/);
  assert.match(html, /1 次授权/);
});

test("P2-3 & P2-7: mobile tasks tab collapses automated runs, normalizes new-task project id, and partners tab shows unread dot", () => {
  assert.equal(normalizeMobileNewTaskProjectId("all"), undefined);
  assert.equal(normalizeMobileNewTaskProjectId("unassigned"), undefined);
  assert.equal(normalizeMobileNewTaskProjectId("  "), undefined);
  assert.equal(normalizeMobileNewTaskProjectId("proj-alpha"), "proj-alpha");

  const lead = { id: "ag_1", name: "Hey 研发", slug: "hey-dev", roleTitle: "研发工程师", archived: false, updatedAt: 100 };
  const store = {
    workstationOnline: true,
    loading: false,
    refreshing: false,
    agents: [lead],
    agentsById: new Map([[lead.id, lead]]),
    channels: [
      { id: "ch_direct", kind: "direct", title: "Hey 研发", primaryAgentId: lead.id, archived: false, lastActivityAt: 500, lastReplyAt: 500, lastViewedAt: 200 },
      { id: "channel:topic:t1", kind: "direct", title: "独立话题", primaryAgentId: lead.id, archived: false, lastActivityAt: 400, lastReplyAt: 400, lastViewedAt: 100 },
    ],
    liveRuns: [],
    activeAsyncCommands: [],
    activeRunCountsByAgent: {},
    pendingApprovals: [],
    projects: [],
    matters: [
      {
        task: { id: "m-manual", title: "手动任务", text: "手工下发", status: "completed", ownerAgentId: lead.id, createdAt: 100, updatedAt: 300 },
        ownerAgentId: lead.id,
        collaboratorIds: [],
        matterPhase: "completed",
        disposition: "needs_action",
        pendingDecisionCount: 0,
      },
      {
        task: {
          id: "m-auto-1",
          title: "定时巡检任务",
          text: "每小时巡检",
          status: "completed",
          ownerAgentId: lead.id,
          scheduleId: "sched-1",
          automationSource: { kind: "schedule", ruleId: "sched-1" },
          createdAt: 100,
          updatedAt: 400,
        },
        ownerAgentId: lead.id,
        collaboratorIds: [],
        matterPhase: "completed",
        disposition: "needs_action",
        pendingDecisionCount: 0,
      },
      {
        task: {
          id: "m-auto-promoted",
          title: "已人工介入的巡检",
          text: "追问过",
          status: "completed",
          ownerAgentId: lead.id,
          scheduleId: "sched-2",
          automationSource: { kind: "schedule", ruleId: "sched-2" },
          createdAt: 100,
          updatedAt: 450,
        },
        ownerAgentId: lead.id,
        collaboratorIds: [],
        userIntervened: true,
        matterPhase: "completed",
        disposition: "needs_action",
        pendingDecisionCount: 0,
      },
    ],
  };

  const tasksHtml = renderToStaticMarkup(h(MobileTasksTab, { store, onOpenMatter: () => {}, onOpenNewTask: () => {} }));
  assert.match(tasksHtml, /手动任务/);
  assert.match(tasksHtml, /已人工介入的巡检/);
  assert.match(tasksHtml, /自动化执行 \(1\)/);
  assert.doesNotMatch(tasksHtml, /定时巡检任务/, "collapsed automated run stays folded by default");

  assert.equal(isMobileChannelUnread(store.channels[0]), true);
  assert.equal(isMobileChannelUnread({ lastReplyAt: 200, lastViewedAt: 200 }), false);
  const partnersHtml = renderToStaticMarkup(h(MobilePartnersTab, { store, onOpenChat: () => {} }));
  assert.equal(partnersHtml.match(/class="m-unread-dot"/g)?.length, 2);
  assert.match(partnersHtml, /data-unread="true"/);
});

test("mobile matter thread links multi-round autonomous steps along one default-expanded vertical timeline", () => {
  const lead = { id: "ag_dev", name: "superun 开发工程师", slug: "superun-dev", roleTitle: "开发工程师", archived: false, updatedAt: 100 };
  const store = {
    workstationOnline: true,
    agents: [lead],
    agentsById: new Map([[lead.id, lead]]),
    downloadArtifact: async () => {},
  };

  const baseMatter = {
    task: {
      id: "root-auto",
      title: "排查锁屏录音",
      text: "排查后台锁屏录音丢识别并修复",
      status: "completed",
      taskKind: "matter",
      ownerAgentId: lead.id,
      assigneeAgentId: lead.id,
      createdAt: 1_000,
      updatedAt: 5_000,
      finishedAt: 5_000,
      result: { text: "ROUND_1_INTERIM_DIAG", artifacts: [] },
    },
    ownerAgentId: lead.id,
    matterPhase: "running",
    disposition: "in_progress",
  };

  const timeline = [
    {
      id: "cmd-1",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-auto",
      title: "命令完成",
      body: "【Keyline 异步后台命令完成通知】",
      at: 6_000,
      metadata: { triggerKind: "async_command_completed", triggerLabel: "后台命令已完成（Cmd 1，退出码 0，耗时 46s），已自动续跑", followupTaskId: "f-2" },
    },
    {
      id: "followup:f-2",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-2",
      fromAgentId: lead.id,
      title: "续跑",
      body: "ROUND_2_INTERIM_PCM",
      at: 8_000,
      metadata: { status: "completed", displayAt: 8_000 },
    },
    {
      id: "cmd-2",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-auto",
      title: "命令完成",
      body: "【Keyline 异步后台命令完成通知】",
      at: 10_000,
      metadata: { triggerKind: "async_command_completed", triggerLabel: "后台命令已完成（Cmd 2，退出码 0，耗时 4.6s），已自动续跑", followupTaskId: "f-3" },
    },
    {
      id: "followup:f-3",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-3",
      fromAgentId: lead.id,
      title: "续跑",
      body: "ROUND_3_RECENT_CHECK",
      at: 12_000,
      metadata: { status: "completed", displayAt: 12_000 },
    },
    {
      id: "cmd-3",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-auto",
      title: "命令完成",
      body: "【Keyline 异步后台命令完成通知】",
      at: 14_000,
      metadata: { triggerKind: "async_command_completed", triggerLabel: "后台命令已完成（Cmd 3，退出码 0，耗时 12s），已自动续跑", followupTaskId: "f-4" },
    },
    {
      id: "followup:f-4",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-4",
      fromAgentId: lead.id,
      title: "续跑",
      body: "ROUND_4_FINAL_DELIVERABLE",
      at: 18_000,
      metadata: { status: "completed", displayAt: 18_000 },
    },
  ];

  const runsByTask = {
    "root-auto": { runId: "r1", taskId: "root-auto", status: "completed", startedAt: 1_000, updatedAt: 5_000, durationMs: 60_000, tools: [], cliLogCount: 0 },
    "f-2": { runId: "r2", taskId: "f-2", status: "completed", startedAt: 6_000, updatedAt: 8_000, durationMs: 60_000, tools: [], cliLogCount: 0 },
    "f-3": { runId: "r3", taskId: "f-3", status: "completed", startedAt: 10_000, updatedAt: 12_000, durationMs: 60_000, tools: [], cliLogCount: 0 },
    "f-4": { runId: "r4", taskId: "f-4", status: "completed", startedAt: 14_000, updatedAt: 18_000, durationMs: 60_000, tools: [], cliLogCount: 0 },
  };
  const threadModel = buildMatterThreadModel({ matter: baseMatter, timeline, runsByTask });
  const presentationCtx = { rootTaskId: baseMatter.task.id, matterTitle: baseMatter.task.title, timeline, agentsById: store.agentsById };

  // 1. Waiting state (active async command on round 4): all 4 steps stay visible along one connected timeline
  const waitingHtml = renderToStaticMarkup(h(MobileMatterThread, {
    taskId: baseMatter.task.id,
    matter: baseMatter,
    xray: {
      matter: baseMatter,
      timeline,
      runsByTask,
      documents: [],
      artifacts: [],
      inputArtifacts: [],
      decisions: [],
      subtasks: [],
      edges: [],
      activeAsyncCommands: [{
        jobId: "acmd_4",
        label: "Phase 1 diag",
        command: "python3 diag.py",
        cwd: "/tmp",
        agentId: lead.id,
        channelId: "ch",
        taskId: "f-4",
        rootTaskId: "root-auto",
        startedAt: 17_500,
        timeoutSec: 300,
        logPath: "/tmp/4.log",
        outputBytes: 0,
        wakeOnComplete: true,
      }],
    },
    threadModel,
    presentationCtx,
    inputArtifactsById: new Map(),
    artifactsById: new Map(),
    pendingDecisions: [],
    interactionState: "running",
    queued: false,
    isRunning: true,
    summary: "",
    store,
  }));
  assert.match(waitingHtml, /data-autonomous-phase="waiting"/);
  assert.match(waitingHtml, /自主推进中/);
  assert.doesNotMatch(waitingHtml, /第 \d+ 轮|已推进 \d+ 轮|已收起前/);
  assert.match(waitingHtml, /ROUND_1_INTERIM_DIAG/);
  assert.match(waitingHtml, /ROUND_2_INTERIM_PCM/);
  assert.match(waitingHtml, /ROUND_3_RECENT_CHECK/);
  assert.match(waitingHtml, /ROUND_4_FINAL_DELIVERABLE/);

  // 2. Delivered state: all intermediate steps remain visible in timeline, final deliverable renders once below + hoisted doc
  const intermediateDoc = {
    id: "doc-mid",
    docKey: "diag-report",
    title: "真机音频诊断报告",
    kind: "report",
    status: "published",
    revision: 1,
    sourceRunId: "r2",
    updatedAt: 8_000,
  };
  const entryDocsById = groupMatterDocsByThreadEntry({
    documents: [intermediateDoc],
    entries: threadModel.entries,
    rootTaskId: baseMatter.task.id,
    rootRunId: "r1",
    runsByTask,
    presentationCtx,
  });
  const deliveredHtml = renderToStaticMarkup(h(MobileMatterThread, {
    taskId: baseMatter.task.id,
    matter: { ...baseMatter, matterPhase: "completed" },
    xray: {
      matter: { ...baseMatter, matterPhase: "completed" },
      timeline,
      runsByTask,
      documents: [intermediateDoc],
      artifacts: [],
      inputArtifacts: [],
      decisions: [],
      subtasks: [],
      edges: [],
      activeAsyncCommands: [],
    },
    threadModel,
    presentationCtx,
    inputArtifactsById: new Map(),
    artifactsById: new Map(),
    entryDocsById,
    pendingDecisions: [],
    interactionState: "needs_review",
    queued: false,
    isRunning: false,
    summary: "",
    store,
  }));
  assert.match(deliveredHtml, /data-autonomous-phase="delivered"/);
  assert.match(deliveredHtml, /推进过程/);
  assert.doesNotMatch(deliveredHtml, /第 \d+ 轮|自主推进 \d+ 轮/);
  assert.match(deliveredHtml, /ROUND_1_INTERIM_DIAG/);
  assert.match(deliveredHtml, /ROUND_2_INTERIM_PCM/);
  assert.match(deliveredHtml, /ROUND_3_RECENT_CHECK/);
  assert.equal(deliveredHtml.match(/ROUND_4_FINAL_DELIVERABLE/g)?.length, 1, "final deliverable renders once below timeline");
  assert.match(deliveredHtml, /真机音频诊断报告/, "intermediate round document must be hoisted onto final deliverable");
});
