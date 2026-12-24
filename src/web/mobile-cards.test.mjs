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
      export { MobileApprovalCard } from "./mobile/MobileApprovalCard.tsx";
      export { MobileTasksTab } from "./mobile/MobileTasksTab.tsx";
      export { MobileMatterThread } from "./mobile/MobileMatterDetail.tsx";
      export { MobilePartnerChatStream } from "./mobile/MobilePartnerChat.tsx";
      export { mobileCardSummary } from "./mobile/mobile-helpers.ts";
      export { buildMatterThreadModel } from "../shared/matter-thread-order.ts";
      export { collectFoldedRunApprovals } from "../shared/matter-thread-presentation.ts";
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
  MobileMarkdown,
  MobileCardInteraction,
  MobileCardWorkspace,
  MobileMatterThread,
  MobilePartnerChatStream,
  mobileCardSummary,
  MobileTasksTab,
  buildMatterThreadModel,
  collectFoldedRunApprovals,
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

test("mobile checks streaming fences before automatic Markdown completion and locks earlier actions", async () => {
  const open = fence(column).split("\n").slice(0, -1).join("\n");
  for (const text of [open, open.slice(0, -12)]) {
    const partial = await render(text, { streaming: true });
    assert.match(partial, /role="status"/);
    assert.doesNotMatch(partial, /m-md-code-card|a2ui-root|Column/);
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
