import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import {
  buildDecisionPreferenceMemoryEntry,
  normalizeStructuredDecisionOptions,
} from "./autonomy-protocol.ts";
import {
  formatRemoteApprovalPrompt,
  formatRemoteApprovalResolutionNotice,
  parseOwnerApprovalReply,
} from "./connectors/remote-approval.ts";
import { AgentEngine } from "./engine.ts";
import { formatApprovalDecisionOutcome } from "./execution-trace.ts";
import { buildLedgerDecisionFromApproval } from "./matter-ledger.ts";
import { CUSTOM_DECISION_OPTION_ID, DECLINE_PROPOSALS_OPTION_ID } from "./protocol.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";
import { seedTestTeam } from "./test-team-fixture.mjs";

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

test("normalizeStructuredDecisionOptions synthesizes defaults when omitted and backfills single-option decisions", () => {
  const defaultOpts = normalizeStructuredDecisionOptions([], { questionKind: "judgment" });
  assert.equal(defaultOpts.length, 2);
  assert.equal(defaultOpts[0].recommended, true);

  const singleOption = normalizeStructuredDecisionOptions(
    [{ id: "allow_iso", label: "仅允许隔离预发", description: "限原项目实测" }],
  );
  assert.equal(singleOption.length, 2);
  assert.equal(singleOption[0].id, "allow_iso");
  assert.equal(singleOption[0].recommended, true);
  assert.equal(singleOption[0].tone, "primary");
  assert.equal(singleOption[1].id, DECLINE_PROPOSALS_OPTION_ID);
  assert.equal(singleOption[1].tone, "destructive");
});

test("normalizeStructuredDecisionOptions adds one explicit exit to multi-option decisions", () => {
  const choices = Array.from({ length: 8 }, (_, index) => ({
    id: `option_${index + 1}`,
    label: `方案 ${index + 1}`,
  }));
  const normalized = normalizeStructuredDecisionOptions(choices, { questionKind: "choice" });
  assert.deepEqual(normalized.map(({ id }) => id), [...choices.map(({ id }) => id), DECLINE_PROPOSALS_OPTION_ID]);
  assert.equal(normalized.at(-1).label, "不采用以上方案");
  assert.equal(normalized.at(-1).tone, "destructive");
  assert.deepEqual(normalizeStructuredDecisionOptions(normalized), normalized);

  const existingExit = { id: "cancel", label: "取消", tone: "destructive" };
  const withExit = normalizeStructuredDecisionOptions([...choices.slice(0, 2), existingExit]);
  assert.deepEqual(withExit.map(({ id }) => id), ["option_1", "option_2", "cancel"]);
  assert.deepEqual(withExit.at(-1), existingExit);
});

test("buildDecisionPreferenceMemoryEntry, ledger, and trace format custom_input decisions without false preset labels", () => {
  const approval = {
    id: "ap-custom-1",
    actionKind: "owner_escalation",
    status: "approved",
    title: "是否允许为这 6 条补齐隔离预发配置？",
    summary: "需要确认隔离环境配置范围。",
    chosenOptionId: CUSTOM_DECISION_OPTION_ID,
    decisionNote: "不要隔离，直接上预发测就行",
    options: [
      { id: "iso_only", label: "仅允许隔离预发", tone: "primary", recommended: true },
      { id: "reject", label: "暂不采用", tone: "destructive" },
    ],
    detail: { questionKind: "judgment", preferenceKey: "pre_env_isolation" },
  };

  const memory = buildDecisionPreferenceMemoryEntry({
    approval,
    chosenOptionId: CUSTOM_DECISION_OPTION_ID,
    note: approval.decisionNote,
  });
  assert.ok(memory);
  assert.equal(memory.key, "pref_pre_env_isolation");
  assert.match(memory.value, /默认遵循：不要隔离，直接上预发测就行/);
  assert.doesNotMatch(memory.value, /自定义指示|仅允许隔离预发/);

  const ledger = buildLedgerDecisionFromApproval(approval);
  assert.ok(ledger);
  assert.equal(ledger.detail, "自定义拍板：不要隔离，直接上预发测就行");
  assert.doesNotMatch(ledger.detail, /已批准|仅允许隔离预发/);

  const outcome = formatApprovalDecisionOutcome(approval);
  assert.deepEqual(outcome, { label: "已自定义拍板", tone: "ready" });
});

