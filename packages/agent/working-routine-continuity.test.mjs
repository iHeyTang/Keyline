import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyExecutionTrackStepUpdate,
  buildWorkingRoutineRunwayBrief,
  createMatterExecutionTrack,
  formatWorkingRoutinesPlainLanguage,
  normalizeWorkingRoutineInput,
  resetExecutionTrackForNewUserWave,
  resolveActiveWorkingRoutinesForContext,
} from "./working-routines.ts";
import {
  buildSilentContinuityInstruction,
  computeReplyFingerprint,
  enforceContinuityVerdictGuardrails,
  evaluateContinuityDeterministicFallback,
  evaluateContinuityFastPath,
  evaluateContinuityGateWithCompleter,
  MAX_ATTEMPTS_PER_STEP,
  MAX_AUTO_CONTINUES_PER_WAVE,
  parseContinuityGateOutput,
  summarizeRunToolsForContinuity,
} from "./continuity-gate.ts";
import {
  applyWorkingRoutineCuratorOperations,
  curateWorkingRoutinesWithCompleter,
  detectExplicitRoutineDirective,
  tightenMatchingRoutineStepsOnRejection,
} from "./working-routine-curator.ts";
import { applyMatterLedgerPatch } from "./matter-ledger.ts";
import { applyCuratedOverviewSnapshot } from "./matter-overview-curator.ts";
import { AgentStore } from "./store.ts";
import { TeamOrchestrator } from "./orchestrator.ts";

test("working-routines enforces risk-tier guardrails and scrubs secrets", () => {
  const passive = normalizeWorkingRoutineInput({
    orgId: "org:default",
    projectId: "proj-1",
    title: "修复与发版流程",
    source: "observed",
    steps: [
      { id: "local-test", label: "本地端到端测试", goal: "跑通本地 e2e", autonomy: "auto", riskTier: "reversible" },
      { id: "merge-pre", label: "合入主分支 pre", goal: "合并代码到 pre", autonomy: "auto", riskTier: "external_collab" },
      { id: "prod-release", label: "正式发布上线", goal: "点击正式发布到生产环境", autonomy: "auto", riskTier: "irreversible_prod" },
    ],
  }, { explicitUserAuthorized: false });

  assert.ok(passive);
  assert.equal(passive.steps[0].autonomy, "auto");
  // Observed external_collab and irreversible_prod must stay human_checkpoint without explicit authorization.
  assert.equal(passive.steps[1].autonomy, "human_checkpoint");
  assert.equal(passive.steps[2].autonomy, "human_checkpoint");

  const explicit = normalizeWorkingRoutineInput({
    orgId: "org:default",
    projectId: "proj-1",
    title: "修复与发版流程",
    source: "user_stated",
    steps: [
      { id: "prod-release", label: "正式发布上线", goal: "审批通过后直接正式上线", autonomy: "auto", riskTier: "irreversible_prod", userPinned: true },
    ],
  }, { explicitUserAuthorized: true });

  assert.ok(explicit);
  assert.equal(explicit.steps[0].autonomy, "auto");

  // Credentials must never be persisted into working routines or projectFacts.
  const secretAttempt = normalizeWorkingRoutineInput({
    orgId: "org:default",
    title: "使用 sk-1234567890abcdef1234567890abcdef 发布",
    steps: [{ label: "发布", goal: "执行发布" }],
  });
  assert.equal(secretAttempt, null);

  const factsScrubbed = normalizeWorkingRoutineInput({
    orgId: "org:default",
    title: "标准发布",
    projectFacts: { mainBranch: "pre", secretToken: "ghp_1234567890abcdefghijklmnopqrstuvwxyz" },
    steps: [{ label: "本地测试", goal: "跑测试" }],
  });
  assert.ok(factsScrubbed);
  assert.deepEqual(factsScrubbed.projectFacts, { mainBranch: "pre" });
});

