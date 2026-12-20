import "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  draftAutomationFromNaturalLanguage,
  draftAutomationLocally,
  mergeAutomationAiOutput,
} from "./automation-draft.ts";
import { registerDynamicPlatformMetadata, unregisterDynamicPlatformMetadata } from "./connectors/types.ts";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

function makeBaseContext(overrides = {}) {
  // 2026-12-11 is a Friday in Asia/Shanghai (+08:00), 10:00 AM
  const nowMs = Date.parse("2026-12-11T10:00:00+08:00");
  const agents = [
    {
      id: "agent:secretary",
      name: "总秘书",
      slug: "secretary",
      roleTitle: "Chief of Staff",
      isSecretary: true,
      archived: false,
    },
    {
      id: "agent:xiaomei",
      name: "小美",
      slug: "xiaomei",
      roleTitle: "情报调研员",
      archived: false,
    },
    {
      id: "agent:analyst",
      name: "数据分析师",
      slug: "data-analyst",
      roleTitle: "Data Analyst",
      archived: false,
    },
  ];
  const projects = [
    {
      id: "proj:site",
      name: "核心官网",
      description: "官网改版与增长",
      defaultAgentId: "agent:analyst",
      archived: false,
    },
  ];
  const playbooks = [
    {
      id: "qa:daily-brief",
      title: "每日情报早报",
      slashSlug: "daily-brief",
      kind: "agent_prompt",
      agentId: "agent:xiaomei",
      promptTemplate: "汇总过去 24 小时行业动态与重点变更，输出三段式简报。",
    },
  ];
  const connectors = [
    {
      binding: {
        id: "bind:feishu-1",
        agentId: "agent:secretary",
        endpointId: "ep:feishu-1",
        enabled: true,
        modes: ["interactive"],
        scope: { allowDm: true, dmPolicy: "owner_only", groupPolicy: "mention_only" },
        outboundPolicy: "auto_in_allowlist",
        relayPolicy: { allowInternalCollab: true, allowInGroupRelay: false, maxGroupRelayHops: 2 },
        triagePolicy: { enabled: false, notifyOnUrgency: "P0" },
        createdAt: 1,
        updatedAt: 1,
      },
      endpoint: {
        id: "ep:feishu-1",
        platform: "feishu",
        identityKind: "bot",
        label: "飞书主力机器人",
        credentialKey: "cred:1",
        config: {},
        status: "connected",
        createdAt: 1,
        updatedAt: 1,
      },
      channelCount: 2,
      undigestedCount: 0,
    },
    {
      binding: {
        id: "bind:wechat-1",
        agentId: "agent:secretary",
        endpointId: "ep:wechat-1",
        enabled: true,
        modes: ["interactive"],
        scope: { allowDm: true, dmPolicy: "owner_only", groupPolicy: "disabled" },
        outboundPolicy: "auto_in_allowlist",
        relayPolicy: { allowInternalCollab: true, allowInGroupRelay: false, maxGroupRelayHops: 2 },
        triagePolicy: { enabled: false, notifyOnUrgency: "P0" },
        createdAt: 1,
        updatedAt: 1,
      },
      endpoint: {
        id: "ep:wechat-1",
        platform: "wechat",
        identityKind: "bot",
        label: "个人微信助手",
        credentialKey: "cred:2",
        config: {},
        status: "connected",
        createdAt: 1,
        updatedAt: 1,
      },
      channelCount: 1,
      undigestedCount: 0,
    },
  ];
  const externalChannelLinks = [
    {
      id: "link:feishu-rd",
      channelId: "ch:ext-rd",
      agentId: "agent:secretary",
      endpointId: "ep:feishu-1",
      platform: "feishu",
      externalChatId: "oc_feishu_rd_group",
      sourceKind: "group",
      trustScope: "trusted_external",
      externalTitle: "研发群",
      lastMessageAt: nowMs - 10_000,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "link:feishu-prod",
      channelId: "ch:ext-prod",
      agentId: "agent:secretary",
      endpointId: "ep:feishu-1",
      platform: "feishu",
      externalChatId: "oc_feishu_prod_group",
      sourceKind: "group",
      trustScope: "trusted_external",
      externalTitle: "产品群",
      lastMessageAt: nowMs - 5_000,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "link:wechat-dm",
      channelId: "ch:ext-wx-dm",
      agentId: "agent:secretary",
      endpointId: "ep:wechat-1",
      platform: "wechat",
      externalChatId: "wx_owner_dm_001",
      sourceKind: "owner_dm",
      trustScope: "owner",
      externalTitle: "我的微信",
      lastMessageAt: nowMs - 2_000,
      createdAt: 1,
      updatedAt: 1,
    },
  ];
  return {
    agents,
    projects,
    playbooks,
    connectors,
    externalChannelLinks,
    timeZone: "Asia/Shanghai",
    nowMs,
    ...overrides,
  };
}

