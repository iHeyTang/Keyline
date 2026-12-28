import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { resetLocaleForTest, setLocaleForTest } from "./i18n.ts";
import {
  buildMatterGroupRoster,
  resolveMatterComposerRouting,
} from "./matter-group-members.ts";
import { resolveMatterRootTurnAgentId } from "./matter-thread-order.ts";

const agents = [
  { id: "agent:dev", orgId: "org:1", name: "superun 开发工程师", roleTitle: "客户端研发" },
  { id: "agent:feishu", orgId: "org:1", name: "superun 飞书事务助理", roleTitle: "飞书事务" },
  { id: "agent:qa", orgId: "org:1", name: "代码审校官", roleTitle: "质量审校" },
  { id: "agent:archived", orgId: "org:1", name: "旧伙伴", archived: true },
];

test("buildMatterGroupRoster aggregates owner, active subtasks/reviews, collaborators, and invitable peers", () => {
  const matter = {
    ownerAgentId: "agent:dev",
    collaboratorIds: ["agent:feishu"],
    matterPhase: "running",
    disposition: "in_progress",
    interactionState: "in_progress",
    progressDone: 0,
    progressTotal: 1,
    bossSummary: "子步骤推进中",
    pendingDecisionCount: 0,
    subtaskCount: 1,
    artifactCount: 0,
    task: {
      id: "matter-1",
      orgId: "org:1",
      title: "清理台账残留",
      text: "清理",
      status: "completed",
      createdAt: 1_000,
      updatedAt: 2_000,
    },
  };

  const subtasks = [
    {
      id: "sub-1",
      title: "排查飞书助理私有记忆",
      status: "running",
      taskKind: "subtask",
      assigneeAgentId: "agent:feishu",
    },
    {
      id: "sub-2",
      title: "核查发布改动",
      status: "running",
      taskKind: "review",
      assigneeAgentId: "agent:qa",
    },
  ];

  const roster = buildMatterGroupRoster({
    matter,
    subtasks,
    timeline: [],
    runsByTask: {},
    agents,
  });

  assert.equal(roster.members[0].agent.id, "agent:dev");
  assert.equal(roster.members[0].isOwner, true);
  assert.equal(roster.members[0].roleLabel, "主控");
  assert.equal(roster.members[0].liveState, "idle");
  const feishuMember = roster.members.find((m) => m.agent.id === "agent:feishu");
  const qaMember = roster.members.find((m) => m.agent.id === "agent:qa");
  assert.ok(feishuMember && qaMember);
  assert.equal(feishuMember.isOwner, false);
  assert.equal(feishuMember.liveState, "working");
  assert.equal(feishuMember.roleLabel, "工作中");
  assert.equal(feishuMember.activeTaskId, "sub-1");
  // Review-kind turns are treated identically to any other active worker in the group UI (no special "复核" state).
  assert.equal(qaMember.liveState, "working");
  assert.equal(qaMember.roleLabel, "工作中");
  assert.equal(qaMember.activeTaskId, "sub-2");
  assert.equal(roster.activePeerMembers.length, 2);
  assert.deepEqual(roster.invitablePeers, []);
});

test("ownership transfer keeps an in-flight root turn under the original partner", () => {
  const matter = {
    ownerAgentId: "agent:dev",
    task: { id: "matter-1", title: "处理智能体工厂任务", status: "running", assigneeAgentId: "agent:feishu" },
  };
  const rootRun = { agentId: "agent:feishu", status: "running" };
  const roster = buildMatterGroupRoster({
    matter,
    agents,
    runsByTask: { [matter.task.id]: rootRun },
  });

  assert.equal(roster.members[0].agent.id, "agent:dev");
  assert.equal(roster.members[0].isOwner, true);
  assert.equal(roster.members[0].liveState, "idle");
  assert.equal(roster.activeMembers.length, 1);
  assert.equal(roster.activeMembers[0].agent.id, "agent:feishu");
  assert.equal(roster.activeMembers[0].isOwner, false);
  assert.equal(resolveMatterRootTurnAgentId(matter), "agent:feishu");
  assert.equal(resolveMatterRootTurnAgentId(matter, { agentId: "agent:qa" }), "agent:qa");
});

