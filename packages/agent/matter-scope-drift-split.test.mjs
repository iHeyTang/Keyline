import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  classifyInlineA2UIAction,
  isNewTaskA2UIAction,
  parseInlineA2UIBlock,
  replyContainsScopeSplitAction,
} from "./a2ui.ts";
import {
  buildAutonomyProtocolLines,
  buildScopeGuardTurnCue,
  isExplicitStayInMatterRequest,
} from "./autonomy-protocol.ts";
import { AgentEngine } from "./engine.ts";
import { submissionAttachments } from "./engine-helpers.ts";
import { applyMatterLedgerPatch, normalizeMatterLedgerPatch } from "./matter-ledger.ts";
import {
  applyCuratedOverviewSnapshot,
  buildOverviewCuratorUserPrompt,
  parseCuratedOverviewOutput,
  shouldAutoCurateMatterOverview,
} from "./matter-overview-curator.ts";
import { AgentStore } from "./store.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

test("inline A2UI parses split_matter / splitMatter / newTask shorthands and detects scope-split pause replies", () => {
  assert.equal(isNewTaskA2UIAction("split_matter"), true);
  assert.equal(isNewTaskA2UIAction("open_new_task"), true);
  assert.equal(isNewTaskA2UIAction("new_task"), true);
  assert.equal(isNewTaskA2UIAction("new_matter"), true);
  assert.equal(isNewTaskA2UIAction("fork_matter"), true);
  assert.equal(isNewTaskA2UIAction("close_matter"), false);
  assert.equal(classifyInlineA2UIAction("split_matter"), "new_task");
  assert.equal(classifyInlineA2UIAction("open_new_task"), "new_task");

  const surface = parseInlineA2UIBlock(JSON.stringify({
    type: "Card",
    title: "建议另开新任务处理",
    badge: "偏离当前目标",
    badgeTone: "warn",
    actions: [
      {
        variant: "filled",
        splitMatter: {
          title: "排查飞书机器人权限",
          text: "检查飞书机器人应用权限并补齐多维表格写入 scope",
          projectId: "proj-ops",
          agentId: "agent:feishu",
        },
      },
      {
        variant: "glass",
        splitMatter: {
          text: "检查飞书机器人应用权限",
          closeCurrent: true,
        },
      },
      {
        variant: "glass",
        splitMatter: {
          text: "检查飞书机器人应用权限",
          waitCurrent: "等原任务验收",
        },
      },
      {
        label: "快速拆出",
        variant: "glass",
        newTask: "单独跟进首页改版方案",
      },
      {
        variant: "glass",
        action: "split_matter",
        text: "一段很长的任务描述，不应当被误当成按钮文案",
      },
    ],
  }));

  assert.ok(surface);
  const buttons = Object.values(surface.components).filter((c) => c.type === "Button");
  assert.equal(buttons.length, 5);
  assert.equal(buttons[0].label, "移到新任务处理");
  assert.deepEqual(buttons[0].action, {
    name: "split_matter",
    context: {
      title: "排查飞书机器人权限",
      text: "检查飞书机器人应用权限并补齐多维表格写入 scope",
      projectId: "proj-ops",
      agentId: "agent:feishu",
    },
  });
  assert.equal(buttons[1].label, "结案并开新任务");
  assert.equal(buttons[1].action.context.closeCurrent, true);
  assert.equal(buttons[2].label, "搁置并开新任务");
  assert.equal(buttons[2].action.context.waitCurrent, "等原任务验收");
  assert.equal(buttons[3].label, "快速拆出");
  assert.equal(buttons[3].action.context.text, "单独跟进首页改版方案");
  assert.equal(buttons[4].label, "移到新任务处理", "long text must not overwrite default button label");
  assert.equal(buttons[4].action.context.text, "一段很长的任务描述，不应当被误当成按钮文案");

  const splitReply = [
    "当前任务目标是修复登录弹窗，你刚提到的飞书权限自检工具更像一个独立需求。",
    "```a2ui",
    JSON.stringify({
      type: "Card",
      title: "建议另开新任务处理",
      actions: [
        { label: "移到新任务处理", variant: "filled", splitMatter: { title: "飞书权限自检", text: "做一个飞书权限自检工具" } },
        { label: "就在本任务继续", variant: "glass", prompt: "就在当前任务里继续处理我刚才提的这件事" },
      ],
    }),
    "```",
  ].join("\n");
  assert.equal(replyContainsScopeSplitAction(splitReply), true);

  const normalReply = [
    "已完成构建。",
    "```a2ui",
    JSON.stringify({
      type: "Card",
      title: "构建完成",
      actions: [
        { label: "确认完成", variant: "filled", closeMatter: true },
        { label: "先搁置", variant: "glass", waitMatter: true },
      ],
    }),
    "```",
  ].join("\n");
  assert.equal(replyContainsScopeSplitAction(normalReply), false);
});