test("resolveActiveWorkingRoutinesForContext merges project over org and Runway Brief reflects runway & track", () => {
  const orgRoutine = normalizeWorkingRoutineInput({
    orgId: "org:default",
    title: "修问题与发版",
    status: "active",
    source: "user_stated",
    steps: [
      { id: "fix", label: "排查与修复", goal: "定位并修复问题", autonomy: "auto" },
      { id: "test", label: "本地测试", goal: "跑通测试", autonomy: "auto" },
    ],
  }, { explicitUserAuthorized: true });
  const projectRoutine = normalizeWorkingRoutineInput({
    orgId: "org:default",
    projectId: "proj-alpha",
    title: "修问题与发版",
    status: "active",
    source: "user_stated",
    projectFacts: { mainBranch: "pre", releaseBranch: "master" },
    steps: [
      { id: "fix", label: "排查与修复", goal: "定位并修复", autonomy: "auto" },
      { id: "staging", label: "预发验证", goal: "部署预发并 E2E", autonomy: "auto" },
      { id: "verify-human", label: "预发验收", goal: "请用户确认预发效果", autonomy: "human_checkpoint" },
    ],
  }, { explicitUserAuthorized: true });
  assert.ok(orgRoutine && projectRoutine);

  const resolved = resolveActiveWorkingRoutinesForContext({
    allOrgRoutines: [orgRoutine, projectRoutine],
    projectId: "proj-alpha",
  });
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].projectId, "proj-alpha");

  const track = createMatterExecutionTrack({ routine: projectRoutine, intentKind: "bugfix" });
  const updatedTrack = applyExecutionTrackStepUpdate(track, {
    completedStepId: "fix",
    activeStepId: "staging",
    evidence: "已修复根因",
  });
  const brief = buildWorkingRoutineRunwayBrief({
    routines: resolved,
    executionTrack: updatedTrack,
    projectName: "Alpha",
    isMatter: true,
  });
  assert.ok(brief);
  assert.match(brief, /mainBranch=pre/);
  assert.match(brief, /到达「预发验收」前禁止中途停下请示/);
  assert.match(brief, /✓排查与修复 → ▶预发验证/);

  // Cold-start baseline still injects high-autonomy guidance when no custom routines exist.
  const coldBrief = buildWorkingRoutineRunwayBrief({
    routines: [],
    isMatter: true,
  });
  assert.ok(coldBrief);
  assert.match(coldBrief, /禁止改完代码就停下来问/);
  assert.match(coldBrief, /明显较大的新需求/);

  const plain = formatWorkingRoutinesPlainLanguage(resolved, new Map([["proj-alpha", "Alpha"]]));
  assert.match(plain, /Alpha/);
  assert.match(plain, /自动继续/);
  assert.match(plain, /停下等你确认/);
});

test("executionTrack survives both MatterWorkingLedger patch and MatterOverviewCurator snapshot", () => {
  const track = createMatterExecutionTrack({ intentKind: "feature_dev" });
  const patched = applyMatterLedgerPatch(
    {
      version: 1,
      items: [],
      deliverables: [],
      decisions: [],
      turnDeltas: [],
      executionTrack: track,
      updatedAt: Date.now(),
    },
    { upsertItems: [{ title: "实现核心模块", status: "in_progress" }] },
    { source: "agent" },
  );
  assert.deepEqual(patched.ledger.executionTrack, track);

  const curated = applyCuratedOverviewSnapshot(
    patched.ledger,
    {
      items: [{ title: "实现核心模块", status: "done" }],
      deliverables: [],
    },
    { now: Date.now() },
  );
  assert.deepEqual(curated.executionTrack, track);
});

