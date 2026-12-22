import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

function fixture(t) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-maintenance-approval-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  const org = store.workspace.upsertOrganization({ name: "个人空间", activate: true });
  const agent = store.workspace.upsertAgent({ orgId: org.id, name: "维护伙伴" });
  const channel = store.workspace.ensureAgentDirectChannel(agent);
  const run = store.begin({ requestId: "maintenance-approval", channelId: channel.id, agentId: agent.id }, "准备维护授权");
  const grant = {
    runId: run.id,
    channelId: channel.id,
    agentId: agent.id,
    role: "leader",
    agent,
    externalTrustScope: "owner",
    piHostMode: "local",
  };
  const request = {
    flowId: "flow:issue-triage",
    ownerAgentId: agent.id,
    repositoryPath: dir,
    minimumIssueNumber: 24,
    allowedLabels: ["bug", "question"],
    repairLabels: ["bug"],
    testCommand: "grep -Fx fixed README.md",
    promptTemplate: "检查文档问题。",
  };
  const abort = new AbortController();
  onCleanup(() => abort.abort());
  const activeRun = { id: grant.runId, externalAbort: abort };
  t.mock.method(engine, "activeByRunId", (id) => id === grant.runId ? activeRun : undefined);

  async function openApproval() {
    const result = engine.requestRepositoryMaintenanceApproval(grant, request);
    result.catch(() => {});
    await new Promise((resolve) => setImmediate(resolve));
    const approvals = store.workspace.listApprovals({ channelId: channel.id, status: "pending" });
    if (!approvals.length) await result;
    assert.equal(approvals.length, 1);
    const [approval] = approvals;
    assert.equal(approval.actionKind, "schedule_write");
    assert.equal(approval.detail.approvalScope, "repository_maintenance");
    assert.equal(approval.detail.command, request.testCommand);
    return { approvalId: approval.id, result };
  }

  return { engine, store, request, orgId: org.id, grant, openApproval };
}

function draftFixture(t) {
  const setup = fixture(t);
  const { engine, request, orgId } = setup;
  const apply = t.mock.fn(() => ({ id: request.flowId }));
  t.mock.method(engine.repositoryDelivery, "prepareMaintenanceApproval", (input, activeOrgId) => {
    assert.deepEqual(input, request);
    assert.equal(activeOrgId, orgId);
    return {
      summary: "维护 iHeyTang/Keyline 的 main。",
      detail: { cwd: request.repositoryPath, command: request.testCommand, toolInput: request.promptTemplate },
      apply,
    };
  });
  return { ...setup, apply };
}

function ruleFixture(t) {
  const setup = fixture(t);
  const { engine, store, request, orgId } = setup;
  const project = store.workspace.upsertProject({ orgId, name: "Keyline", defaultCwd: request.repositoryPath });
  const previousAgent = store.workspace.upsertAgent({ orgId, name: "原分诊伙伴" });
  const rule = store.signalFlows.upsertFlow({
    id: request.flowId,
    orgId,
    projectId: project.id,
    title: "Keyline · 新 Issue 分诊",
    description: "保留原有分诊规则",
    source: {
      kind: "github_repo", endpointId: "endpoint:github", repo: "iHeyTang/Keyline",
      events: ["issues_opened"], seedExisting: false, ignoreSelf: true, pollIntervalSec: 240,
    },
    target: {
      kind: "wake_or_create_matter", projectId: project.id, ownerAgentId: previousAgent.id,
      promptTemplate: "原分诊说明", titleTemplate: "处理新 Issue", wakeInstructionTemplate: "补充处理进展",
    },
    filter: {
      excludePattern: "skip",
      fieldPredicates: [
        { field: "payload.issueNumber", op: "gt", value: 10 },
        { field: "payload.state", op: "eq", value: "open" },
      ],
    },
    governor: { dedupMode: "on_change_update_linked", batchWindowSec: 30, dailyDispatchLimit: 8 },
    effectPolicy: { defaultWriteMode: "block_for_approval" },
  });
  store.signalFlows.recordPollState(rule.id, { polledAt: Date.now(), cursor: "before-preview", seeded: true });
  const readRule = () => store.signalFlows.getFlow(rule.id);
  const readGrant = () => store.signalFlows.deliveryEntry("rule", rule.id);
  const before = readRule();
  let principal = "github-actor:original";
  const maintenanceScope = {
    repository: before.source.repo, baseBranch: "main", revision: "maintenance-scope-v1",
    approvalSummary: "仅维护既有 Markdown 文档。",
  };
  t.mock.method(engine.repositoryDelivery, "maintenancePolicy", () => maintenanceScope);
  // Use the real preparation and save logic without a connected GitHub account or macOS sandbox.
  t.mock.method(engine.repositoryDelivery, "binding", ({ target }) => ({
    principal, maintenanceScope, projectId: project.id, owner: target.ownerAgentId, login: "fixture-owner",
    agent: store.workspace.findAgent(target.ownerAgentId),
  }));
  const replacePrincipal = () => { principal = "github-actor:replacement"; };
  return { ...setup, before, readRule, readGrant, replacePrincipal };
}

