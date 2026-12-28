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
const newBaseSha = "d".repeat(40);
const newHeadSha = "e".repeat(40);
const drift = { ...snapshot, state: "baseline_changed", newBaseSha };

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

test("an advanced main clears the old CI and leaves the original PR waiting for approval", async () => {
  for (const step of ["maintenance_check", "maintenance_merge"]) {
    const { flow, calls, job } = fixture({ [step]: [drift] });
    Object.assign(job, { step, runId: 12, runAttempt: 1, prNumber: 9 });
    await flow.advanceMaintenance(job);
    assert.deepEqual(calls, [step]);
    assert.equal(job.step, "maintenance_check");
    assert.equal(job.prNumber, 9);
    assert.equal(job.headSha, headSha);
    assert.equal(job.startSha, baseSha);
    assert.equal(job.nextCheck, undefined);
    assert.equal(job.runId, undefined);
    assert.equal(job.runAttempt, undefined);
    assert.equal(job.approvedRebaseline, undefined);
  }
});

test("rebaseline approval binds the locally verified candidate to the existing Issue and PR", async () => {
  const { flow, calls, job } = fixture({ maintenance_check: [drift] });
  Object.assign(job, {
    id: "job-7", number: 7, status: "blocked", repo: "iHeyTang/Keyline", prNumber: 9,
    prUrl: "https://github.com/iHeyTang/Keyline/pull/9", branch: "feat/issue-7-job",
    verifiedFiles: ["README.md"],
  });
  let live = job;
  flow.store.signalFlows = { deliveryJobs: () => [job], deliveryEntry: () => live };
  flow.scope = () => {};
  flow.life.lock = async (_, callback) => callback(new AbortController().signal);
  flow.current = () => ({
    workspace: {}, policy: { maintenance: true, testCommand: "fixture", baseBranch: "main" },
    maintenanceScope: { actions: ["maintenance_rebaseline"] },
    origin: "https://github.com", repo: job.repo, principal: "approved",
  });
  flow.prepareRebaselineCandidate = async (_, remote, base, head, latest, files, command) => {
    assert.deepEqual([remote, base, head, latest, files, command],
      ["https://github.com/iHeyTang/Keyline.git", baseSha, headSha, newBaseSha, ["README.md"], "fixture"]);
    return newHeadSha;
  };
  const draft = await flow.prepareRebaselineApproval("flow", "org", 7, 9);
  assert.match(draft.summary, /Issue #7 · 原 PR #9/);
  assert.deepEqual(calls, ["maintenance_check"]);
  assert.equal(job.approvedRebaseline, undefined);

  live = { ...job, headSha: mergeSha };
  assert.throws(draft.apply, /维护记录或 GitHub 插件已变化/);
  live = job;
  draft.apply();
  assert.equal(job.step, "maintenance_rebaseline");
  assert.deepEqual(job.approvedRebaseline, { newBaseSha, newHeadSha });
  assert.deepEqual(calls, ["maintenance_check"]);
});

test("an approved rebaseline resumes the exact update after a lost receipt and waits for fresh CI", async () => {
  const { flow, calls, saved, job } = fixture({
    maintenance_rebaseline: [new Error("lost push receipt"), { state: "rebaselined", headSha: newHeadSha, baseSha: newBaseSha }],
    maintenance_check: [{ state: "waiting", headSha: newHeadSha, baseSha: newBaseSha }],
  });
  Object.assign(job, { step: "maintenance_rebaseline", approvedRebaseline: { newBaseSha, newHeadSha }, runId: 12, runAttempt: 1 });
  await flow.advanceMaintenance(job);
  const afterInterruption = saved.at(-1);
  assert.deepEqual(afterInterruption.approvedRebaseline, { newBaseSha, newHeadSha });
  await flow.advanceMaintenance(afterInterruption);
  const newSnapshot = saved.at(-1);
  assert.equal(newSnapshot.startSha, newBaseSha);
  assert.equal(newSnapshot.headSha, newHeadSha);
  assert.equal(newSnapshot.runId, undefined);
  assert.equal(newSnapshot.runAttempt, undefined);
  assert.equal(newSnapshot.approvedRebaseline, undefined);
  await flow.advanceMaintenance(newSnapshot);
  assert.deepEqual(calls, ["maintenance_rebaseline", "maintenance_rebaseline", "maintenance_check"]);
});

test("a newer main supersedes a pending approved branch update", async () => {
  const { flow, job, calls } = fixture({ maintenance_rebaseline: [{ ...snapshot, state: "superseded" }] });
  Object.assign(job, { step: "maintenance_rebaseline", approvedRebaseline: { newBaseSha, newHeadSha } });
  await flow.advanceMaintenance(job);
  assert.deepEqual(calls, ["maintenance_rebaseline"]);
  assert.equal(job.step, "maintenance_check");
  assert.equal(job.approvedRebaseline, undefined);
  assert.equal(job.startSha, baseSha);
  assert.equal(job.headSha, headSha);
  assert.equal(job.nextCheck, undefined);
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
  flow.binding = () => ({ repo, orgId: sameRule.orgId, projectId: "project-1", agent: { id: "agent-1" },
    principal: "a", maintenanceScope: { branchPrefix: "feat/issue-" } });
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
  flow.current = () => ({ policy: { maintenance: true }, maintenanceScope: { actions: ["label"], branchPrefix: "feat/issue-" } });
  await recovery.resume({ ...job, step: "prepare" });
  await recovery.resume({ ...job, branch: "feat/issue-8-0123456789ab" });
  await recovery.resume({ ...job, issueId: undefined });
  assert.deepEqual(resumed, []);

  await recovery.resume(job);
  assert.deepEqual(resumed, [job]);
});