test("schedule NL parsing: weekdays, weekly, hourly, once, change-only, team pipeline, and entity resolution", () => {
  const ctx = makeBaseContext();

  // 1. Weekdays + Chinese half-hour clock (Friday 10:00 -> next weekday 09:30 is Monday 2026-12-14 09:30+08:00)
  const weekdaysDraft = draftAutomationLocally("每个工作日早上 9 点半汇总昨日代码提交与进展", ctx);
  assert.equal(weekdaysDraft.kind, "schedule");
  assert.equal(weekdaysDraft.usedAi, false);
  assert.equal(weekdaysDraft.confidence, "high");
  assert.equal(weekdaysDraft.schedule?.cadence, "weekdays");
  assert.equal(weekdaysDraft.schedule?.hour, 9);
  assert.equal(weekdaysDraft.schedule?.minute, 30);
  assert.equal(weekdaysDraft.schedule?.startsAt, Date.parse("2026-12-14T09:30:00+08:00"));
  assert.equal(weekdaysDraft.triggerLabel, "每个工作日 09:30");

  // 2. Weekly + afternoon clock + partner direct mention
  const weeklyDraft = draftAutomationLocally("每周五下午 5 点让数据分析师整理核心官网的周报", ctx);
  assert.equal(weeklyDraft.kind, "schedule");
  assert.equal(weeklyDraft.schedule?.cadence, "weekly");
  assert.deepEqual(weeklyDraft.schedule?.weekdays, [5]);
  assert.equal(weeklyDraft.schedule?.hour, 17);
  assert.equal(weeklyDraft.schedule?.minute, 0);
  assert.equal(weeklyDraft.schedule?.startsAt, Date.parse("2026-12-11T17:00:00+08:00"));
  assert.equal(weeklyDraft.targetAgentId, "agent:analyst");
  assert.equal(weeklyDraft.projectId, "proj:site");

  // 3. Multi-weekday parsing
  const multiWeekdayDraft = draftAutomationLocally("每周一、三、五早上 8 点半巡检竞品", ctx);
  assert.equal(multiWeekdayDraft.schedule?.cadence, "weekly");
  assert.deepEqual(multiWeekdayDraft.schedule?.weekdays, [1, 3, 5]);
  assert.equal(multiWeekdayDraft.schedule?.hour, 8);
  assert.equal(multiWeekdayDraft.schedule?.minute, 30);

  // 4. Hourly + onlyNotifyOnChange
  const hourlyDraft = draftAutomationLocally("每小时检查接口监控状态，有异常才通知我", ctx);
  assert.equal(hourlyDraft.schedule?.cadence, "hourly");
  assert.equal(hourlyDraft.schedule?.onlyNotifyOnChange, true);
  assert.equal(hourlyDraft.schedule?.startsAt, Date.parse("2026-12-11T11:00:00+08:00"));

  // 5. Team pipeline + @mention + /playbook
  const pipelineDraft = draftAutomationLocally("每晚 20:00 多伙伴团队协作执行 /daily-brief 并交给 @xiaomei", ctx);
  assert.equal(pipelineDraft.schedule?.cadence, "daily");
  assert.equal(pipelineDraft.schedule?.hour, 20);
  assert.equal(pipelineDraft.schedule?.minute, 0);
  assert.equal(pipelineDraft.schedule?.workflowMode, "team_pipeline");
  assert.equal(pipelineDraft.playbookId, "qa:daily-brief");
  assert.equal(pipelineDraft.targetAgentId, "agent:xiaomei");

  // 6. Relative one-shot ("30分钟后")
  const onceDraft = draftAutomationLocally("30分钟后提醒我核对发布清单", ctx);
  assert.equal(onceDraft.schedule?.cadence, "once");
  assert.equal(onceDraft.schedule?.startsAt, ctx.nowMs + 30 * 60_000);
});

