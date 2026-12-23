import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { DEFAULT_CHANNEL_ID } from "./protocol.ts";
import { buildAutonomyProtocolLines } from "./autonomy-protocol.ts";
import { BUILTIN_SLASH_COMMANDS, composeComposerPrompt, matchSlashCommand } from "./composer-commands.ts";
import {
  buildIndependentVerifySystemPrompt,
  buildIndependentVerifyUserPrompt,
  normalizeIndependentVerifyInput,
} from "./independent-verify.ts";
import { summarizeToolCallLabel } from "./execution-trace.ts";

async function callMcp(url, token, method, params = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const json = await res.json();
  if (json.error) throw new Error(json.error.message || JSON.stringify(json.error));
  return json.result;
}

function createMockVerifierCli(dir, logPath, name) {
  const scriptPath = join(dir, `${name}.mjs`);
  const script = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const stdin = readFileSync(0, "utf8");
const record = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  hasKeylineMcpToken: Boolean(process.env.KEYLINE_MCP_TOKEN),
  stdin,
};
writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(record, null, 2));
const sessionId = "sess-verify-${name}-" + Date.now();
console.log(JSON.stringify({ type: "thread.started", thread_id: sessionId }));
console.log(JSON.stringify({
  type: "item.completed",
  item: {
    type: "agent_message",
    text: "【必须关注】预算口径缺少税费说明。\\n【核实通过】核心目标与交付范围一致。",
  },
}));
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test("independent-verify prompts are domain-agnostic and normalize inputs strictly", () => {
  assert.throws(() => normalizeIndependentVerifyInput({}), /objective/);

  const normalized = normalizeIndependentVerifyInput({
    objective: "撰写 Q4 客户续约汇报方案，覆盖核心指标与风险应对",
    deliverable: "方案正文：目前续约率 88%...",
    focusPoints: "检查结论和数字口径是否自洽",
    targetPaths: ["draft.md", "draft.md"],
    documentIds: ["doc-1"],
  });
  assert.deepEqual(normalized.targetPaths, ["draft.md"]);

  const sysPrompt = buildIndependentVerifySystemPrompt({
    reviewerAgent: { name: "运营顾问", roleTitle: "增长与客户成功" },
    resolvedRolePrompt: "重点关注商业逻辑与客户体验",
    sameAgentAsCaller: true,
  });
  assert.match(sysPrompt, /从新会话开始.*任务摘要/);
  assert.match(sysPrompt, /默认只给核查意见.*用户明确授权修改/);
  assert.match(sysPrompt, /方案、文档、报告、调研结论/);
  assert.match(sysPrompt, /首轮查全实质问题.*复验聚焦上次问题/);
  assert.match(sysPrompt, /未能核实/);
  assert.match(sysPrompt, /风格偏好与低概率推测不要列为阻塞项/);
  assert.doesNotMatch(sysPrompt, /无污染|纯净上下文/);
  assert.doesNotMatch(sysPrompt, /git diff|SQL 注入/i);

  const strictReadOnlyPrompt = buildIndependentVerifySystemPrompt({
    reviewerAgent: { name: "运营顾问", roleTitle: "增长与客户成功" },
    sameAgentAsCaller: true,
    readOnly: true,
  });
  assert.match(strictReadOnlyPrompt, /严格只读模式.*禁止.*转派修改/);
  assert.doesNotMatch(strictReadOnlyPrompt, /可在范围内修正/);

  const userPrompt = buildIndependentVerifyUserPrompt({
    objective: normalized.objective,
    deliverable: normalized.deliverable,
    focusPoints: normalized.focusPoints,
    documents: [{
      id: "doc-1",
      title: "Q4 续约方案",
      kind: "plan",
      currentRevision: 2,
      content: "第一部分：续约现状分析...",
    }],
  });
  assert.match(userPrompt, /原始目标与要求/);
  assert.match(userPrompt, /用户特别关注的检查点/);
  assert.match(userPrompt, /Q4 续约方案/);
  assert.equal(summarizeToolCallLabel("mcp__keyline__independent_verify", { focusPoints: "核查逻辑漏洞" }), "独立复核 · 核查逻辑漏洞");
});