test("ContinuityGate fast-path circuit breakers, fallback, and strict guardrail enforcement", async () => {
  const toolSummaryWrite = summarizeRunToolsForContinuity([
    { id: "t1", name: "edit_file", status: "completed", input: "src/app.ts" },
  ]);
  const toolSummaryEmpty = summarizeRunToolsForContinuity([]);

  // Pure short Q&A bypasses immediately with zero LLM overhead.
  assert.equal(
    evaluateContinuityFastPath({
      assistantReply: "这个函数用于计算摘要。",
      userPrompt: "解释一下这个函数是干嘛的？",
      toolSummary: toolSummaryEmpty,
      routines: [],
    }).skip,
    true,
  );

  // Max auto-continues circuit breaker stops runaway loops.
  const maxedTrack = {
    ...createMatterExecutionTrack({ intentKind: "bugfix" }),
    autoContinueCount: MAX_AUTO_CONTINUES_PER_WAVE,
  };
  assert.equal(
    evaluateContinuityFastPath({
      assistantReply: "已完成修改，要不要跑测试？",
      userPrompt: "修一下登录超时问题",
      toolSummary: toolSummaryWrite,
      routines: [],
      executionTrack: maxedTrack,
    }).skip,
    true,
  );

  // Deterministic fallback catches blatant premature test question when utility LLM is absent.
  const routine = normalizeWorkingRoutineInput({
    orgId: "org:default",
    projectId: "proj-1",
    title: "研发交付",
    status: "active",
    source: "user_stated",
    steps: [
      { id: "local-e2e", label: "本地端到端测试", goal: "运行本地 e2e", autonomy: "auto", riskTier: "reversible" },
      { id: "staging-check", label: "预发验收", goal: "请用户确认预发", autonomy: "human_checkpoint", riskTier: "reversible" },
      { id: "prod-deploy", label: "正式发布上线", goal: "正式部署生产", autonomy: "human_checkpoint", riskTier: "irreversible_prod" },
    ],
  }, { explicitUserAuthorized: true });
  assert.ok(routine);

  const fallback = evaluateContinuityDeterministicFallback({
    matterTitle: "修复列表分页异常",
    matterBrief: "修复分页越界问题",
    assistantReply: "我已经把分页边界条件修好了。请问需要我帮你运行本地测试吗？",
    routines: [routine],
    toolSummary: toolSummaryWrite,
  });
  assert.ok(fallback);
  assert.equal(fallback.action, "advance_next_step");
  assert.equal(fallback.nextStepId, "local-e2e");

  // Hard guardrail: even if evaluator LLM tries to auto-advance into a human_checkpoint or irreversible_prod step,
  // enforceContinuityVerdictGuardrails overrides to deliver_to_user!
  const blockedCheckpoint = enforceContinuityVerdictGuardrails(
    {
      action: "advance_next_step",
      reason: "直接推进到预发验收",
      matchedRoutineId: routine.id,
      nextStepId: "staging-check",
      nextStepLabel: "预发验收",
      instruction: "继续预发验收",
    },
    {
      matterTitle: "修复列表分页异常",
      matterBrief: "修复分页越界问题",
      assistantReply: "预发部署完成且 E2E 通过",
      routines: [routine],
      toolSummary: toolSummaryWrite,
    },
  );
  assert.equal(blockedCheckpoint.action, "deliver_to_user");
  assert.ok(blockedCheckpoint.suggestedNextAction);

  // Hard guardrail: per-step retry limit forces delivery.
  const exhaustedTrack = applyExecutionTrackStepUpdate(
    createMatterExecutionTrack({ routine, intentKind: "bugfix" }),
    { activeStepId: "local-e2e", incrementActiveAttempts: true },
  );
  const exhaustedTwice = applyExecutionTrackStepUpdate(exhaustedTrack, {
    activeStepId: "local-e2e",
    incrementActiveAttempts: true,
  });
  assert.equal(exhaustedTwice.steps[0].attempts, MAX_ATTEMPTS_PER_STEP);
  const cappedVerdict = enforceContinuityVerdictGuardrails(
    {
      action: "continue_current_step",
      reason: "再试一次",
      matchedRoutineId: routine.id,
      nextStepId: "local-e2e",
      instruction: "重跑测试",
    },
    {
      matterTitle: "修复列表分页异常",
      matterBrief: "修复分页越界问题",
      assistantReply: "测试仍有报错",
      routines: [routine],
      executionTrack: exhaustedTwice,
      toolSummary: toolSummaryWrite,
    },
  );
  assert.equal(cappedVerdict.action, "deliver_to_user");

  // Full completer integration: intercepts premature stop & builds clean instruction.
  const llmVerdict = await evaluateContinuityGateWithCompleter(
    async () => JSON.stringify({
      action: "advance_next_step",
      reason: "代码已修完但未跑本地测试，按习惯直通",
      intentKind: "bugfix",
      matchedRoutineId: routine.id,
      nextStepId: "local-e2e",
      nextStepLabel: "本地端到端测试",
      executionMode: "owner_continue",
      progressHeadline: "代码修改已完成，正在跑本地端到端测试",
      instruction: "直接运行本地 e2e 测试并验证通过。",
    }),
    {
      matterTitle: "修复列表分页异常",
      matterBrief: "修复分页越界问题",
      assistantReply: "代码改好了，要不要跑测试？",
      routines: [routine],
      toolSummary: toolSummaryWrite,
    },
  );
  assert.equal(llmVerdict.action, "advance_next_step");
  const prompt = buildSilentContinuityInstruction(llmVerdict);
  assert.match(prompt, /本地端到端测试/);
  assert.equal(computeReplyFingerprint("hello   world"), computeReplyFingerprint("HELLO world"));

  // Sanitize misleading user-attribution phrasing from progressHeadline so host continuations
  // never appear as fresh "用户指出…" / "老板要求…" messages in the timeline.
  const attributed = parseContinuityGateOutput(JSON.stringify({
    action: "continue_current_step",
    reason: "黑猫视觉还原尚未达到预期，继续修正",
    nextStepLabel: "修正黑猫视觉还原",
    progressHeadline: "用户指出粒子化偏离原图，正在修正黑猫视觉还原",
    instruction: "核对原图与截图并修正视觉还原。",
  }));
  assert.equal(attributed?.progressHeadline, "正在修正黑猫视觉还原");

  const prefixOnly = parseContinuityGateOutput(JSON.stringify({
    action: "continue_current_step",
    reason: "需要补跑回归测试",
    nextStepLabel: "回归测试",
    progressHeadline: "老板要求补跑回归测试",
    instruction: "运行完整回归测试。",
  }));
  assert.equal(prefixOnly?.progressHeadline, "补跑回归测试");
});