test("folder watcher NL parsing: paths, Chinese folder aliases, extension inference, recursive, and template", () => {
  const ctx = makeBaseContext();

  // 1. Explicit ~/Downloads + PDF + 发票
  const pdfWatcher = draftAutomationLocally("监听 ~/Downloads 新 PDF 发票并提取金额", ctx);
  assert.equal(pdfWatcher.kind, "watcher");
  assert.equal(pdfWatcher.confidence, "high");
  assert.equal(pdfWatcher.watcher?.folderPath, "~/Downloads");
  assert.deepEqual(pdfWatcher.watcher?.extensions, [".pdf"]);
  assert.equal(pdfWatcher.watcher?.recursive, false);
  assert.ok(pdfWatcher.watcher?.promptTemplate.includes("{{filePath}}"));
  assert.ok(pdfWatcher.watcher?.promptTemplate.includes("{{fileName}}"));
  assert.match(pdfWatcher.triggerLabel, /~\/Downloads/);
  assert.match(pdfWatcher.triggerLabel, /\*\.pdf/);

  // 2. Chinese folder alias + recursive + Excel/表格
  const excelWatcher = draftAutomationLocally("下载目录包含子目录出现新的表格 Excel 时自动统计汇总", ctx);
  assert.equal(excelWatcher.kind, "watcher");
  assert.equal(excelWatcher.watcher?.folderPath, "~/Downloads");
  assert.equal(excelWatcher.watcher?.recursive, true);
  assert.ok(excelWatcher.watcher?.extensions.includes(".xlsx"));
  assert.ok(excelWatcher.watcher?.extensions.includes(".csv"));

  // 3. Desktop + screenshots
  const deskWatcher = draftAutomationLocally("桌面一旦有新截图就自动提取文字内容", ctx);
  assert.equal(deskWatcher.kind, "watcher");
  assert.equal(deskWatcher.watcher?.folderPath, "~/Desktop");
  assert.ok(deskWatcher.watcher?.extensions.includes(".png"));
  assert.ok(deskWatcher.watcher?.extensions.includes(".jpg"));

  // 4. Watcher without explicit path defaults to ~/Downloads with warning
  const noPathWatcher = draftAutomationLocally("监听新发票并归档整理", ctx);
  assert.equal(noPathWatcher.kind, "watcher");
  assert.equal(noPathWatcher.watcher?.folderPath, "~/Downloads");
  assert.ok(noPathWatcher.warnings?.some((w) => w.includes("~/Downloads")));
});

test("external IM push target resolution: WeChat owner DM, Feishu group by title, and unconnected platform warning", () => {
  const ctx = makeBaseContext();

  // 1. Data source mentions 飞书群, push destination is 发我微信 -> MUST resolve to WeChat owner_dm!
  const wxDraft = draftAutomationLocally("每个工作日早上 9 点汇总飞书群重要消息发我微信", ctx);
  assert.equal(wxDraft.notifyConnectorBindingId, "bind:wechat-1");
  assert.equal(wxDraft.notifyExternalChatId, "wx_owner_dm_001");
  assert.match(wxDraft.notifyChannelLabel ?? "", /微信/);
  assert.equal(wxDraft.warnings, undefined);

  // 2. Push to specific Feishu group by title ("研发群")
  const feishuRdDraft = draftAutomationLocally("每周五下午 5 点汇总周报推到飞书研发群", ctx);
  assert.equal(feishuRdDraft.notifyConnectorBindingId, "bind:feishu-1");
  assert.equal(feishuRdDraft.notifyExternalChatId, "oc_feishu_rd_group");
  assert.match(feishuRdDraft.notifyChannelLabel ?? "", /飞书.*研发群/);

  // 3. Push to specific Feishu group ("产品群")
  const feishuProdDraft = draftAutomationLocally("每天早上 10 点同步竞品更新发飞书产品群", ctx);
  assert.equal(feishuProdDraft.notifyConnectorBindingId, "bind:feishu-1");
  assert.equal(feishuProdDraft.notifyExternalChatId, "oc_feishu_prod_group");
  assert.match(feishuProdDraft.notifyChannelLabel ?? "", /产品群/);

  // 4. Requested platform (钉钉) is NOT connected -> warning, no bindingId
  const dingDraft = draftAutomationLocally("每天早上 9 点汇报巡检结果发钉钉", ctx);
  assert.equal(dingDraft.notifyConnectorBindingId, undefined);
  assert.equal(dingDraft.notifyExternalChatId, undefined);
  assert.ok(dingDraft.warnings?.some((w) => w.includes("钉钉")));
});