test("buildScopeGuardTurnCue enforces 3-tier scope boundary, heightened closed/waiting sensitivity, and explicit stay bypass", () => {
  assert.equal(buildScopeGuardTurnCue({ isMatterFollowup: false }), undefined);
  assert.equal(buildScopeGuardTurnCue({ isMatterFollowup: true, isInterveningPartner: true }), undefined);

  assert.equal(isExplicitStayInMatterRequest("就在当前任务里继续处理我刚才提的这件事"), true);
  assert.equal(isExplicitStayInMatterRequest("别开新任务，顺便一起改了"), true);
  assert.equal(isExplicitStayInMatterRequest("顺便帮我写个新的报销脚本"), false);

  const stayCue = buildScopeGuardTurnCue({
    isMatterFollowup: true,
    userText: "就在当前任务里继续处理我刚才提的这件事",
  });
  assert.ok(stayCue && /无需再次建议拆出新任务/.test(stayCue));

  const standardCue = buildScopeGuardTurnCue({
    isMatterFollowup: true,
    userText: "帮我重构一下账单导出功能",
    hasAttachments: true,
  });
  assert.ok(standardCue);
  assert.match(standardCue, /splitMatter/);
  assert.match(standardCue, /就在本任务继续/);
  assert.match(standardCue, /先停手不要修改当前工作区文件/);
  assert.match(standardCue, /自动把本轮附件一并带入新建任务弹窗/);

  const reopenedClosedCue = buildScopeGuardTurnCue({
    isMatterFollowup: true,
    userText: "帮我做一个新功能",
    priorDisposition: "closed",
  });
  assert.ok(reopenedClosedCue);
  assert.match(reopenedClosedCue, /此前处于「已完成」状态/);
  assert.match(reopenedClosedCue, /closeCurrent/);

  const reopenedWaitingCue = buildScopeGuardTurnCue({
    isMatterFollowup: true,
    userText: "顺便看个别的事",
    priorDisposition: "waiting",
  });
  assert.ok(reopenedWaitingCue);
  assert.match(reopenedWaitingCue, /此前处于「已搁置」状态/);
  assert.match(reopenedWaitingCue, /waitCurrent/);

  const allDoneCue = buildScopeGuardTurnCue({
    isMatterFollowup: true,
    userText: "再来一个新需求",
    allLedgerItemsDone: true,
  });
  assert.ok(allDoneCue);
  assert.match(allDoneCue, /原定事项已基本全部完成/);

  const externalCue = buildScopeGuardTurnCue({
    isMatterFollowup: true,
    isExternalChannel: true,
    userText: "帮我做另一件事",
  });
  assert.ok(externalCue);
  assert.equal(externalCue.includes("```a2ui"), false);
  assert.match(externalCue, /另开新任务/);

  const matterProtocol = buildAutonomyProtocolLines({
    mode: "matter_followup",
    trustScope: "owner",
  }).join("\n");
  assert.match(matterProtocol, /守护任务目标边界/);
  assert.match(matterProtocol, /splitMatter/);
});

