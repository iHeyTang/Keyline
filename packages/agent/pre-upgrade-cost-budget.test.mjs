import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AgentEngine } from "./engine.ts";
import { buildInterruptedResumeTurnContext } from "./protocol.ts";
import { runtimeEngineKey } from "./runtime-catalog.ts";
import { RUNTIME_POOL_SETTING_KEY } from "./runtime-pool.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

const LEGACY_BUDGET_KEY = "budget_routing_policy";
const PROMPT = "翻译成英文：今天晴天。";
const MODEL = "configured-partner-model";
const ECONOMY_MODEL = "legacy-economy-model";
const ECONOMY_PROVIDER_ID = "rt:budget-test-gemini";
const BACKUP_MODEL = "configured-backup-model";

function seedWorkspace(dir, { policy = {}, partnerCap = 10, historicalApprovals = false } = {}) {
  const store = new AgentStore(dir);
  try {
    const addProvider = (preset, name) => store.workspace.upsertProvider({
      id: "rt:budget-test-" + preset,
      name,
      preset,
      kind: "cli_process",
      command: process.execPath,
      config: { model: name + "-default" },
      available: true,
    });
    const primary = addProvider("codex", "main");
    const backup = addProvider("claude", "backup");
    addProvider("gemini", "economy");
    const org = store.workspace.upsertOrganization({ name: "旧工作区", activate: true });
    const agent = store.workspace.upsertAgent({
      orgId: org.id,
      name: "测试伙伴",
      runtimeProviderId: primary.id,
      runtimeOverride: { model: MODEL },
      workspacePolicy: "shared",
      defaultCwd: dir,
    });
    const channel = store.workspace.createChannel({
      orgId: org.id,
      kind: "team",
      title: "旧频道",
      primaryAgentId: agent.id,
      defaultCwd: dir,
    });
    store.db.exec("ALTER TABLE agents ADD COLUMN monthly_budget_usd REAL;");
    store.db.prepare("UPDATE agents SET monthly_budget_usd = ? WHERE id = ?").run(partnerCap, agent.id);
    store.workspace.setWorkspaceSettingJson(LEGACY_BUDGET_KEY, policy);
    store.workspace.setWorkspaceSettingJson(RUNTIME_POOL_SETTING_KEY, {
      byPreset: {},
      failoverByEngine: {
        [runtimeEngineKey(primary)]: {
          backupEngineKeys: [runtimeEngineKey(backup)],
          backupModels: { [runtimeEngineKey(backup)]: BACKUP_MODEL },
          reservePercent: 0,
        },
      },
    });
    store.workspace.recordUsageLedger({
      agentId: agent.id, providerId: primary.id, inputTokens: 30, outputTokens: 10, estimatedCostUsd: 2,
    });

    let approvals;
    if (historicalApprovals) {
      const { id: runId } = store.begin({
        requestId: "unfinished-legacy-run",
        channelId: channel.id,
        agentId: agent.id,
        text: PROMPT,
      }, PROMPT);
      store.finish(runId, "interrupted", "在旧版本中断");
      const createApproval = title => store.workspace.createApproval({
        channelId: channel.id, agentId: agent.id, runId, actionKind: "plan_approval", title,
      });
      const pending = createApproval("旧预算待审批");
      const approved = createApproval("旧预算已审批");
      const unrelated = createApproval("普通计划待审批");
      store.workspace.resolveApproval(approved.id, "approved", "原决定");
      store.db.prepare("UPDATE approval_requests SET action_kind = 'budget_override' WHERE id IN (?, ?)")
        .run(pending.id, approved.id);
      approvals = { pending, approved, unrelated, runId };
    }

    store.db.exec(`
      DELETE FROM schema_migrations WHERE version > 24;
      UPDATE schema_meta SET value = '24' WHERE key = 'schema_version';
      PRAGMA user_version = 24;
    `);
    return { agent, channel, primary, backup, approvals };
  } finally {
    store.close();
  }
}

function upgradedWorkspace(t, settings) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-upgrade-cost-budget-");
  const seed = seedWorkspace(dir, settings);
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  t.mock.method(engine.mcp, "issueToken", async () => undefined);
  const requestApproval = t.mock.method(engine.orchestrator, "requestApproval", async () => ({ status: "rejected" }));
  const listRuntimeModels = t.mock.method(engine, "listRuntimeModels", async providerId => ({
    providerId,
    source: "live_cli",
    models: [MODEL, ECONOMY_MODEL].map(id => ({ id, displayName: id })),
  }));
  const attempts = [];
  let requestCount = 0;
  let failPrimary = false;
  t.mock.method(engine.cliAdapter, "run", async (request, emit) => {
    if (request.channelId !== seed.channel.id) return;
    attempts.push([request.provider.id, request.agent.runtimeOverride?.model]);
    if (failPrimary && request.provider.id === seed.primary.id) {
      emit({ type: "failed", error: "HTTP 429 rate limit exceeded" });
      return;
    }
    emit({ type: "usage", usage: { inputTokens: 4, outputTokens: 2, costUsd: 0.25 } });
    emit({ type: "completed", finalText: "It is sunny today." });
  });

  async function send() {
    const { runId } = engine.handle("send", {
      requestId: "legacy-budget-" + ++requestCount, channelId: seed.channel.id, text: PROMPT,
    });
    const deadline = Date.now() + 12_000;
    const getRun = store.db.prepare("SELECT status, error FROM runs WHERE id = ?");
    for (let run = getRun.get(runId); Date.now() < deadline; run = getRun.get(runId)) {
      if (run.status !== "running") {
        assert.equal(run.status, "completed", run.error);
        return runId;
      }
      await delay(20);
    }
    assert.fail("The user turn did not finish");
  }

  return {
    ...seed, store, engine, attempts, send, requestApproval, listRuntimeModels,
    simulatePrimaryRateLimit() { failPrimary = true; },
  };
}