test("boss_ask_decision preserves long recommendations, ensures unified options, and returns custom_input cleanly", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-decision-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const chief = store.workspace.getAgent("agent:coordinator");
  const engine = new AgentEngine(store, async () => null, () => {});
  onCleanup(() => engine.close());

  const run = store.begin({
    requestId: "req-decision-direct-1",
    text: "测试拍板卡",
    channelId: "channel:general",
    agentId: chief.id,
  }, "测试拍板卡");
  const grant = await engine.mcp.issueToken({
    agentId: chief.id,
    channelId: "channel:general",
    runId: run.id,
    role: "leader",
    agent: chief,
    taskDir: dir,
    cwd: dir,
    externalTrustScope: "owner",
  });

  const longRecommendation =
    "建议只允许在现有隔离预发环境中补齐六条专用配置，使用已获授权的按量账号和核准费率，仅给原项目测试，验完还原。缺少账号或无法证明隔离的项先停，不开新厂商也不改共享配置。";

  const callPromise = mcpPost(grant.url, grant.token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "boss_ask_decision",
      arguments: {
        title: "是否允许补齐隔离预发配置？",
        summary: "请确认预发环境配置策略。",
        recommendation: longRecommendation,
        options: [
          { id: "isolate", label: "隔离预发" },
          { id: "defer", label: "等预发维护完成" },
        ],
        reversibility: "two_way",
      },
    },
  });

  let pending;
  for (let i = 0; i < 40; i++) {
    pending = store.workspace.listApprovals({ status: "pending", limit: 10 })
      .find((ap) => ap.actionKind === "owner_escalation");
    if (pending) break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(pending, "should create pending decision card");
  assert.deepEqual(pending.options.map(({ id }) => id), ["isolate", "defer", DECLINE_PROPOSALS_OPTION_ID]);
  assert.equal(pending.options.at(-1).label, "不采用以上方案");
  assert.equal(
    pending.detail.recommendation,
    longRecommendation,
    "Chinese recommendation around 80+ chars must not be truncated at 220 bytes",
  );

  await engine.handle("approval_resolve", {
    approvalId: pending.id,
    status: "approved",
    chosenOptionId: CUSTOM_DECISION_OPTION_ID,
    note: "不要隔离，直接上预发测，预发都是内部人员",
  });

  const rpcRes = await callPromise;
  const payload = JSON.parse(rpcRes.json.result.content[0].text);
  assert.equal(payload.status, "approved");
  assert.equal(payload.chosenOptionId, CUSTOM_DECISION_OPTION_ID);
  assert.equal(payload.customInput, true);
  assert.equal(payload.chosenLabel, "自定义指示");
  assert.equal(payload.note, "不要隔离，直接上预发测，预发都是内部人员");
});