test("Overview Curator avoids polluting ledger on scope-split pause turns and tracks/dismisses multi-turn scopeDrift", () => {
  const splitAssistantText = [
    "看起来你想聊一个新的财务报销工具，这和当前任务目标无关。",
    "```a2ui",
    JSON.stringify({
      type: "Card",
      title: "建议另开新任务处理",
      actions: [
        { label: "移到新任务处理", variant: "filled", splitMatter: { title: "财务报销工具", text: "做一个财务报销自动核对工具" } },
      ],
    }),
    "```",
  ].join("\n");

  // Single-followup scope-split pause with no existing ledger should skip auto-curation
  assert.equal(
    shouldAutoCurateMatterOverview({
      rootTask: {
        id: "t-root",
        title: "修登录问题",
        text: "修复登录弹窗",
        status: "completed",
        taskKind: "matter",
        createdAt: 1,
        updatedAt: 2,
        result: { text: "已修复" },
      },
      followups: [{
        id: "t-f1",
        title: "跟进",
        text: "帮我做报销工具",
        status: "completed",
        taskKind: "followup",
        createdAt: 3,
        updatedAt: 4,
        result: { text: splitAssistantText },
      }],
      latestResultText: splitAssistantText,
    }),
    false,
  );

  // User prompt annotates split-pause turns and includes active projects/agents for multi-turn drift routing
  const curatorPrompt = buildOverviewCuratorUserPrompt({
    matterTitle: "修复登录弹窗",
    matterBrief: "修复 iOS 登录弹窗白屏问题",
    activeProjects: [{ id: "proj-finance", name: "财务效率" }],
    activeAgents: [{ id: "agent:coder", name: "研发伙伴", roleTitle: "工程师" }],
    turns: [
      { taskId: "t-root", kind: "matter", at: 100, userPrompt: "修复登录弹窗", assistantText: "已定位白屏根因。" },
      { taskId: "t-f1", kind: "followup", at: 200, userPrompt: "帮我做一个报销工具", assistantText: splitAssistantText },
    ],
  });
  assert.match(curatorPrompt, /分流暂停轮次/);
  assert.match(curatorPrompt, /proj-finance/);
  assert.match(curatorPrompt, /agent:coder/);

  // Parse and apply multi-turn scopeDrift suggestion
  const rawCurated = JSON.stringify({
    goalSummary: "修复 iOS 登录弹窗白屏并合入修复分支",
    items: [
      { id: "login-fix", title: "修复登录弹窗白屏", status: "done" },
      { id: "expense-tool", title: "搭建报销核对脚本", status: "in_progress", summary: "已讨论字段映射方案" },
    ],
    deliverables: [],
    scopeDrift: {
      suggestedTitle: "搭建报销核对脚本",
      reason: "报销核对脚本属于财务效率新需求，与原 iOS 登录弹窗修复目标无关。",
      suggestedBrief: "基于刚才确认的发票与明细字段映射，实现一套自动核对报销单的脚本。",
      itemIds: ["expense-tool"],
      suggestedProjectId: "proj-finance",
      suggestedAgentId: "agent:coder",
    },
  });
  const parsed = parseCuratedOverviewOutput(rawCurated);
  assert.ok(parsed?.scopeDrift);
  assert.equal(parsed.scopeDrift.suggestedTitle, "搭建报销核对脚本");
  assert.equal(parsed.scopeDrift.suggestedProjectId, "proj-finance");

  const curated = applyCuratedOverviewSnapshot(undefined, parsed, { sourceTaskId: "t-f2", now: 1000 });
  assert.ok(curated?.scopeDrift);
  const driftId = curated.scopeDrift.id;
  assert.deepEqual(curated.scopeDrift.itemIds, ["expense-tool"]);
  assert.equal(curated.scopeDrift.sourceTaskId, "t-f2");

  // Dismissing records driftId so re-curation does not re-pop the same alert
  const dismissPatch = normalizeMatterLedgerPatch({ dismissScopeDrift: true });
  assert.deepEqual(dismissPatch, { dismissScopeDrift: true });
  const afterDismiss = applyMatterLedgerPatch(curated, dismissPatch, { source: "user", now: 2000 });
  assert.equal(afterDismiss.changed, true);
  assert.equal(afterDismiss.ledger.scopeDrift, undefined);
  assert.ok(afterDismiss.ledger.dismissedDriftIds?.includes(driftId));

  const reCuratedAfterDismiss = applyCuratedOverviewSnapshot(afterDismiss.ledger, parsed, { sourceTaskId: "t-f3", now: 3000 });
  assert.equal(reCuratedAfterDismiss?.scopeDrift, undefined, "dismissed drift ID must stay suppressed on routine re-curation");

  // Clearing (e.g. after splitting out) removes active drift without suppressing future alerts
  const clearPatch = normalizeMatterLedgerPatch({ clearScopeDrift: true });
  const afterClear = applyMatterLedgerPatch(curated, clearPatch, { source: "user", now: 2100 });
  assert.equal(afterClear.ledger.scopeDrift, undefined);
  assert.equal(afterClear.ledger.dismissedDriftIds, undefined);

  // Removing all ledger items referenced by scopeDrift automatically clears stale scopeDrift
  const afterRemoveItem = applyMatterLedgerPatch(curated, { removeItemIds: ["expense-tool"] }, { source: "user", now: 2200 });
  assert.equal(afterRemoveItem.ledger.scopeDrift, undefined);

  // Explicit scopeDrift: null from curator clears an active drift
  const clearedByCurator = applyCuratedOverviewSnapshot(curated, { ...parsed, scopeDrift: null }, { sourceTaskId: "t-f4", now: 4000 });
  assert.equal(clearedByCurator?.scopeDrift, undefined);
});

