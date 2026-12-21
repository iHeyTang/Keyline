import "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { buildPartnerCapabilityMap, formatPartnerRosterLine } from "./partner-capabilities.ts";
import { classifyMatterTimelineItem } from "../../src/shared/matter-thread-presentation.ts";
import { finishTaskWithReply, startRunForTask, tempDir } from "./matter-self-organizing-collab-fixture.mjs";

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
});