test("AI draft merging sanitizes hallucinated IDs and falls back cleanly on errors/invalid JSON", async () => {
  const ctx = makeBaseContext();

  // 1. AI returns valid refinements + hallucinated IDs -> hallucinated IDs must be rejected
  const aiResult = await draftAutomationFromNaturalLanguage({
    prompt: "每个工作日早上 9 点汇总飞书群重要消息发我微信",
    ctx,
    completeText: async () => JSON.stringify({
      kind: "schedule",
      title: "工作日飞书要闻早报",
      summary: "每个工作日 09:00 自动汇总飞书群重要消息并推送至个人微信。",
      targetAgentId: "agent:hallucinated-999",
      projectId: "proj:does-not-exist",
      playbookId: "qa:fake-playbook",
      notifyConnectorBindingId: "bind:fake-connector",
      notifyExternalChatId: "oc_fake_chat_id",
      schedule: {
        text: "汇总昨日至今日 09:00 飞书各群重要讨论、决策与待办事项。",
        cadence: "weekdays",
        hour: 9,
        minute: 0,
        workflowMode: "single",
        onlyNotifyOnChange: true,
        requireApprovalOnWrite: true,
      },
    }),
  });

  assert.equal(aiResult.usedAi, true);
  assert.equal(aiResult.title, "工作日飞书要闻早报");
  assert.equal(aiResult.schedule?.onlyNotifyOnChange, true);
  // Hallucinated IDs rejected and replaced by real workspace fallback IDs:
  assert.equal(aiResult.targetAgentId, "agent:secretary");
  assert.equal(aiResult.projectId, undefined);
  assert.equal(aiResult.playbookId, undefined);
  assert.equal(aiResult.notifyConnectorBindingId, "bind:wechat-1");
  assert.equal(aiResult.notifyExternalChatId, "wx_owner_dm_001");

  // 2. AI returns real workspace IDs -> accepted cleanly
  const validMerged = mergeAutomationAiOutput(
    "```json\n" + JSON.stringify({
      kind: "schedule",
      title: "每日情报推送",
      targetAgentId: "agent:xiaomei",
      projectId: "proj:site",
      playbookId: "qa:daily-brief",
      notifyConnectorBindingId: "bind:feishu-1",
      notifyExternalChatId: "oc_feishu_rd_group",
      schedule: {
        text: "执行每日情报早报",
        cadence: "daily",
        hour: 8,
        minute: 45,
        workflowMode: "single",
        onlyNotifyOnChange: false,
        requireApprovalOnWrite: true,
      },
    }) + "\n```",
    draftAutomationLocally("每天早报", ctx),
    ctx,
  );
  assert.equal(validMerged.usedAi, true);
  assert.equal(validMerged.targetAgentId, "agent:xiaomei");
  assert.equal(validMerged.projectId, "proj:site");
  assert.equal(validMerged.playbookId, "qa:daily-brief");
  assert.equal(validMerged.notifyConnectorBindingId, "bind:feishu-1");
  assert.equal(validMerged.notifyExternalChatId, "oc_feishu_rd_group");
  assert.equal(validMerged.schedule?.hour, 8);
  assert.equal(validMerged.schedule?.minute, 45);

  // 3. Fallback on thrown error or malformed JSON
  const errFallback = await draftAutomationFromNaturalLanguage({
    prompt: "监听 ~/Downloads 新 PDF 发票并提取金额",
    ctx,
    completeText: async () => {
      throw new Error("network timeout");
    },
  });
  assert.equal(errFallback.usedAi, false);
  assert.equal(errFallback.kind, "watcher");
  assert.equal(errFallback.watcher?.folderPath, "~/Downloads");

  const badJsonFallback = await draftAutomationFromNaturalLanguage({
    prompt: "每晚 20:00 整理日报",
    ctx,
    completeText: async () => "not valid json at all",
  });
  assert.equal(badJsonFallback.usedAi, false);
  assert.equal(badJsonFallback.kind, "schedule");
  assert.equal(badJsonFallback.schedule?.hour, 20);
});