test("matter_create supports carrying over existing artifactId references and matter_instruct records priorDisposition on reopened matters", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keyline-scope-split-"));
  const store = new AgentStore(dir);
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. Validate submissionAttachments accepts { artifactId } objects
  const validated = submissionAttachments([{ artifactId: "art-123" }], "拆出的新任务");
  assert.deepEqual(validated, [{ artifactId: "art-123" }]);

  // 2. Create a source Matter with a PNG attachment, close it, then send a follow-up with a new attachment
  const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=", "base64");
  const sourceMatter = await engine.handle("matter_create", {
    requestId: "scope-split-src-1",
    title: "原任务：登录修复",
    text: "请修复登录弹窗",
    attachments: [{ name: "login.png", mimeType: "image/png", base64: pngBytes.toString("base64") }],
  });
  assert.ok(sourceMatter.task.id);
  store.setMatterDisposition(sourceMatter.task.id, "closed");

  const xrayAfterInstruct = await engine.handle("matter_instruct", {
    taskId: sourceMatter.task.id,
    instruction: "顺便帮我看下这张财务报表截图",
    attachments: [{ name: "finance.png", mimeType: "image/png", base64: pngBytes.toString("base64") }],
  });
  const bossMail = xrayAfterInstruct.timeline.find((ev) => ev.subKind === "boss_instruction" && ev.body.includes("财务报表"));
  assert.ok(bossMail, "boss_instruction timeline item should be recorded");
  assert.equal(bossMail.metadata?.priorDisposition, "closed", "priorDisposition must be captured before reopening");
  const followupArtId = bossMail.artifactIds?.[0];
  assert.ok(followupArtId, "followup attachment should be persisted as an artifact");

  // 3. Spin off a new Matter carrying over that exact artifactId with zero base64 re-upload
  const splitMatter = await engine.handle("matter_create", {
    requestId: "scope-split-dst-1",
    title: "分析财务报表",
    text: "帮我核对这张财务报表截图里的异常项",
    attachments: [{ artifactId: followupArtId }],
  });
  assert.deepEqual(splitMatter.task.attachmentIds, [followupArtId]);
  const splitXray = await engine.handle("matter_xray", { taskId: splitMatter.task.id });
  assert.equal(splitXray.inputArtifacts?.length, 1);
  assert.equal(splitXray.inputArtifacts?.[0]?.id, followupArtId);
  assert.equal(splitXray.inputArtifacts?.[0]?.name, "finance.png");
});

test("frontend, A2UI, Overview panel, and Rust bridge wire scope-drift splitting and attachment carryover end-to-end", () => {
  const inlineCardSrc = fs.readFileSync(path.join(repoRoot, "src/a2ui/InlineA2UICard.tsx"), "utf8");
  const rendererSrc = fs.readFileSync(path.join(repoRoot, "src/a2ui/KeylineA2UIRenderer.tsx"), "utf8");
  const markdownSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentMarkdown.tsx"), "utf8");
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const ledgerPanelSrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterLedgerPanel.tsx"), "utf8");
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const composerSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentComposer.tsx"), "utf8");
  const previewSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentArtifactPreview.tsx"), "utf8");
  const helpersSrc = fs.readFileSync(path.join(repoRoot, "src/panels/workspace-window-helpers.tsx"), "utf8");
  const rustAgentSrc = fs.readFileSync(path.join(repoRoot, "src-tauri/src/agent.rs"), "utf8");
  const uiCardSkillSrc = fs.readFileSync(path.join(repoRoot, "packages/agent/skills/keyline-ui-cards/SKILL.md"), "utf8");

  assert.match(inlineCardSrc, /isNewTaskA2UIAction/);
  assert.match(inlineCardSrc, /turnAttachments/);
  assert.match(inlineCardSrc, /interaction\.onOpenNewTask/);
  assert.match(rendererSrc, /case "new_task":/);
  assert.match(markdownSrc, /turnAttachments/);
  assert.match(xraySrc, /turnInputAttachmentsByTaskId/);
  assert.match(xraySrc, /handleSplitDriftToNewTask/);
  assert.match(xraySrc, /handleSplitLedgerItemToNewTask/);
  assert.match(xraySrc, /onOpenNewTask=\{onOpenNewTask \? handleOpenNewTaskFromMatter : undefined\}/);
  assert.match(ledgerPanelSrc, /pp-ledger-drift-badge/);
  assert.match(ledgerPanelSrc, /pp-ledger-drift-card/);
  assert.match(ledgerPanelSrc, /dismissScopeDrift:\s*true/);
  assert.match(ledgerPanelSrc, /onSplitDrift/);
  assert.match(ledgerPanelSrc, /onSplitItem/);
  assert.match(workspaceSrc, /pendingSplitCleanup/);
  assert.match(workspaceSrc, /clearScopeDrift:\s*true/);
  assert.match(workspaceSrc, /artifactId:\s*art\.id/);
  assert.match(composerSrc, /attachment\.artifactId/);
  assert.match(previewSrc, /hasArtifactRef/);
  assert.match(helpersSrc, /item\.artifactId/);
  assert.match(rustAgentSrc, /ArtifactRef/);
  assert.match(rustAgentSrc, /enum PreparedAttachment/);
  assert.match(uiCardSkillSrc, /splitMatter/);
});
