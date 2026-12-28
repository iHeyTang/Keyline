import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  compactMobileBundle, mergeMobileWorkspaceBundle as merge, MobileWorkspaceBundleCache,
} from "./mobile-workspace-bundle.ts";

const cache = () => new MobileWorkspaceBundleCache(value => createHash("sha256").update(value).digest("base64url"));
const wire = value => JSON.parse(JSON.stringify(value));
const sample = () => ({
  organizations: [{ id: "o", name: "Studio", workspaceDir: "/excluded" }],
  activeOrgId: "o",
  projects: [{ id: "p", name: "Project", color: "#abcdef", archived: true, path: "/excluded" }],
  agents: [{ id: "a", name: "One", slug: "assistant", isSecretary: true, avatar: { icon: "star" }, systemPrompt: "excluded" }, { id: "b", name: "Two" }],
  secretaryAgentId: "a",
  channels: [{ id: "c", kind: "direct", primaryAgentId: "a", defaultCwd: "/excluded" }],
  matters: Array.from({ length: 80 }, (_, i) => ({
    task: {
      id: "t" + i, projectId: "p", title: "Task " + i, status: "completed", text: "Find me",
      ...(i === 0 ? { sourceRunId: "run-origin-0", automationSource: { kind: "schedule", ruleId: "sched-1" } } : {}),
      result: { text: "excluded".repeat(1500) }, previousAttempts: [{ error: "excluded" }],
      workingLedger: { goal: "excluded" }, workspacePath: "/excluded",
    },
    ...(i === 0 ? { userIntervened: true } : {}),
    lastViewedAt: 1, lastDeliveredAt: 2, latestDeliverable: { id: "artifact", kind: "artifact", name: " report" },
    disposition: "needs_action", matterPhase: "completed", bossSummary: "Done",
    workingLedger: { hidden: "excluded" }, activeWakeupWatches: [{
      watchId: "aw_1",
      label: "等待 MR 合并",
      status: "active",
      kind: "command_poll",
      convergenceMode: "any",
      command: "excluded",
      wakePrompt: "excluded",
      triggers: [
        { triggerId: "trg_1", role: "primary", kind: "command_poll", status: "active", label: "MR 轮询", configSummary: "excluded" },
        { triggerId: "trg_2", role: "progress", kind: "connector_event", status: "active", label: "飞书回执" },
      ],
    }],
  })),
  tools: [{ inputSchema: { body: "excluded" } }], allTasks: ["excluded"], documents: [{ content: "excluded" }],
  snapshot: { messages: ["excluded"] }, mailbox: ["excluded"],
  approvals: [{ id: "ask", actionKind: "confirm", options: [{ id: "yes", label: "Allow" }], detail: { target: "A" } }],
  liveRuns: [{ id: "run", phase: "thinking" }], activeRunCounts: { total: 1, byAgent: { a: 1 } },
  activeAsyncCommands: [{ jobId: "cmd", agentId: "a", command: "excluded", cwd: "/excluded", wakeOnComplete: true }],
  workspaceOffline: false, lastRecordAt: 123,
});

test("summary keeps mobile navigation, decisions and live badges without the desktop payload", () => {
  const original = sample();
  const summary = compactMobileBundle(original);
  assert.ok(!JSON.stringify(summary).includes("excluded"));
  assert.equal(summary.projects[0].color, "#abcdef");
  assert.equal(summary.agents[0].slug, "assistant");
  assert.equal(summary.agents[0].isSecretary, true);
  assert.deepEqual(summary.approvals, original.approvals);
  assert.deepEqual(summary.liveRuns, original.liveRuns);
  assert.deepEqual(summary.matters[0].latestDeliverable, original.matters[0].latestDeliverable);
  assert.equal(summary.matters[0].activeWakeupWatches[0].status, "active");
  assert.equal(summary.matters[0].activeWakeupWatches[0].triggers.length, 2);
  assert.equal(summary.matters[0].activeWakeupWatches[0].triggers[1].role, "progress");
  assert.equal(summary.matters[0].task.text, "Find me");
  assert.equal(summary.matters[0].task.sourceRunId, "run-origin-0");
  assert.deepEqual(summary.matters[0].task.automationSource, { kind: "schedule", ruleId: "sched-1" });
  assert.equal(summary.matters[0].userIntervened, true);
  assert.equal(summary.activeAsyncCommands[0].wakeOnComplete, true);
  assert.deepEqual(summary.agents[0].avatar, original.agents[0].avatar);
  assert.equal(summary.lastRecordAt, 123);
  assert.ok(original.matters[0].task.result.text);
  assert.ok(JSON.stringify(summary).length < JSON.stringify(original).length / 10);
});