test("AgentEngine end-to-end RPCs: automation_draft_from_text -> automation_apply_draft persists schedule & watcher", async () => {
  const root = mkdtempSync(join(tmpdir(), "keyline-nl-auto-e2e-"));
  const store = new AgentStore(join(root, "data"));
  const engine = new AgentEngine(store, async () => null, () => {});
  try {
    const org = engine.handle("organization_upsert", {
      name: "自动化测试组织",
      mission: "验证自然语言自动化编排",
      color: "#2563eb",
    });
    const activeOrgId = org.id;
    const primaryAgent = engine.handle("agent_upsert", {
      orgId: activeOrgId,
      name: "总秘书",
      slug: "chief",
      roleTitle: "Chief of Staff",
      description: "统筹全局与自动化汇报",
      systemPrompt: "先结论后细节。",
    });

    // Seed a real project, playbook, Feishu connector + external group link
    const project = engine.handle("project_upsert", {
      orgId: activeOrgId,
      name: "增长项目",
      description: "增长与内容运营",
      defaultAgentId: primaryAgent.id,
    });
    const playbook = store.workspace.upsertQuickAction({
      title: "晨间动态汇总",
      slashSlug: "morning-digest",
      kind: "agent_prompt",
      agentId: primaryAgent.id,
      promptTemplate: "整理昨日增长项目核心进展与风险。",
    });
    const conn = store.connectors.upsertPartnerConnector({
      agentId: primaryAgent.id,
      platform: "feishu",
      label: "飞书工作助手",
      enabled: true,
    });
    const extChannel = store.workspace.createChannel({
      orgId: activeOrgId,
      kind: "direct",
      title: "飞书 · 增长群",
      primaryAgentId: primaryAgent.id,
    });
    store.connectors.upsertChannelLink({
      channelId: extChannel.id,
      agentId: primaryAgent.id,
      endpointId: conn.endpoint.id,
      platform: "feishu",
      externalChatId: "oc_growth_team",
      sourceKind: "group",
      trustScope: "trusted_external",
      externalTitle: "增长群",
    });

    // 1. Draft & apply a schedule via RPC
    const schedDraft = await engine.handle("automation_draft_from_text", {
      prompt: "每个工作日早上 9 点执行 /morning-digest，有变化才推送到飞书增长群",
      projectId: project.id,
      timeZone: "Asia/Shanghai",
    });
    assert.equal(schedDraft.kind, "schedule");
    assert.equal(schedDraft.schedule?.cadence, "weekdays");
    assert.equal(schedDraft.schedule?.hour, 9);
    assert.equal(schedDraft.schedule?.onlyNotifyOnChange, true);
    assert.equal(schedDraft.playbookId, playbook.id);
    assert.equal(schedDraft.projectId, project.id);
    assert.equal(schedDraft.notifyConnectorBindingId, conn.binding.id);
    assert.equal(schedDraft.notifyExternalChatId, "oc_growth_team");

    const schedApplied = await engine.handle("automation_apply_draft", {
      draft: schedDraft,
    });
    assert.equal(schedApplied.kind, "schedule");
    assert.ok(schedApplied.schedule.id);

    const persistedSchedules = store.listTaskSchedules(undefined, activeOrgId);
    const savedSchedule = persistedSchedules.find((s) => s.id === schedApplied.schedule.id);
    assert.ok(savedSchedule, "schedule must be persisted in store");
    assert.equal(savedSchedule.cadence, "weekdays");
    assert.equal(savedSchedule.onlyNotifyOnChange, true);
    assert.equal(savedSchedule.playbookId, playbook.id);
    assert.equal(savedSchedule.projectId, project.id);
    assert.equal(savedSchedule.notifyConnectorBindingId, conn.binding.id);
    assert.equal(savedSchedule.notifyExternalChatId, "oc_growth_team");
    assert.equal(savedSchedule.enabled, true);

    // 2. Draft & apply a folder watcher via RPC
    const watchDir = join(root, "invoices");
    const watchDraft = await engine.handle("automation_draft_from_text", {
      prompt: `监听 ${watchDir} 包含子目录的新 PDF 发票并提取金额推到飞书增长群`,
      projectId: project.id,
    });
    assert.equal(watchDraft.kind, "watcher");
    assert.equal(watchDraft.watcher?.folderPath, watchDir);
    assert.deepEqual(watchDraft.watcher?.extensions, [".pdf"]);
    assert.equal(watchDraft.watcher?.recursive, true);
    assert.equal(watchDraft.notifyConnectorBindingId, conn.binding.id);
    assert.equal(watchDraft.notifyExternalChatId, "oc_growth_team");

    const watchApplied = await engine.handle("automation_apply_draft", {
      draft: watchDraft,
    });
    assert.equal(watchApplied.kind, "watcher");
    assert.ok(watchApplied.watcher.id);

    const persistedWatchers = store.background.listWatchers(activeOrgId);
    const savedWatcher = persistedWatchers.find((w) => w.id === watchApplied.watcher.id);
    assert.ok(savedWatcher, "watcher must be persisted in store");
    assert.equal(savedWatcher.folderPath, watchDir);
    assert.deepEqual(savedWatcher.extensions, [".pdf"]);
    assert.equal(savedWatcher.recursive, true);
    assert.equal(savedWatcher.notifyConnectorBindingId, conn.binding.id);
    assert.equal(savedWatcher.notifyExternalChatId, "oc_growth_team");
    assert.equal(savedWatcher.enabled, true);
  } finally {
    engine.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("explicit external push uses active provider, never another endpoint or ambiguous account", (t) => {
  for (const [slug, name, shortName] of [
    ["keyline-connector-slack", "Slack", "Slack"],
    ["keyline-connector-telegram", "Telegram", "Telegram"],
    ["agent-wechat", "微信（Agent WeChat）", "微信扩展"],
  ]) {
    const platform = "ext:" + slug;
    registerDynamicPlatformMetadata({ platform, name, shortName, role:"im_chat", canSendProactive:true });
    t.after(() => unregisterDynamicPlatformMetadata(platform));
  }
  const ctx={agents:[],projects:[],playbooks:[],externalChannelLinks:[],timeZone:"Asia/Shanghai"};
  const mk=(platform,id,enabled=true)=>({endpoint:{platform,id,label:id,enabled,config:{}},
    binding:{id:"binding-"+id,enabled:true,agentId:"a",scope:{}}});
  const hook=mk("webhook","hook"), one=mk("ext:keyline-connector-slack","one");
  const draft=(name,connectors)=>draftAutomationLocally("每天9点生成晨报并推送到 "+name,{...ctx,connectors});
  assert.equal(draft("Slack",[one,hook]).notifyConnectorBindingId,"binding-one");
  assert.equal(draft("Slack",[mk(one.endpoint.platform,"off",false),hook]).notifyConnectorBindingId,undefined);
  assert.equal(draft("Slack",[one,mk(one.endpoint.platform,"two")]).notifyConnectorBindingId,undefined);
  assert.equal(draft("Telegram",[mk("ext:keyline-connector-telegram","bot")]).notifyConnectorBindingId,"binding-bot");
  for (const name of ["微信", "微信插件", "微信扩展", "Agent WeChat"]) {
    assert.equal(draft(name,[mk("ext:agent-wechat","device")]).notifyConnectorBindingId,"binding-device");
  }
  assert.equal(draft("微信",[mk("ext:agent-wechat","device"),mk("wechat","native")]).notifyConnectorBindingId,undefined);
  assert.equal(draft("Webhook",[hook]).notifyExternalChatId,"webhook:default");
  assert.equal(draft("Slack",[hook]).notifyConnectorBindingId,undefined);
  assert.equal(draft("Slack 财务群",[one,hook]).notifyConnectorBindingId,undefined);
  assert.equal(draft("unknown",[mk("ext:unknown","removed")]).notifyConnectorBindingId,undefined);
  const ctx2=makeBaseContext();
  const unknownGroup=draftAutomationLocally("每天9点汇总推送到飞书财务群",ctx2);
  assert.equal(unknownGroup.notifyConnectorBindingId,undefined);
  const other=mergeAutomationAiOutput(JSON.stringify({kind:"schedule",notifyConnectorBindingId:"bind:feishu-1",notifyExternalChatId:"oc_feishu_rd_group"}),unknownGroup,ctx2);
  assert.equal(other.notifyConnectorBindingId,undefined);
});

test("repository drafts bind only to a single matching host", async () => {
  const accounts = [{ id:"a", origin:"https://github.com" }, { id:"b", origin:"https://git.example.org" }];
  const ctx = {...makeBaseContext(), repositoryAccounts:accounts};
  const draft = prompt => draftAutomationFromNaturalLanguage({prompt,ctx});
  const specific = await draft("监听 GitHub https://git.example.org/team/app 有新 Issue 时自动排查");
  assert.equal(specific.signalFlow.source.endpointId,"b");
  assert.equal(specific.signalFlow.source.repo,"team/app");
  const ambiguous = await draft("监听 GitHub team/app 有新 Issue 时自动排查");
  assert.equal(ambiguous.signalFlow.source.endpointId,"");
  assert.ok(ambiguous.warnings.length > 0);
});
