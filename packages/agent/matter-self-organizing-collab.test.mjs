import "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import {
  buildPartnerCapabilityMap,
  formatPartnerRosterLine,
} from "./partner-capabilities.ts";
import { summarizeToolCallLabel } from "./execution-trace.ts";
import { buildMatterThreadModel } from "../../src/shared/matter-thread-order.ts";
import {
  classifyMatterTimelineItem,
  isQuietInTurnSystemTimelineItem,
} from "../../src/shared/matter-thread-presentation.ts";
import { buildMatterGroupRoster } from "../../src/shared/matter-group-members.ts";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-self-org-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function startRunForTask(store, task, agentId, channelId) {
  return store.begin({
    requestId: `test-run:${task.id}:${Date.now()}:${Math.random()}`,
    text: task.text,
    channelId,
    agentId,
    connection: { provider: "openai", model: "test", baseUrl: "", apiKey: null },
  }, task.text, task.id);
}

function finishTaskWithReply(store, orchestrator, task, agentId, channelId, replyText) {
  const run = startRunForTask(store, task, agentId, channelId);
  store.saveAssistant(run.id, run.assistantId, replyText);
  store.finish(run.id, "completed");
  orchestrator.onTaskRunFinished(task.id, "completed", replyText);
  return run;
}

test("Scenario 1: review and revision handoffs keep each partner's session and a single timeline", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  const org = engine.handle("organization_upsert", { name: "Superun", mission: "自组织多伙伴研发协作" });
  const dev = engine.handle("agent_upsert", {
    orgId: org.id,
    id: "agent:dev",
    name: "superun 开发工程师",
    roleTitle: "研发工程师",
    description: "负责代码实现与修复",
  });
  const reviewer = engine.handle("agent_upsert", {
    orgId: org.id,
    id: "agent:review",
    name: "superun Review 工程师",
    roleTitle: "代码审查专家",
    description: "负责独立代码审查与质量把关",
  });

  const matter = engine.handle("matter_create", {
    orgId: org.id,
    title: "推送服务重构与独立审查",
    text: "完成推送服务重构并让 Review 工程师复核直到双方一致认可",
    ownerAgentId: dev.id,
  });
  const channelId = matter.task.channelId;

  // Root turn: Dev completes initial implementation and hands off to Reviewer (Hop 1/10)
  const rootRun = startRunForTask(store, matter.task, dev.id, channelId);
  const hop1 = engine.orchestrator.dispatchMatterHandoff({
    channelId,
    rootTaskId: matter.task.id,
    sourceTaskId: matter.task.id,
    fromAgentId: dev.id,
    toAgentId: reviewer.id,
    subject: "推送重构已完成，请独立复核 MR",
    summary: "已完成核心推送调度改造并通过单测，请重点核查并发锁与重试幂等性。",
    nextAction: "如有阻塞问题请直接打回给我修改；无问题请给出通过结论。",
    intent: "review",
    deferTick: true,
  });
  assert.equal(hop1.hopCount, 1);
  assert.equal(hop1.maxHops, 10);
  assert.equal(hop1.remainingHops, 9);
  assert.ok(hop1.wokenTaskId);

  const reviewTask1 = store.backgroundDetail(hop1.wokenTaskId, false).task;
  assert.equal(reviewTask1.taskKind, "review");
  assert.equal(hop1.contextMode, "clean");
  assert.equal(hop1.mail.metadata.independentReview, undefined);
  assert.doesNotMatch(store.background.getTaskRequestId(reviewTask1.id) ?? "", /:fresh:/);
  assert.match(reviewTask1.text, /第 1\/10 跳（复核/);

  // Verify Reviewer's v2 prompt now includes peer roster AND revision target ID!
  const reviewPromptLines = engine.v2PromptLines(reviewer, true, reviewTask1.id, channelId).join("\n");
  assert.match(reviewPromptLines, /当前可用伙伴列表/);
  assert.match(reviewPromptLines, /superun 开发工程师/);
  assert.match(reviewPromptLines, /toAgentId: "agent:dev"/);
  assert.match(reviewPromptLines, /intent: "revision"/);

  // Finish Dev's root turn AFTER handing off -> Matter must stay running because Review1 is queued!
  store.saveAssistant(rootRun.id, rootRun.assistantId, "代码已实现，已邀请 superun Review 工程师进群复核。");
  store.finish(rootRun.id, "completed");
  engine.orchestrator.onTaskRunFinished(matter.task.id, "completed", "代码已实现，已邀请 superun Review 工程师进群复核。");
  assert.equal(store.background.task(matter.task.id).matterPhase, "running");

  // Review 1 finds 2 issues and hands back to Dev with intent='revision' (Hop 2/10)
  const reviewRun1 = startRunForTask(store, reviewTask1, reviewer.id, channelId);
  const hop2 = engine.orchestrator.dispatchMatterHandoff({
    channelId,
    rootTaskId: matter.task.id,
    sourceTaskId: reviewTask1.id,
    fromAgentId: reviewer.id,
    toAgentId: dev.id,
    subject: "发现 2 处并发与幂等风险，交回修改",
    summary: "1. 重试队列缺少幂等键；2. 并发写状态未加锁。",
    nextAction: "修复这两处问题并补齐并发单测后再请我复核。",
    intent: "revision",
    deferTick: true,
  });
  assert.equal(hop2.hopCount, 2);
  assert.equal(hop2.remainingHops, 8);
  const devRevisionTask = store.backgroundDetail(hop2.wokenTaskId, false).task;
  assert.equal(devRevisionTask.taskKind, "subtask");
  assert.doesNotMatch(store.background.getTaskRequestId(devRevisionTask.id) ?? "", /:fresh:/);
  assert.match(devRevisionTask.text, /第 2\/10 跳（打回修改/);
  assert.match(devRevisionTask.text, /重试队列缺少幂等键/);
  assert.match(devRevisionTask.text, /交接链路：.*superun 开发工程师.*→.*superun Review 工程师.*→.*superun 开发工程师/);
  assert.match(devRevisionTask.text, /自主推进与受众区分/);
  // Any autonomous baton holder gets equal peer-relay protocol + handover chain + two-audience delivery rules
  const devRevPromptLines = engine.v2PromptLines(dev, true, devRevisionTask.id, channelId).join("\n");
  assert.match(devRevPromptLines, /任务群聊协作协议/);
  assert.doesNotMatch(devRevPromptLines, /任务群聊协作伙伴协议/);
  assert.match(devRevPromptLines, /当前交接链路：.*superun 开发工程师.*→.*superun Review 工程师.*→.*superun 开发工程师/);
  assert.match(devRevPromptLines, /自主决策与双受众回复/);
  assert.match(devRevPromptLines, /结尾推进卡/);

  store.saveAssistant(reviewRun1.id, reviewRun1.assistantId, "核查发现 2 处必须修复的问题，已打回给 superun 开发工程师修改。");
  store.finish(reviewRun1.id, "completed");
  engine.orchestrator.onTaskRunFinished(reviewTask1.id, "completed", "核查发现 2 处必须修复的问题，已打回给 superun 开发工程师修改。");
  assert.equal(store.background.task(matter.task.id).matterPhase, "running");

  // Dev fixes both issues and passes back to the same reviewer (Hop 3/10)
  const devRevRun = startRunForTask(store, devRevisionTask, dev.id, channelId);
  const hop3 = engine.orchestrator.dispatchMatterHandoff({
    channelId,
    rootTaskId: matter.task.id,
    sourceTaskId: devRevisionTask.id,
    fromAgentId: dev.id,
    toAgentId: reviewer.id,
    subject: "已修复并发与幂等风险，请再次独立复核",
    summary: "已补上幂等键与互斥锁，并新增并发回归测试全部通过。",
    intent: "review",
    deferTick: true,
  });
  assert.equal(hop3.hopCount, 3);
  assert.equal(hop3.contextMode, "continue");
  assert.equal(hop3.mail.metadata.independentReview, undefined);
  const reviewTask2 = store.backgroundDetail(hop3.wokenTaskId, false).task;
  assert.equal(reviewTask2.taskKind, "review");

  store.saveAssistant(devRevRun.id, devRevRun.assistantId, "已按复核清单修完 2 处问题并通过单测，已再次邀请复核。");
  store.finish(devRevRun.id, "completed");
  engine.orchestrator.onTaskRunFinished(devRevisionTask.id, "completed", "已按复核清单修完 2 处问题并通过单测，已再次邀请复核。");
  assert.equal(store.background.task(matter.task.id).matterPhase, "running");

  // Review 2 approves with no further handoff -> Matter cleanly completes!
  finishTaskWithReply(
    store,
    engine.orchestrator,
    reviewTask2,
    reviewer.id,
    channelId,
    "【核实通过】两项风险均已彻底修复，未发现明显阻塞问题，可以交付。",
  );
  const finalMatter = store.background.task(matter.task.id);
  assert.equal(finalMatter.matterPhase, "completed");
  assert.ok((finalMatter.collaboratorIds ?? []).includes(reviewer.id));

  // Verify UI timeline presentation: compact relay hairlines + semantic bubble badges + strict ordering
  const xray = store.getMatterXray(matter.task.id);
  const agentsById = new Map([
    [dev.id, { name: dev.name }],
    [reviewer.id, { name: reviewer.name }],
  ]);
  const relayMailItems = xray.timeline.filter((ev) => ev.kind === "mail" && ev.metadata?.matterRelay === true);
  assert.equal(relayMailItems.length, 3);

  for (const rm of relayMailItems) {
    assert.equal(isQuietInTurnSystemTimelineItem(rm, matter.task.id), true, "relay mail must not split sender trace");
    const pres = classifyMatterTimelineItem(rm, {
      rootTaskId: matter.task.id,
      timeline: xray.timeline,
      agentsById,
    });
    assert.equal(pres.kind, "system_notice", "autoWake relay mail must render as compact hairline, not duplicate bubble");
    assert.equal(pres.tone, "muted");
    assert.equal(pres.badge, undefined);
    assert.equal(pres.note, undefined);
  }

  const inviteMailPres = classifyMatterTimelineItem(relayMailItems[0], {
    rootTaskId: matter.task.id,
    timeline: xray.timeline,
    agentsById,
  });
  assert.equal(inviteMailPres.kind, "system_notice");
  assert.equal(inviteMailPres.label, "superun 开发工程师 邀请 superun Review 工程师 处理");

  const revisionMailPres = classifyMatterTimelineItem(relayMailItems[1], {
    rootTaskId: matter.task.id,
    timeline: xray.timeline,
    agentsById,
  });
  assert.equal(revisionMailPres.kind, "system_notice");
  assert.equal(revisionMailPres.label, "superun Review 工程师 将结果交回 superun 开发工程师 处理");
  assert.equal(revisionMailPres.badge, undefined);
  assert.equal(revisionMailPres.note, undefined);

  const devRevSubItem = xray.timeline.find((ev) => ev.kind === "subtask_event" && ev.taskId === devRevisionTask.id);
  assert.ok(devRevSubItem);
  const devRevPres = classifyMatterTimelineItem(devRevSubItem, {
    rootTaskId: matter.task.id,
    timeline: xray.timeline,
    agentsById,
  });
  assert.equal(devRevPres.kind, "agent_message");
  assert.equal(devRevPres.badge, undefined, "completed partner turns should render cleanly like lead turns");

  const threadModel = buildMatterThreadModel({
    matter: xray.matter,
    timeline: xray.timeline,
    rootRunSummary: xray.runsByTask[matter.task.id],
    runsByTask: xray.runsByTask,
  });
  const idxRoot = threadModel.entries.findIndex((e) => e.id === "root-report");
  const idxRelay1 = threadModel.entries.findIndex((e) => e.kind === "timeline" && e.item.id === relayMailItems[0].id);
  const idxRev1 = threadModel.entries.findIndex((e) => e.kind === "timeline" && e.item.taskId === reviewTask1.id && e.item.kind === "subtask_event");
  const idxRelay2 = threadModel.entries.findIndex((e) => e.kind === "timeline" && e.item.id === relayMailItems[1].id);
  const idxDevRev = threadModel.entries.findIndex((e) => e.kind === "timeline" && e.item.taskId === devRevisionTask.id && e.item.kind === "subtask_event");
  const idxRelay3 = threadModel.entries.findIndex((e) => e.kind === "timeline" && e.item.id === relayMailItems[2].id);
  const idxRev2 = threadModel.entries.findIndex((e) => e.kind === "timeline" && e.item.taskId === reviewTask2.id && e.item.kind === "subtask_event");
  assert.ok(idxRoot >= 0 && idxRoot < idxRelay1 && idxRelay1 < idxRev1 && idxRev1 < idxRelay2 && idxRelay2 < idxDevRev && idxDevRev < idxRelay3 && idxRelay3 < idxRev2);

  // Top-bar group roster keeps both partners visible after completion
  const roster = buildMatterGroupRoster({
    matter: xray.matter,
    subtasks: xray.subtasks,
    timeline: xray.timeline,
    runsByTask: xray.runsByTask,
    agents: [dev, reviewer],
  });
  assert.deepEqual(roster.members.map((m) => m.agent.id).sort(), [dev.id, reviewer.id]);
});

