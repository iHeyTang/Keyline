import { providerExports } from "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildAutonomyProtocolLines,
  buildDecisionPreferenceMemoryEntry,
  buildReplyPresentationTurnCue,
  inferDecisionQuestionKind,
  normalizeStructuredDecisionOptions,
} from "./autonomy-protocol.ts";
import { formatRemoteApprovalPrompt, parseOwnerApprovalReply } from "./connectors/remote-approval.ts";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";

const { buildFeishuApprovalCard } = providerExports("feishu");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-autonomy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function mcpPost(url, token, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

test("buildAutonomyProtocolLines tailors upward-management rules by mode and trust scope", () => {
  const chatLines = buildAutonomyProtocolLines({
    mode: "foreground_chat",
    trustScope: "owner",
    canAskDirectDecision: true,
    canWriteMemory: true,
  });
  const chatText = chatLines.join("\n");
  assert.match(chatText, /完整幕僚作业/);
  assert.match(chatText, /双向门先推进，单向门再请示/);
  assert.match(chatText, /判断题 > 选择题 > 问答题/);
  assert.match(chatText, /boss_ask_decision/);
  assert.match(chatText, /memory_write/);
  assert.match(chatText, /"type":"proactive"/);
  assert.match(chatText, /本地客户端决定是否展示/);
  assert.match(chatText, /固定步骤 shortcut.*稳定规范 skill.*转换 tool.*partner.*schedule.*watcher/);

  const matterLines = buildAutonomyProtocolLines({
    mode: "matter_owner",
    trustScope: "owner",
    canEscalateMatter: true,
    canWriteMemory: true,
  });
  const matterText = matterLines.join("\n");
  assert.match(matterText, /boss_ask_decision/);
  assert.match(matterText, /```a2ui/);
  assert.equal(matterText.includes("matter_report_handoff"), false);
  assert.equal(matterText.includes("keyline-handoff"), false);
  assert.match(matterText, /"type":"proactive"/);

  const subtaskText = buildAutonomyProtocolLines({
    mode: "subtask",
    trustScope: "owner",
  }).join("\n");
  assert.equal(subtaskText.includes('"type":"proactive"'), false);
  assert.match(subtaskText, /按受众切换表达方式/);
  assert.match(subtaskText, /面向老板交付/);
  assert.match(subtaskText, /layout:"list"/);
  assert.match(subtaskText, /Collapsible/);
  assert.match(subtaskText, /结尾推进卡/);

  for (const options of [{ proactive: false }, { isExternalChannel: true }, { isMatterFanoutTurn: true }]) {
    const rules = buildAutonomyProtocolLines({ mode: "matter_owner", trustScope: "owner", ...options });
    assert.doesNotMatch(rules.join("\n"), /"type":"proactive"/);
  }
  const untrusted = buildAutonomyProtocolLines({
    mode: "foreground_chat",
    trustScope: "untrusted_external",
    canAskDirectDecision: true,
    canWriteMemory: true,
  });
  assert.deepEqual(untrusted, []);

  // Desktop replies include scannable hierarchy, one-topic paragraphs, full-width list layout, Collapsible, and proactive ending a2ui card quick-ref
  assert.match(matterText, /一事一段/);
  assert.match(matterText, /结论先行/);
  assert.match(matterText, /layout:"list"/);
  assert.match(matterText, /按模块分段/);
  assert.match(matterText, /Collapsible/);
  assert.match(matterText, /结尾推进卡/);
  assert.match(matterText, /prefill[\s\S]*?填写\/补充\/回复/);
  assert.match(matterText, /prefill[\s\S]*?\\n/);
  assert.match(chatText, /一事一段/);
  assert.match(chatText, /结论先行/);
  assert.match(chatText, /layout:"list"/);
  assert.match(chatText, /结尾推进卡/);
  assert.match(chatText, /prefill[\s\S]*?填写\/补充\/回复/);
  assert.match(chatText, /prefill[\s\S]*?\\n/);
  // Proactive same-turn external OAuth / lark-cli authorization guidance for owner sessions
  assert.match(matterText, /feishu_oauth/);
  assert.match(matterText, /lark-cli auth login --no-wait --json/);
  assert.match(chatText, /当前轮直接发起授权流/);

  // External platforms preserve conclusion-first and paragraph separation discipline without instructing raw desktop a2ui blocks
  const extText = buildAutonomyProtocolLines({
    mode: "foreground_chat",
    trustScope: "owner",
    isExternalChannel: true,
  }).join("\n");
  assert.match(extText, /一事一段/);
  assert.match(extText, /结论先行/);
  assert.match(extText, /不要输出 ```a2ui/);
  assert.equal(extText.includes('"type":"micro_tool"'), false);

  // Per-turn anti-drift cue activates on Matter followups, Matter relay turns, and resumed desktop turns, stays silent externally
  const matterCue = buildReplyPresentationTurnCue({ isMatterFollowup: true });
  assert.ok(matterCue && /a2ui/.test(matterCue) && /结论先行/.test(matterCue) && /一事一段/.test(matterCue) && /layout:"list"/.test(matterCue) && /prefill/.test(matterCue) && /填写\/补充\/回复/.test(matterCue));
  const relayTwoAudienceCue = buildReplyPresentationTurnCue({ isMatterRelayTurn: true, hasAutoReturnToPeer: false });
  assert.ok(relayTwoAudienceCue && /team_handoff/.test(relayTwoAudienceCue) && /面向老板/.test(relayTwoAudienceCue) && /一事一段/.test(relayTwoAudienceCue) && /Collapsible/.test(relayTwoAudienceCue) && /结尾推进卡/.test(relayTwoAudienceCue));
  const relayPeerCue = buildReplyPresentationTurnCue({ isMatterRelayTurn: true, hasAutoReturnToPeer: true, returnToAgentName: "superun 开发工程师" });
  assert.ok(relayPeerCue && /面向协作伙伴/.test(relayPeerCue) && /superun 开发工程师/.test(relayPeerCue) && /无需输出面向用户的/.test(relayPeerCue));
  const resumedCue = buildReplyPresentationTurnCue({ isResumedDesktopTurn: true });
  assert.ok(resumedCue && /结尾推进卡/.test(resumedCue) && /一事一段/.test(resumedCue) && /layout:"list"/.test(resumedCue) && /prefill/.test(resumedCue) && /填写\/补充\/回复/.test(resumedCue));
  assert.equal(buildReplyPresentationTurnCue({ isMatterFollowup: true, isExternalChannel: true }), undefined);
  assert.equal(buildReplyPresentationTurnCue({ isMatterRelayTurn: true, isExternalChannel: true }), undefined);
  assert.equal(buildReplyPresentationTurnCue({}), undefined);
});

test("parallel mentions give each participant one reply and leave synthesis to the owner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-parallel-guidance-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  try {
    seedTestTeam(store.workspace);
    const owner = store.workspace.getAgent("agent:coordinator");
    const task = store.createBackgroundTask({
      requestId: "parallel-proposal",
      orgId: owner.orgId,
      title: "产品介绍",
      text: "核对内容和版式",
      taskKind: "matter",
      ownerAgentId: owner.id,
      assigneeAgentId: owner.id,
      workspacePath: dir,
    });
    const { tasks } = engine.orchestrator.dispatchDirectMentionFanout({
      rootTaskId: task.id,
      mentionedAgentIds: ["agent:coder", "agent:ppt"],
      rawUserText: "请分别核对技术内容和演示文稿版式。",
      deferTick: true,
    });
    assert.equal(tasks.length, 2);
    for (const participant of tasks) {
      const agent = store.workspace.getAgent(participant.assigneeAgentId);
      const prompt = engine.v2PromptLines(agent, true, participant.id, task.channelId).join("\n");
      assert.match(prompt, /同批伙伴.*不重复派单/);
      assert.match(prompt, /任务负责人「项目总控」统一汇总.*不发推进卡/);
      assert.doesNotMatch(prompt, /直接面向老板总结回复|结尾推进卡|team_handoff/);
    }
    const cue = buildReplyPresentationTurnCue({ isMatterRelayTurn: true, isMatterFanoutTurn: true });
    assert.match(cue, /任务负责人统一汇总.*不发推进卡/);
    const rules = buildAutonomyProtocolLines({ mode: "subtask", isMatterFanoutTurn: true }).join("\n");
    assert.doesNotMatch(rules, /结尾推进卡|team_handoff/);
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("normalizeStructuredDecisionOptions enforces single recommendation, synthesizes judgment defaults, and infers question kind", () => {
  const synthesized = normalizeStructuredDecisionOptions([], { questionKind: "judgment" });
  assert.equal(synthesized.length, 2);
  assert.equal(synthesized[0].id, "approve_recommended");
  assert.equal(synthesized[0].recommended, true);
  assert.equal(synthesized[0].tone, "primary");
  assert.equal(synthesized[1].tone, "destructive");
  assert.equal(inferDecisionQuestionKind(synthesized), "judgment");

  const multi = normalizeStructuredDecisionOptions([
    { id: "fast", label: "快速补丁", description: "改动小、5 分钟上线", recommended: true, preferenceRule: "紧急修 bug 优先最小补丁" },
    { id: "refactor", label: "彻底重构", description: "结构最干净但耗时较长", recommended: true },
    { id: "cancel", label: "先不动", tone: "destructive" },
  ]);
  assert.equal(multi.filter((o) => o.recommended).length, 1);
  assert.equal(multi[0].recommended, true);
  assert.equal(multi[0].tone, "primary");
  assert.equal(multi[0].preferenceRule, "紧急修 bug 优先最小补丁");
  assert.equal(multi[1].recommended, undefined);
  assert.equal(inferDecisionQuestionKind(multi), "choice");
});

test("buildDecisionPreferenceMemoryEntry guards against credentials and prefers explicit option preferenceRule", () => {
  const safe = buildDecisionPreferenceMemoryEntry({
    approval: {
      title: "代码变更提交策略",
      options: [
        { id: "small_pr", label: "拆成小 PR", preferenceRule: "代码重构优先拆成小粒度 PR 逐步合入" },
      ],
      detail: { preferenceKey: "PR Split Style" },
    },
    chosenOptionId: "small_pr",
  });
  assert.deepEqual(safe, {
    key: "pref_pr_split_style",
    value: "代码重构优先拆成小粒度 PR 逐步合入",
  });

  const secret = buildDecisionPreferenceMemoryEntry({
    approval: {
      title: "保存令牌",
      options: [{ id: "save", label: "保存" }],
      detail: {},
    },
    chosenOptionId: "save",
    note: "api_key=sk-1234567890abcdefghijklmnop",
  });
  assert.equal(secret, null);
});

test("direct chat boss_ask_decision pauses synchronously, persists remembered preference, and returns choice", async (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  const coder = engine.handle("agent_upsert", {
    id: "agent:coder",
    slug: "coder",
    name: "研发伙伴",
    memoryMode: "shared_global",
  });
  const privateAgent = engine.handle("agent_upsert", {
    id: "agent:private-writer",
    slug: "private-writer",
    name: "私有写作伙伴",
    memoryMode: "read_global_write_private",
    mcpPolicy: { team: false },
  });

  // 1. Owner direct chat gets boss_ask_decision; untrusted external does NOT; solo Matter gets team_escalate_to_boss
  const startedRun = store.begin({
    requestId: "req-direct-1",
    text: "帮我整理本周研发进展",
    channelId: "channel:general",
    agentId: coder.id,
  }, "帮我整理本周研发进展");
  const directGrant = await engine.mcp.issueToken({
    runId: startedRun.id,
    channelId: "channel:general",
    agentId: coder.id,
    role: "leader",
    agent: coder,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const directTools = (await mcpPost(directGrant.url, directGrant.token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
  })).json.result.tools.map((tool) => tool.name);
  assert.ok(directTools.includes("boss_ask_decision"));

  const extGrant = await engine.mcp.issueToken({
    runId: "run-ext-1",
    channelId: "channel:general",
    agentId: coder.id,
    role: "leader",
    agent: coder,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "untrusted_external",
  });
  const extTools = (await mcpPost(extGrant.url, extGrant.token, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
  })).json.result.tools.map((tool) => tool.name);
  assert.equal(extTools.includes("boss_ask_decision"), false);

  const soloMatterGrant = await engine.mcp.issueToken({
    runId: "run-solo-matter-1",
    channelId: "channel:general",
    agentId: privateAgent.id,
    taskId: "matter-solo-1",
    rootTaskId: "matter-solo-1",
    role: "leader",
    agent: privateAgent,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const soloMatterTools = (await mcpPost(soloMatterGrant.url, soloMatterGrant.token, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/list",
  })).json.result.tools.map((tool) => tool.name);
  assert.ok(soloMatterTools.includes("boss_ask_decision"));
  assert.equal(soloMatterTools.includes("matter_report_handoff"), false);

  // 2. Call boss_ask_decision in direct chat and resolve with rememberPreference: true
  const decisionPromise = mcpPost(directGrant.url, directGrant.token, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "boss_ask_decision",
      arguments: {
        title: "周报排版风格确认",
        summary: "即将汇总本周研发进展，请确认你偏好的输出粒度。",
        questionKind: "choice",
        recommendation: "建议选「一页结论版」，阅读成本最低，细节放折叠区。",
        reversibility: "two_way",
        preferenceKey: "weekly_report_style",
        options: [
          {
            id: "brief",
            label: "一页结论版",
            description: "3 条核心结论 + 风险提醒，30 秒读完",
            recommended: true,
            preferenceRule: "周报统一使用「一页结论版」（3 条核心结论 + 风险提醒）",
          },
          {
            id: "detailed",
            label: "详细流水版",
            description: "按模块列出全部提交与指标明细",
          },
        ],
      },
    },
  });

  // Wait for the pending approval to hit WorkspaceStore
  let pending;
  for (let i = 0; i < 40; i += 1) {
    const list = store.workspace.listApprovals({ status: "pending", limit: 10 });
    pending = list.find((a) => a.title === "周报排版风格确认");
    if (pending) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(pending);
  assert.equal(pending.actionKind, "owner_escalation");
  assert.equal(pending.detail.questionKind, "choice");
  assert.equal(pending.detail.recommendation, "建议选「一页结论版」，阅读成本最低，细节放折叠区。");
  assert.equal(pending.options?.[0]?.recommended, true);
  assert.equal(pending.options?.[0]?.preferenceRule, "周报统一使用「一页结论版」（3 条核心结论 + 风险提醒）");

  await engine.handle("approval_resolve", {
    approvalId: pending.id,
    status: "approved",
    chosenOptionId: "brief",
    rememberPreference: true,
  });

  const mcpResp = await decisionPromise;
  assert.equal(mcpResp.status, 200);
  const payload = JSON.parse(mcpResp.json.result.content[0].text);
  assert.equal(payload.status, "approved");
  assert.equal(payload.chosenOptionId, "brief");
  assert.equal(payload.chosenLabel, "一页结论版");
  assert.equal(payload.rememberedPreference?.scope, "global");
  assert.equal(payload.rememberedPreference?.key, "pref_weekly_report_style");

  const storedMem = store.listMemory().find((m) => m.key === "pref_weekly_report_style");
  assert.ok(storedMem);
  assert.equal(storedMem.scope, "global");
  assert.equal(storedMem.value, "周报统一使用「一页结论版」（3 条核心结论 + 风险提醒）");

  // 3. Verify read_global_write_private agent saves remembered preference into private agent scope
  const privateApproval = store.workspace.createApproval({
    channelId: "channel:general",
    agentId: privateAgent.id,
    actionKind: "owner_escalation",
    title: "文章语气偏好",
    summary: "请选择语气",
    options: [
      { id: "calm", label: "克制冷静", recommended: true, preferenceRule: "文章保持克制冷静的表达风格" },
      { id: "lively", label: "轻松活泼" },
    ],
    detail: { preferenceKey: "article_tone" },
  });
  await engine.handle("approval_resolve", {
    approvalId: privateApproval.id,
    status: "approved",
    chosenOptionId: "calm",
    rememberPreference: true,
  });
  const privateMem = store.listMemory().find((m) => m.key === "pref_article_tone");
  assert.ok(privateMem);
  assert.equal(privateMem.scope, `agent:${privateAgent.id}`);

  // 4. Verify Matter team_escalate_to_boss + approval_resolve(rememberPreference: true) injects remembered preference into follow-up prompt
  const createdMatter = await engine.handle("matter_create", {
    requestId: "req-matter-esc-1",
    title: "数据库变更方案",
    text: "评估是否给订单表加索引",
    ownerAgentId: coder.id,
  });
  const matterId = createdMatter.task.id;
  const matterGrant = await engine.mcp.issueToken({
    runId: startedRun.id,
    channelId: createdMatter.task.channelId ?? "channel:general",
    agentId: coder.id,
    taskId: matterId,
    rootTaskId: matterId,
    role: "leader",
    agent: coder,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });
  const escResp = await mcpPost(matterGrant.url, matterGrant.token, {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: {
      name: "team_escalate_to_boss",
      arguments: {
        rootTaskId: matterId,
        title: "索引变更窗口确认",
        summary: "建索引耗时约 3 分钟，请确认上线策略。",
        questionKind: "judgment",
        recommendation: "建议用 CONCURRENTLY 在线执行，业务零中断。",
        reversibility: "one_way",
        preferenceKey: "db_index_online",
        options: [
          {
            id: "online",
            label: "在线 CONCURRENTLY 执行",
            description: "业务无锁表中断",
            recommended: true,
            preferenceRule: "线上建索引默认采用 CONCURRENTLY 在线执行",
          },
          { id: "cancel", label: "暂缓变更", tone: "destructive" },
        ],
      },
    },
  });
  assert.equal(escResp.status, 200);
  const escApproval = store.workspace.listApprovals({ rootTaskId: matterId, status: "pending", limit: 5 })[0];
  assert.ok(escApproval);
  assert.equal(escApproval.detail.questionKind, "judgment");
  assert.equal(escApproval.detail.reversibility, "one_way");

  await engine.handle("approval_resolve", {
    approvalId: escApproval.id,
    status: "approved",
    chosenOptionId: "online",
    rememberPreference: true,
  });

  const dbIndexMem = store.listMemory().find((m) => m.key === "pref_db_index_online");
  assert.ok(dbIndexMem);
  assert.equal(dbIndexMem.value, "线上建索引默认采用 CONCURRENTLY 在线执行");

  const followups = store.listFollowupsForMatter(matterId, false);
  assert.ok(followups.some((f) => f.text.includes("记住此偏好") && f.text.includes("pref_db_index_online")));
});

test("remote approval highlights recommendation and accepts 推荐 / 按推荐 replies on mobile", () => {
  const approval = {
    id: "ap-rec-1",
    channelId: "channel:general",
    agentId: "agent:coder",
    actionKind: "owner_escalation",
    title: "数据库索引上线方式",
    summary: "需要确认是否在线并发建索引。",
    status: "pending",
    createdAt: 1000,
    options: [
      { id: "plain", label: "直接建索引", description: "可能短暂锁表" },
      { id: "concurrent", label: "CONCURRENTLY 在线创建", description: "不锁表，耗时略长", recommended: true, tone: "primary" },
      { id: "cancel", label: "暂缓上线", tone: "destructive" },
    ],
    detail: {
      questionKind: "choice",
      recommendation: "线上库建议用 CONCURRENTLY，避免阻塞读写流量。",
    },
  };

  const textPrompt = formatRemoteApprovalPrompt({ shortCode: "#A3", approval, agentName: "研发伙伴" });
  assert.match(textPrompt, /推荐建议：线上库建议用 CONCURRENTLY/);
  assert.match(textPrompt, /2\. \[推荐\] CONCURRENTLY 在线创建/);
  assert.match(textPrompt, /直接回复「推荐」/);

  const parsed1 = parseOwnerApprovalReply("按推荐 顺便观察慢查询", [{ shortCode: "#A3", approval }]);
  assert.ok(parsed1);
  assert.equal(parsed1.status, "approved");
  assert.equal(parsed1.chosenOptionId, "concurrent");
  assert.equal(parsed1.note, "顺便观察慢查询");

  const parsed2 = parseOwnerApprovalReply("#A3 推荐", [{ shortCode: "#A3", approval }]);
  assert.ok(parsed2);
  assert.equal(parsed2.chosenOptionId, "concurrent");

  const card = buildFeishuApprovalCard({
    shortCode: "#A3",
    approval,
    agentName: "研发伙伴",
    state: "pending",
  });
  const cardJson = JSON.stringify(card);
  assert.match(cardJson, /推荐：线上库建议用 CONCURRENTLY/);
  assert.match(cardJson, /推荐 · CONCURRENTLY/);
});
