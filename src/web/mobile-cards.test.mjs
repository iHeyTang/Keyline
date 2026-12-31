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
      export { MobileComposer, MobileMarkdown, MobileTabBar } from "./mobile/MobilePrimitives.tsx";
      export { MobileApprovalCard, MobileApprovalDeck } from "./mobile/MobileApprovalCard.tsx";
      export { MobileExecutionPlanRail } from "./mobile/MobileExecutionPlanRail.tsx";
      export { MobileTasksTab } from "./mobile/MobileTasksTab.tsx";
      export { MobileMeTab } from "./mobile/MobileMeTab.tsx";
      export { MobilePartnersTab } from "./mobile/MobilePartnersTab.tsx";
      export { MobileExternalChannelsPage } from "./mobile/MobileExternalChannelsPage.tsx";
      export { MobileChiefCommandContent, MobilePartnerProfileContent } from "./mobile/MobilePartnerProfileSheet.tsx";
      export { MobileNewTaskPage } from "./mobile/MobileNewTaskPage.tsx";
      export { MobileMatterThread } from "./mobile/MobileMatterDetail.tsx";
      export { MobileReviewVerdictBox } from "./mobile/MobileMatterReviewControls.tsx";
      export { MobileLearningReceiptRow } from "./mobile/MobileLearningReceiptRow.tsx";
      export { MobileParallelCollabRow } from "./mobile/MobileParallelCollabRow.tsx";
      export { MobilePartnerChat, MobilePartnerChatStream } from "./mobile/MobilePartnerChat.tsx";
      export { MobileExecutionTrace } from "./mobile/MobileExecutionTrace.tsx";
      export { MobileAsyncCommandDock, MobileQueueTray, MobileUnifiedLiveBar, MobileWakeupWatchDock } from "./mobile/MobileLiveDocks.tsx";
      export { MobileMatterOverviewLedger } from "./mobile/MobileMatterOverview.tsx";
      export { MobileDocumentSheet, MobileInlineDocCard, MobileThreadReceiptRow, getMobileDocStatusMeta } from "./mobile/MobileThreadExtras.tsx";
      export { isMobilePreviewableArtifact } from "./mobile/MobileArtifactPreview.tsx";
      export { mobileCardSummary, normalizeMobileNewTaskProjectId, normalizeMobileRootTab, isMobileChannelUnread } from "./mobile/mobile-helpers.ts";
      export { buildMatterThreadModel } from "../shared/matter-thread-order.ts";
      export { collectFoldedRunApprovals, groupMatterDocsByThreadEntry } from "../shared/matter-thread-presentation.ts";
      export {
        buildMatterThreadReceipts,
        buildWikiDiffCacheKey,
        createWikiDiffLoader,
        isMatchingPendingRollbackConflict,
        partitionMatterWikiReceipts,
      } from "../shared/matter-thread-receipts.ts";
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
  MobileComposer,
  MobileExecutionPlanRail,
  MobileMarkdown,
  MobileTabBar,
  MobileCardInteraction,
  MobileCardWorkspace,
  MobileMatterThread,
  MobileReviewVerdictBox,
  MobileLearningReceiptRow,
  MobileParallelCollabRow,
  MobilePartnerChat,
  MobilePartnerChatStream,
  MobileExecutionTrace,
  MobileAsyncCommandDock,
  MobileQueueTray,
  MobileUnifiedLiveBar,
  MobileWakeupWatchDock,
  MobileMatterOverviewLedger,
  MobileDocumentSheet,
  MobileInlineDocCard,
  MobileThreadReceiptRow,
  getMobileDocStatusMeta,
  isMobilePreviewableArtifact,
  mobileCardSummary,
  normalizeMobileNewTaskProjectId,
  normalizeMobileRootTab,
  isMobileChannelUnread,
  MobileTasksTab,
  MobileMeTab,
  MobilePartnersTab,
  MobileExternalChannelsPage,
  MobileChiefCommandContent,
  MobilePartnerProfileContent,
  MobileNewTaskPage,
  buildMatterThreadModel,
  collectFoldedRunApprovals,
  groupMatterDocsByThreadEntry,
  buildMatterThreadReceipts,
  buildWikiDiffCacheKey,
  createWikiDiffLoader,
  isMatchingPendingRollbackConflict,
  partitionMatterWikiReceipts,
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

  // 3. Subtask / review reply renders as assistant message with avatar, title, and full body (partner name omitted from header)
  assert.match(html, /class="m-avatar-engine-wrap"/);
  assert.match(html, /代码复核结论/);
  assert.match(html, /已核对 6 项 P0 修复，未发现回归风险。/);

  // 4. Folded in-run approval is not duplicated in thread, and duplicate report.md collapses to 1 visible card
  assert.doesNotMatch(html, /允许执行测试命令/);
  assert.equal(html.match(/<strong>report\.md<\/strong>/g)?.length, 1);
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
  assert.equal(html.match(/<strong>patch\.diff<\/strong>/g)?.length, 1);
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
      { id: "art-image-1", name: "agent-alt.png", mimeType: "image/png", size: 2048, createdAt: 2000 },
      { id: "art-image-2", name: "agent-cover.png", mimeType: "image/png", size: 2048, createdAt: 2000 },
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
      attachments: [run.artifacts[1]],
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
  assert.match(html, /m-attachment-grid" data-single="false"[\s\S]*?agent-cover\.png[\s\S]*?agent-alt\.png/);
  assert.equal(html.match(/agent-cover\.png/g)?.length, 1);
  assert.equal(html.match(/agent-alt\.png/g)?.length, 1);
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
  assert.match(queueHtml, /class="m-dock-status-bar" aria-haspopup="dialog" aria-expanded="false"/);
  assert.match(queueHtml, /待发队列 \(2\)/);
  assert.match(queueHtml, /顺便检查 Safari 键盘弹起/);
  assert.match(queueHtml, /管理/);
  assert.doesNotMatch(queueHtml, /class="m-queue-dock-list"/, "queue items live inside bottom sheet, not inline above composer");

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
  assert.match(asyncHtml, /class="m-dock-status-bar" aria-haspopup="dialog" aria-expanded="false"/);
  assert.match(asyncHtml, /npm run build:web/);
  assert.match(asyncHtml, /查看日志/);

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
  assert.match(watchHtml, /class="m-dock-status-bar" aria-haspopup="dialog" aria-expanded="false"/);
  assert.match(watchHtml, /等待 CI 绿灯/);
  assert.match(watchHtml, /管理/);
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

  // All inline doc cards (including legacy kind="plan") render uniformly as regular DOC cards
  assert.match(html, /class="m-inline-doc-card" data-doc-kind="plan"/);
  assert.doesNotMatch(html, /is-plan/);
  assert.match(html, /P2 实施计划/);
  assert.doesNotMatch(html, /待批准/);
  assert.match(html, /排查报告/);
  assert.equal(getMobileDocStatusMeta(planDoc), null);
  assert.equal(getMobileDocStatusMeta(reviewDoc), null);
  assert.equal(getMobileDocStatusMeta({ ...planDoc, status: "archived" })?.label, "已归档");

  // Interleaved wiki update & staged action receipts render as compact borderless micro-strips
  // (wiki revert action lives inside the Diff BottomSheet footer, not exposed in the scroll lane)
  assert.match(html, /class="m-thread-receipt" data-kind="wiki_update"/);
  assert.match(html, /wiki\/mobile\.md/);
  assert.match(html, /\+18/);
  assert.match(html, /-3/);
  assert.match(html, /查看变更/);
  assert.doesNotMatch(html, /撤销改动/, "wiki revert button stays inside the Diff sheet footer");
  assert.match(html, /class="m-thread-receipt" data-kind="staged_action"/);
  assert.match(html, /创建移动端 P2 PR/);
  assert.match(html, /查看 PR ↗/);

  // P0 redesign: Root user prompt and follow-up user bubble share compact bottom-right timestamp footers without redundant "你" headers
  const userFootCount = html.match(/data-stream-role="user">(?:(?!data-stream-role=)[\s\S])*?<div class="m-message-foot"><time>/g)?.length ?? 0;
  assert.equal(userFootCount, 2);
  assert.doesNotMatch(html, /<div class="m-msg-meta"><strong>(?:你|You)<\/strong>/);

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

  const lead = { id: "ag_1", name: "Hey 研发", slug: "hey-dev", roleTitle: "研发工程师", runtimeProviderId: "rt:claude", archived: false, updatedAt: 100 };
  const store = {
    workstationOnline: true,
    loading: false,
    refreshing: false,
    agents: [lead],
    agentsById: new Map([[lead.id, lead]]),
    channels: [
      { id: "ext:feishu:group1", kind: "direct", title: "[飞书] 移动端协同群", primaryAgentId: lead.id, archived: false, lastActivityAt: 500, lastReplyAt: 500, lastViewedAt: 200 },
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
  assert.equal(partnersHtml.match(/class="m-unread-dot"/g)?.length, 2, "external message row and legacy chats disclosure both indicate unread");
  assert.match(partnersHtml, /data-unread="true"/);
  assert.match(partnersHtml, /外部消息 \(1\)/);
  assert.match(partnersHtml, /移动端协同群/);
  assert.doesNotMatch(partnersHtml, /独立对话 \(/, "legacy top-level Topics section must be removed");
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
  assert.match(waitingHtml, /class="m-autowork-trigger" aria-haspopup="dialog" aria-expanded="false"/);
  assert.match(waitingHtml, /自主推进中/);
  assert.doesNotMatch(waitingHtml, /第 \d+ 轮|已推进 \d+ 轮|已收起前/);
  assert.doesNotMatch(waitingHtml, /ROUND_1_INTERIM_DIAG/, "intermediate rounds live inside autonomous work sheet");
  assert.doesNotMatch(waitingHtml, /ROUND_2_INTERIM_PCM/);
  assert.doesNotMatch(waitingHtml, /ROUND_3_RECENT_CHECK/);
  assert.match(waitingHtml, /class="m-autowork-live-line"[^>]*>.*ROUND_4_FINAL_DELIVERABLE/s, "waiting state keeps 1 live status line");

  // 2. Delivered state: compact 1-line process trigger pill above final deliverable + hoisted doc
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
  assert.match(deliveredHtml, /class="m-autowork-trigger" aria-haspopup="dialog" aria-expanded="false"/);
  assert.match(deliveredHtml, /推进过程/);
  assert.doesNotMatch(deliveredHtml, /第 \d+ 轮|自主推进 \d+ 轮/);
  assert.doesNotMatch(deliveredHtml, /ROUND_1_INTERIM_DIAG/, "intermediate rounds stay collapsed inside sheet");
  assert.doesNotMatch(deliveredHtml, /ROUND_2_INTERIM_PCM/);
  assert.doesNotMatch(deliveredHtml, /ROUND_3_RECENT_CHECK/);
  assert.equal(deliveredHtml.match(/ROUND_4_FINAL_DELIVERABLE/g)?.length, 1, "final deliverable renders once below pill");
  assert.match(deliveredHtml, /真机音频诊断报告/, "intermediate round document must be hoisted onto final deliverable");
});

test("unified workstation v2: MobilePartnersTab renders Chief Hero Card, Specialist Squad, External Messages with promote CTA, and authoritative legacy disclosure", () => {
  const chief = {
    id: "agent:coordinator",
    name: "Keyline 首席搭档",
    slug: "chief",
    roleTitle: "统筹规划与多专家调度",
    description: "统筹全局",
    isSecretary: true,
    runtimeProviderId: "rt:claude",
    runtimeOverride: { model: "claude-sonnet-4" },
    archived: false,
    updatedAt: 300,
  };
  const coder = {
    id: "ag_coder",
    name: "代码专家",
    slug: "coder",
    roleTitle: "全栈实现与代码审查",
    description: "专注工程交付",
    runtimeProviderId: "rt:codex",
    archived: false,
    updatedAt: 200,
  };
  const designer = {
    id: "ag_design",
    name: "视觉设计",
    slug: "designer",
    roleTitle: "交互与设计系统",
    description: "打磨界面体验",
    runtimeProviderId: "rt:gemini",
    archived: false,
    updatedAt: 150,
  };
  const store = {
    workstationOnline: true,
    loading: false,
    refreshing: false,
    secretaryAgentId: chief.id,
    providers: [
      { id: "rt:claude", name: "Claude Code", available: true },
      { id: "rt:codex", name: "Codex", available: true },
      { id: "rt:gemini", name: "Gemini CLI", available: true },
    ],
    agents: [chief, coder, designer],
    agentsById: new Map([[chief.id, chief], [coder.id, coder], [designer.id, designer]]),
    channels: [
      {
        id: "ext:feishu:grp_prod",
        kind: "direct",
        title: "[飞书] 产品研发群",
        primaryAgentId: chief.id,
        archived: false,
        lastActivityAt: 900,
        lastReplyAt: 900,
        lastViewedAt: 500,
        externalLink: { platform: "feishu", sourceKind: "group", externalTitle: "产品研发群" },
      },
      { id: "ext:wecom:dm_vip", kind: "direct", title: "[企业微信] 客户私聊", primaryAgentId: coder.id, archived: false, lastActivityAt: 800, lastReplyAt: 700, lastViewedAt: 700 },
      { id: "channel:topic:old1", kind: "direct", title: "历史临时话题", primaryAgentId: chief.id, archived: false, lastActivityAt: 400 },
      { id: "channel:general", kind: "direct", title: "默认会话", primaryAgentId: chief.id, archived: false, lastActivityAt: 500, lastReplyAt: 500 },
    ],
    legacyMigratableChannelIds: ["channel:topic:old1"],
    liveRuns: [
      { id: "run-live-1", channelId: "ch-m1", agentId: coder.id, phase: "answer", kind: "task", startedAt: 850 },
    ],
    activeAsyncCommands: [],
    activeRunCountsByAgent: { [coder.id]: 1 },
    pendingApprovals: [],
    projects: [],
    matters: [
      {
        task: { id: "m-run-1", title: "重构 PWA", text: "", status: "running", ownerAgentId: coder.id, createdAt: 100, updatedAt: 850 },
        ownerAgentId: coder.id,
        collaboratorIds: [],
        matterPhase: "running",
        disposition: "in_progress",
        pendingDecisionCount: 0,
      },
    ],
    migrateLegacyChats: async () => ({ migratedCount: 1, archivedEmptyCount: 0, matterIds: ["m-old-1"] }),
  };

  const html = renderToStaticMarkup(h(MobilePartnersTab, {
    store,
    onOpenChat: () => {},
    onStartTask: () => {},
    onPromoteExternalToTask: () => {},
  }));
  // Top Hero Card for the single Workspace Partner using unified "工作区伙伴" terminology
  assert.match(html, /class="m-card m-partner-hero"/);
  assert.match(html, /Keyline 首席搭档/);
  assert.match(html, /工作区伙伴/);
  assert.doesNotMatch(html, /总管家/);
  assert.match(html, /Claude Code · claude-sonnet-4/);
  assert.match(html, /发新任务/);

  // Single-Partner architecture removes multi-partner Specialist Squad grid
  assert.doesNotMatch(html, /专精小队|m-specialist-card|m-specialist-grid/, "single-partner view must not render legacy specialist squad grid");
  assert.doesNotMatch(html, /class="m-btn m-btn-secondary m-btn-sm m-specialist-cta"/, "specialist cards must not repeat inline full-width buttons");

  // External Messages section shows Feishu / WeCom rows with trailing 44px More action sheet button
  assert.match(html, /外部消息 \(2\)/);
  assert.match(html, /产品研发群/);
  assert.match(html, /飞书群聊/);
  assert.match(html, /客户私聊/);
  assert.match(html, /class="m-ext-more-btn" aria-label="更多操作：产品研发群" aria-haspopup="dialog"/);
  assert.doesNotMatch(html, /m-ext-promote-btn/, "external channel rows must not squeeze titles with inline promote buttons");
  assert.doesNotMatch(html, /独立对话 \(/);

  // Secondary legacy chats disclosure respects authoritative legacyMigratableChannelIds and opens sheet
  assert.match(html, /class="m-legacy-disclosure"/);
  assert.match(html, /class="m-legacy-disclosure-trigger" aria-haspopup="dialog"/);
  assert.match(html, /历史私聊记录 \(1\)/);

  // After migration (legacyMigratableChannelIds: []), channel:general stays out of legacy disclosure even with old lastReplyAt
  const migratedHtml = renderToStaticMarkup(h(MobilePartnersTab, {
    store: {
      ...store,
      legacyMigratableChannelIds: [],
    },
    onOpenChat: () => {},
    onStartTask: () => {},
  }));
  assert.doesNotMatch(migratedHtml, /m-legacy-disclosure/);
  assert.doesNotMatch(migratedHtml, /历史私聊记录/);
});

test("unified workstation v2: MobileNewTaskPage defaults project to auto and lead to Chief-of-Staff", () => {
  const chief = { id: "agent:coordinator", name: "首席小助手", isSecretary: true, archived: false, roleTitle: "总调度" };
  const coder = { id: "ag_coder", name: "代码专家", isSecretary: false, archived: false, roleTitle: "研发" };
  const makeStore = () => ({
    bridge: { workstation: { deviceId: "dev-1", online: true } },
    workstationOnline: true,
    workstationName: "MacBook Pro",
    computerLabel: "MacBook",
    secretaryAgentId: chief.id,
    agents: [coder, chief],
    projects: [
      { id: "p1", name: "Keyline 本体", archived: false },
      { id: "p2", name: "云端控制台", archived: false },
    ],
    draftSlot: (_kind, id) => ({ cache: new Map(), key: `slot:${id}` }),
    uploadFiles: async () => [],
    createMatter: async () => ({ taskId: "m-new", queued: false }),
    showToast: () => {},
  });

  const defaultHtml = renderToStaticMarkup(h(MobileNewTaskPage, {
    store: makeStore(),
    picker: null,
    onOpenPicker: () => {},
    onBack: () => {},
    onCreated: () => {},
  }));
  assert.match(defaultHtml, /data-project-mode="auto"[^>]*>智能归属</);
  assert.doesNotMatch(defaultHtml, /m-partner-quick-rail|快速指派伙伴|执行伙伴|选择负责伙伴|总管家/);

  // Custom back label is preserved without rendering any explicit assignee picker
  const specialistHtml = renderToStaticMarkup(h(MobileNewTaskPage, {
    defaultOwnerAgentId: coder.id,
    backLabel: "伙伴",
    store: makeStore(),
    picker: null,
    onOpenPicker: () => {},
    onBack: () => {},
    onCreated: () => {},
  }));
  assert.doesNotMatch(specialistHtml, /m-partner-quick-rail|执行伙伴/);
  assert.match(specialistHtml, /<span>伙伴<\/span>/);

  // Explicit project default and explicit "no project" ("") draft are both preserved cleanly
  const explicitProjHtml = renderToStaticMarkup(h(MobileNewTaskPage, {
    defaultProjectId: "p1",
    store: makeStore(),
    picker: null,
    onOpenPicker: () => {},
    onBack: () => {},
    onCreated: () => {},
  }));
  assert.match(explicitProjHtml, /data-project-mode="p1"[^>]*>Keyline 本体</);

  const noProjStore = {
    ...makeStore(),
    draftSlot: (_kind, id) => {
      const cache = new Map([[`slot:${id}`, { text: "", attachments: [], projectId: "" }]]);
      return { cache, key: `slot:${id}` };
    },
  };
  const noProjHtml = renderToStaticMarkup(h(MobileNewTaskPage, {
    store: noProjStore,
    picker: null,
    onOpenPicker: () => {},
    onBack: () => {},
    onCreated: () => {},
  }));
  assert.match(noProjHtml, /data-project-mode="none"[^>]*>不归属空间</);

  // Inline project picker opens cleanly inside composer and marks project button expanded
  const projectPickerHtml = renderToStaticMarkup(h(MobileNewTaskPage, {
    store: makeStore(),
    picker: "project",
    onOpenPicker: () => {},
    onBack: () => {},
    onCreated: () => {},
  }));
  assert.match(projectPickerHtml, /class="m-compose-tray"/);
  assert.match(projectPickerHtml, /aria-expanded="true"[^>]*data-project-mode="auto"/);
});

test("unified workstation v2: MobileMatterThread renders review verdict actions, learning receipts with undo, and quiet parallel collaboration fold", () => {
  const chief = { id: "agent:coordinator", name: "总管家", slug: "chief", archived: false };
  const coder = { id: "ag_coder", name: "代码专家", slug: "coder", archived: false };
  const qa = { id: "ag_qa", name: "测试专家", slug: "qa", archived: false };
  const reviewer = { id: "ag_review", name: "独立复核官", slug: "reviewer", archived: false };

  const store = {
    workstationOnline: true,
    agents: [chief, coder, qa, reviewer],
    agentsById: new Map([
      [chief.id, chief],
      [coder.id, coder],
      [qa.id, qa],
      [reviewer.id, reviewer],
    ]),
    liveLearningReceipts: [
      {
        id: "lr-live-1",
        scope: "global",
        scopeLabel: "全局偏好",
        key: "交付格式",
        summary: "交付格式：移动端报告优先使用精简要点",
        rootTaskId: "m-v2",
        createdAt: 9_000,
      },
    ],
    undoneLearningKeys: new Set(["lr-undone"]),
    handleReviewAction: async () => ({}),
    undoLearningReceipt: async () => ({ ok: true, removed: true, scope: "global", key: "交付格式" }),
    downloadArtifact: async () => {},
  };

  const matter = {
    task: {
      id: "m-v2",
      title: "统一工作台 v2 移动端升级",
      text: "请并行完成移动端改版并做跨引擎复核",
      status: "completed",
      taskKind: "matter",
      ownerAgentId: chief.id,
      assigneeAgentId: chief.id,
      createdAt: 1_000,
      updatedAt: 9_500,
      finishedAt: 9_500,
      result: { text: "已完成主体设计与分工汇总。", artifacts: [] },
    },
    ownerAgentId: chief.id,
    collaboratorIds: [coder.id, qa.id],
    matterPhase: "completed",
    disposition: "needs_action",
  };

  const timeline = [
    // Parallel collaboration burst (delegate + 2 specialist subtasks) -> MUST fold quietly
    {
      id: "mail-del-1",
      kind: "mail",
      subKind: "delegate",
      taskId: "sub-1",
      fromAgentId: chief.id,
      toAgentId: coder.id,
      title: "分工子任务：实现伙伴卡片",
      body: "请重构移动端伙伴列表",
      at: 2_000,
    },
    {
      id: "subtask-done:sub-1",
      kind: "subtask_event",
      subKind: "completed",
      taskId: "sub-1",
      fromAgentId: coder.id,
      title: "实现伙伴卡片",
      body: "NOISY_SUBTASK_WALL_OF_TEXT_ALPHA",
      at: 2_500,
      metadata: { taskKind: "subtask", status: "completed", displayAt: 2_500 },
    },
    {
      id: "subtask-done:sub-2",
      kind: "subtask_event",
      subKind: "running",
      taskId: "sub-2",
      fromAgentId: qa.id,
      title: "回归验证",
      body: "NOISY_SUBTASK_WALL_OF_TEXT_BETA",
      at: 2_600,
      metadata: { taskKind: "subtask", status: "running", displayAt: 2_600 },
    },
    // Independent review turn with findings -> MUST stay prominent with verdict actions!
    {
      id: "review-turn:rev-task-1",
      kind: "subtask_event",
      subKind: "review_completed",
      taskId: "rev-task-1",
      fromAgentId: reviewer.id,
      title: "独立复核：统一工作台 v2 移动端升级",
      body: "检查完移动端改动，发现 2 处细节建议修正。",
      at: 6_000,
      metadata: {
        taskKind: "review",
        status: "completed",
        independentReview: true,
        reviewId: "rev-1",
        reviewVerdict: "changes_requested",
        reviewIssues: ["缺少离线状态按钮禁用校验", "暗色模式下徽章对比度偏低"],
      },
    },
    // Persisted learning receipt mail (active + undone)
    {
      id: "mail:lr-1",
      kind: "mail",
      subKind: "status",
      taskId: "m-v2",
      fromAgentId: coder.id,
      title: "已沉淀代码专家 跨项目经验：移动端布局",
      body: "移动端布局：禁止使用 backdrop-filter",
      at: 7_000,
      metadata: {
        learningReceipt: {
          id: "lr-1",
          scope: "agent:ag_coder",
          scopeLabel: "代码专家 跨项目经验",
          key: "移动端布局",
          summary: "移动端布局：禁止使用 backdrop-filter",
          agentId: coder.id,
          rootTaskId: "m-v2",
          createdAt: 7_000,
        },
      },
    },
    {
      id: "mail:lr-undone",
      kind: "mail",
      subKind: "status",
      taskId: "m-v2",
      fromAgentId: coder.id,
      title: "已沉淀代码专家 跨项目经验：旧习惯",
      body: "旧习惯：已撤回条目",
      at: 7_500,
      metadata: {
        learningReceipt: {
          id: "lr-undone",
          scope: "agent:ag_coder",
          scopeLabel: "代码专家 跨项目经验",
          key: "旧习惯",
          summary: "旧习惯：已撤回条目",
          agentId: coder.id,
          rootTaskId: "m-v2",
          createdAt: 7_500,
        },
      },
    },
  ];

  const reviewsByTask = {
    "m-v2": [
      {
        id: "rev-1",
        taskId: "m-v2",
        round: 1,
        reviewerAgentId: reviewer.id,
        verdict: "changes_requested",
        summary: "发现 2 处细节建议修正。",
        issues: ["缺少离线状态按钮禁用校验", "暗色模式下徽章对比度偏低"],
        createdAt: 5_900,
        decidedAt: 6_000,
      },
    ],
  };

  const threadModel = buildMatterThreadModel({ matter, timeline, runsByTask: {} });
  const presentationCtx = { rootTaskId: matter.task.id, matterTitle: matter.task.title, timeline, agentsById: store.agentsById };
  const xray = {
    matter,
    subtasks: [],
    edges: [],
    timeline,
    decisions: [],
    artifacts: [],
    inputArtifacts: [],
    documents: [],
    runsByTask: {},
    reviewsByTask,
  };

  const html = renderToStaticMarkup(h(MobileMatterThread, {
    taskId: matter.task.id,
    matter,
    xray,
    threadModel,
    presentationCtx,
    inputArtifactsById: new Map(),
    artifactsById: new Map(),
    pendingDecisions: [],
    interactionState: "needs_review",
    queued: false,
    isRunning: false,
    summary: "",
    store,
  }));

  // 1. Parallel collaboration folds quietly with specialist avatar stack & status counts, hiding noisy walls of text by default
  assert.match(html, /class="m-msg-row is-assistant m-autowork-row m-collab-work-row" data-collab-phase="running"/);
  assert.match(html, /class="m-collab-avatar-stack"/);
  assert.match(html, /并行协作中/);
  assert.match(html, /1\/2 已完成/);
  assert.match(html, /1 进行中/);
  assert.doesNotMatch(html, /NOISY_SUBTASK_WALL_OF_TEXT_ALPHA/);
  assert.doesNotMatch(html, /NOISY_SUBTASK_WALL_OF_TEXT_BETA/);

  // 2. Independent review turn shows compact verdict summary + 1st issue preview + detail sheet trigger + inline actions
  assert.match(html, /独立复核官/);
  assert.match(html, /class="m-review-verdict-box" data-verdict="changes_requested"/);
  assert.match(html, /2 条意见/);
  assert.match(html, /缺少离线状态按钮禁用校验/);
  assert.doesNotMatch(html, /暗色模式下徽章对比度偏低/, "full findings list lives in review detail bottom sheet");
  assert.match(html, /class="m-review-detail-trigger" aria-haspopup="dialog" aria-expanded="false"><span>查看 2 条核查详情</);
  assert.match(html, /按意见修订/);
  assert.match(html, /忽略，直接采用/);

  // 3. Learning receipts render as quiet 1-line sheet triggers without exposed inline Undo button
  assert.match(html, /class="m-learning-receipt" data-scope-kind="agent" aria-haspopup="dialog"/);
  assert.match(html, /代码专家 跨项目经验/);
  assert.match(html, /移动端布局：禁止使用 backdrop-filter/);
  assert.match(html, /class="m-learning-receipt" data-scope-kind="global" aria-haspopup="dialog"/);
  assert.match(html, /交付格式：移动端报告优先使用精简要点/);
  assert.doesNotMatch(html, /m-learning-undo-btn/, "undo button stays inside bottom sheet footer, not exposed in scroll lane");
  assert.match(html, /data-undone="true"/);
  assert.match(html, /class="m-learning-undone-tag">已撤销</);
});

test("unified workstation v2 polish: MobileReviewVerdictBox guards approved/acknowledged/superseded reviews & MobileParallelCollabRow auto-expands failed/approval subtasks and hoists artifacts", () => {
  // 1. Approved review with informational notes must NOT render Revise / Accept action buttons
  const approvedHtml = renderToStaticMarkup(h(MobileReviewVerdictBox, {
    review: { id: "rev-ok", verdict: "approved", decidedAt: 5000, issues: ["建议补充一行注释"] },
    issues: ["建议补充一行注释"],
    workstationOnline: true,
    onAction: () => {},
  }));
  assert.match(approvedHtml, /建议补充一行注释/);
  assert.doesNotMatch(approvedHtml, /按意见修订/);
  assert.doesNotMatch(approvedHtml, /忽略，直接采用/);

  // 2. Persisted acknowledgedAction hides buttons and shows settled badge
  const ackedHtml = renderToStaticMarkup(h(MobileReviewVerdictBox, {
    review: { id: "rev-ack", verdict: "changes_requested", decidedAt: 5000, acknowledgedAction: "accept", issues: ["风险 1"] },
    issues: ["风险 1"],
    workstationOnline: true,
    onAction: () => {},
  }));
  assert.doesNotMatch(ackedHtml, /按意见修订/);
  assert.match(ackedHtml, /已确认采用当前交付/);

  // 3. Follow-up newer than review.decidedAt suppresses stale verdict buttons
  const staleHtml = renderToStaticMarkup(h(MobileReviewVerdictBox, {
    review: { id: "rev-stale", verdict: "changes_requested", decidedAt: 5000, issues: ["旧问题"] },
    issues: ["旧问题"],
    latestFollowupCreatedAt: 8000,
    workstationOnline: true,
    onAction: () => {},
  }));
  assert.doesNotMatch(staleHtml, /按意见修订/);

  // 3b. Per-button busyAction only shows "处理中…" on the active button, never flipping the sibling CTA
  const busyAcceptHtml = renderToStaticMarkup(h(MobileReviewVerdictBox, {
    review: { id: "rev-busy", verdict: "changes_requested", decidedAt: 5000, issues: ["风险 1"] },
    issues: ["风险 1"],
    busyAction: "accept",
    workstationOnline: true,
    onAction: () => {},
  }));
  assert.match(busyAcceptHtml, /class="m-btn m-btn-primary m-btn-sm" disabled="">按意见修订</);
  assert.match(busyAcceptHtml, /class="m-btn m-btn-secondary m-btn-sm" disabled="">处理中…</);

  // 4. MobileLearningReceiptRow hides persisted receipt.undone === true cleanly after reload
  const persistedUndoneHtml = renderToStaticMarkup(h(MobileLearningReceiptRow, {
    receipt: {
      id: "lr-p-1",
      scope: "global",
      scopeLabel: "全局偏好",
      key: "tone",
      summary: "保持简洁",
      undone: true,
    },
    workstationOnline: true,
    onUndo: () => {},
  }));
  assert.equal(persistedUndoneHtml, "", "persisted undone receipts stay cleanly hidden after reload");

  // 5. MobileParallelCollabRow keeps full steps in sheet, surfaces compact alert/retry strip + live pending approval pill
  const coder = { id: "ag_coder", name: "代码专家", slug: "coder", archived: false };
  const agentsById = new Map([[coder.id, coder]]);
  const failedGroup = {
    id: "collab:sub-fail",
    anchorEntryId: "e-fail",
    foldedEntryIds: new Set(),
    steps: [{
      entry: { kind: "timeline", id: "e-fail", at: 100, item: { id: "i-fail", kind: "subtask_event", subKind: "failed", taskId: "sub-fail", fromAgentId: coder.id, title: "编译校验", body: "FAILED_SUBTASK_VISIBLE_BODY", at: 100 } },
      entryIndex: 0,
      kind: "subtask",
      taskId: "sub-fail",
      agentId: coder.id,
      title: "编译校验",
      body: "FAILED_SUBTASK_VISIBLE_BODY",
      status: "failed",
      at: 100,
      artifactIds: [],
      error: "tsc failed",
      presentation: { kind: "agent_message", turnKind: "subtask", taskStatus: "failed" },
    }],
    subtaskSteps: [{
      entry: { kind: "timeline", id: "e-fail", at: 100, item: { id: "i-fail", kind: "subtask_event", subKind: "failed", taskId: "sub-fail", fromAgentId: coder.id, title: "编译校验", body: "FAILED_SUBTASK_VISIBLE_BODY", at: 100 } },
      entryIndex: 0,
      kind: "subtask",
      taskId: "sub-fail",
      agentId: coder.id,
      title: "编译校验",
      body: "FAILED_SUBTASK_VISIBLE_BODY",
      status: "failed",
      at: 100,
      artifactIds: [],
      error: "tsc failed",
      presentation: { kind: "agent_message", turnKind: "subtask", taskStatus: "failed" },
    }],
    participantAgentIds: [coder.id],
    phase: "incomplete",
    counts: { total: 1, running: 0, queued: 0, completed: 0, failed: 1, stopped: 0, interrupted: 0 },
  };
  const failedHtml = renderToStaticMarkup(h(MobileParallelCollabRow, {
    group: failedGroup,
    agentsById,
    matterDocs: [],
    artifactsById: new Map(),
    pendingDecisions: [{ id: "ap-sub-1", taskId: "sub-fail", status: "pending", title: "批准命令" }],
    entries: [failedGroup.steps[0].entry],
    workstationOnline: true,
    executionTrace: () => ({}),
    renderArtifactChips: () => null,
    renderInlineDocs: () => null,
    onRetryTask: () => {},
  }));
  assert.match(failedHtml, /aria-haspopup="dialog" aria-expanded="false"/, "full collab timeline lives in bottom sheet");
  assert.match(failedHtml, />待审批</, "live pendingDecisions matching subtask taskId lights up 待审批 pill");
  assert.match(failedHtml, /class="m-collab-alert-strip"/);
  assert.match(failedHtml, /tsc failed/);
  assert.match(failedHtml, />重试</);
  assert.doesNotMatch(failedHtml, /FAILED_SUBTASK_VISIBLE_BODY/, "subtask body stays inside sheet instead of dumping into thread");

  // 6. Collapsed completed group hoists non-duplicate subtask artifacts
  const art = { id: "art-sub-1", name: "audit-report.pdf", mime: "application/pdf", size: 2048, createdAt: 200 };
  const doneGroup = {
    ...failedGroup,
    id: "collab:sub-done",
    phase: "completed",
    counts: { total: 1, running: 0, queued: 0, completed: 1, failed: 0, stopped: 0, interrupted: 0 },
    steps: [{
      ...failedGroup.steps[0],
      body: "COLLAPSED_BODY_HIDDEN",
      status: "completed",
      error: undefined,
      artifactIds: [art.id],
      presentation: { kind: "agent_message", turnKind: "subtask", taskStatus: "completed" },
    }],
    subtaskSteps: [{
      ...failedGroup.steps[0],
      body: "COLLAPSED_BODY_HIDDEN",
      status: "completed",
      error: undefined,
      artifactIds: [art.id],
      presentation: { kind: "agent_message", turnKind: "subtask", taskStatus: "completed" },
    }],
  };
  const doneHtml = renderToStaticMarkup(h(MobileParallelCollabRow, {
    group: doneGroup,
    agentsById,
    matterDocs: [],
    artifactsById: new Map([[art.id, art]]),
    entries: [doneGroup.steps[0].entry],
    workstationOnline: true,
    executionTrace: () => ({}),
    renderArtifactChips: (arts) => arts.map((a) => h("span", { key: a.id, className: "test-hoisted-art" }, a.name)),
    renderInlineDocs: () => null,
  }));
  assert.match(doneHtml, /aria-expanded="false"/);
  assert.doesNotMatch(doneHtml, /COLLAPSED_BODY_HIDDEN/);
  assert.match(doneHtml, /class="test-hoisted-art">audit-report\.pdf</, "collapsed group must hoist subtask artifacts");
});

test("single-model subagent architecture: MobileExecutionTrace renders inline subagent progress step cleanly without engineering jargon", () => {
  const payload = JSON.stringify({
    __keylineSubagent: 1,
    executionPath: "external_adapter",
    providerId: "rt:codex",
    providerName: "Codex",
    providerPreset: "codex",
    model: "gpt-5.4",
    title: "核查认证模块改动",
    readOnly: true,
    status: "running",
    startedAt: Date.now() - 18_000,
    durationMs: 18_000,
    activeLabel: "读取 auth.ts",
    steps: [
      { id: "s1", kind: "tool", name: "read_file", label: "读取 auth.ts", status: "running", startedAt: Date.now() - 5_000 },
    ],
  });
  const html = renderToStaticMarkup(h(MobileExecutionTrace, {
    runId: "run-sub-1",
    status: "running",
    presentation: "inline",
    tools: [{
      id: "tc-sub-1",
      name: "mcp__keyline__run_engine_subagent",
      label: "Codex · 核查认证模块改动 · 读取 auth.ts",
      status: "running",
      output: payload,
    }],
  }));
  assert.match(html, /Codex/);
  assert.match(html, /核查认证模块改动/);
  assert.doesNotMatch(html, /独立复核|干净上下文|异构引擎|只读隔离|Sub-Agent/);
});

test("mobile ux hardening: MobilePartnerChat shows promote-to-task for ext:* channels & review matching reads reviewRound/parentTaskId fallbacks", () => {
  const lead = { id: "ag_lead", name: "首席搭档", slug: "chief", archived: false };
  const reviewer = { id: "ag_rev", name: "跨引擎复核官", slug: "rev", archived: false };
  const baseStore = {
    workstationOnline: true,
    workstationName: "MacBook Pro",
    computerLabel: "MacBook",
    agents: [lead, reviewer],
    agentsById: new Map([[lead.id, lead], [reviewer.id, reviewer]]),
    channels: [
      { id: "ext:feishu:g1", kind: "direct", title: "[飞书] 客户群", primaryAgentId: lead.id, archived: false },
      { id: "channel:general", kind: "direct", title: "首席搭档", primaryAgentId: lead.id, archived: false },
    ],
    matters: [],
    liveRuns: [],
    activeAsyncCommands: [],
    pendingApprovals: [],
    draftSlot: (_kind, id) => ({ cache: new Map(), key: `slot:${id}` }),
    fetchChannelSnapshot: async () => ({ channelId: "ext:feishu:g1", messages: [], runs: [] }),
    fetchChannelDocuments: async () => [],
    sendDirectMessage: async () => {},
    stopDirectRun: async () => {},
    uploadFiles: async () => [],
    downloadArtifact: async () => {},
    showToast: () => {},
  };

  const extHtml = renderToStaticMarkup(
    h(MobileCardWorkspace.Provider, {
      value: { agents: [lead], matters: [], onOpenLink: () => {}, onOpenNewTask: () => {} },
    }, h(MobilePartnerChat, {
      target: { channelId: "ext:feishu:g1", agentId: lead.id, title: "客户群" },
      store: baseStore,
      active: true,
      onBack: () => {},
      onOpenMatter: () => {},
    })),
  );
  assert.match(extHtml, /class="m-nav-text-btn">转为任务</, "external channels expose promote-to-task in navbar");

  const directHtml = renderToStaticMarkup(
    h(MobileCardWorkspace.Provider, {
      value: { agents: [lead], matters: [], onOpenLink: () => {}, onOpenNewTask: () => {} },
    }, h(MobilePartnerChat, {
      target: { channelId: "channel:general", agentId: lead.id, title: "首席搭档" },
      store: baseStore,
      active: true,
      onBack: () => {},
      onOpenMatter: () => {},
    })),
  );
  assert.doesNotMatch(directHtml, /class="m-nav-text-btn">转为任务</, "non-external direct chats must not show external promote button");

  // Review metadata fallback: reviewRound + parentTaskId matches round 2 review even when reviewId & runId are absent
  const matter = {
    task: {
      id: "m-rev-meta",
      title: "复核元数据匹配测试",
      text: "实现功能",
      status: "completed",
      taskKind: "matter",
      ownerAgentId: lead.id,
      assigneeAgentId: lead.id,
      createdAt: 1_000,
      updatedAt: 5_000,
      finishedAt: 5_000,
      result: { text: "已完成", artifacts: [] },
    },
    ownerAgentId: lead.id,
    collaboratorIds: [],
    matterPhase: "completed",
    disposition: "needs_action",
  };
  const timeline = [
    {
      id: "subtask-rev-2",
      kind: "subtask_event",
      subKind: "review_completed",
      taskId: "sub-review-2",
      fromAgentId: reviewer.id,
      title: "独立复核（第 2 轮）",
      body: "第 2 轮复核发现 1 项待修订。",
      at: 4_000,
      metadata: {
        taskKind: "review",
        status: "completed",
        parentTaskId: "m-rev-meta",
        reviewRound: 2,
      },
    },
  ];
  const reviewsByTask = {
    "m-rev-meta": [
      { id: "rev-r1", taskId: "m-rev-meta", round: 1, reviewerAgentId: reviewer.id, verdict: "approved", issues: [], createdAt: 2_000, decidedAt: 2_500 },
      { id: "rev-r2", taskId: "m-rev-meta", round: 2, reviewerAgentId: reviewer.id, verdict: "changes_requested", issues: ["补齐第 2 轮边界校验"], createdAt: 3_500, decidedAt: 4_000 },
    ],
  };
  const threadModel = buildMatterThreadModel({ matter, timeline, runsByTask: {} });
  const presentationCtx = { rootTaskId: matter.task.id, matterTitle: matter.task.title, timeline, agentsById: baseStore.agentsById };
  const threadHtml = renderToStaticMarkup(h(MobileMatterThread, {
    taskId: matter.task.id,
    matter,
    xray: {
      matter,
      timeline,
      runsByTask: {},
      reviewsByTask,
      decisions: [],
      artifacts: [],
      inputArtifacts: [],
      documents: [],
      subtasks: [],
      edges: [],
    },
    threadModel,
    presentationCtx,
    inputArtifactsById: new Map(),
    artifactsById: new Map(),
    pendingDecisions: [],
    interactionState: "needs_review",
    queued: false,
    isRunning: false,
    summary: "",
    store: { ...baseStore, handleReviewAction: async () => ({}) },
  }));
  assert.match(threadHtml, /data-verdict="changes_requested"/, "must match round 2 review via parentTaskId + reviewRound");
  assert.match(threadHtml, /补齐第 2 轮边界校验/);
  assert.match(threadHtml, /按意见修订/);
});

test("mobile root tabs open Partners, Tasks and Me while external messages remain a pushed view", () => {
  // 1. Partners, Tasks and Me are root views.
  assert.equal(normalizeMobileRootTab("partners"), "partners");
  assert.equal(normalizeMobileRootTab("approvals"), "tasks");
  assert.equal(normalizeMobileRootTab("inbox"), "tasks");
  assert.equal(normalizeMobileRootTab("devices"), "tasks");
  const tabBarHtml = renderToStaticMarkup(h(MobileTabBar, {
    activeTab: "tasks",
    onSelectTab: () => {},
    tasksBadge: 3,
    tasksUrgent: true,
    meAlertDot: true,
  }));
  assert.equal(tabBarHtml.match(/class="m-tab-btn/g)?.length, 3);
  assert.match(tabBarHtml, />伙伴<.*>任务<.*>我的</);
  assert.match(tabBarHtml, />任务</);
  assert.match(tabBarHtml, />我的</);
  assert.doesNotMatch(tabBarHtml, />待处理<|>设备</, "redundant inbox/devices root tabs must not appear in bottom bar");
  assert.match(tabBarHtml, /m-tab-badge is-danger">3</);
  assert.match(tabBarHtml, /m-tab-dot is-warn/);

  // 2. MobileTasksTab: ZERO multi-partner squad strip wall; single Chief Mofli crown button in navbar + on-demand external chip
  const chief = {
    id: "agent:coordinator",
    name: "首席搭档",
    slug: "chief",
    roleTitle: "统筹规划与任务调度",
    description: "负责全局拆解与跟进",
    isSecretary: true,
    runtimeProviderId: "rt:claude",
    runtimeOverride: { model: "sonnet-4" },
    executionSafetyMode: "workspace_write",
    archived: false,
    updatedAt: 300,
  };
  const coder = {
    id: "ag_coder",
    name: "研发专家",
    slug: "coder",
    roleTitle: "全栈实现",
    runtimeProviderId: "rt:codex",
    archived: false,
    updatedAt: 200,
  };
  const archived = {
    id: "ag_archived",
    name: "已归档伙伴",
    slug: "old",
    archived: true,
    updatedAt: 50,
  };
  const extFeishu = {
    id: "ext:feishu:grp_prod",
    kind: "direct",
    title: "[飞书] 产品研发群",
    primaryAgentId: chief.id,
    archived: false,
    lastActivityAt: 900,
    lastReplyAt: 900,
    lastViewedAt: 500,
    externalLink: { platform: "feishu", sourceKind: "group", externalTitle: "产品研发群" },
  };
  const extWecom = {
    id: "ext:wecom:dm_vip",
    kind: "direct",
    title: "[企业微信] VIP 客户",
    primaryAgentId: coder.id,
    archived: false,
    lastActivityAt: 800,
    lastReplyAt: 700,
    lastViewedAt: 700,
    externalLink: { platform: "wecom", sourceKind: "peer_dm", externalTitle: "VIP 客户" },
  };
  const legacyTopic = {
    id: "channel:topic:old1",
    kind: "direct",
    title: "旧版私聊",
    primaryAgentId: chief.id,
    archived: false,
    lastActivityAt: 400,
    lastReplyAt: 400,
    lastViewedAt: 100,
  };

  const baseStore = {
    bridge: {
      wsStatus: "connected",
      workstation: { id: "ws-1", name: "MacBook Pro" },
      session: { user: { id: "u1", email: "boss@keyline.ai", displayName: "Boss", region: "cn" } },
      meta: { region: "cn", capabilities: [] },
    },
    workstations: [{ id: "ws-1", name: "MacBook Pro", online: true }],
    onlineWorkstations: [{ id: "ws-1", name: "MacBook Pro", online: true }],
    workstationOnline: true,
    loading: false,
    refreshing: false,
    secretaryAgentId: chief.id,
    providers: [
      { id: "rt:claude", name: "Claude Code", available: true },
      { id: "rt:codex", name: "Codex", available: true },
    ],
    agents: [coder, archived, chief],
    agentsById: new Map([[chief.id, chief], [coder.id, coder], [archived.id, archived]]),
    channels: [extFeishu, extWecom, legacyTopic],
    legacyMigratableChannelIds: [legacyTopic.id],
    liveRuns: [{ id: "run-1", channelId: "ch-m1", agentId: coder.id, phase: "answer", kind: "task", startedAt: 850 }],
    activeAsyncCommands: [],
    activeRunCountsByAgent: { [coder.id]: 1 },
    pendingApprovals: [],
    projects: [],
    matters: [
      {
        task: { id: "m-owner-hidden", title: "整理季度复盘", text: "汇总本周进展", status: "completed", ownerAgentId: chief.id, updatedAt: 920 },
        ownerAgentId: chief.id,
        collaboratorIds: [],
        matterPhase: "completed",
        disposition: "needs_action",
        pendingDecisionCount: 0,
        bossSummary: "已完成初稿",
      },
    ],
  };

  // Tasks tab keeps header clean (Search + New only, no Chief crown button) and hides owner names/avatars on task list rows
  const tasksHtml = renderToStaticMarkup(h(MobileTasksTab, {
    store: baseStore,
    attentionCounts: "",
    onOpenMatter: () => {},
    onOpenNewTask: () => {},
    onOpenChat: () => {},
    onOpenExternalChannels: () => {},
  }));
  assert.doesNotMatch(tasksHtml, /m-nav-chief-btn/, "Chief crown button must not render in Tasks navbar");
  assert.doesNotMatch(tasksHtml, /m-squad-strip|m-squad-avatar-chip/, "horizontal multi-partner squad wall must be removed from Tasks tab");
  assert.doesNotMatch(tasksHtml, /Mofli 总管|研发专家|已归档伙伴|默认伙伴/, "task rows and Tasks header must not display partner owner names");
  assert.match(tasksHtml, /整理季度复盘/);
  assert.match(tasksHtml, /已完成初稿/);
  assert.match(tasksHtml, /class="m-ext-inbox-chip is-unread" data-unread="true"/);
  assert.match(tasksHtml, /class="m-ext-inbox-label">外部消息</);

  // Digital Partners entry lives inside MobileMeTab under Workspace & Services with partner count and unread legacy dot
  const installGuideStub = { isStandalone: true, canNativeInstall: false, triggerNativeInstall: async () => {}, openGuide: () => {} };
  const meHtml = renderToStaticMarkup(h(MobileMeTab, {
    store: baseStore,
    teamCount: 0,
    installGuide: installGuideStub,
    onOpenPage: () => {},
  }));
  assert.match(meHtml, /数字伙伴/);
  assert.match(meHtml, /class="m-me-partners-value"[^>]*>.*class="m-unread-dot".*<span>首席搭档<\/span>/s);

  // Disconnected workstation or zero active agents hides the Digital Partners row in Me tab
  const meNoAgentsHtml = renderToStaticMarkup(h(MobileMeTab, {
    store: { ...baseStore, agents: [archived], agentsById: new Map([[archived.id, archived]]) },
    teamCount: 0,
    installGuide: installGuideStub,
    onOpenPage: () => {},
  }));
  assert.doesNotMatch(meNoAgentsHtml, /数字伙伴/, "Digital Partners entry hides when no active agents exist");

  // Pending external approvals elevate external chip to warn badge; 0 legacy hides unread dot in Me tab
  const chiefBusyWarnStore = {
    ...baseStore,
    liveRuns: [{ id: "run-chief", channelId: "ch-c1", agentId: chief.id, phase: "answer", kind: "task", startedAt: 950 }],
    activeRunCountsByAgent: { [chief.id]: 1 },
    pendingApprovals: [
      { id: "ap-ext-1", channelId: extFeishu.id, agentId: chief.id, actionKind: "external_send", title: "发消息", detail: {}, status: "pending", createdAt: 950 },
    ],
    legacyMigratableChannelIds: [],
  };
  const warnHtml = renderToStaticMarkup(h(MobileTasksTab, {
    store: chiefBusyWarnStore,
    attentionCounts: "",
    onOpenMatter: () => {},
    onOpenNewTask: () => {},
  }));
  assert.doesNotMatch(warnHtml, /m-nav-chief-btn/);
  assert.match(warnHtml, /class="m-ext-inbox-chip is-warn"/);
  assert.match(warnHtml, /class="m-ext-inbox-badge is-warn">1</);
  const meCleanHtml = renderToStaticMarkup(h(MobileMeTab, {
    store: chiefBusyWarnStore,
    teamCount: 0,
    installGuide: installGuideStub,
    onOpenPage: () => {},
  }));
  assert.match(meCleanHtml, /数字伙伴/);
  assert.doesNotMatch(meCleanHtml, /有未读历史私聊/);

  // Zero external channels takes zero space (on-demand chip omitted completely)
  const noExtHtml = renderToStaticMarkup(h(MobileTasksTab, {
    store: { ...baseStore, channels: [] },
    attentionCounts: "",
    onOpenMatter: () => {},
    onOpenNewTask: () => {},
  }));
  assert.doesNotMatch(noExtHtml, /m-ext-inbox-chip/, "external messages chip must not render when no external channels exist");

  // 3. MobileChiefCommandContent (首席指挥抽屉): Crown Chief section -> Primary CTA -> Subordinate Specialists -> Quiet Legacy row
  const chiefRow = {
    agent: chief,
    externalChannels: [extFeishu],
    lastActivityAt: 900,
    pendingApprovalCount: 1,
    activeTaskCount: 2,
    engineSummary: "Claude Code · sonnet-4",
    isChief: true,
    hasUnread: true,
    liveStatus: { isBusy: false, avatarScene: "idle" },
  };
  const specialistRow = {
    agent: coder,
    externalChannels: [],
    lastActivityAt: 850,
    pendingApprovalCount: 0,
    activeTaskCount: 1,
    engineSummary: "Codex",
    isChief: false,
    hasUnread: false,
    liveStatus: { isBusy: true, badgeKind: "chat", badgeLabel: "推进中", avatarScene: "responding" },
  };

  const cmdWithSpecialistsHtml = renderToStaticMarkup(h(MobileChiefCommandContent, {
    chief: chiefRow,
    specialists: [specialistRow],
    legacyLocalChannels: [legacyTopic],
    workstationOnline: true,
    pendingByChannel: new Map([[extFeishu.id, 1]]),
    onStartTask: () => {},
    onSelectSpecialist: () => {},
    onOpenLegacyChats: () => {},
    onOpenExternalChannel: () => {},
  }));
  assert.match(cmdWithSpecialistsHtml, /class="m-chief-cmd-sheet"/);
  assert.match(cmdWithSpecialistsHtml, /class="pp-mofli-avatar" data-size="lg"[^>]*data-live="true"/);
  assert.match(cmdWithSpecialistsHtml, /class="m-pill is-accent">工作区伙伴</);
  assert.match(cmdWithSpecialistsHtml, /负责全局拆解与跟进/);
  assert.match(cmdWithSpecialistsHtml, /Claude Code · sonnet-4/);
  assert.match(cmdWithSpecialistsHtml, /工作区可写/);
  assert.match(cmdWithSpecialistsHtml, /已绑定外部消息 \(1\)/);
  assert.match(cmdWithSpecialistsHtml, /产品研发群/);
  assert.match(cmdWithSpecialistsHtml, /发起新任务/);
  assert.doesNotMatch(cmdWithSpecialistsHtml, /向首席发起任务|专精帮手|m-chief-cmd-specialist-name|m-chief-cmd-dispatch-pill|研发专家/);
  assert.match(cmdWithSpecialistsHtml, /历史私聊记录 \(1\)/);
  assert.match(cmdWithSpecialistsHtml, /m-chief-cmd-legacy-row[\s\S]*m-unread-dot/);
  // Unmistakable top-down hierarchy: Primary CTA appears BEFORE quiet Legacy row
  const ctaIdx = cmdWithSpecialistsHtml.indexOf("发起新任务");
  const legacyIdx = cmdWithSpecialistsHtml.indexOf("历史私聊记录 (1)");
  assert.ok(ctaIdx > 0 && legacyIdx > ctaIdx, "Primary CTA -> Legacy hierarchy must hold");

  // Solo Partner (0 legacy chats, 0 external channels): clean single-partner sheet with zero legacy row
  const cmdSoloHtml = renderToStaticMarkup(h(MobileChiefCommandContent, {
    chief: { ...chiefRow, externalChannels: [] },
    specialists: [],
    legacyLocalChannels: [],
    workstationOnline: true,
    onStartTask: () => {},
  }));
  assert.match(cmdSoloHtml, /class="m-pill is-accent">工作区伙伴</);
  assert.match(cmdSoloHtml, /发起新任务/);
  assert.doesNotMatch(cmdSoloHtml, /m-chief-cmd-legacy-row/, "legacy row must stay hidden when 0 legacy chats");
  assert.doesNotMatch(cmdSoloHtml, /已绑定外部消息|专精帮手/);

  // 4. Partner Profile Sheet content shows bound external channels for this partner
  const profileHtml = renderToStaticMarkup(h(MobilePartnerProfileContent, {
    partner: chiefRow,
    pendingByChannel: new Map([[extFeishu.id, 1]]),
    onOpenExternalChannel: () => {},
  }));
  assert.match(profileHtml, /已绑定外部消息 \(1\)/);
  assert.match(profileHtml, /产品研发群/);
  assert.match(profileHtml, /飞书群聊/);
  assert.match(profileHtml, /data-platform="feishu"/);
  assert.match(profileHtml, /1 待审批/);
  assert.match(profileHtml, /工作区可写/);

  // 5. Dedicated pushed MobileExternalChannelsPage (<=5 channels hides search; >5 channels shows search)
  const extPageHtml = renderToStaticMarkup(h(MobileExternalChannelsPage, {
    store: chiefBusyWarnStore,
    backLabel: "任务",
    onBack: () => {},
    onOpenChat: () => {},
    onPromoteExternalToTask: () => {},
  }));
  assert.match(extPageHtml, /class="m-pushed-page" aria-label="外部消息"/);
  assert.match(extPageHtml, /<span>任务<\/span>/);
  assert.match(extPageHtml, /data-platform="feishu"/);
  assert.match(extPageHtml, /data-platform="wecom"/);
  assert.match(extPageHtml, /产品研发群/);
  assert.match(extPageHtml, /VIP 客户/);
  assert.doesNotMatch(extPageHtml, /@Mofli 总管|@研发专家/, "external channel rows must not append partner @name noise");
  assert.match(extPageHtml, /1 待审批/);
  assert.match(extPageHtml, /class="m-ext-more-btn" aria-label="更多操作：产品研发群" aria-haspopup="dialog"/);
  assert.doesNotMatch(extPageHtml, /aria-label="搜索外部消息"/, "search stays hidden when 5 or fewer external channels exist");

  const sixChannels = Array.from({ length: 6 }, (_, i) => ({
    id: `ext:dingtalk:grp_${i}`,
    kind: "direct",
    title: `[钉钉] 外部群 ${i + 1}`,
    primaryAgentId: chief.id,
    archived: false,
    lastActivityAt: 1000 - i * 10,
    externalLink: { platform: "dingtalk", sourceKind: "group", externalTitle: `外部群 ${i + 1}` },
  }));
  const extManyHtml = renderToStaticMarkup(h(MobileExternalChannelsPage, {
    store: { ...baseStore, channels: sixChannels },
    onBack: () => {},
    onOpenChat: () => {},
  }));
  assert.match(extManyHtml, /aria-label="搜索外部消息"/, "optional search renders when more than 5 external channels exist");
  assert.match(extManyHtml, /data-platform="dingtalk"/);
});

test("mobile thread redesign P0+P1: single-line turn header, inline wiki receipts, execution plan rail, unified live bar, inline send mode pill, and folded approval details", () => {
  // 1. MobileUnifiedLiveBar consolidates commands + watches + queue into ONE compact 38px bar with +N overflow count
  const unifiedBarHtml = renderToStaticMarkup(h(MobileUnifiedLiveBar, {
    commands: [{
      jobId: "cmd-1",
      label: "npm run build:web",
      command: "npm run build:web",
      startedAt: Date.now() - 42_000,
      status: "running",
    }],
    watches: [{
      watchId: "w-1",
      kind: "http_poll",
      label: "等待 CI 完成",
      status: "active",
      createdAt: Date.now() - 120_000,
    }],
    queuedItems: [{
      taskId: "q-1",
      displaySummary: "补充暗色验收图",
      isSynthetic: false,
      canRestoreToComposer: true,
      attachments: [],
      attachmentNames: [],
    }],
    partnerName: "幕僚长",
    workstationOnline: true,
  }));
  assert.match(unifiedBarHtml, /class="m-live-dock m-unified-live-bar" data-primary-kind="commands"/);
  assert.match(unifiedBarHtml, /class="m-dock-status-bar is-compact"/);
  assert.match(unifiedBarHtml, /class="m-unified-extra-cnt"[^>]*>\+2</);
  assert.equal(unifiedBarHtml.match(/class="m-dock-status-bar/g)?.length, 1, "must collapse 3 docks into 1 compact status bar");

  // 2. MobileExecutionPlanRail renders rolling 3-row window for >4 steps with progress count and live command subtitle
  const planRailHtml = renderToStaticMarkup(h(MobileExecutionPlanRail, {
    plan: {
      steps: [
        { id: "s1", title: "分析现状布局", status: "completed" },
        { id: "s2", title: "收敛信息层级与节奏", status: "completed" },
        { id: "s3", title: "重构移动端组件与样式", status: "in_progress" },
        { id: "s4", title: "运行构建与单测", status: "pending" },
        { id: "s5", title: "390px 浅暗色实景验收", status: "pending" },
      ],
    },
    activeCommands: [{
      jobId: "cmd-2",
      label: "构建检查",
      command: "npm run build:web",
      startedAt: Date.now() - 15_000,
      status: "running",
    }],
    live: true,
  }));
  assert.match(planRailHtml, /class="m-exec-plan-rail" data-live="true"/);
  assert.match(planRailHtml, /执行进度 · 2\/5/);
  assert.doesNotMatch(planRailHtml, /还差 \d+ 步/);
  assert.doesNotMatch(planRailHtml, /m-exec-plan-bar-/);
  assert.match(planRailHtml, /class="m-exec-plan-head m-exec-plan-head-btn" aria-expanded="false"/);
  assert.match(planRailHtml, /class="m-exec-plan-chev"/);
  assert.equal(planRailHtml.match(/class="m-exec-plan-step"/g)?.length, 3, "plans with >4 steps show a 3-row rolling window");
  assert.match(planRailHtml, /\$ npm run build:web/);
  assert.doesNotMatch(planRailHtml, /390px 浅暗色实景验收/, "distant future step is folded behind All toggle");

  // 3. The editor precedes an independent toolbar that contains the running mode.
  const composerHtml = renderToStaticMarkup(h(MobileComposer, {
    draftSlot: { cache: new Map(), key: "test-composer" },
    placeholder: "补充要求…",
    running: true,
    runningSendMode: "insert",
    runningSendModeLabel: "插入",
    onToggleRunningSendMode: () => {},
    onSend: async () => true,
  }));
  assert.match(composerHtml, /<textarea\b[^>]*>[\s\S]*?<\/textarea>\s*<div class="m-composer-action-bar">[\s\S]*?class="m-attachment-picker m-composer-control"/);
  assert.match(composerHtml, /class="m-composer-mode-pill is-insert"/);
  assert.match(composerHtml, />插入</);
  const idleComposerHtml = renderToStaticMarkup(h(MobileComposer, {
    draftSlot: { cache: new Map(), key: "test-composer-idle" },
    placeholder: "补充要求…",
    running: false,
    runningSendMode: "insert",
    runningSendModeLabel: "插入",
    onToggleRunningSendMode: () => {},
    onSend: async () => true,
  }));
  assert.doesNotMatch(idleComposerHtml, /m-composer-mode-pill/, "send mode pill stays hidden when task is idle");

  // 4. MobileApprovalCard folds verbose command & AI script details inside closed-by-default <details> while surfacing interception inline
  const approvalHtml = renderToStaticMarkup(h(MobileApprovalCard, {
    store: { agentsById: new Map(), bridge: { devices: [] }, workstationOnline: true },
    approval: {
      id: "ap-fold-details",
      title: "执行构建并更新开发预览",
      actionKind: "destructive_command",
      summary: "即将更新本地开发预览包",
      status: "pending",
      createdAt: 1000,
      detail: {
        command: "env -u CI npm run dev:mac",
        cwd: "/Users/demo/Keyline",
        interceptionReason: "将覆盖 ~/Applications/Keyline Dev.app",
        aiCommandExplanation: {
          status: "ready",
          whatItDoes: "重新构建 macOS 开发版并替换预览包",
          impact: "覆盖本地预览应用",
        },
      },
      options: [
        { id: "allow", label: "允许执行", tone: "primary", recommended: true },
        { id: "deny", label: "取消", tone: "danger" },
      ],
    },
  }));
  assert.match(approvalHtml, /class="m-approval-interception-inline"/);
  assert.match(approvalHtml, /将覆盖 ~\/Applications\/Keyline Dev\.app/);
  assert.match(approvalHtml, /<details class="m-approval-details-fold"><summary class="m-approval-details-summary">/);
  assert.doesNotMatch(approvalHtml, /<details class="m-approval-details-fold" open/, "technical command/script details must default closed");
  assert.match(approvalHtml, /AI 解读/);

  // 5. MobileMatterThread binds explicit wiki writes to turn tails via partitionMatterWikiReceipts & uses single-line header + avatar engine corner
  const lead = { id: "ag-lead", name: "幕僚长", slug: "chief", runtimeProviderId: "rt:claude" };
  const matter = {
    task: {
      id: "m-p0-p1",
      title: "梳理移动端对话流",
      text: "帮我更新移动端交互规范",
      status: "completed",
      ownerAgentId: lead.id,
      assigneeAgentId: lead.id,
      runtimeProviderId: "rt:claude",
      createdAt: 1_000,
      updatedAt: 4_000,
      result: { text: "已更新项目文档与设计规范。" },
    },
    ownerAgentId: lead.id,
    collaboratorIds: [],
    matterPhase: "completed",
    disposition: "needs_action",
    pendingDecisionCount: 0,
    bossSummary: "已更新项目文档",
  };
  const runsByTask = {
    "m-p0-p1": {
      runId: "run-root-1",
      taskId: "m-p0-p1",
      status: "completed",
      runtimeProviderId: "rt:claude",
      createdAt: 1_100,
      updatedAt: 3_500,
      durationMs: 2_400,
      tools: [{ id: "t1", name: "project_wiki_write", label: "写入资料库", status: "completed", startedAt: 1_500, finishedAt: 2_000 }],
      cliLogCount: 0,
    },
  };
  const threadModel = buildMatterThreadModel({ matter, timeline: [], runsByTask });
  const providers = [{ id: "rt:claude", name: "Claude Code", preset: "claude", kind: "cli_process", available: true }];
  const presentationCtx = {
    rootTaskId: matter.task.id,
    matterTitle: matter.task.title,
    timeline: [],
    agentsById: new Map([[lead.id, lead]]),
    providersById: new Map(providers.map((p) => [p.id, p])),
  };
  const wikiPart = partitionMatterWikiReceipts({
    projectId: "proj-1",
    revisions: [{
      seq: 42,
      projectId: "proj-1",
      matterId: matter.task.id,
      runId: "run-root-1",
      actorType: "agent",
      reason: "同步移动端改版规范",
      changes: [{ relativePath: "wiki/mobile-redesign.md", action: "modified", linesAdded: 12, linesRemoved: 2 }],
      createdAt: 2_100,
    }],
    executedActions: [],
    entries: threadModel.entries,
    rootTaskId: matter.task.id,
    rootRunId: "run-root-1",
    runsByTask,
    presentationCtx,
  });
  assert.equal(wikiPart.inlineByEntryId.size, 1, "explicit tool wiki write should bind inline to its owning turn");
  assert.equal(wikiPart.streamReceipts.length, 0, "bound wiki write should not duplicate in stream receipts");

  const threadHtml = renderToStaticMarkup(h(MobileMatterThread, {
    taskId: matter.task.id,
    matter,
    xray: {
      matter,
      timeline: [],
      runsByTask,
      decisions: [],
      artifacts: [],
      inputArtifacts: [],
      documents: [],
      subtasks: [],
    },
    threadModel,
    presentationCtx,
    inputArtifactsById: new Map(),
    artifactsById: new Map(),
    receipts: wikiPart.streamReceipts,
    inlineWikiReceiptsByEntryId: wikiPart.inlineByEntryId,
    wikiLatestSeqByPath: wikiPart.latestSeqByPath,
    wikiMatterSeqsByPath: wikiPart.matterSeqsByPath,
    pendingDecisions: [],
    interactionState: "needs_review",
    queued: false,
    isRunning: false,
    summary: "",
    store: {
      agents: [lead],
      agentsById: new Map([[lead.id, lead]]),
      providers,
      workstationOnline: true,
    },
    onFetchWikiDiff: async () => ({ unified: "+new" }),
  }));
  assert.match(threadHtml, /class="m-msg-meta is-turn-head"/, "assistant turn uses single-line unified header");
  assert.match(threadHtml, /class="m-avatar-engine-corner"/, "assistant avatar shows compact engine brand corner badge");
  assert.match(threadHtml, /class="m-inline-wiki-receipts"/, "explicit wiki write mounts directly at the owning turn tail");
  assert.match(threadHtml, /data-variant="inline"/);
  assert.match(threadHtml, /wiki\/mobile-redesign\.md/);
});

test("mobile thread redesign review regressions: diff loader cache, collab hoisted wiki receipts, partner chat active header, compact mode labels, cross-engine empty states, and single-round waiting plan rail", async () => {
  // 1. Wiki diff loader completes delayed RPC without getting stuck and invalidates cache when seqs grow on same path
  const states = new Map();
  let fetchCalls = 0;
  const loader = createWikiDiffLoader({
    fetchRange: async ({ toRevision }) => {
      fetchCalls += 1;
      await new Promise((r) => setTimeout(r, 5));
      return { unified: `@@ -1 +1 @@\n+rev-${toRevision}` };
    },
    onStateChange: (key, state) => {
      states.set(key, state);
    },
  });
  const fileV1 = { path: "wiki/mobile.md", firstSeq: 10, lastSeq: 10, seqs: [10], added: 3, removed: 0 };
  const fileV2 = { path: "wiki/mobile.md", firstSeq: 10, lastSeq: 12, seqs: [10, 12], added: 6, removed: 1 };
  const keyV1 = buildWikiDiffCacheKey("proj-1", fileV1.path, [{ fromRevision: 9, toRevision: 10 }]);
  const keyV2 = buildWikiDiffCacheKey("proj-1", fileV2.path, [{ fromRevision: 9, toRevision: 10 }, { fromRevision: 11, toRevision: 12 }]);
  assert.notEqual(keyV1, keyV2, "cache key must change when new revisions merge onto the same path");
  loader.ensureLoaded({ projectId: "proj-1", file: fileV1 });
  assert.equal(states.get(keyV1)?.loading, true);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(states.get(keyV1)?.loading, false);
  assert.match(states.get(keyV1)?.segments?.[0]?.unified ?? "", /\+rev-10/);
  loader.ensureLoaded({ projectId: "proj-1", file: fileV2 });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(states.get(keyV2)?.loading, false);
  assert.match((states.get(keyV2)?.segments ?? []).map((s) => s.unified).join("\n"), /\+rev-12/);
  assert.ok(fetchCalls >= 3);
  loader.dispose();

  // Scoped rollback conflict identity guard rejects stale conflicts after seqs grow
  const conflictV1 = {
    projectId: "proj-1",
    matterId: "m-1",
    receiptId: "rcpt-1",
    seqs: [10],
    conflicts: [{ relativePath: "wiki/mobile.md", matterLastSeq: 10, currentSeq: 11 }],
  };
  assert.equal(
    isMatchingPendingRollbackConflict(conflictV1, { projectId: "proj-1", matterId: "m-1", receiptId: "rcpt-1", seqs: [10] }),
    true,
  );
  assert.equal(
    isMatchingPendingRollbackConflict(conflictV1, { projectId: "proj-1", matterId: "m-1", receiptId: "rcpt-1", seqs: [10, 12] }),
    false,
  );

  // 2. Folded parallel collaboration subtasks hoist their explicit wiki receipts onto MobileParallelCollabRow
  const lead = { id: "ag-lead", name: "幕僚长", slug: "chief", runtimeProviderId: "rt:claude" };
  const dev = { id: "ag-dev", name: "研发专家", slug: "dev", runtimeProviderId: "rt:codex" };
  const qa = { id: "ag-qa", name: "测试专家", slug: "qa", runtimeProviderId: "rt:claude" };
  const providers = [
    { id: "rt:claude", name: "Claude Code", preset: "claude", kind: "cli_process", available: true },
    { id: "rt:codex", name: "Codex", preset: "codex", kind: "cli_process", available: true },
  ];
  const collabMatter = {
    task: {
      id: "m-collab-wiki",
      title: "并行协作写入资料库回归",
      text: "并行调研并更新资料库",
      status: "completed",
      ownerAgentId: lead.id,
      assigneeAgentId: lead.id,
      projectId: "proj-1",
      createdAt: 1_000,
      updatedAt: 8_000,
      result: { text: "已安排两位伙伴并行推进。" },
    },
    ownerAgentId: lead.id,
    collaboratorIds: [dev.id, qa.id],
    matterPhase: "completed",
    disposition: "needs_action",
    pendingDecisionCount: 0,
  };
  const collabTimeline = [
    {
      id: "sub:s1",
      kind: "subtask_event",
      subKind: "subtask_completed",
      taskId: "sub-dev-1",
      fromAgentId: dev.id,
      title: "更新架构文档",
      body: "已完成架构文档更新。",
      at: 3_000,
      metadata: { status: "completed", displayAt: 3_000 },
    },
    {
      id: "sub:s2",
      kind: "subtask_event",
      subKind: "subtask_completed",
      taskId: "sub-qa-1",
      fromAgentId: qa.id,
      title: "核对回归用例",
      body: "已补齐回归用例。",
      at: 4_000,
      metadata: { status: "completed", displayAt: 4_000 },
    },
  ];
  const collabRuns = {
    "sub-dev-1": { runId: "run-sub-dev-1", taskId: "sub-dev-1", status: "completed", createdAt: 2_000, updatedAt: 3_000, tools: [], cliLogCount: 0 },
    "sub-qa-1": { runId: "run-sub-qa-1", taskId: "sub-qa-1", status: "completed", createdAt: 2_200, updatedAt: 4_000, tools: [], cliLogCount: 0 },
  };
  const collabModel = buildMatterThreadModel({ matter: collabMatter, timeline: collabTimeline, runsByTask: collabRuns });
  const collabCtx = {
    rootTaskId: collabMatter.task.id,
    matterTitle: collabMatter.task.title,
    timeline: collabTimeline,
    agentsById: new Map([[lead.id, lead], [dev.id, dev], [qa.id, qa]]),
    providersById: new Map(providers.map((p) => [p.id, p])),
  };
  const collabWiki = partitionMatterWikiReceipts({
    projectId: "proj-1",
    revisions: [{
      seq: 88,
      projectId: "proj-1",
      matterId: collabMatter.task.id,
      runId: "run-sub-dev-1",
      actorType: "agent",
      reason: "并行子任务补充架构记录",
      changes: [{ relativePath: "wiki/collab-hoist.md", action: "modified", linesAdded: 19, linesRemoved: 2 }],
      createdAt: 2_800,
    }],
    executedActions: [],
    entries: collabModel.entries,
    rootTaskId: collabMatter.task.id,
    runsByTask: collabRuns,
    presentationCtx: collabCtx,
  });
  assert.equal(collabWiki.streamReceipts.length, 0, "subtask explicit write binds inline rather than stream");
  assert.equal(collabWiki.inlineByEntryId.size, 1);

  const collabHtml = renderToStaticMarkup(h(MobileMatterThread, {
    taskId: collabMatter.task.id,
    matter: collabMatter,
    xray: { matter: collabMatter, timeline: collabTimeline, runsByTask: collabRuns, decisions: [], artifacts: [], inputArtifacts: [], documents: [], subtasks: [] },
    threadModel: collabModel,
    presentationCtx: collabCtx,
    inputArtifactsById: new Map(),
    artifactsById: new Map(),
    receipts: collabWiki.streamReceipts,
    inlineWikiReceiptsByEntryId: collabWiki.inlineByEntryId,
    wikiLatestSeqByPath: collabWiki.latestSeqByPath,
    wikiMatterSeqsByPath: collabWiki.matterSeqsByPath,
    pendingDecisions: [],
    interactionState: "needs_review",
    queued: false,
    isRunning: false,
    summary: "",
    store: {
      agents: [lead, dev, qa],
      agentsById: collabCtx.agentsById,
      providers,
      workstationOnline: true,
    },
    onFetchWikiDiff: async () => ({ unified: "+hoisted" }),
  }));
  assert.match(collabHtml, /m-collab-work-row/);
  assert.match(collabHtml, /class="m-inline-wiki-receipts"/, "folded parallel collab subtask wiki writes must hoist onto the collab card");
  assert.match(collabHtml, /wiki\/collab-hoist\.md/);

  // 3. MobilePartnerChatStream activeRuns keeps <time> concise instead of cramming long tool labels into <time>
  const chatHtml = renderToStaticMarkup(h(MobilePartnerChatStream, {
    target: { channelId: "ch-p1", title: "超级长名称的专属伙伴" },
    agent: lead,
    messages: [],
    runs: [],
    activeRuns: [{
      id: "run-live-chat",
      channelId: "ch-p1",
      agentId: lead.id,
      phase: "tool",
      startedAt: Date.now() - 5_000,
      tools: [{ id: "t-long", name: "run_command", label: "VERY_LONG_TOOL_COMMAND_NAME_FOR_NARROW_SCREEN", status: "running", startedAt: Date.now() - 4_000 }],
    }],
    pendingApprovals: [],
    artifactsById: new Map(),
    documentsById: new Map(),
    store: {
      agents: [lead],
      agentsById: new Map([[lead.id, lead]]),
      providers,
      workstationOnline: true,
      bridge: { devices: [] },
    },
    onOpenLink: () => {},
  }));
  assert.doesNotMatch(chatHtml, /<time>[^<]*VERY_LONG_TOOL_COMMAND_NAME_FOR_NARROW_SCREEN/, "active partner chat <time> must not hold verbose tool names");

  // 4. MobileComposer defaults to compact 2-char Chinese labels ("排队" / "插入") when runningSendModeLabel is omitted
  const defaultQueueComposer = renderToStaticMarkup(h(MobileComposer, {
    draftSlot: { cache: new Map(), key: "compact-q" },
    placeholder: "排队等待本轮完成…",
    running: true,
    runningSendMode: "queue",
    onToggleRunningSendMode: () => {},
    onSend: async () => true,
  }));
  assert.match(defaultQueueComposer, /class="m-composer-mode-pill"[^>]*><span>排队<\/span>/);
  const defaultInsertComposer = renderToStaticMarkup(h(MobileComposer, {
    draftSlot: { cache: new Map(), key: "compact-i" },
    placeholder: "立即插入当前轮次…",
    running: true,
    runningSendMode: "insert",
    onToggleRunningSendMode: () => {},
    onSend: async () => true,
  }));
  assert.match(defaultInsertComposer, /class="m-composer-mode-pill is-insert"[^>]*><span>插入<\/span>/);

  // 5. Cross-engine step empty active/failed states render feedback + single-round waiting keeps MobileExecutionPlanRail
  const waitingMatter = {
    task: {
      id: "m-single-wait",
      title: "单轮等待与跨引擎空态回归",
      text: "跑构建并委派核查",
      status: "completed",
      ownerAgentId: lead.id,
      assigneeAgentId: lead.id,
      runtimeProviderId: "rt:claude",
      createdAt: 1_000,
      updatedAt: 5_000,
      result: { text: "已启动后台构建，完成后自动续跑。" },
    },
    ownerAgentId: lead.id,
    collaboratorIds: [],
    matterPhase: "running",
    disposition: "in_progress",
    pendingDecisionCount: 0,
    executionPlan: {
      updatedAt: 4_000,
      updatedByTaskId: "m-single-wait",
      steps: [
        { id: "p1", title: "编译 Web 包", status: "in_progress" },
        { id: "p2", title: "运行回归测试", status: "pending" },
      ],
    },
    activeAsyncCommands: [{
      jobId: "cmd-root-wait",
      taskId: "m-single-wait",
      label: "构建 Web",
      command: "npm run build:web",
      startedAt: Date.now() - 10_000,
      status: "running",
      wakeOnComplete: true,
    }],
  };
  const waitingModel = buildMatterThreadModel({ matter: waitingMatter, timeline: [], runsByTask: {} });
  const waitingCtx = {
    rootTaskId: waitingMatter.task.id,
    matterTitle: waitingMatter.task.title,
    timeline: [],
    agentsById: new Map([[lead.id, lead]]),
    providersById: new Map(providers.map((p) => [p.id, p])),
  };
  const waitingHtml = renderToStaticMarkup(h(MobileMatterThread, {
    taskId: waitingMatter.task.id,
    matter: waitingMatter,
    xray: {
      matter: waitingMatter,
      timeline: [],
      runsByTask: {},
      decisions: [],
      artifacts: [],
      inputArtifacts: [],
      documents: [],
      subtasks: [],
      activeAsyncCommands: waitingMatter.activeAsyncCommands,
    },
    threadModel: waitingModel,
    presentationCtx: waitingCtx,
    inputArtifactsById: new Map(),
    artifactsById: new Map(),
    pendingDecisions: [],
    interactionState: "in_progress",
    queued: false,
    isRunning: true,
    summary: "",
    store: { agents: [lead], agentsById: waitingCtx.agentsById, providers, workstationOnline: true },
  }));
  assert.match(waitingHtml, /class="m-exec-plan-rail" data-live="true"/, "single-round root_report waiting on async command must retain MobileExecutionPlanRail");
  assert.match(waitingHtml, /编译 Web 包/);

  const crossEmptyMatter = {
    task: {
      id: "m-cross-empty",
      title: "跨引擎委派空态",
      text: "委派执行",
      status: "completed",
      ownerAgentId: lead.id,
      assigneeAgentId: lead.id,
      createdAt: 1_000,
      updatedAt: 2_000,
      finishedAt: 2_000,
      result: { text: "已转交另一引擎处理。" },
    },
    ownerAgentId: lead.id,
    collaboratorIds: [],
    matterPhase: "running",
    disposition: "in_progress",
    pendingDecisionCount: 0,
  };
  const crossTimeline = [
    {
      id: "followup:ce-active",
      kind: "followup",
      subKind: "followup_running",
      taskId: "ce-active",
      fromAgentId: lead.id,
      title: "",
      body: "",
      at: 3_000,
      metadata: { status: "running", relayToProviderId: "rt:codex", returnToProviderId: "rt:claude", autoReturn: false },
    },
    {
      id: "followup:ce-failed",
      kind: "followup",
      subKind: "followup_failed",
      taskId: "ce-failed",
      fromAgentId: lead.id,
      title: "",
      body: "",
      at: 4_000,
      metadata: { status: "failed", error: "连接超时", relayToProviderId: "rt:codex", returnToProviderId: "rt:claude", autoReturn: false },
    },
  ];
  const crossModel = buildMatterThreadModel({ matter: crossEmptyMatter, timeline: crossTimeline, runsByTask: {} });
  const crossCtx = {
    rootTaskId: crossEmptyMatter.task.id,
    matterTitle: crossEmptyMatter.task.title,
    timeline: crossTimeline,
    agentsById: new Map([[lead.id, lead]]),
    providersById: new Map(providers.map((p) => [p.id, p])),
  };
  const crossHtml = renderToStaticMarkup(h(MobileMatterThread, {
    taskId: crossEmptyMatter.task.id,
    matter: crossEmptyMatter,
    xray: { matter: crossEmptyMatter, timeline: crossTimeline, runsByTask: {}, decisions: [], artifacts: [], inputArtifacts: [], documents: [], subtasks: [] },
    threadModel: crossModel,
    presentationCtx: crossCtx,
    inputArtifactsById: new Map(),
    artifactsById: new Map(),
    pendingDecisions: [],
    interactionState: "needs_review",
    queued: false,
    isRunning: false,
    summary: "",
    store: { agents: [lead], agentsById: crossCtx.agentsById, providers, workstationOnline: true },
    onRetryTask: async () => {},
  }));
  assert.match(crossHtml, /class="m-cross-engine-live"/, "empty active cross-engine step must show spinner feedback");
  assert.match(crossHtml, /正在执行中…/);
  assert.match(crossHtml, /class="m-recovery-card"/, "empty failed cross-engine step must render recovery feedback");
  assert.match(crossHtml, /连接超时/);
});

test("MobileExecutionPlanRail renders pure step progress without proposal cross-link, and legacy plan docs render as regular DOC cards", () => {
  const legacyPlanDoc = {
    id: "doc-mob-plan-1",
    docKey: "release-proposal.md",
    title: "FDE 服务端正式发布方案",
    kind: "plan",
    status: "draft",
    currentRevision: 2,
    updatedAt: Date.now() - 120_000,
    createdAt: Date.now() - 240_000,
    channelId: "ch-mob",
  };

  // Even legacy kind="plan" documents render as regular DOC cards in the reply
  const docCardHtml = renderToStaticMarkup(h(MobileInlineDocCard, {
    doc: legacyPlanDoc,
    onOpen: () => {},
  }));
  assert.match(docCardHtml, /class="m-inline-doc-badge"[^>]*>DOC</);
  assert.match(docCardHtml, /版本 v2/);
  assert.doesNotMatch(docCardHtml, /方案文档/);

  // Live step progress rail shows title, count, and nested live command without proposal doc link
  const livePlan = {
    revision: 2,
    title: "FDE 服务端正式发布",
    updatedAt: Date.now(),
    steps: [
      { id: "s1", title: "发布 glow", status: "completed", note: "4/4 Pod 就绪" },
      { id: "s2", title: "发布 agents", status: "in_progress" },
      { id: "s3", title: "发布 center", status: "pending" },
    ],
  };
  const liveHtml = renderToStaticMarkup(h(MobileExecutionPlanRail, {
    plan: livePlan,
    live: true,
    activeCommands: [{
      jobId: "cmd-m1",
      label: "发布 agents",
      command: "uxa deploy agents --prod",
      startedAt: Date.now() - 12_000,
      status: "running",
    }],
  }));
  assert.match(liveHtml, /FDE 服务端正式发布/);
  assert.match(liveHtml, /class="m-exec-plan-count" data-tone="live">1\/3</);
  assert.doesNotMatch(liveHtml, /m-exec-plan-bar-/);
  assert.doesNotMatch(liveHtml, /还差 \d+ 步/);
  assert.doesNotMatch(liveHtml, /m-exec-plan-doc-link/);
  assert.match(liveHtml, /\$ uxa deploy agents --prod/);

  // Completed mobile step progress collapses into a single summary strip with expand toggle
  const doneHtml = renderToStaticMarkup(h(MobileExecutionPlanRail, {
    plan: {
      ...livePlan,
      steps: livePlan.steps.map((s) => ({ ...s, status: "completed" })),
    },
    live: false,
  }));
  assert.match(doneHtml, /data-collapsed="true"/);
  assert.match(doneHtml, /data-tone="done"/);
  assert.match(doneHtml, /class="m-exec-plan-head m-exec-plan-head-btn" aria-expanded="false"/);
  assert.match(doneHtml, /class="m-exec-plan-chev"/);
  assert.ok(
    doneHtml.indexOf('class="m-exec-plan-status-icon"') < doneHtml.indexOf('class="m-exec-plan-kind-icon"'),
    "status icon must lead before checklist icon in mobile plan header",
  );
  assert.match(doneHtml, /class="m-exec-plan-collapse" aria-hidden="true"/);

  // Active-step priority: live activity attaches to `in_progress` step even when earlier step is `pending`,
  // and coexisting subagent + command lines both stay visible
  const multiLiveHtml = renderToStaticMarkup(h(MobileExecutionPlanRail, {
    plan: {
      revision: 3,
      title: "并行发布校验",
      updatedAt: Date.now(),
      steps: [
        { id: "p1", title: "待补齐文档", status: "pending" },
        { id: "p2", title: "正在执行发布", status: "in_progress" },
      ],
    },
    activeSubagents: [{
      jobId: "sub-m1",
      providerId: "rt:codex",
      providerName: "Codex",
      title: "交叉复核配置",
      startedAt: Date.now() - 8_000,
      stepCount: 3,
      status: "running",
    }],
    activeCommands: [{
      jobId: "cmd-m2",
      label: "发布服务",
      command: "uxa deploy center --prod",
      startedAt: Date.now() - 5_000,
      status: "running",
    }],
    live: true,
  }));
  assert.match(multiLiveHtml, /Codex · 交叉复核配置/);
  assert.match(multiLiveHtml, /\$ uxa deploy center --prod/);
  assert.match(multiLiveHtml, /正在执行发布<\/span><span class="m-exec-plan-sub">Codex/);

  // Real MobileMatterThread retains collapsed completed step strip AND keeps the reply's document card visible
  const lead = { id: "agent:lead", name: "幕僚长", slug: "chief", runtimeProviderId: "rt:codex" };
  const providers = [{ id: "rt:codex", name: "Codex", preset: "codex", available: true }];
  const deliveredMatter = {
    task: {
      id: "m-delivered-plan",
      title: "已完成计划展示",
      text: "执行三步发布",
      status: "completed",
      assigneeAgentId: lead.id,
      createdAt: 1_000,
      updatedAt: 5_000,
      result: { text: "全部服务发布完成。", artifacts: [] },
    },
    ownerAgentId: lead.id,
    collaboratorIds: [],
    matterPhase: "completed",
    disposition: "needs_action",
    pendingDecisionCount: 0,
    executionPlan: {
      revision: 2,
      title: "FDE 服务端正式发布",
      updatedAt: 5_000,
      updatedByTaskId: "m-delivered-plan",
      chainStartTaskId: "m-delivered-plan",
      taskIds: ["m-delivered-plan"],
      steps: [
        { id: "d1", title: "发布 glow", status: "completed" },
        { id: "d2", title: "发布 agents", status: "completed" },
      ],
    },
  };
  const deliveredTimeline = [{
    id: "root:m-delivered-plan",
    kind: "root",
    taskId: "m-delivered-plan",
    fromAgentId: lead.id,
    title: "",
    body: "全部服务发布完成。",
    at: 5_000,
    metadata: { status: "completed" },
  }];
  const deliveredModel = buildMatterThreadModel({ matter: deliveredMatter, timeline: deliveredTimeline, runsByTask: {} });
  const deliveredCtx = {
    rootTaskId: deliveredMatter.task.id,
    matterTitle: deliveredMatter.task.title,
    timeline: deliveredTimeline,
    agentsById: new Map([[lead.id, lead]]),
    providersById: new Map(providers.map((p) => [p.id, p])),
  };
  const deliveredHtml = renderToStaticMarkup(h(MobileMatterThread, {
    taskId: deliveredMatter.task.id,
    matter: deliveredMatter,
    xray: { matter: deliveredMatter, timeline: deliveredTimeline, runsByTask: {}, decisions: [], artifacts: [], inputArtifacts: [], documents: [legacyPlanDoc], subtasks: [] },
    threadModel: deliveredModel,
    presentationCtx: deliveredCtx,
    inputArtifactsById: new Map(),
    artifactsById: new Map(),
    pendingDecisions: [],
    interactionState: "needs_review",
    queued: false,
    isRunning: false,
    summary: "",
    store: { agents: [lead], agentsById: deliveredCtx.agentsById, providers, workstationOnline: true },
    onOpenDocument: () => {},
  }));
  assert.match(deliveredHtml, /class="m-exec-plan-rail" data-collapsed="true" data-tone="done"/);
  assert.doesNotMatch(deliveredHtml, /m-exec-plan-doc-link/);

  // All-completed plan while parent chain is still live stays expanded with done tone without duplicating liveActionLabel,
  // and still renders real activeCommands cleanly underneath when present.
  const allDoneLiveHtml = renderToStaticMarkup(h(MobileExecutionPlanRail, {
    plan: deliveredMatter.executionPlan,
    live: true,
    liveActionLabel: "思考中…",
  }));
  assert.match(allDoneLiveHtml, /class="m-exec-plan-rail" data-tone="done"/);
  assert.doesNotMatch(allDoneLiveHtml, /data-collapsed="true"/);
  assert.doesNotMatch(allDoneLiveHtml, /data-live="true"/);
  assert.doesNotMatch(allDoneLiveHtml, /思考中…/);

  const allDoneLiveWithCmdHtml = renderToStaticMarkup(h(MobileExecutionPlanRail, {
    plan: deliveredMatter.executionPlan,
    live: true,
    liveActionLabel: "思考中…",
    activeCommands: [{
      jobId: "cmd-m1",
      label: "真机装包核验",
      command: "adb install -r app.apk",
      cwd: "/tmp",
      agentId: "a1",
      channelId: "c1",
      startedAt: Date.now() - 4_000,
      timeoutSec: 300,
      logPath: "/tmp/m1.log",
      outputBytes: 16,
      wakeOnComplete: true,
    }],
  }));
  assert.match(allDoneLiveWithCmdHtml, /class="m-exec-plan-rail" data-live="true" data-tone="done"/);
  assert.match(allDoneLiveWithCmdHtml, /adb install -r app\.apk/);
});