test("WorkingRoutineCurator detects explicit habit directives, enforces safety, and tightens on approval rejection", async () => {
  assert.equal(detectExplicitRoutineDirective("以后改完代码直接跑完本地和预发测试再叫我，别中途问").matched, true);
  assert.equal(detectExplicitRoutineDirective("以后线上发布前必须先问我").isTighten, true);
  assert.equal(detectExplicitRoutineDirective("帮我看一下这个报错日志什么意思").matched, false);

  const plan = await curateWorkingRoutinesWithCompleter(
    async () => JSON.stringify({
      skip: false,
      reason: "用户明确要求改完直接测完发预发再验收",
      operations: [
        {
          op: "upsert",
          scope: "project",
          title: "修问题与预发习惯",
          intentKinds: ["bugfix", "feature_dev"],
          triggerSummary: "修复问题或开发需求",
          projectFacts: { mainBranch: "pre" },
          source: "user_stated",
          explicitUserAuthorized: true,
          steps: [
            { id: "fix", label: "排查修复", goal: "定位并修复", autonomy: "auto", riskTier: "reversible", userPinned: true },
            { id: "pre-e2e", label: "预发验证", goal: "部署预发并 E2E", autonomy: "auto", riskTier: "reversible", userPinned: true },
            { id: "prod", label: "正式发布上线", goal: "发布到生产", autonomy: "auto", riskTier: "irreversible_prod", userPinned: true },
          ],
        },
      ],
    }),
    {
      orgId: "org:default",
      projectId: "proj-a",
      projectName: "Project A",
      existingRoutines: [],
      trajectories: [],
    },
  );
  assert.equal(plan.skip, false);

  // Without an actual explicitDirectivePresent, even if LLM sets explicitUserAuthorized=true,
  // applyWorkingRoutineCuratorOperations MUST block auto on irreversible_prod!
  const appliedPassive = applyWorkingRoutineCuratorOperations({
    orgId: "org:default",
    projectId: "proj-a",
    existingRoutines: [],
    operations: plan.operations,
    explicitDirectivePresent: false,
  });
  assert.equal(appliedPassive.upserted.length, 1);
  assert.equal(appliedPassive.upserted[0].steps[2].autonomy, "human_checkpoint");

  // With explicitDirectivePresent=true, user-pinned step authorization is respected.
  const appliedExplicit = applyWorkingRoutineCuratorOperations({
    orgId: "org:default",
    projectId: "proj-a",
    existingRoutines: [],
    operations: plan.operations,
    explicitDirectivePresent: true,
  });
  assert.equal(appliedExplicit.upserted[0].steps[2].autonomy, "auto");

  // Instant deterministic tightening when user rejects a runtime approval card.
  const tightened = tightenMatchingRoutineStepsOnRejection({
    routines: appliedExplicit.upserted,
    approvalTitle: "执行部署发布脚本",
    commandPreview: "npm run deploy:prod",
    decisionNote: "先别自动部署",
  });
  assert.equal(tightened.length, 1);
  assert.equal(tightened[0].steps[1].autonomy, "human_checkpoint");
  assert.equal(tightened[0].steps[2].autonomy, "human_checkpoint");
});