test("/review explicitly starts a fresh check while ordinary checks stay with the named partner", () => {
  const reviewCmd = BUILTIN_SLASH_COMMANDS.find((c) => c.id === "review");
  assert.ok(reviewCmd);
  assert.equal(reviewCmd.title, "独立复核");
  assert.equal(reviewCmd.allowEmptyBody, true);
  assert.equal(matchSlashCommand(reviewCmd, "复核"), 0);

  const emptyComposed = composeComposerPrompt({ text: "", command: reviewCmd });
  assert.match(emptyComposed, /independent_verify/);
  assert.match(emptyComposed, /新会话/);
  assert.match(emptyComposed, /只做检查.*不修改.*转派/);
  assert.doesNotMatch(emptyComposed, /污染/);

  for (const mode of ["foreground_chat", "matter_owner", "matter_followup", "subtask"]) {
    const rules = buildAutonomyProtocolLines({ mode, trustScope: "owner" }).join("\n");
    assert.match(rules, /用户 @ 点名你时，由你直接处理/);
    assert.match(rules, /普通检查.*沿用自己在本任务的会话/);
    assert.match(rules, /只要求检查时不改成果、不转派返工/);
    assert.doesNotMatch(rules, /无污染|优先调用 .independent_verify/);
    if (mode !== "subtask") {
      assert.match(rules, /仅在用户明确要求从头独立评估时.*independent_verify/);
    }
  }

  const untrustedRules = buildAutonomyProtocolLines({
    mode: "foreground_chat",
    trustScope: "untrusted_external",
  });
  assert.equal(untrustedRules.length, 0);
});