test("Matter escalation custom_input resumes work with custom prompt, ledger, and preference memory", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-matter-custom-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => null, () => {});
  onCleanup(() => engine.close());

  const matter = store.createBackgroundTask({
    requestId: "req-matter-custom-1",
    title: "六条 AI 能力预发实测",
    text: "补齐六条能力预发配置并完成拍照朗读实测",
    attachments: [],
    channelId: "channel:general",
    assigneeAgentId: "agent:coder",
  });

  const approval = engine.orchestrator.escalateMatterToBoss({
    rootTaskId: matter.id,
    ownerAgentId: "agent:coder",
    title: "是否允许为这 6 条补齐隔离预发配置？",
    summary: "需要确认隔离环境的配置变更范围。",
    questionKind: "judgment",
    reversibility: "two_way",
    preferenceKey: "pre_test_policy",
    options: [
      { id: "iso_only", label: "仅允许隔离预发", description: "限原项目实测", tone: "primary", recommended: true },
    ],
  });
  assert.equal(approval.options.length, 2, "single-option judgment escalation should backfill a non-cancel reject option");
  assert.equal(approval.options[1].id, DECLINE_PROPOSALS_OPTION_ID);

  const resolved = await engine.handle("approval_resolve", {
    approvalId: approval.id,
    status: "approved",
    chosenOptionId: CUSTOM_DECISION_OPTION_ID,
    note: "不要隔离，你上预发就测，预发都是内部人员",
    rememberPreference: true,
  });
  assert.equal(resolved.status, "approved");
  assert.ok(resolved.rememberedPreference);
  assert.match(resolved.rememberedPreference.value, /默认遵循：不要隔离，你上预发就测，预发都是内部人员/);

  const refreshed = store.background.findTask(matter.id);
  assert.equal(refreshed.matterPhase, "running", "custom_input must resume the Matter, never cancel it");

  const followups = store.listFollowupsForMatter(matter.id, false);
  const decisionFollowup = followups.find((f) => f.title === `承接拍板：${approval.title}`);
  assert.ok(decisionFollowup, "should enqueue a followup task carrying the custom decision");
  assert.match(decisionFollowup.text, /未采用预设选项，直接按老板自定义指示处理/);
  assert.match(decisionFollowup.text, /不要隔离，你上预发就测，预发都是内部人员/);
  assert.doesNotMatch(decisionFollowup.text, /仅允许隔离预发/);

  const mail = store.workspace.listMail({ rootTaskId: matter.id, limit: 20 })
    .find((m) => m.kind === "boss_instruction" && m.metadata?.approvalId === approval.id);
  assert.ok(mail);
  assert.equal(mail.subject, "老板已自定义拍板");
  assert.equal(mail.metadata?.customInput, true);
});

test("declining proposals keeps a matter active without requeueing the declined step", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-matter-decline-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => null, () => {});
  onCleanup(() => engine.close());

  const matter = store.createBackgroundTask({
    requestId: "req-matter-decline",
    title: "安排更新",
    text: "安排更新，并继续已授权的检查",
    channelId: "channel:general",
    assigneeAgentId: "agent:coder",
  });
  const step = store.createBackgroundTask({
    requestId: "req-matter-decline-step",
    title: "调整交付时间",
    text: "应用已核对的改动",
    channelId: "channel:general",
    parentTaskId: matter.id,
    rootTaskId: matter.id,
    taskKind: "subtask",
    assigneeAgentId: "agent:coder",
  });
  store.background.finishQueued(step.id, "failed", Date.now(), "等待拍板");
  const approval = engine.orchestrator.escalateMatterToBoss({
    rootTaskId: matter.id,
    taskId: step.id,
    ownerAgentId: "agent:coder",
    title: "这次更新怎么安排？",
    summary: "请选择这项改动的交付时间。",
    options: [
      ...Array.from({ length: 8 }, (_, index) => ({ id: `date_${index}`, label: `日期 ${index}` })),
      { id: DECLINE_PROPOSALS_OPTION_ID, label: "跳过这项改动" },
    ],
  });
  const persisted = store.workspace.listApprovals({ rootTaskId: matter.id, status: "pending" })
    .find(({ id }) => id === approval.id);
  assert.equal(persisted.options.length, 9);
  assert.equal(persisted.options.at(-1).label, "跳过这项改动");

  const resolved = await engine.handle("approval_resolve", {
    approvalId: approval.id,
    status: "rejected",
    chosenOptionId: DECLINE_PROPOSALS_OPTION_ID,
  });

  assert.equal(resolved.status, "rejected");
  assert.equal(resolved.chosenOptionId, DECLINE_PROPOSALS_OPTION_ID);
  assert.equal(store.background.task(step.id).status, "failed");
  assert.equal(store.background.task(matter.id).matterPhase, "running");
  const followup = store.listFollowupsForMatter(matter.id, false)
    .find(({ title }) => title === `承接拍板：${approval.title}`);
  assert.match(followup.text, /只继续任务中其他已获授权的工作/);
});