test("Wave hop guardrail enforces maxHops, rejects non-review self-handoff, and resets cleanly after Boss decision or new user message", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  const org = engine.handle("organization_upsert", { name: "GuardOrg", mission: "测试跳数护栏" });
  const dev = engine.handle("agent_upsert", { orgId: org.id, id: "agent:dev", name: "研发", description: "开发" });
  const rev = engine.handle("agent_upsert", { orgId: org.id, id: "agent:rev", name: "复核", description: "审查" });
  const ch = store.workspace.createChannel({
    orgId: org.id,
    title: "严格护栏频道",
    kind: "team",
    primaryAgentId: dev.id,
    guardrails: { maxHops: 2, maxReviewRounds: 2 },
  });

  const matter = engine.handle("matter_create", {
    orgId: org.id,
    channelId: ch.id,
    title: "架构方案争议",
    text: "确定推送架构方案",
    ownerAgentId: dev.id,
  });

  // Self-handoff rejected for collaborate
  assert.throws(() => {
    engine.orchestrator.dispatchMatterHandoff({
      channelId: ch.id,
      rootTaskId: matter.task.id,
      fromAgentId: dev.id,
      toAgentId: dev.id,
      subject: "自己传给自己",
      summary: "测试",
      intent: "collaborate",
      deferTick: true,
    });
  }, /不能把球传给自己/);

  // Hop 1/2 -> remainingHops = 1 (gets warning reminder)
  const h1 = engine.orchestrator.dispatchMatterHandoff({
    channelId: ch.id,
    rootTaskId: matter.task.id,
    fromAgentId: dev.id,
    toAgentId: rev.id,
    subject: "第 1 轮复核",
    summary: "请审视方案 A",
    intent: "review",
    deferTick: true,
  });
  assert.equal(h1.hopCount, 1);
  assert.equal(h1.remainingHops, 1);
  assert.match(store.backgroundDetail(h1.wokenTaskId, false).task.text, /仅剩最后 1 跳/);

  // Hop 2/2 -> remainingHops = 0 (gets final-hop escalation hard constraint)
  const h2 = engine.orchestrator.dispatchMatterHandoff({
    channelId: ch.id,
    rootTaskId: matter.task.id,
    fromAgentId: rev.id,
    toAgentId: dev.id,
    subject: "第 2 轮打回",
    summary: "建议改为方案 B",
    intent: "revision",
    deferTick: true,
  });
  assert.equal(h2.hopCount, 2);
  assert.equal(h2.remainingHops, 0);
  assert.match(store.backgroundDetail(h2.wokenTaskId, false).task.text, /最后一跳收敛硬约束/);
  assert.match(store.backgroundDetail(h2.wokenTaskId, false).task.text, /team_escalate_to_boss/);

  // Hop 3/2 -> blocked by guardrail!
  assert.throws(() => {
    engine.orchestrator.dispatchMatterHandoff({
      channelId: ch.id,
      rootTaskId: matter.task.id,
      fromAgentId: dev.id,
      toAgentId: rev.id,
      subject: "超限传球",
      summary: "试图第 3 跳",
      intent: "review",
      deferTick: true,
    });
  }, /已达上限（2\/2 跳）/);

  // Escalate deadlock to Boss and resolve -> resets wave budget cleanly!
  const approval = engine.orchestrator.escalateMatterToBoss({
    rootTaskId: matter.task.id,
    ownerAgentId: dev.id,
    title: "推送架构选型分歧（方案 A vs 方案 B）",
    summary: "研发倾向方案 A（低延迟），Review 倾向方案 B（强一致）",
    options: [
      { id: "opt_a", label: "采用方案 A", recommended: true },
      { id: "opt_b", label: "采用方案 B" },
    ],
  });
  assert.equal(store.background.task(matter.task.id).matterPhase, "needs_boss");

  engine.orchestrator.resolveApproval(approval.id, "approved", "按方案 A 推进", "opt_a");

  // New wave after Boss decision starts back at hop 1/2!
  const hNext = engine.orchestrator.dispatchMatterHandoff({
    channelId: ch.id,
    rootTaskId: matter.task.id,
    fromAgentId: dev.id,
    toAgentId: rev.id,
    subject: "按老板拍板方案 A 落地，请复核",
    summary: "已按方案 A 落地",
    intent: "review",
    deferTick: true,
  });
  assert.equal(hNext.hopCount, 1);
  assert.equal(hNext.maxHops, 2);
});