test("WorkspaceStore CRUD + TeamOrchestrator deferred continuity delivery keeps Matter running without premature flash", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-working-routine-"));
  const store = new AgentStore(dir);
  try {
    const org = store.workspace.upsertOrganization({ name: "Test Org" });
    store.workspace.setActiveOrganizationId(org.id);
    const orgId = org.id;
    const project = store.workspace.upsertProject({ orgId, name: "Demo App", defaultCwd: dir });
    const saved = store.workspace.upsertWorkingRoutine({
      orgId,
      projectId: project.id,
      title: "日常修复习惯",
      triggerSummary: "修 Bug 与做需求",
      projectFacts: { mainBranch: "pre" },
      steps: [
        { id: "fix", label: "排查修复", goal: "修代码", autonomy: "auto", riskTier: "reversible", userPinned: true },
        { id: "verify", label: "预发验证", goal: "发预发并验证", autonomy: "auto", riskTier: "reversible", userPinned: true },
      ],
      source: "user_stated",
    }, { explicitUserAuthorized: true });
    assert.ok(saved);
    assert.equal(store.workspace.listWorkingRoutines({ orgId, projectId: project.id }).length, 1);
    store.workspace.touchWorkingRoutineMatched(saved.id, 1234567890);
    assert.equal(store.workspace.getWorkingRoutine(saved.id)?.lastMatchedAt, 1234567890);

    let deliveredCount = 0;
    let deferredCapture;
    const orchestrator = new TeamOrchestrator(store, {
      onStateChange: () => {},
      scheduleTick: () => {},
      onMatterDelivered: () => {
        deliveredCount += 1;
      },
      evaluateContinuityBeforeDelivery: (params) => {
        deferredCapture = {
          rootTaskId: params.rootTaskId,
          taskId: params.completedTask.id,
          resultText: params.resultText,
        };
        return true;
      },
    });

    const provider = store.workspace.upsertProvider({
      id: "provider:test",
      name: "Test CLI",
      kind: "cli_process",
      command: "echo",
      args: [],
      available: true,
    });
    const secretary = store.workspace.upsertAgent({
      orgId,
      name: "研发伙伴",
      runtimeProviderId: provider.id,
      isSecretary: true,
    });
    const channel = store.workspace.ensureAgentDirectChannel(secretary);
    const matter = store.createBackgroundTask({
      requestId: "test-continuity-matter-1",
      orgId,
      projectId: project.id,
      channelId: channel.id,
      title: "修复导出按钮报错",
      text: "帮我修一下导出按钮点击报错的问题",
      taskKind: "matter",
      ownerAgentId: secretary.id,
      assigneeAgentId: secretary.id,
      matterPhase: "running",
    });

    // Simulate Turn 1 ending: orchestrator defers to ContinuityGate, keeping Matter running (NO delivery flash!).
    orchestrator.onTaskRunFinished(matter.id, "completed", "代码已修改，请问需要跑本地测试吗？");
    assert.ok(deferredCapture);
    assert.equal(deliveredCount, 0);
    const midMatter = store.background.findTask(matter.id);
    assert.ok(midMatter);
    assert.equal(midMatter.matterPhase, "running");
    assert.notEqual(midMatter.disposition, "needs_action");

    // When ContinuityGate decides to deliver to user, completeDeferredMatterDelivery finalizes cleanly!
    const finalized = orchestrator.completeDeferredMatterDelivery(matter.id, {
      sourceTaskId: matter.id,
      resultText: "已部署预发并验证通过，请验收。",
      runStartedAt: matter.createdAt,
    });
    assert.equal(finalized, true);
    assert.equal(deliveredCount, 1);
    assert.equal(store.background.findTask(matter.id)?.disposition, "needs_action");

    // Simulate ContinuityGate deciding to silently advance via enqueueMatterInstruction:
    // Wave autoContinueCount must NOT be reset by silent_continuity_advance!
    const seededTrack = applyExecutionTrackStepUpdate(
      createMatterExecutionTrack({ routine: saved, intentKind: "bugfix" }),
      { incrementAutoContinue: true },
    );
    store.updateMatterMeta(matter.id, {
      workingLedger: {
        version: 1,
        items: [],
        deliverables: [],
        decisions: [],
        turnDeltas: [],
        executionTrack: seededTrack,
        updatedAt: Date.now(),
      },
    });
    orchestrator.enqueueMatterInstruction(matter.id, "请直接运行预发验证", [], {
      deferTick: true,
      triggerMeta: {
        triggerKind: "silent_continuity_advance",
        silentContinuity: true,
        supersededTaskId: matter.id,
      },
    });
    assert.equal(store.background.findTask(matter.id)?.workingLedger?.executionTrack?.autoContinueCount, 1);

    // Genuine user instruction DOES reset the wave autoContinueCount back to 0!
    orchestrator.enqueueMatterInstruction(matter.id, "预发验收没问题，继续合入 pre 吧", [], {
      deferTick: true,
    });
    assert.equal(store.background.findTask(matter.id)?.workingLedger?.executionTrack?.autoContinueCount, 0);

    // Verify resetExecutionTrackForNewUserWave helper directly as well.
    assert.equal(resetExecutionTrackForNewUserWave(seededTrack)?.autoContinueCount, 0);

    // Delete routine cleanly.
    assert.equal(store.workspace.deleteWorkingRoutine(saved.id), true);
    assert.equal(store.workspace.getWorkingRoutine(saved.id), undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