test("only the desktop confirmation applies the reviewed maintenance grant, once", async (t) => {
  const { engine, store, request, apply, openApproval } = draftFixture(t);
  const { approvalId, result } = await openApproval();
  const method = "signal_flow_delivery_confirm_approval";
  const decision = { approvalId, status: "approved", chosenOptionId: "confirm" };
  assert.equal(apply.mock.callCount(), 0);

  await assert.rejects(async () => engine.handle(method, decision));
  await assert.rejects(async () => engine.handle("approval_resolve", decision));
  await assert.rejects(engine.handleInboundCloudRpc({ method, args: decision }));
  await assert.rejects(engine.handleInboundCloudRpc({ method: "approval_resolve", args: decision }));
  await assert.rejects(async () => engine.resolveApprovalWithSideEffects({ ...decision, source: "mobile" }));
  await assert.rejects(async () => engine.handleDesktopRpc(method, { ...decision, chosenOptionId: "reject" }));
  assert.equal(store.workspace.getApproval(approvalId).status, "pending");
  assert.equal(apply.mock.callCount(), 0);

  await engine.handleDesktopRpc(method, decision);
  const saved = await result;
  assert.equal(saved.saved, true);
  assert.equal(saved.flowId, request.flowId);
  assert.equal(saved.approvalId, approvalId);
  assert.equal(store.workspace.getApproval(approvalId).status, "approved");
  assert.equal(apply.mock.callCount(), 1);

  await assert.rejects(async () => engine.handleDesktopRpc(method, decision));
  assert.equal(apply.mock.callCount(), 1);
});

test("rejecting the desktop maintenance review leaves the rule and grant untouched", async (t) => {
  const { engine, store, apply, openApproval } = draftFixture(t);
  const { approvalId, result } = await openApproval();

  await engine.handleDesktopRpc("signal_flow_delivery_confirm_approval", {
    approvalId, status: "rejected", chosenOptionId: "reject",
  });

  assert.equal((await result).saved, false);
  assert.equal(store.workspace.getApproval(approvalId).status, "rejected");
  assert.equal(apply.mock.callCount(), 0);
});

test("only the local desktop can approve updating an existing PR after its regression passes", async (t) => {
  const { engine, store, request, orgId, grant } = fixture(t);
  const apply = t.mock.fn();
  t.mock.method(engine.repositoryDelivery, "prepareRebaselineApproval", async (flowId, organization, issue, pr) => {
    assert.deepEqual([flowId, organization, issue, pr], [request.flowId, orgId, 7, 9]);
    return { summary: "原 Issue #7，原 PR #9", detail: { cwd: request.repositoryPath }, apply };
  });
  const input = { flowId: request.flowId, issueNumber: 7, prNumber: 9 };
  const result = engine.requestRepositoryRebaselineApproval(grant, input);
  result.catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  const [approval] = store.workspace.listApprovals({ channelId: grant.channelId, status: "pending" });
  assert.equal(approval.detail.approvalScope, "repository_maintenance");
  assert.equal(approval.title, "更新原 PR 的修复分支");
  assert.equal(apply.mock.callCount(), 0);
  const decision = { approvalId: approval.id, status: "approved", chosenOptionId: "confirm" };
  await assert.rejects(engine.handleInboundCloudRpc({ method: "signal_flow_delivery_confirm_approval", args: decision }));
  await assert.rejects(async () => engine.resolveApprovalWithSideEffects({ ...decision, source: "mobile" }));
  assert.equal(apply.mock.callCount(), 0);
  await engine.handleDesktopRpc("signal_flow_delivery_confirm_approval", decision);
  assert.deepEqual(await result, { approved: true, approvalId: approval.id, ...input });
  assert.equal(apply.mock.callCount(), 1);
});