test("the client reconstructs reorders, deletions, replacements, insertions and empty lists from its acknowledged base", () => {
  const store = cache();
  const initial = sample();
  const first = wire(store.respond(initial, undefined, "source"));
  assert.equal(first.mobileBase, undefined);
  assert.equal(first.activeOrgId, "o");
  assert.ok(first.mobileVersion.length <= 40);
  assert.equal(merge(undefined, first), first);
  const noop = wire(store.respond(initial, first.mobileVersion, "source"));
  assert.equal(merge(first, noop), first);
  assert.ok(JSON.stringify(noop).length < 200);
  initial.matters[0].task.result.text = "A changed detail";
  assert.deepEqual(store.respond(initial, first.mobileVersion, "source"), noop);
  const next = sample();
  next.matters = [next.matters[79], next.matters[0], { ...next.matters[1], lastViewedAt: 5 }, ...next.matters.slice(3, 79)];
  next.agents = [{ id: "c", name: "Three" }, next.agents[1]];
  next.activeRunCounts = { byAgent: {}, total: 0 };
  next.approvals = [];
  delete next.secretaryAgentId;
  const patch = wire(store.respond(next, first.mobileVersion, "source"));
  assert.equal(patch.mobileBase, first.mobileVersion);
  assert.equal(patch.mobileRows.matters[0], 79);
  assert.equal(patch.mobileRows.matters.filter(row => typeof row === "object").length, 1);
  assert.ok(JSON.stringify(patch).length < JSON.stringify(first).length / 10);
  assert.deepEqual(merge(first, patch), { ...compactMobileBundle(next), mobileVersion: patch.mobileVersion });
  assert.equal(merge(first, patch).matters[0], first.matters[79]);
  assert.equal(first.approvals.length, 1);
  assert.equal(first.secretaryAgentId, "a");
});

test("mismatched or missing bases, lost packets, changed scope, eviction and old hosts recover without stale rows", () => {
  const store = cache();
  const input = sample();
  const first = store.respond(input, undefined, "alice-host");
  input.projects = [];
  const lost = store.respond(input, first.mobileVersion, "alice-host");
  input.agents = [];
  const skipped = store.respond(input, lost.mobileVersion, "alice-host");
  assert.equal(merge(first, skipped), undefined);
  assert.equal(merge(undefined, skipped), undefined);
  const retried = store.respond(input, first.mobileVersion, "alice-host");
  assert.deepEqual(merge(first, retried), { ...compactMobileBundle(input), mobileVersion: retried.mobileVersion });
  assert.equal(merge(first, { ...retried, mobileRows: { agents: [1000] } }), undefined);
  assert.equal(merge(first, { ...retried, mobileRows: { projects: [null] } }), undefined);
  assert.equal(merge(first, { ...retried, activeOrgId: "other" }), undefined);
  assert.equal(store.respond(input, first.mobileVersion, "bob-host").mobileBase, undefined);
  assert.equal(store.respond({ ...input, activeOrgId: "other" }, first.mobileVersion, "alice-host").mobileBase, undefined);
  assert.equal(store.respond({ ...input, workspaceOffline: true }, first.mobileVersion, "alice-host").mobileBase, undefined);
  for (let i = 0; i < 20; i++) store.respond({ ...input, lastRecordAt: i }, undefined, "alice-host");
  assert.equal(store.respond(input, first.mobileVersion, "alice-host").mobileBase, undefined);
  const oldHost = { agents: [], activeOrgId: "legacy" };
  assert.equal(merge(first, oldHost), oldHost);
});