test("resolveMatterComposerRouting surfaces direct mention and multi-mention coordination without /review product banners", () => {
  const activeAgents = agents.filter((a) => !a.archived);

  assert.equal(
    resolveMatterComposerRouting({ text: "继续推进吧", agents: activeAgents, ownerId: "agent:dev", ownerName: "superun 开发工程师" }),
    null,
  );

  // Mid-sentence @mentions are contextual references only — never surface a hijack/fan-out routing banner
  assert.equal(
    resolveMatterComposerRouting({
      text: "你先梳理需求，如果遇到代码问题可以找 @代码审校官，发消息找 @superun 飞书事务助理",
      agents: activeAgents,
      ownerId: "agent:dev",
      ownerName: "superun 开发工程师",
    }),
    null,
  );

  const singleMention = resolveMatterComposerRouting({
    text: "@代码审校官 看一下这个方案，如果缺通知再找 @superun 飞书事务助理",
    agents: activeAgents,
    ownerId: "agent:dev",
    ownerName: "superun 开发工程师",
  });
  assert.equal(singleMention?.kind, "direct_partner");
  assert.deepEqual(singleMention?.targetAgentIds, ["agent:qa"]);

  const multiMention = resolveMatterComposerRouting({
    text: "@代码审校官 @superun 飞书事务助理 一起确认",
    agents: activeAgents,
    ownerId: "agent:dev",
    ownerName: "superun 开发工程师",
  });
  assert.equal(multiMention?.kind, "multi_partner_owner");
  assert.deepEqual(multiMention.targetAgentIds, ["agent:qa", "agent:feishu"]);
  assert.equal(multiMention.text, "2 位伙伴分别回复，再由「superun 开发工程师」汇总");

  // No product-level "复核" routing hints even when legacy commandId is passed.
  assert.equal(
    resolveMatterComposerRouting({
      text: "审核一下这些mr吧",
      commandId: "review",
      agents: activeAgents,
      ownerId: "agent:dev",
      ownerName: "superun 开发工程师",
    }),
    null,
  );
  const mentionWithLegacyCmd = resolveMatterComposerRouting({
    text: "@代码审校官 审核一下这些mr吧",
    commandId: "review",
    agents: activeAgents,
    ownerId: "agent:dev",
    ownerName: "superun 开发工程师",
  });
  assert.equal(mentionWithLegacyCmd?.kind, "direct_partner");
  assert.deepEqual(mentionWithLegacyCmd?.targetAgentIds, ["agent:qa"]);
});

test("multi-mention hints count distinct partners and identify who will summarize in English", (t) => {
  setLocaleForTest("en-US");
  t.after(resetLocaleForTest);
  const hint = resolveMatterComposerRouting({
    text: "@代码审校官 @superun 飞书事务助理 @代码审校官",
    agents,
    ownerId: "agent:dev",
    ownerName: "Alex",
  });
  assert.deepEqual(hint.targetAgentIds, ["agent:qa", "agent:feishu"]);
  assert.equal(hint.text, "2 partners will reply separately. Alex will summarize their replies.");
});