test("maintenance preview leaves the rule untouched and the reviewed save preserves its scope and poll cursor", (t) => {
  const { engine, store, request, orgId, before, readRule, readGrant } = ruleFixture(t);
  const review = engine.repositoryDelivery.prepareMaintenanceApproval(request, orgId);
  assert.deepEqual(readRule(), before);
  assert.equal(readGrant(), undefined);
  assert.match(review.summary, /fixture-owner · iHeyTang\/Keyline · main/);
  assert.deepEqual(review.detail, {
    cwd: realpathSync(request.repositoryPath), command: request.testCommand, toolInput: request.promptTemplate,
  });

  store.signalFlows.recordPollState(before.id, { polledAt: Date.now(), cursor: "after-preview", seeded: true });
  const afterPoll = readRule();
  const saved = review.apply();
  assert.deepEqual(readRule(), saved);
  assert.deepEqual(saved, {
    ...afterPoll,
    source: { ...before.source, seedExisting: true, ignoreSelf: false },
    target: { ...before.target, ownerAgentId: request.ownerAgentId, promptTemplate: request.promptTemplate },
    filter: {
      ...before.filter,
      fieldPredicates: [before.filter.fieldPredicates[1], { field: "payload.issueNumber", op: "gt", value: 24 }],
    },
    governor: { ...before.governor, batchWindowSec: 0, dedupMode: "once_per_entity" },
    effectPolicy: { defaultWriteMode: "stage_for_review" },
    updatedAt: saved.updatedAt,
  });
  const authorization = readGrant();
  assert.equal(authorization.owner, request.ownerAgentId);
  assert.equal(authorization.policy.baseBranch, "main");
  assert.equal(authorization.policy.testCommand, request.testCommand);
  assert.deepEqual(authorization.policy.maintenance, {
    repositoryPath: realpathSync(request.repositoryPath), minimumIssueNumber: request.minimumIssueNumber,
  });
});

test("a changed rule or GitHub account blocks desktop confirmation and the review can still be rejected", async (t) => {
  for (const change of ["rule", "account"]) {
    await t.test(change, async (t) => {
      const { engine, store, before, openApproval, readRule, readGrant, replacePrincipal } = ruleFixture(t);
      const { approvalId, result } = await openApproval();
      assert.deepEqual(readRule(), before);
      assert.equal(readGrant(), undefined);

      if (change === "rule") store.signalFlows.upsertFlow({ ...before, title: "更新后的分诊规则" });
      else replacePrincipal();
      const latest = readRule();
      const method = "signal_flow_delivery_confirm_approval";
      assert.throws(() => engine.handleDesktopRpc(method, {
        approvalId, status: "approved", chosenOptionId: "confirm",
      }), /授权范围已变化/);
      assert.equal(store.workspace.getApproval(approvalId).status, "pending");
      assert.deepEqual(readRule(), latest);
      assert.equal(readGrant(), undefined);

      engine.handleDesktopRpc(method, { approvalId, status: "rejected", chosenOptionId: "reject" });
      assert.equal((await result).saved, false);
      assert.equal(store.workspace.getApproval(approvalId).status, "rejected");
      assert.deepEqual(readRule(), latest);
      assert.equal(readGrant(), undefined);
    });
  }
});