test("Scenario 2: Enriched peer roster exposes known Feishu group names and returnToAgentId automatically returns turn to Dev for wrap-up", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  const org = engine.handle("organization_upsert", { name: "ReleaseOrg", mission: "发布协同" });
  const dev = engine.handle("agent_upsert", {
    orgId: org.id,
    id: "agent:dev",
    name: "superun 开发工程师",
    description: "负责研发与发布流程",
  });
  const feishu = engine.handle("agent_upsert", {
    orgId: org.id,
    id: "agent:feishu",
    name: "superun 飞书事务助理",
    description: "负责飞书群消息与审批催办",
  });

  // Bind Feishu connector to feishu assistant & register a known external group named "发布群"
  const conn = store.connectors.upsertPartnerConnector({
    agentId: feishu.id,
    platform: "feishu",
    label: "发布飞书机器人",
    enabled: true,
    modes: ["owner_dm", "group"],
  });
  const extCh = store.workspace.createChannel({
    orgId: org.id,
    title: "飞书发布群镜像",
    kind: "direct",
    primaryAgentId: feishu.id,
  });
  store.connectors.upsertChannelLink({
    channelId: extCh.id,
    agentId: feishu.id,
    endpointId: conn.endpoint.id,
    platform: "feishu",
    externalChatId: "oc_release_group_001",
    externalThreadId: "",
    sourceKind: "group",
    trustScope: "owner",
    externalTitle: "发布群",
  });

  // 1. Roster line exposes both endpoint label and discovered group name "发布群"
  const connectors = store.connectors.listPartnerConnectors();
  const feishuRec = connectors.find((r) => r.binding.agentId === feishu.id);
  assert.deepEqual(feishuRec?.knownGroups, ["发布群"]);
  const capMap = buildPartnerCapabilityMap({
    agents: [dev, feishu],
    skills: [],
    mcpServers: [],
    connectors,
    providers: [],
  });
  const feishuLine = formatPartnerRosterLine(feishu, capMap[feishu.id], 0, dev.id, { stableForSystemPrompt: true });
  assert.match(feishuLine, /通道: 飞书\(.+\)\[发布飞书机器人 · 已知群:发布群\]/);

  // 2. Dev creates release ticket and hands off to Feishu Assistant with returnToAgentId = dev.id
  const matter = engine.handle("matter_create", {
    orgId: org.id,
    title: "生产环境发版审批",
    text: "跑完发布流程、创建发布单并找加菲在发布群审批",
    ownerAgentId: dev.id,
  });
  const channelId = matter.task.channelId;

  const rootRun = startRunForTask(store, matter.task, dev.id, channelId);
  const delegateRes = engine.orchestrator.dispatchMatterHandoff({
    channelId,
    rootTaskId: matter.task.id,
    sourceTaskId: matter.task.id,
    fromAgentId: dev.id,
    toAgentId: feishu.id,
    subject: "请在发布群 @加菲 审批发布单 #REL-2026-08",
    summary: "发布单 #REL-2026-08 已就绪（含推送改造 MR 3 项，回归测试全绿）。需要到飞书「发布群」@加菲 审批。",
    nextAction: "整理审批摘要发到「发布群」并 @加菲，完成后告诉我发送结果。",
    intent: "collaborate",
    returnToAgentId: dev.id,
    deferTick: true,
  });
  assert.equal(delegateRes.hopCount, 1);
  assert.equal(delegateRes.returnToAgentId, dev.id);

  store.saveAssistant(rootRun.id, rootRun.assistantId, "发布单 #REL-2026-08 已申请好，已请飞书助理去发布群 @加菲 发起审批。");
  store.finish(rootRun.id, "completed");
  engine.orchestrator.onTaskRunFinished(matter.task.id, "completed", "发布单 #REL-2026-08 已申请好，已请飞书助理去发布群 @加菲 发起审批。");

  const feishuTask = store.backgroundDetail(delegateRes.wokenTaskId, false).task;
  assert.match(feishuTask.text, /自动回传约定.*superun 开发工程师/);
  assert.match(feishuTask.text, /受众提醒.*superun 开发工程师/);
  const feishuPromptLines = engine.v2PromptLines(feishu, true, feishuTask.id, channelId).join("\n");
  assert.match(feishuPromptLines, /面向接棒伙伴输出.*superun 开发工程师/);

  // 3. Feishu Assistant posts to release group and finishes WITHOUT manual handoff -> automatic return to Dev!
  finishTaskWithReply(
    store,
    engine.orchestrator,
    feishuTask,
    feishu.id,
    channelId,
    "已在飞书「发布群」发送发布单 #REL-2026-08 的审批说明并 @加菲，消息 ID: om_12345。",
  );

  // Matter MUST stay running because auto-return leg woke Dev!
  assert.equal(store.background.task(matter.task.id).matterPhase, "running");
  const allSubs = store.listSubtasksForMatter(matter.task.id, false);
  const autoReturnTask = allSubs.find((s) => s.id !== feishuTask.id && s.assigneeAgentId === dev.id);
  assert.ok(autoReturnTask, "auto-return report_back subtask must be created for Dev");
  assert.match(autoReturnTask.text, /第 2\/10 跳（回传结果/);
  assert.match(autoReturnTask.text, /om_12345/);

  // 4. Dev finishes wrap-up turn -> Matter cleanly completes (no second loop!)
  finishTaskWithReply(
    store,
    engine.orchestrator,
    autoReturnTask,
    dev.id,
    channelId,
    "发布单 #REL-2026-08 已就绪，飞书助理已在「发布群」@加菲 发起审批，当前等待加菲审批通过后即可点击发布。",
  );
  assert.equal(store.background.task(matter.task.id).matterPhase, "completed");
  assert.equal(store.listSubtasksForMatter(matter.task.id, false).length, 2, "must not auto-return twice");

  // Verify UI badges & hairline notes
  const xray = store.getMatterXray(matter.task.id);
  const agentsById = new Map([
    [dev.id, { name: dev.name }],
    [feishu.id, { name: feishu.name }],
  ]);
  const relayMails = xray.timeline.filter((ev) => ev.kind === "mail" && ev.metadata?.matterRelay === true);
  assert.equal(relayMails.length, 2);

  const firstRelayPres = classifyMatterTimelineItem(relayMails[0], {
    rootTaskId: matter.task.id,
    timeline: xray.timeline,
    agentsById,
  });
  assert.equal(firstRelayPres.kind, "system_notice");
  assert.equal(firstRelayPres.label, "superun 开发工程师 邀请 superun 飞书事务助理 处理");
  assert.equal(firstRelayPres.badge, undefined);
  assert.equal(firstRelayPres.note, undefined);

  const returnRelayPres = classifyMatterTimelineItem(relayMails[1], {
    rootTaskId: matter.task.id,
    timeline: xray.timeline,
    agentsById,
  });
  assert.equal(returnRelayPres.kind, "system_notice");
  assert.equal(returnRelayPres.label, "superun 飞书事务助理 将结果交回 superun 开发工程师 处理");
  assert.equal(returnRelayPres.badge, undefined);

  const returnTurnItem = xray.timeline.find((ev) => ev.kind === "subtask_event" && ev.taskId === autoReturnTask.id);
  assert.ok(returnTurnItem);
  const returnTurnPres = classifyMatterTimelineItem(returnTurnItem, {
    rootTaskId: matter.task.id,
    timeline: xray.timeline,
    agentsById,
  });
  assert.equal(returnTurnPres.kind, "agent_message");
  assert.equal(returnTurnPres.badge, undefined);

  // Also verify execution trace label for team_handoff
  assert.equal(
    summarizeToolCallLabel("mcp__keyline__team_handoff", { intent: "revision", subject: "修复幂等性" }),
    "交回修改 · 修复幂等性",
  );
  assert.equal(
    summarizeToolCallLabel("mcp__keyline__team_handoff", { intent: "collaborate", subject: "发布群 @加菲" }),
    "邀请伙伴协助 · 发布群 @加菲",
  );
});

