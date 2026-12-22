import assert from "node:assert/strict";
import test from "node:test";
import { RepositoryDeliveryFlow } from "./repository-delivery-flow.ts";
import { ruleRevision } from "./delivery-lifecycle.ts";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const mergeSha = "c".repeat(40);
const snapshot = { headSha, baseSha };
const verified = { ...snapshot, state: "ready", runId: 1, runAttempt: 2 };
const merged = { ...snapshot, state: "merged", mergeSha };

function fixture(replies) {
  const calls = [];
  const saved = [];
  const flow = new RepositoryDeliveryFlow({}, () => {}, () => {});
  flow.current = () => ({ policy: { maintenance: true } });
  flow.call = async (job, op) => {
    calls.push(op);
    const reply = replies[op]?.shift();
    assert.ok(reply, "unexpected operation: " + op);
    if (reply instanceof Error) throw reply;
    return reply;
  };
  flow.life.save = (job, status, message) => {
    Object.assign(job, { status, message });
    saved.push(structuredClone(job));
  };
  const job = { headSha, startSha: baseSha, maintenanceStartedAt: Date.now(), step: "maintenance_check" };
  return { calls, saved, flow, job };
}

test("persists the exact CI attempt before merging and the confirmed comment before closing", async () => {
  const { calls, flow, saved, job } = fixture({
    maintenance_check: [{ ...snapshot, state: "waiting" }, verified],
    maintenance_merge: [merged],
    maintenance_comment: [{ state: "commented", commentId: 7 }],
    maintenance_close: [{ state: "closed", commentId: 7 }],
  });
  await flow.advanceMaintenance(job);
  assert.deepEqual(calls, ["maintenance_check"]);
  assert.ok(job.nextCheck > Date.now());
  await flow.advanceMaintenance(job);
  assert.deepEqual(calls, ["maintenance_check", "maintenance_check", "maintenance_merge", "maintenance_comment", "maintenance_close"]);
  assert.equal(saved.find(entry => entry.step === "maintenance_merge").runAttempt, 2);
  assert.equal(saved.find(entry => entry.step === "maintenance_comment").mergeSha, mergeSha);
  assert.equal(saved.find(entry => entry.step === "maintenance_close").commentId, 7);
  assert.equal(job.status, "done");
  assert.equal(job.localSyncPending, true);
});

test("checks cannot inherit a changed base or a merge that preceded the automatic decision", async () => {
  for (const response of [merged, { ...verified, baseSha: headSha }, { ...snapshot, state: "blocked", reason: "CI skipped" }]) {
    const { calls, flow, job } = fixture({ maintenance_check: [response] });
    await assert.rejects(flow.advanceMaintenance(job));
    assert.deepEqual(calls, ["maintenance_check"]);
  }
});

test("revalidates the CI attempt when GitHub starts a new run before merge", async () => {
  const next = { ...verified, runAttempt: 3 };
  const { flow, job, saved } = fixture({
    maintenance_check: [verified, next],
    maintenance_merge: [{ ...snapshot, state: "waiting" }, merged],
    maintenance_comment: [{ state: "commented", commentId: 7 }],
    maintenance_close: [{ state: "closed", commentId: 7 }],
  });
  await flow.advanceMaintenance(job);
  assert.equal(job.step, "maintenance_check");
  await flow.advanceMaintenance(job);
  assert.deepEqual(saved.filter(entry => entry.step === "maintenance_merge").map(entry => entry.runAttempt), [2, 3]);
  assert.equal(job.status, "done");
});

test("continues with the unconfirmed operation after a lost response and keeps the Issue open until comment recovery", async () => {
  const { calls, saved, job, flow } = fixture({
    maintenance_check: [verified],
    maintenance_merge: [new Error("lost merge response"), merged],
    maintenance_comment: [new Error("lost comment response"), { state: "commented", commentId: 7 }],
    maintenance_close: [{ state: "closed", commentId: 7 }],
  });
  await flow.advanceMaintenance(job);
  const afterMerge = saved.at(-1);
  assert.equal(afterMerge.step, "maintenance_merge");
  assert.equal(afterMerge.runId, 1);
  await flow.advanceMaintenance(afterMerge);
  const afterComment = saved.at(-1);
  assert.equal(afterComment.step, "maintenance_comment");
  assert.equal(afterComment.mergeSha, mergeSha);
  assert.equal(calls.includes("maintenance_close"), false);
  await flow.advanceMaintenance(afterComment);
  assert.equal(afterComment.status, "done");
  assert.deepEqual(calls, ["maintenance_check", "maintenance_merge", "maintenance_merge", "maintenance_comment", "maintenance_comment", "maintenance_close"]);
});

