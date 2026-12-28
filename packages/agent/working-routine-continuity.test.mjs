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

test("WorkspaceStore CRUD + TeamOrchestrator delivers immediately without outer-loop auto-relaunch", () => {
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
    const orchestrator = new TeamOrchestrator(store, {
      onStateChange: () => {},
      scheduleTick: () => {},
      onMatterDelivered: () => {
        deliveredCount += 1;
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

    // When the agent's own loop finishes normally, delivery completes immediately
    // with zero extra outer-loop followup turns spawned.
    store.background.updateMatterMeta(matter.id, { status: "completed", finishedAt: Date.now() }, Date.now());
    orchestrator.onTaskRunFinished(matter.id, "completed", "已修复导出按钮报错并完成本地验证。");
    assert.equal(deliveredCount, 1);
    const deliveredMatter = store.background.findTask(matter.id);
    assert.ok(deliveredMatter);
    assert.equal(deliveredMatter.matterPhase, "completed");
    assert.equal(deliveredMatter.disposition, "needs_action");
    assert.equal(store.listFollowupsForMatter(matter.id, false).length, 0);

    // Historical system auto-triggers keep autoContinueCount intact, while genuine user
    // instructions reset executionTrack for the new wave.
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
    orchestrator.enqueueMatterInstruction(matter.id, "异步监听已命中，继续推进", [], {
      deferTick: true,
      triggerMeta: {
        triggerKind: "async_wakeup_triggered",
      },
    });
    assert.equal(store.background.findTask(matter.id)?.workingLedger?.executionTrack?.autoContinueCount, 1);

    // Genuine user instruction DOES reset the wave autoContinueCount back to 0!
    orchestrator.enqueueMatterInstruction(matter.id, "预发验收没问题，继续合入 pre 吧", [], {
      deferTick: true,
    });
    assert.equal(store.background.findTask(matter.id)?.workingLedger?.executionTrack?.autoContinueCount, 0);

    // Verify followup completion also delivers immediately without outer-layer re-launch.
    const followups = store.listFollowupsForMatter(matter.id, false);
    const latestFollowup = followups.at(-1);
    assert.ok(latestFollowup);
    for (const f of followups) {
      store.background.updateMatterMeta(f.id, { status: "completed", finishedAt: Date.now() }, Date.now());
    }
    orchestrator.onTaskRunFinished(latestFollowup.id, "completed", "已合入 pre 并完成验证。");
    assert.equal(deliveredCount, 2);
    assert.equal(store.listFollowupsForMatter(matter.id, false).length, followups.length);
    assert.equal(store.background.findTask(matter.id)?.matterPhase, "completed");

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