test("Multi-wave planned subtasks unlock per-wave owner synthesis after wave 0 already finalized", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  // Keep unit test deterministic by preventing background CLI spawning.
  engine.tickBackground = () => {};
  engine.scheduleMatterOverviewCuration = () => {};
  engine.scheduleMatterTitleGeneration = () => {};
  t.after(() => {
    engine.close();
    store.close();
  });

  const provider = store.workspace.upsertProvider({
    id: "rt:mock-avail",
    name: "Mock Engine",
    kind: "cli_process",
    preset: "codex",
    command: "echo",
    available: true,
  });
  const org = engine.handle("organization_upsert", { name: "WaveOrg", mission: "多波次收官" });
  const lead = engine.handle("agent_upsert", {
    orgId: org.id,
    id: "agent:lead",
    name: "负责人",
    description: "牵头",
    runtimeProviderId: provider.id,
  });
  const helper = engine.handle("agent_upsert", {
    orgId: org.id,
    id: "agent:helper",
    name: "协作者",
    description: "协助",
    runtimeProviderId: provider.id,
  });

  const matter = engine.handle("matter_create", {
    orgId: org.id,
    title: "多阶段任务",
    text: "第一阶段先调研",
    ownerAgentId: lead.id,
  });
  const channelId = matter.task.channelId;

  // Wave 0: root finishes, planned subtask finishes -> creates `finalize:${rootId}`
  const rootRun = startRunForTask(store, matter.task, lead.id, channelId);
  const sub0 = store.createBackgroundTask({
    orgId: org.id,
    requestId: `plan:${matter.task.id}:step0`,
    title: "第一阶段调研",
    text: "完成调研",
    channelId,
    creatorAgentId: lead.id,
    assigneeAgentId: helper.id,
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
    workspaceMode: "shared",
  });
  store.saveAssistant(rootRun.id, rootRun.assistantId, "已拆解第一阶段步骤。");
  store.finish(rootRun.id, "completed");
  engine.orchestrator.onTaskRunFinished(matter.task.id, "completed", "已拆解第一阶段步骤。");

  finishTaskWithReply(store, engine.orchestrator, sub0, helper.id, channelId, "第一阶段调研已完成。");
  assert.equal(store.background.hasTaskByRequestId(`finalize:${matter.task.id}`), true);

  // Finish wave 0 synthesis followup
  const wave0Final = store.listFollowupsForMatter(matter.task.id, false)[0];
  assert.ok(wave0Final);
  finishTaskWithReply(store, engine.orchestrator, wave0Final, lead.id, channelId, "第一阶段交付完毕。");
  assert.equal(store.background.task(matter.task.id).matterPhase, "completed");

  // Wave 1: user sends new follow-up instruction -> new planned subtask -> must trigger wave-scoped finalize!
  engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: "进入第二阶段：准备上线",
  });
  const wave1Followup = store.listFollowupsForMatter(matter.task.id, false).at(-1);
  assert.ok(wave1Followup);

  const wave1Run = startRunForTask(store, wave1Followup, lead.id, channelId);
  const sub1 = store.createBackgroundTask({
    orgId: org.id,
    requestId: `plan:${matter.task.id}:step1`,
    title: "第二阶段检查清单",
    text: "核对上线清单",
    channelId,
    creatorAgentId: lead.id,
    assigneeAgentId: helper.id,
    parentTaskId: matter.task.id,
    rootTaskId: matter.task.id,
    taskKind: "subtask",
    workspaceMode: "shared",
  });
  store.saveAssistant(wave1Run.id, wave1Run.assistantId, "已拆解第二阶段检查。");
  store.finish(wave1Run.id, "completed");
  engine.orchestrator.onTaskRunFinished(wave1Followup.id, "completed", "已拆解第二阶段检查。");

  finishTaskWithReply(store, engine.orchestrator, sub1, helper.id, channelId, "上线清单核对无误。");

  const waveState = engine.orchestrator.getMatterRelayWaveState(matter.task.id);
  assert.notEqual(waveState.waveId, matter.task.id);
  assert.equal(
    store.background.hasTaskByRequestId(`finalize:${matter.task.id}:${waveState.waveId}`),
    true,
    "Wave 1 planned subtasks must trigger wave-scoped owner synthesis instead of being blocked by Wave 0 finalize lock",
  );
  assert.equal(store.background.task(matter.task.id).matterPhase, "finalizing");
});