const legacyActions = [
  ["global spend cap with block", { dailyBudgetUsd: 1, weeklyBudgetUsd: 1, monthlyBudgetUsd: 1, onExceedAction: "block" }, 10],
  ["global spend cap with approval", { dailyBudgetUsd: 1, onExceedAction: "ask_approval" }, 10],
  ["global spend cap with model downgrade", { dailyBudgetUsd: 1, onExceedAction: "downgrade_model" }, 10],
  ["partner monthly cap", { onExceedAction: "block" }, 1],
  ["complexity-based downgrade below the cap", { dailyBudgetUsd: 10, tieredRoutingEnabled: true }, 10],
];

for (const [name, policy, partnerCap] of legacyActions) {
  test(`a v24 database with ${name} executes using the configured model`, async t => {
    const workspace = upgradedWorkspace(t, {
      partnerCap,
      policy: { ...policy, economyModelByPreset: { codex: ECONOMY_MODEL } },
    });
    await workspace.send();
    assert.deepEqual(workspace.attempts, [[workspace.primary.id, MODEL]]);
    assert.equal(workspace.requestApproval.mock.callCount(), 0);
    assert.equal(workspace.listRuntimeModels.mock.callCount(), 0);
    assert.deepEqual(workspace.store.audit.list({ category: "budget_guardrail" }), []);
    const { byAgent } = workspace.engine.handle("usage_summary", {});
    assert.equal(byAgent[workspace.agent.id].estimatedCostUsd, 2.25);
    assert.equal(byAgent[workspace.agent.id].inputTokens, 34);
  });
}

test("an old economy provider is ignored and an explicit backup model still handles a rate limit", async t => {
  const workspace = upgradedWorkspace(t, {
    policy: {
      dailyBudgetUsd: 1,
      onExceedAction: "downgrade_model",
      tieredRoutingEnabled: true,
      economyProviderId: ECONOMY_PROVIDER_ID,
      economyModelByPreset: { gemini: ECONOMY_MODEL },
    },
  });
  const { engine, store, primary, backup, attempts } = workspace;
  const { resolved } = engine.handle("system_assistant_settings_get", {});
  assert.equal(resolved.providerId, primary.id);

  workspace.simulatePrimaryRateLimit();
  const runId = await workspace.send();
  assert.deepEqual(attempts, [[primary.id, MODEL], [backup.id, BACKUP_MODEL]]);
  const switchEvent = store.db.prepare(
    "SELECT payload FROM events WHERE kind = 'runtime_failover' AND run_id = ?",
  ).get(runId);
  assert.ok(switchEvent);
  const { stage, fromProviderId, toProviderId } = JSON.parse(switchEvent.payload);
  assert.deepEqual([stage, fromProviderId, toProviderId], ["mid_run", primary.id, backup.id]);
  assert.equal(store.workspace.getAgent(workspace.agent.id).runtimeOverride.model, MODEL);
});

test("a v24 database expires pending budget approvals and keeps ordinary approvals and reviewed history", t => {
  const { engine, store, approvals: { pending, approved, unrelated, runId } } = upgradedWorkspace(t, {
    historicalApprovals: true,
  });
  assert.equal(store.migrationReport.fromVersion, 24);
  assert.ok(store.migrationReport.appliedVersions.includes(25));
  const findApproval = approvalId => engine.handle("approval_get", { approvalId });
  const expired = findApproval(pending.id);
  assert.equal(expired.actionKind, "budget_override");
  assert.equal(expired.status, "expired");
  assert.ok(expired.resolvedAt);
  assert.equal(findApproval(approved.id).status, "approved");
  assert.equal(findApproval(approved.id).decisionNote, "原决定");
  assert.equal(findApproval(unrelated.id).status, "pending");

  const resume = store.collectInterruptedRunResumeBrief(runId);
  assert.deepEqual(resume.expiredApprovals.map(approval => approval.title), [unrelated.title]);
  const persistedOldResume = {
    ...resume,
    expiredApprovals: [...resume.expiredApprovals, { title: pending.title, actionKind: "budget_override" }],
  };
  const context = buildInterruptedResumeTurnContext(persistedOldResume);
  assert.ok(context.includes(unrelated.title));
  assert.ok(!context.includes(pending.title));
});