test("detached ephemeral_secret resolution inside a Matter forwards secretFiles paths into the continuation turn", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-matter-eph-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => null, () => {});
  onCleanup(() => engine.close());

  const matter = store.createBackgroundTask({
    requestId: "req-matter-eph-1",
    title: "解锁旧签名钥匙串",
    text: "使用临时密码解锁钥匙串并完成签名",
    attachments: [],
    channelId: "channel:general",
    assigneeAgentId: "agent:coder",
  });

  const run = store.begin({
    requestId: "req-eph-run",
    text: "执行签名",
    channelId: "channel:general",
    agentId: "agent:coder",
  }, "执行签名");

  const waitPromise = engine.orchestrator.requestApprovalDecision({
    channelId: "channel:general",
    taskId: matter.id,
    rootTaskId: matter.id,
    runId: run.id,
    agentId: "agent:coder",
    actionKind: "secret_input",
    title: "解锁旧签名钥匙串",
    summary: "请输入一次性解锁密码。",
    detail: {
      desktopOnly: true,
      target: { kind: "ephemeral_secret", ttlSeconds: 600, purpose: "解锁钥匙串" },
      fields: [{ id: "keychain_pw", label: "解锁密码" }],
    },
  });

  const pending = store.workspace.listApprovals({ status: "pending", limit: 10 })
    .find((ap) => ap.rootTaskId === matter.id && ap.actionKind === "secret_input");
  assert.ok(pending);

  // Original run ends before user fills the blind form -> waiter becomes detached
  engine.orchestrator.onRunEnded(run.id, "completed");

  const secretPath = join(dir, "keychain_pw.secret");
  await engine.handle("approval_resolve", {
    approvalId: pending.id,
    status: "approved",
    chosenOptionId: "secret_saved",
    secretFulfilled: {
      targetKind: "ephemeral_secret",
      savedFieldIds: ["keychain_pw"],
      ephemeralHandleId: "eph_detached_1",
      expiresInSeconds: 600,
      secretFiles: { keychain_pw: secretPath },
    },
  });

  const decision = await waitPromise;
  assert.equal(decision.detached, true);

  const followups = store.listFollowupsForMatter(matter.id, false);
  const secretFollowup = followups.find((f) => f.title === `承接安全配置：${pending.title}`);
  assert.ok(secretFollowup, "should enqueue a detached continuation turn for ephemeral_secret");
  assert.match(secretFollowup.text, /临时安全文件路径/);
  assert.ok(secretFollowup.text.includes(secretPath), "continuation prompt must include secretFiles path");
});

test("remote approval supports custom freeform replies for owner_escalation alongside numbered options", () => {
  const decisionApproval = {
    id: "ap-remote-decision",
    channelId: "channel:general",
    agentId: "agent:coder",
    actionKind: "owner_escalation",
    title: "确认预发环境配置策略",
    summary: "请确认是否隔离预发环境。",
    status: "pending",
    options: [
      { id: "iso", label: "仅允许隔离预发", tone: "primary", recommended: true },
      { id: "reject", label: "暂不采用", tone: "destructive" },
    ],
    detail: {},
    createdAt: 1000,
  };
  const prompt = formatRemoteApprovalPrompt({
    shortCode: "#A1",
    approval: decisionApproval,
    agentName: "开发工程师",
  });
  assert.match(prompt, /1\. \[推荐\] 仅允许隔离预发/);
  assert.match(prompt, /自定义：你的想法/);

  const parsed = parseOwnerApprovalReply("自定义：不要隔离，直接上预发测就行", [
    { shortCode: "#A1", approval: decisionApproval },
  ]);
  assert.ok(parsed);
  assert.equal(parsed.status, "approved");
  assert.equal(parsed.chosenOptionId, CUSTOM_DECISION_OPTION_ID);
  assert.equal(parsed.matchedBy, "custom_input");
  assert.equal(parsed.note, "不要隔离，直接上预发测就行");

  const notice = formatRemoteApprovalResolutionNotice({
    shortCode: "#A1",
    approval: {
      ...decisionApproval,
      status: "approved",
      chosenOptionId: CUSTOM_DECISION_OPTION_ID,
      decisionNote: "不要隔离，直接上预发测就行",
    },
    source: "desktop",
  });
  assert.match(notice, /→ 自定义指示/);
  assert.match(notice, /不要隔离，直接上预发测就行/);
});