test("Harness contextMode defaults to clean for first-time peers, continue for returning peers, and isolates session on explicit clean for any task", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  const org = engine.handle("organization_upsert", { name: "ContextOrg", mission: "验证干净上下文元能力" });
  const dev = engine.handle("agent_upsert", { orgId: org.id, id: "agent:dev", name: "研发伙伴", description: "开发" });
  const ops = engine.handle("agent_upsert", { orgId: org.id, id: "agent:ops", name: "发布伙伴", description: "发布" });

  const matter = engine.handle("matter_create", {
    orgId: org.id,
    title: "发版前检查",
    text: "完成构建与发版检查",
    ownerAgentId: dev.id,
  });
  const channelId = matter.task.channelId;

  // Dev runs root turn so dev now has a prior session in this matter
  const rootRun = startRunForTask(store, matter.task, dev.id, channelId);

  // 1. First-time cross-member handoff (collaborate, ops has no prior run) -> defaults to "clean"
  const h1 = engine.orchestrator.dispatchMatterHandoff({
    channelId,
    rootTaskId: matter.task.id,
    sourceTaskId: matter.task.id,
    fromAgentId: dev.id,
    toAgentId: ops.id,
    subject: "检查生产发版配置",
    summary: "请核对生产环境变量与回滚脚本",
    intent: "collaborate",
    deferTick: true,
  });
  assert.equal(h1.contextMode, "clean");
  const opsTask = store.backgroundDetail(h1.wokenTaskId, false).task;
  assert.equal(opsTask.taskKind, "subtask");
  const mails1 = store.workspace.listMail({ rootTaskId: matter.task.id, limit: 20 });
  const h1Mail = mails1.find((m) => m.id === h1.mail.id);
  assert.equal(h1Mail?.metadata?.contextMode, "clean");

  store.saveAssistant(rootRun.id, rootRun.assistantId, "已交由发布伙伴检查。");
  store.finish(rootRun.id, "completed");
  engine.orchestrator.onTaskRunFinished(matter.task.id, "completed", "已交由发布伙伴检查。");

  // 2. Ops hands back to Dev (who already ran in this matter) -> defaults to "continue"
  const opsRun = startRunForTask(store, opsTask, ops.id, channelId);
  const h2 = engine.orchestrator.dispatchMatterHandoff({
    channelId,
    rootTaskId: matter.task.id,
    sourceTaskId: opsTask.id,
    fromAgentId: ops.id,
    toAgentId: dev.id,
    subject: "缺少回滚脚本",
    summary: "请补全 scripts/rollback.sh",
    intent: "collaborate",
    deferTick: true,
  });
  assert.equal(h2.contextMode, "continue");
  assert.doesNotMatch(store.background.getTaskRequestId(h2.wokenTaskId) ?? "", /:clean:|:fresh:/);
  store.finish(opsRun.id, "completed");
  engine.orchestrator.onTaskRunFinished(opsTask.id, "completed", "已交回研发补全脚本。");

  // 3. Explicit contextMode="clean" works for ANY task (even collaborate or self-handoff!) and isolates session
  const devTask2 = store.backgroundDetail(h2.wokenTaskId, false).task;
  const devRun2 = startRunForTask(store, devTask2, dev.id, channelId);
  const h3 = engine.orchestrator.dispatchMatterHandoff({
    channelId,
    rootTaskId: matter.task.id,
    sourceTaskId: devTask2.id,
    fromAgentId: dev.id,
    toAgentId: dev.id,
    subject: "以全新视角核对最终脚本",
    summary: "不带历史实现包袱重新检查回滚脚本是否可独立运行",
    intent: "collaborate",
    contextMode: "clean",
    deferTick: true,
  });
  assert.equal(h3.contextMode, "clean");
  assert.match(store.background.getTaskRequestId(h3.wokenTaskId) ?? "", /^relay:collaborate:(fresh|clean):/);
  store.finish(devRun2.id, "completed");
});