test("MatterXrayView and MatterGroupMembersButton keep clean human-first UI without review product concepts or asymmetric stop buttons", () => {
  const viewSource = readFileSync(new URL("../panels/MatterXrayView.tsx", import.meta.url), "utf8");
  const membersSource = readFileSync(new URL("../panels/MatterGroupMembersButton.tsx", import.meta.url), "utf8");
  const cssSource = readFileSync(new URL("../panels/styles/desk-org-and-onboarding.css", import.meta.url), "utf8");

  // Completed Matter speaker turns keep `md` frameless avatars instead of shrinking to tiny `xs` dots.
  assert.match(viewSource, /data-turn-kind=\{isReviewTurn \? "review" : isSubtaskOrReviewTurn \? "subtask" : "peer"\}/);
  assert.match(viewSource, /data-turn-segment="true"/);
  assert.doesNotMatch(viewSource, /size=\{isTurnActive \? "sm" : "xs"\}/);
  assert.doesNotMatch(viewSource, /size=\{isFollowupActive \? "sm" : "xs"\}/);

  // No product-layer "请复核" / "独立复核" / "受邀介入" plumbing in group controls or thread view.
  assert.doesNotMatch(membersSource, /请复核|独立复核|onInviteReview/);
  assert.doesNotMatch(viewSource, /受邀介入|独立复核中|handleInviteReviewPartner/);
  // Inline stop button is strictly gated on parallel active turns (>=2) across root, followup, and subtask turns.
  assert.match(viewSource, /const hasParallelActiveTurns = activeRunningTurnCount >= 2;/);
  assert.match(viewSource, /isRootActive && hasParallelActiveTurns/);
  assert.match(viewSource, /isFollowupActive && hasParallelActiveTurns && ev\.taskId/);
  assert.match(viewSource, /isTurnActive && hasParallelActiveTurns && ev\.taskId/);

  // Scoped Matter thread CSS widens the stream to 820px, renders a frameless 40px Mofli speaker avatar,
  // adds top breathing room, and subtly indents body content beneath the hanging avatar line.
  // Use descendant selectors (not `>`) so turns wrapped with EngineSwitchDivider or SelectableMessageFrame
  // keep identical hanging-avatar indentation and trace rail alignment.
  assert.match(cssSource, /\.pp-task-thread-inner \{[\s\S]*?max-width:\s*820px;/);
  assert.match(cssSource, /\.pp-task-thread-inner \.pp-assistant-msg:not\(\[data-turn-segment="true"\]\) \{\s*\n\s*--pp-turn-body-indent:\s*20px;/);
  assert.match(cssSource, /\.pp-task-thread-inner \.pp-assistant-msg:not\(\[data-turn-segment="true"\]\) > :not\(\.pp-assistant-header\):not\(\.pp-trace-with-header\) \{\s*\n\s*margin-inline-start:\s*var\(--pp-turn-body-indent\);/);
  assert.match(cssSource, /\.pp-task-thread-inner > \.pp-assistant-msg:not\(\[data-turn-segment="true"\]\) \+ \.pp-assistant-msg:not\(\[data-turn-segment="true"\]\) \{\s*\n\s*margin-top:\s*18px;/);
  assert.match(cssSource, /\.pp-turn-avatar-wrap \.pp-mofli-avatar[\s\S]*?background:\s*transparent;\s*\n\s*border:\s*0;/);
  assert.doesNotMatch(cssSource, /data-turn-kind="review"\] \.pp-assistant-header/);
});

test("product UI surfaces keep engineering concepts (independent review, clean context, relay jargon) out of user-facing copy", () => {
  const forbidden = /独立复核|干净上下文|干净只读|只读干净|只读隔离上下文|异构引擎|引擎接力|交回续跑|接力修改|正在独立上下文中执行|跨引擎子任务/;
  const productFiles = [
    "../panels/AutonomousWorkGroupRow.tsx",
    "../panels/CrossEngineSubagentCard.tsx",
    "../panels/MatterReviewAndLearningCards.tsx",
    "./matter-autonomous-work.ts",
    "./composer-syntax.ts",
    "../web/mobile/MobileMatterReviewControls.tsx",
    "../web/mobile/mobile-workspace-store.ts",
    "../../packages/agent/composer-commands.ts",
    "../../packages/agent/execution-trace.ts",
  ];
  for (const rel of productFiles) {
    const src = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.doesNotMatch(src, forbidden, `${rel} must not expose low-level review/context/relay jargon in product copy`);
  }
  const mobileDetailSource = readFileSync(new URL("../web/mobile/MobileMatterDetail.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(
    mobileDetailSource,
    /干净上下文|跨引擎子任务|独立复核通过|tr\("独立复核"/,
    "MobileMatterDetail must not render clean-context or independent-review labels",
  );
});
