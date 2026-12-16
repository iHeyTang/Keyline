import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  buildMatterGroupRoster,
  resolveMatterComposerRouting,
} from "./matter-group-members.ts";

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
  ];

  const roster = buildMatterGroupRoster({
    matter,
    subtasks,
    timeline: [],
    runsByTask: {},
    agents,
  });

  assert.deepEqual(roster.members.map((m) => m.agent.id), ["agent:dev", "agent:feishu"]);
  assert.equal(roster.members[0].isOwner, true);
  assert.equal(roster.members[0].roleLabel, "负责人");
  assert.equal(roster.members[0].liveState, "idle");
  assert.equal(roster.members[1].isOwner, false);
  assert.equal(roster.members[1].liveState, "working");
  assert.equal(roster.members[1].roleLabel, "协作中");
  assert.equal(roster.activePeerMembers.length, 1);
  assert.deepEqual(roster.invitablePeers.map((a) => a.id), ["agent:qa"]);
});

test("resolveMatterComposerRouting surfaces direct mention, multi-mention owner coordination, and /review hints", () => {
  const activeAgents = agents.filter((a) => !a.archived);

  assert.equal(
    resolveMatterComposerRouting({ text: "继续推进吧", agents: activeAgents, ownerId: "agent:dev", ownerName: "superun 开发工程师" }),
    null,
  );

  const singleMention = resolveMatterComposerRouting({
    text: "@代码审校官 看一下这个方案",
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
  assert.match(multiMention?.text ?? "", /superun 开发工程师/);

  const reviewAuto = resolveMatterComposerRouting({
    text: "审核一下这些mr吧",
    commandId: "review",
    agents: activeAgents,
    ownerId: "agent:dev",
    ownerName: "superun 开发工程师",
  });
  assert.equal(reviewAuto?.kind, "review_auto");
  assert.equal(reviewAuto?.tone, "purple");

  const reviewSpecific = resolveMatterComposerRouting({
    text: "@代码审校官 审核一下这些mr吧",
    commandId: "review",
    agents: activeAgents,
    ownerId: "agent:dev",
    ownerName: "superun 开发工程师",
  });
  assert.equal(reviewSpecific?.kind, "review_specific");
  assert.deepEqual(reviewSpecific?.targetAgentIds, ["agent:qa"]);
});

test("MatterXrayView renders prominent speaker turn headers and inter-turn dividers for multi-partner threads", () => {
  const viewSource = readFileSync(new URL("../panels/MatterXrayView.tsx", import.meta.url), "utf8");
  const cssSource = readFileSync(new URL("../panels/styles/desk-org-and-onboarding.css", import.meta.url), "utf8");

  // Completed Matter speaker turns keep `sm` avatars instead of shrinking to tiny `xs` dots.
  assert.match(viewSource, /data-turn-kind=\{isReviewTurn \? "review" : isSubtaskOrReviewTurn \? "subtask" : "peer"\}/);
  assert.match(viewSource, /data-turn-segment="true"/);
  assert.doesNotMatch(viewSource, /size=\{isTurnActive \? "sm" : "xs"\}/);
  assert.doesNotMatch(viewSource, /size=\{isFollowupActive \? "sm" : "xs"\}/);

  // Scoped Matter thread CSS widens the stream to 820px, renders a frameless 40px Mofli speaker avatar,
  // adds top breathing room, and subtly indents body content beneath the hanging avatar line.
  assert.match(cssSource, /\.pp-task-thread-inner \{[\s\S]*?max-width:\s*820px;/);
  assert.match(cssSource, /--pp-turn-body-indent:\s*20px;/);
  assert.match(cssSource, /\.pp-task-thread-inner > \.pp-assistant-msg:not\(\[data-turn-segment="true"\]\) \+ \.pp-assistant-msg:not\(\[data-turn-segment="true"\]\) \{\s*\n\s*margin-top:\s*18px;/);
  assert.match(cssSource, /width:\s*40px;\s*\n\s*height:\s*40px;[\s\S]*?background:\s*transparent;\s*\n\s*border:\s*0;/);
  assert.doesNotMatch(cssSource, /data-turn-kind="review"\] \.pp-assistant-header/);
});