test("Unified matter_stop_turn stops an active summoned colleague turn (taskKind=subtask)", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  const org = engine.handle("organization_upsert", { name: "StopOrg", mission: "统一停止入口" });
  const dev = engine.handle("agent_upsert", { orgId: org.id, id: "agent:dev", name: "开发伙伴", description: "开发" });
  const peer = engine.handle("agent_upsert", { orgId: org.id, id: "agent:peer", name: "审查伙伴", description: "审查" });

  const matter = engine.handle("matter_create", {
    orgId: org.id,
    title: "统一停止测试",
    text: "测试停止被拉入的伙伴",
    ownerAgentId: dev.id,
  });
  const channelId = matter.task.channelId;

  // Root finishes, summoned colleague starts running
  const rootRun = startRunForTask(store, matter.task, dev.id, channelId);
  const handoff = engine.orchestrator.dispatchMatterHandoff({
    channelId,
    rootTaskId: matter.task.id,
    sourceTaskId: matter.task.id,
    fromAgentId: dev.id,
    toAgentId: peer.id,
    subject: "核查当前改动",
    summary: "检查边缘场景",
    intent: "collaborate",
    deferTick: true,
  });
  store.saveAssistant(rootRun.id, rootRun.assistantId, "已邀请审查伙伴核查。");
  store.finish(rootRun.id, "completed");
  engine.orchestrator.onTaskRunFinished(matter.task.id, "completed", "已邀请审查伙伴核查。");

  const peerTask = store.backgroundDetail(handoff.wokenTaskId, false).task;
  const peerRun = startRunForTask(store, peerTask, peer.id, channelId);
  assert.equal(store.backgroundDetail(peerTask.id, false).task.status, "running");

  // Clicking bottom composer Stop (matter_stop_turn) must stop the active colleague's turn uniformly!
  engine.handle("matter_stop_turn", { taskId: matter.task.id });

  const updatedPeer = store.backgroundDetail(peerTask.id, false).task;
  assert.equal(updatedPeer.status, "stopped", "matter_stop_turn must stop running subtask/colleague turn");
  const xrayAfterStop = store.getMatterXray(matter.task.id);
  assert.equal(xrayAfterStop.runsByTask[peerTask.id]?.runId, peerRun.id);
  assert.equal(xrayAfterStop.runsByTask[peerTask.id]?.status, "stopped");
});

