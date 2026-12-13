import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildAutonomyProtocolLines,
  buildDecisionPreferenceMemoryEntry,
  inferDecisionQuestionKind,
  normalizeStructuredDecisionOptions,
} from "./autonomy-protocol.ts";
import {
  buildFeishuApprovalCard,
  formatRemoteApprovalPrompt,
  parseOwnerApprovalReply,
} from "./connectors/remote-approval.ts";
import { AgentEngine } from "./engine.ts";
import {
  enrichHandoffBriefFromReply,
  extractInlineHandoffBrief,
  normalizeHandoffBriefInput,
} from "./handoff-brief.ts";
import { AgentStore } from "./store.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";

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
  assert.match(chatText, /memory_propose/);
  assert.match(chatText, /主动识别可沉淀能力/);
  assert.match(chatText, /"type":"micro_tool"/);
  assert.match(chatText, /"type":"playbook"/);

  const matterLines = buildAutonomyProtocolLines({
    mode: "matter_owner",
    trustScope: "owner",
    canEscalateMatter: true,
    canReportHandoff: true,
    canWriteMemory: true,
  });
  const matterText = matterLines.join("\n");
  assert.match(matterText, /team_escalate_to_boss/);
  assert.match(matterText, /highlights/);
  assert.match(matterText, /open_link/);
  assert.equal(matterText.includes("assumptions"), false);
  assert.match(matterText, /主动识别可沉淀能力/);

  const subtaskText = buildAutonomyProtocolLines({
    mode: "subtask",
    trustScope: "owner",
  }).join("\n");
  assert.equal(subtaskText.includes("主动识别可沉淀能力"), false);

  const untrusted = buildAutonomyProtocolLines({
    mode: "foreground_chat",
    trustScope: "untrusted_external",
    canAskDirectDecision: true,
    canWriteMemory: true,
  });
  assert.deepEqual(untrusted, []);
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

test("handoff brief parses highlights, open_link actions, char-based CJK bounds, and reply link promotion", () => {
  const longChineseState = "原生源码包已核对，隔离环境跨进程保存、重读通过。飞书入口缺少原生安装和运行接口，需在桌面主人会话完成最终安装。";
  assert.ok(longChineseState.length > 45 && longChineseState.length < 80);
  const raw = [
    "已完成隔离验证，请打开 [打开 Keyline 桌面主人会话 ↗](keyline://agent/agent%3Aowner?prefill=%E5%AE%89%E8%A3%85%E5%BE%AE%E5%B7%A5%E5%85%B7)。",
    "",
    "```keyline-handoff",
    JSON.stringify({
      currentState: longChineseState,
      readiness: "blocked",
      readinessReason: "需要桌面主人会话执行微工具安装与真实验收",
      highlights: [
        { label: "源码核对", value: "1.0.0 与提交 f9932de 一致", status: "done" },
        { label: "持久化测试", value: "隔离目录跨进程保存与重读通过", status: "done" },
        { label: "待完成", value: "在桌面主人会话完成微工具安装与验收", status: "pending" },
        "保留策略：仅写入临时台账，未修改原数据",
        { label: "溢出项", value: "应被截断到最多 4 条", status: "info" },
      ],
      nextActions: [
        { id: "open-tool", label: "打开工具台", kind: "open_link", href: "keyline://tools", tone: "default" },
        { id: "bad-js", label: "非法链接", kind: "open_link", href: "javascript:alert(1)" },
        { id: "doc", label: "补更新日志", kind: "followup", prompt: "请补充 CHANGELOG" },
      ],
    }),
    "```",
  ].join("\n");

  const { cleanText, brief } = extractInlineHandoffBrief(raw, 1_700_000_000_000);
  assert.match(cleanText, /打开 Keyline 桌面主人会话/);
  assert.ok(brief);
  // Full 52-char Chinese state is NOT prematurely truncated at 39 chars (120 UTF-8 bytes)
  assert.equal(brief.currentState, longChineseState);
  assert.equal(brief.highlights?.length, 4);
  assert.deepEqual(brief.highlights?.[0], {
    label: "源码核对",
    value: "1.0.0 与提交 f9932de 一致",
    status: "done",
  });
  assert.deepEqual(brief.highlights?.[3], {
    label: "保留策略",
    value: "仅写入临时台账，未修改原数据",
    status: "info",
  });
  // Safe open_link is kept; javascript: URL is rejected
  assert.equal(brief.nextActions.some((a) => a.id === "open-tool" && a.kind === "open_link"), true);
  assert.equal(brief.nextActions.some((a) => a.id === "bad-js"), false);

  // Enriching from reply promotes the prefilled keyline://agent link to primary action
  const enriched = enrichHandoffBriefFromReply(brief, cleanText);
  assert.equal(enriched.nextActions[0]?.kind, "open_link");
  assert.equal(enriched.nextActions[0]?.label, "打开 Keyline 桌面主人会话");
  assert.equal(enriched.nextActions[0]?.tone, "primary");
  assert.match(enriched.nextActions[0]?.href ?? "", /^keyline:\/\/agent\//);

  const normalized = normalizeHandoffBriefInput({
    currentState: "已整理初稿",
    readiness: "ready_to_close",
    readinessReason: "已整理初稿",
  }, "agent_tool");
  assert.equal(normalized?.readinessReason, undefined, "duplicate readinessReason matching currentState is omitted");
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
  assert.ok(soloMatterTools.includes("team_escalate_to_boss"));
  assert.equal(soloMatterTools.includes("boss_ask_decision"), false);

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