test("ordinary review prompts respect the partner's task session, return path and authorization", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-ordinary-review-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  try {
    const owner = store.workspace.getSecretaryAgent();
    const reviewer = store.workspace.upsertAgent({
      id: "agent:finance",
      orgId: owner.orgId,
      name: "财务伙伴",
      mcpPolicy: { ...owner.mcpPolicy, team: true },
    });
    const matter = store.createBackgroundTask({
      orgId: owner.orgId,
      requestId: "req-financial-forecast",
      title: "预算复验",
      text: "核对修订后的预算表，列出剩余差异。",
      channelId: DEFAULT_CHANNEL_ID,
      assigneeAgentId: owner.id,
      ownerAgentId: owner.id,
      taskKind: "matter",
      workspacePath: dir,
    });
    for (const team of [true, false]) {
      const profile = { ...owner, mcpPolicy: { ...owner.mcpPolicy, team } };
      const instructions = engine.v2PromptLines(profile, true, matter.id, DEFAULT_CHANNEL_ID).join("\n");
      assert.match(instructions, /普通检查和复验沿用自己在本任务的会话/);
      assert.match(instructions, /只要求检查时不改成果、不转派返工/);
      assert.match(instructions, /用户明确要求从头独立评估时.*independent_verify/);
      if (!team) assert.doesNotMatch(instructions, /team_handoff/);
    }

    const handoff = engine.orchestrator.dispatchMatterHandoff({
      channelId: DEFAULT_CHANNEL_ID,
      rootTaskId: matter.id,
      sourceTaskId: matter.id,
      fromAgentId: owner.id,
      toAgentId: reviewer.id,
      subject: "预算复验",
      summary: "请核对调整后的税费口径，列出仍存在的差异。",
      intent: "review",
      contextMode: "continue",
      returnToAgentId: owner.id,
      deferTick: true,
    });
    const prompt = engine.v2PromptLines(reviewer, true, handoff.wokenTaskId, DEFAULT_CHANNEL_ID).join("\n");
    assert.match(prompt, /沿用自己在本任务中的会话/);
    assert.match(prompt, /默认只给核查意见/);
    assert.match(prompt, /已设置自动回传.*无需手动转派/);
    assert.doesNotMatch(prompt, /从新会话开始|无污染|干净上下文|intent: "revision"/);
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("independent_verify runs in a blank read-only session without inheriting or overwriting parent sessions (same or different partner/engine)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-ind-verify-"));
  const workDir = join(dir, "workspace");
  const logPrimary = join(dir, "primary-verify.json");
  const logSecondary = join(dir, "secondary-verify.json");
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  try {
    const cliPrimary = createMockVerifierCli(dir, logPrimary, "primary");
    const cliSecondary = createMockVerifierCli(dir, logSecondary, "secondary");

    writeFileSync(join(dir, "proposal.md"), "# Q4 客户汇报\n数据口径：续约率 88%\n");

    store.workspace.upsertProvider({
      id: "rt:primary",
      name: "主引擎 Codex",
      kind: "cli_process",
      preset: "codex",
      command: cliPrimary,
      available: true,
      config: {
        argsTemplate: ["exec", "--json", "--no-app-server", "-"],
        resumeArgsTemplate: ["exec", "resume", "{{sessionId}}", "--json", "--no-app-server", "-"],
        promptMode: "stdin",
        mcpInjectMode: "codex_config",
      },
    });
    store.workspace.upsertProvider({
      id: "rt:secondary",
      name: "备选引擎 Claude",
      kind: "cli_process",
      preset: "codex",
      command: cliSecondary,
      available: true,
      config: {
        argsTemplate: ["exec", "--json", "--no-app-server", "-"],
        resumeArgsTemplate: ["exec", "resume", "{{sessionId}}", "--json", "--no-app-server", "-"],
        promptMode: "stdin",
        mcpInjectMode: "codex_config",
      },
    });

    const owner = store.workspace.getSecretaryAgent();
    const updatedOwner = store.workspace.upsertAgent({
      ...owner,
      runtimeProviderId: "rt:primary",
      mcpPolicy: {
        ...owner.mcpPolicy,
        team: false,
      },
    });
    const peer = store.workspace.upsertAgent({
      id: "agent:analyst",
      orgId: updatedOwner.orgId,
      name: "商业分析师",
      roleTitle: "财务与逻辑核查",
      systemPrompt: "严格核查商业假设与财务口径",
      runtimeProviderId: "rt:secondary",
      executionSafetyMode: "workspace_write",
    });

    // Seed an existing dirty parent session that MUST NOT be resumed or overwritten
    store.workspace.upsertSession({
      channelId: DEFAULT_CHANNEL_ID,
      agentId: updatedOwner.id,
      runtimeProviderId: "rt:primary",
      externalSessionId: "sess-parent-dirty-123",
      cwd: dir,
    });

    const doc = store.workspace.upsertDocument({
      channelId: DEFAULT_CHANNEL_ID,
      docKey: "proposal-v1",
      title: "Q4 汇报初稿",
      kind: "plan",
      content: "目标续约率 90%，当前 88%，计划下月补齐。",
      authorType: "agent",
      authorAgentId: updatedOwner.id,
    });

    // 1. Verify MCP tool exposure: owner gets independent_verify (readonly hint), untrusted external does NOT
    const ownerGrant = await engine.mcp.issueToken({
      runId: "run-owner-1",
      channelId: DEFAULT_CHANNEL_ID,
      agentId: updatedOwner.id,
      role: "leader",
      agent: updatedOwner,
      taskDir: dir,
      cwd: dir,
      externalTrustScope: "owner",
    });
    const listed = await callMcp(ownerGrant.url, ownerGrant.token, "tools/list");
    const verifyTool = listed.tools.find((t) => t.name === "independent_verify");
    assert.ok(verifyTool, "owner partner should receive independent_verify even with team=false");
    assert.equal(verifyTool.annotations?.readOnlyHint, true);
    assert.equal(verifyTool.annotations?.destructiveHint, false);

    const extGrant = await engine.mcp.issueToken({
      runId: "run-ext-1",
      channelId: DEFAULT_CHANNEL_ID,
      agentId: updatedOwner.id,
      role: "worker",
      agent: updatedOwner,
      taskDir: dir,
      cwd: dir,
      externalTrustScope: "untrusted_external",
    });
    const extListed = await callMcp(extGrant.url, extGrant.token, "tools/list");
    assert.equal(extListed.tools.some((t) => t.name === "independent_verify"), false);

    // 2. Call independent_verify with SAME partner & SAME engine: must start blank, readonly, no MCP recursion, no session overwrite
    const sameRes = await callMcp(ownerGrant.url, ownerGrant.token, "tools/call", {
      name: "independent_verify",
      arguments: {
        objective: "核查 Q4 客户续约汇报方案是否完整且口径自洽",
        deliverable: "汇报摘要：续约率 88%，目标 90%。",
        focusPoints: "检查预算与口径遗漏",
        targetPaths: ["proposal.md"],
        documentIds: [doc.id],
      },
    });
    const samePayload = JSON.parse(sameRes.content[0].text);
    assert.equal(samePayload.ok, true);
    assert.equal(samePayload.isolatedContext, true);
    assert.equal(samePayload.readOnly, true);
    assert.equal(samePayload.sameAgentAsCaller, true);
    assert.equal(samePayload.sameProviderAsCaller, true);
    assert.equal(samePayload.checkedDocuments.length, 1);
    assert.equal(samePayload.checkedPaths.length, 1);
    assert.match(samePayload.report, /预算口径缺少税费说明/);

    const primaryLog = JSON.parse(readFileSync(logPrimary, "utf8"));
    assert.equal(primaryLog.argv.includes("resume"), false, "must NOT resume dirty parent session");
    assert.equal(primaryLog.argv.includes("sess-parent-dirty-123"), false, "must NOT pass parent session ID");
    assert.equal(primaryLog.argv.includes("read-only"), true, "must enforce read-only sandbox");
    assert.equal(primaryLog.hasKeylineMcpToken, false, "must NOT expose Keyline MCP token to prevent recursion/writes");
    assert.match(primaryLog.stdin, /Q4 汇报初稿/);
    assert.match(primaryLog.stdin, /proposal\.md/);

    // Verify parent session was NOT polluted or overwritten!
    const parentSessionAfter = store.workspace.getActiveSession(DEFAULT_CHANNEL_ID, updatedOwner.id, undefined);
    assert.equal(parentSessionAfter?.externalSessionId, "sess-parent-dirty-123");

    // 3. Call independent_verify with ANOTHER partner & ANOTHER engine explicitly
    const crossRes = await callMcp(ownerGrant.url, ownerGrant.token, "tools/call", {
      name: "independent_verify",
      arguments: {
        objective: "检查方案财务逻辑",
        deliverable: "续约预算 120 万。",
        reviewerAgentId: peer.id,
        reviewerProviderId: "rt:secondary",
      },
    });
    const crossPayload = JSON.parse(crossRes.content[0].text);
    assert.equal(crossPayload.sameAgentAsCaller, false);
    assert.equal(crossPayload.sameProviderAsCaller, false);
    assert.equal(crossPayload.reviewerAgentId, peer.id);
    assert.equal(crossPayload.reviewerProviderId, "rt:secondary");

    const secondaryLog = JSON.parse(readFileSync(logSecondary, "utf8"));
    assert.equal(secondaryLog.argv.includes("resume"), false);
    assert.match(secondaryLog.stdin, /严格核查商业假设与财务口径/);

    // Audit trail recorded both independent verifications
    const audits = await engine.handle("audit_trail_list", { category: "review" });
    assert.equal(audits.events.length, 2);
    assert.equal(audits.events[0].action, "independent_verify");
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("background taskKind='review' runs with hard session isolation and reviewer role without polluting author session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-review-session-iso-"));
  const logPath = join(dir, "review-run.json");
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  try {
    const cliPath = join(dir, "taskreview.mjs");
    writeFileSync(cliPath, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const stdin = readFileSync(0, "utf8");
let mcpToolNames = [];
if (process.env.KEYLINE_MCP_URL && process.env.KEYLINE_MCP_TOKEN) {
  const res = await fetch(process.env.KEYLINE_MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + process.env.KEYLINE_MCP_TOKEN,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const json = await res.json();
  mcpToolNames = (json.result?.tools ?? []).map((t) => t.name);
  writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({
    argv: process.argv.slice(2),
    mcpToolNames,
    stdin,
  }, null, 2));
}
console.log(JSON.stringify({ type: "thread.started", thread_id: "sess-review-ephemeral-1" }));
console.log(JSON.stringify({
  type: "item.completed",
  item: { type: "agent_message", text: "复核完成：逻辑清晰。" },
}));
`, { mode: 0o755 });
    chmodSync(cliPath, 0o755);

    store.workspace.upsertProvider({
      id: "rt:codex",
      name: "Codex Mock",
      kind: "cli_process",
      preset: "codex",
      command: cliPath,
      available: true,
      config: {
        argsTemplate: ["exec", "--json", "--no-app-server", "-"],
        resumeArgsTemplate: ["exec", "resume", "{{sessionId}}", "--json", "--no-app-server", "-"],
        promptMode: "stdin",
        mcpInjectMode: "codex_config",
      },
    });

    const owner = store.workspace.getSecretaryAgent();
    // Create a non-leader specialist who is NOT primaryAgentId in channel:general
    const specialist = store.workspace.upsertAgent({
      id: "agent:specialist-rev",
      orgId: owner.orgId,
      name: "专员伙伴",
      roleTitle: "内容核查",
      runtimeProviderId: "rt:codex",
      mcpPolicy: { ...owner.mcpPolicy, team: true },
    });

    const matter = store.createBackgroundTask({
      requestId: "req-iso-matter-1",
      title: "季度复盘文档",
      text: "撰写季度复盘",
      channelId: DEFAULT_CHANNEL_ID,
      assigneeAgentId: specialist.id,
      ownerAgentId: specialist.id,
      taskKind: "matter",
      workspacePath: dir,
      runtimeProviderId: "rt:codex",
    });
    store.skipBackgroundTask(matter.id, "已完成初稿");

    // Persist an active author session on this root matter for the SAME specialist
    store.workspace.upsertSession({
      channelId: DEFAULT_CHANNEL_ID,
      agentId: specialist.id,
      taskId: matter.id,
      runtimeProviderId: "rt:codex",
      externalSessionId: "sess-author-matter-999",
      cwd: dir,
    });

    // Queue a review task for the SAME specialist on the SAME root matter
    const reviewTask = store.createBackgroundTask({
      requestId: "req-iso-review-1",
      title: "复核：季度复盘文档",
      text: "请客观复核季度复盘文档",
      channelId: DEFAULT_CHANNEL_ID,
      assigneeAgentId: specialist.id,
      creatorAgentId: specialist.id,
      parentTaskId: matter.id,
      rootTaskId: matter.id,
      taskKind: "review",
      workspaceMode: "shared",
      workspacePath: dir,
      executionSafetyMode: "readonly",
      runtimeProviderId: "rt:codex",
    });

    const prompt = engine.v2PromptLines(specialist, true, reviewTask.id, DEFAULT_CHANNEL_ID).join("\n");
    assert.match(prompt, /从新会话开始/);
    assert.match(prompt, /严格只读模式/);
    assert.doesNotMatch(prompt, /intent: "revision"/);

    engine.tickBackground();
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const state = store.background.findTask(reviewTask.id);
      if (state && (state.status === "completed" || state.status === "failed")) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const finished = store.background.findTask(reviewTask.id);
    assert.equal(finished?.status, "completed");

    const runLog = JSON.parse(readFileSync(logPath, "utf8"));
    assert.equal(runLog.argv.includes("resume"), false, "review task must NOT resume author session");
    assert.equal(runLog.argv.includes("sess-author-matter-999"), false);
    assert.equal(runLog.argv.includes("read-only"), true);
    assert.equal(runLog.mcpToolNames.includes("team_submit_review"), true, "review task must grant reviewer role");

    // Author's persisted matter session must stay completely intact
    const authorSession = store.workspace.getActiveSession(DEFAULT_CHANNEL_ID, specialist.id, matter.id);
    assert.equal(authorSession?.externalSessionId, "sess-author-matter-999");
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("independent_verify inside a Matter dispatches a non-blocking visible group-chat review turn and auto-selects a peer reviewer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-matter-verify-async-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  try {
    const owner = store.workspace.getSecretaryAgent();
    const dev = store.workspace.upsertAgent({
      id: "agent:dev-owner",
      orgId: owner.orgId,
      name: "superun 开发工程师",
      roleTitle: "客户端开发",
      executionSafetyMode: "workspace_write",
    });
    const reviewer = store.workspace.upsertAgent({
      id: "agent:qa-peer",
      orgId: owner.orgId,
      name: "代码审校官",
      roleTitle: "代码审查与测试",
      description: "负责 MR 复核与质量把关",
      executionSafetyMode: "workspace_write",
    });
    const matter = store.createBackgroundTask({
      orgId: owner.orgId,
      requestId: "req-matter-ind-verify-1",
      title: "审核推送改造 MR",
      text: "完成推送改造并审核 3 个仓库的 MR",
      channelId: DEFAULT_CHANNEL_ID,
      assigneeAgentId: dev.id,
      ownerAgentId: dev.id,
      taskKind: "matter",
      workspacePath: dir,
    });

    const grant = await engine.mcp.issueToken({
      runId: "run-matter-owner-1",
      channelId: DEFAULT_CHANNEL_ID,
      agentId: dev.id,
      taskId: matter.id,
      rootTaskId: matter.id,
      role: "leader",
      agent: dev,
      taskDir: dir,
      cwd: dir,
      externalTrustScope: "owner",
    });

    const res = await callMcp(grant.url, grant.token, "tools/call", {
      name: "independent_verify",
      arguments: {
        objective: "审核 iOS 与服务端推送改造 MR",
        deliverable: "MR !101 与 !102 已提交。",
        focusPoints: "检查空值与重试边界",
      },
    });
    const payload = JSON.parse(res.content[0].text);
    assert.equal(payload.ok, true);
    assert.equal(payload.dispatched, true, "Matter independent_verify must dispatch non-blocking review turn");
    assert.equal(payload.isolatedContext, true);
    assert.equal(payload.readOnly, false, "must not force readonly sandbox by default");
    assert.equal(payload.reviewerAgentId, reviewer.id, "must auto-select peer reviewer when omitted");
    assert.ok(payload.reviewTaskId);

    const reviewTask = store.background.findTask(payload.reviewTaskId);
    assert.ok(reviewTask);
    assert.equal(reviewTask.taskKind, "review");
    assert.equal(reviewTask.assigneeAgentId, reviewer.id);
    assert.equal(reviewTask.executionSafetyMode, "auto_approve");
    const prompt = engine.v2PromptLines(reviewer, true, reviewTask.id, DEFAULT_CHANNEL_ID).join("\n");
    assert.match(prompt, /从新会话开始/);
    assert.doesNotMatch(prompt, /无污染|干净上下文/);

    const xray = store.getMatterXray(matter.id);
    assert.ok(xray.matter.collaboratorIds.includes(reviewer.id));
    assert.ok(
      xray.timeline.some((ev) => ev.kind === "subtask_event" && ev.taskId === reviewTask.id && ev.fromAgentId === reviewer.id),
      "dispatched reviewer must appear in Matter timeline immediately",
    );
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