test("Open peer-to-peer relay chain (A -> B and A -> B -> C): every baton holder sees full handover chain and can directly finish for Boss or hand onward", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  engine.tickBackground = () => {};
  engine.scheduleMatterOverviewCuration = () => {};
  engine.scheduleMatterTitleGeneration = () => {};
  t.after(() => {
    engine.close();
    store.close();
  });

  const org = engine.handle("organization_upsert", { name: "OpenChainOrg", mission: "开放去中心化接力" });
  const a = engine.handle("agent_upsert", { orgId: org.id, id: "agent:a", name: "伙伴 A", description: "需求与研发" });
  const b = engine.handle("agent_upsert", { orgId: org.id, id: "agent:b", name: "伙伴 B", description: "测试与构建" });
  const c = engine.handle("agent_upsert", { orgId: org.id, id: "agent:c", name: "伙伴 C", description: "发布与通知" });

  // Case 1: A hands off to B without returnToAgentId -> B finishes and directly replies to Boss (no bounce-back to A)
  const matter1 = engine.handle("matter_create", {
    orgId: org.id,
    title: "场景一：A 交接给 B 直接收尾",
    text: "完成构建并给出验收结论",
    ownerAgentId: a.id,
  });
  const ch1 = matter1.task.channelId;
  const aRun1 = startRunForTask(store, matter1.task, a.id, ch1);
  const hopAB = engine.orchestrator.dispatchMatterHandoff({
    channelId: ch1,
    rootTaskId: matter1.task.id,
    sourceTaskId: matter1.task.id,
    fromAgentId: a.id,
    toAgentId: b.id,
    subject: "代码已合入，请完成构建验收并直接回复用户",
    summary: "功能已完成，请运行回归测试并向用户交付结果。",
    intent: "collaborate",
    deferTick: true,
  });
  store.saveAssistant(aRun1.id, aRun1.assistantId, "已交由伙伴 B 完成最终验证并回复。");
  store.finish(aRun1.id, "completed");
  engine.orchestrator.onTaskRunFinished(matter1.task.id, "completed", "已交由伙伴 B 完成最终验证并回复。");

  const bTask1 = store.backgroundDetail(hopAB.wokenTaskId, false).task;
  assert.match(bTask1.text, /交接链路：「伙伴 A」\(agentId: agent:a\) → 「伙伴 B」（你）/);
  const bPrompt1 = engine.v2PromptLines(b, true, bTask1.id, ch1).join("\n");
  assert.match(bPrompt1, /任务群聊协作协议/);
  assert.match(bPrompt1, /当前交接链路：「伙伴 A」\(agentId: agent:a\) → 「伙伴 B」（你）/);
  assert.match(bPrompt1, /直接面向老板总结回复/);

  finishTaskWithReply(
    store,
    engine.orchestrator,
    bTask1,
    b.id,
    ch1,
    "回归测试全部通过，构建产物已就绪，可以直接上线。",
  );
  const m1Done = store.background.task(matter1.task.id);
  assert.equal(m1Done.matterPhase, "completed");
  assert.match(m1Done.bossSummary ?? "", /回归测试全部通过/);
  assert.equal(store.listSubtasksForMatter(matter1.task.id, false).length, 1, "B delivering directly must not bounce back to A");

  // Case 2: A -> B -> C open chain (C knows A -> B -> C and delivers directly to Boss)
  const matter2 = engine.handle("matter_create", {
    orgId: org.id,
    title: "场景二：A 交 B 再交 C 收尾",
    text: "实现功能、跑测验证并通知发布群",
    ownerAgentId: a.id,
  });
  const ch2 = matter2.task.channelId;
  const aRun2 = startRunForTask(store, matter2.task, a.id, ch2);
  const hop1 = engine.orchestrator.dispatchMatterHandoff({
    channelId: ch2,
    rootTaskId: matter2.task.id,
    sourceTaskId: matter2.task.id,
    fromAgentId: a.id,
    toAgentId: b.id,
    subject: "代码已提交，请跑测验证",
    summary: "核心改动已提交，请验证通过后安排发布通知。",
    intent: "collaborate",
    deferTick: true,
  });
  store.finish(aRun2.id, "completed");
  engine.orchestrator.onTaskRunFinished(matter2.task.id, "completed", "已交给伙伴 B 跑测。");

  const bTask2 = store.backgroundDetail(hop1.wokenTaskId, false).task;
  const bRun2 = startRunForTask(store, bTask2, b.id, ch2);
  const hop2 = engine.orchestrator.dispatchMatterHandoff({
    channelId: ch2,
    rootTaskId: matter2.task.id,
    sourceTaskId: bTask2.id,
    fromAgentId: b.id,
    toAgentId: c.id,
    subject: "测试全绿，请发通知并向老板收尾汇报",
    summary: "全部回归测试通过，请发送发布通知并直接向老板汇报。",
    intent: "collaborate",
    deferTick: true,
  });
  store.finish(bRun2.id, "completed");
  engine.orchestrator.onTaskRunFinished(bTask2.id, "completed", "测试全绿，已转交伙伴 C 通知发布。");

  const cTask = store.backgroundDetail(hop2.wokenTaskId, false).task;
  assert.match(
    cTask.text,
    /交接链路：「伙伴 A」\(agentId: agent:a\) → 「伙伴 B」\(agentId: agent:b\) → 「伙伴 C」（你）/,
    "C must see full A -> B -> C handover lineage",
  );
  const cPrompt = engine.v2PromptLines(c, true, cTask.id, ch2).join("\n");
  assert.match(cPrompt, /当前交接链路：「伙伴 A」\(agentId: agent:a\) → 「伙伴 B」\(agentId: agent:b\) → 「伙伴 C」（你）/);
  assert.match(cPrompt, /不限交接方向/);

  finishTaskWithReply(
    store,
    engine.orchestrator,
    cTask,
    c.id,
    ch2,
    "已在发布群发出上线通知并完成全流程收口。",
  );
  const m2Done = store.background.task(matter2.task.id);
  assert.equal(m2Done.matterPhase, "completed");
  assert.match(m2Done.bossSummary ?? "", /已在发布群发出上线通知/);
  assert.equal(store.listSubtasksForMatter(matter2.task.id, false).length, 2, "C delivering directly completes without bouncing back to A or B");
});