test("dispatch uses the stable Issue ID across grants and blocks pre-grant issues", () => {
  const priorJobs = new Map();
  const created = [];
  const repo = "iHeyTang/Keyline";
  const policy = { allowedLabels: ["bug"], repairLabels: ["bug"], maintenance: { minimumIssueNumber: 5 } };
  const sameRule = { id: "flow-1", orgId: "org-1", enabled: true, source: { kind: "github_repo", endpointId: "github-1" } };
  let grant = { id: "grant-1", principal: "a", policy, since: Date.parse("2026-12-22T00:00:00Z") };
  const store = {
    orgWorkspaceRoot: () => process.cwd(),
    workspace: { ensureAgentDirectChannel: () => ({ id: "private" }) },
    signalFlows: { deliveryEntry: (_kind, id) => priorJobs.get(id) },
    createBackgroundTask(record) {
      created.push(record);
      return { id: "task-1", title: record.title };
    },
  };
  const flow = new RepositoryDeliveryFlow(store, () => {}, () => {});
  flow.rule = () => grant;
  flow.scope = () => sameRule;
  flow.binding = () => ({ repo, orgId: sameRule.orgId, projectId: "project-1", agent: { id: "agent-1" }, principal: "a" });
  flow.life.save = job => priorJobs.set(job.id, job);
  const signal = {
    sourceId: sameRule.id, sourceKind: "github_repo", entityKey: `github:${repo}:issue:900`,
    occurredAt: Date.parse("2026-12-22T00:01:00Z"), originRef: { endpointId: "github-1" },
    payload: { repo, eventType: "issues_opened", state: "open", issueNumber: 7,
      issueId: "900", issueCreatedAt: "2026-12-22T00:01:00Z", title: "A synthetic docs regression" },
  };
  assert.throws(() => flow.dispatch(sameRule, signal), /规则已修改/);
  grant = { ...grant, revision: ruleRevision(sameRule) };
  assert.throws(() => flow.dispatch(sameRule, { ...signal, payload: { ...signal.payload, issueNumber: 5 } }), /授权水位/);
  const result = flow.dispatch(sameRule, signal);
  grant = { ...grant, id: "new-grant" };
  assert.equal(flow.dispatch(sameRule, signal).taskId, result.taskId);
  assert.equal(created.length, 1);
  assert.match([...priorJobs.values()][0].branch, /^feat\/issue-7-/);
});

test("recovers the original blocked label step only when the current authorization and provider can be validated", async () => {
  const flow = new RepositoryDeliveryFlow({}, () => {}, () => {});
  const job = { id: "0123456789ab-job", issueId: "900", taskId: "task-7", repo: "iHeyTang/Keyline",
    number: 7, branch: "feat/issue-7-0123456789ab", status: "blocked", step: "label" };
  let recovery;
  flow.life.start = (_checkReview, resume) => { recovery = resume; };
  const resumed = [];
  flow.life.lock = async (_job, advance) => advance(new AbortController().signal);
  flow.advance = async original => { resumed.push(original); };
  flow.start();
  assert.equal(recovery.message, "请使用此 Issue 专用的修复分支和独立的目标分支。");

  flow.current = () => { throw new Error("approved provider not ready"); };
  await recovery.resume(job);
  flow.current = () => ({ policy: { autoPr: true } });
  await recovery.resume(job);
  flow.current = () => ({ policy: { maintenance: true } });
  await recovery.resume({ ...job, step: "prepare" });
  await recovery.resume({ ...job, branch: "feat/issue-8-0123456789ab" });
  await recovery.resume({ ...job, issueId: undefined });
  assert.deepEqual(resumed, []);

  await recovery.resume(job);
  assert.deepEqual(resumed, [job]);
});
