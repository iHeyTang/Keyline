import assert from "node:assert/strict";
import test from "node:test";
import { createCloseoutSimulation } from "./issue-closeout-simulation.mjs";

const actorId = "closeout-bot";
const marker = "<!-- keyline-closeout owner/repo#7@a1b2c3d -->";
const candidate = {
  number: 7,
  id: 1234,
  status: "ready",
  approvedAt: "2026-12-21T01:00:00.000Z",
  marker,
  reply: `Fixed and verified on macOS.\n\n${marker}`,
};

function createSimulation(issue = {}, faults) {
  return createCloseoutSimulation({
    actorId,
    issues: [{ number: 7, id: 1234, state: "OPEN", comments: [], ...issue }],
    faults,
  });
}

test("a non-ready issue stays untouched", async () => {
  const simulation = createSimulation();
  const before = simulation.inspect(7);
  assert.deepEqual(await simulation.run({ ...candidate, status: "blocked" }), {
    status: "skipped", reason: "not-ready", number: 7, steps: [],
  });
  assert.deepEqual(simulation.inspect(7), before);
});

test("an approved issue closes as completed after the simulated reply is read back", async () => {
  const simulation = createSimulation();
  assert.deepEqual(await simulation.run(candidate), {
    status: "closed", reason: "confirmed-closure", number: 7,
    steps: ["read-issue", "post-reply", "read-reply", "close-issue", "read-closed-issue"],
  });
  const issue = simulation.inspect(7);
  assert.equal(issue.state, "CLOSED");
  assert.equal(issue.closedBy, actorId);
  assert.equal(issue.closedReason, "completed");
  assert.equal(issue.comments.length, 1);
  assert.equal(issue.comments[0].authorId, actorId);
  assert.equal(issue.comments[0].body, candidate.reply);
});

test("concurrent runs on the same issue write one reply and close once", async () => {
  const simulation = createSimulation();
  const runs = await Promise.all(Array.from({ length: 4 }, () => simulation.run(candidate)));
  assert.deepEqual(runs.map(({ status }) => status), [
    "closed", "already-completed", "already-completed", "already-completed",
  ]);
  assert.equal(runs.flatMap(({ steps }) => steps).filter((step) => step === "close-issue").length, 1);
  assert.equal(simulation.inspect(7).comments.length, 1);
});

test("a different approved reply does not claim the previous close", async () => {
  const simulation = createSimulation();
  assert.equal((await simulation.run(candidate)).status, "closed");
  const before = simulation.inspect(7);
  const newMarker = marker.replace("a1b2c3d", "d4e5f6a");
  const result = await simulation.run({
    ...candidate, marker: newMarker, reply: candidate.reply.replace(marker, newMarker),
  });
  assert.deepEqual([result.status, result.reason], ["skipped", "unverified-closure"]);
  assert.deepEqual(simulation.inspect(7), before);
});

test("closed issues without a simulated close record and reopened issues stay untouched", async (t) => {
  const existingReply = {
    id: 101,
    authorId: actorId,
    body: candidate.reply,
    createdAt: "2026-12-21T01:00:00.001Z",
  };
  for (const [name, fields, reason] of [
    ["closed by someone else", { state: "CLOSED", closedBy: "maintainer" }, "unverified-closure"],
    ["closed manually by the same actor", { state: "CLOSED", closedBy: actorId }, "unverified-closure"],
    ["reopened", { reopenedAt: "2026-12-21T01:10:00.000Z" }, "reopened"],
  ]) {
    await t.test(name, async () => {
      const simulation = createSimulation({ closedReason: "completed", comments: [existingReply], ...fields });
      const before = simulation.inspect(7);
      const result = await simulation.run(candidate);
      assert.deepEqual([result.status, result.reason], ["skipped", reason]);
      assert.deepEqual(simulation.inspect(7), before);
    });
  }
});

test("new or edited feedback after approval blocks the reply and close", async (t) => {
  const feedback = [
    { createdAt: "2026-12-21T01:10:00.000Z" },
    { createdAt: "2026-12-21T00:15:00.000Z", updatedAt: "2026-12-21T01:10:00.000Z" },
  ];
  for (const fields of feedback) {
    await t.test(fields.updatedAt ? "edited comment" : "new comment", async () => {
      const comments = [{ id: 101, authorId: "reporter", body: "I still see it.", ...fields }];
      const simulation = createSimulation({ comments });
      const result = await simulation.run(candidate);
      assert.deepEqual([result.status, result.reason], ["skipped", "feedback-after-approval"]);
      assert.deepEqual(simulation.inspect(7).comments, comments);
      assert.equal(simulation.inspect(7).state, "OPEN");
    });
  }
});

test("a copied reply needs a reply from the expected actor before closing", async () => {
  const copied = {
    id: 101, authorId: "other-user", body: candidate.reply, createdAt: "2026-12-21T00:50:00.000Z",
  };
  const simulation = createSimulation({ comments: [copied] });
  const result = await simulation.run(candidate);
  assert.equal(result.status, "closed");
  assert.ok(result.steps.includes("post-reply"));
  const { comments } = simulation.inspect(7);
  assert.equal(comments.length, 2);
  assert.deepEqual(comments[0], copied);
  assert.equal(comments[1].authorId, actorId);
});

test("a copied reply posted after approval is new feedback", async () => {
  const comments = [
    { id: 101, authorId: "other-user", body: candidate.reply, createdAt: "2026-12-21T01:10:00.000Z" },
  ];
  const simulation = createSimulation({ comments });
  const result = await simulation.run(candidate);
  assert.deepEqual([result.status, result.reason], ["skipped", "feedback-after-approval"]);
  assert.equal(simulation.inspect(7).state, "OPEN");
  assert.deepEqual(simulation.inspect(7).comments, comments);
});

test("missing approval and an incorrect stable issue ID prevent mutations", async () => {
  const simulation = createSimulation();
  const before = simulation.inspect(7);
  assert.equal((await simulation.run({ ...candidate, id: 9999 })).reason, "issue-identity-mismatch");
  assert.equal((await simulation.run({ ...candidate, approvedAt: null })).reason, "invalid-approval");
  assert.deepEqual(simulation.inspect(7), before);
});

test("lost responses and close failures recover on retry without a duplicate reply", async (t) => {
  for (const [fault, reason, state, retryStatus, retrySteps] of [
    ["commentResponseLost", "comment-response-lost", "OPEN", "closed",
      ["read-issue", "read-reply", "close-issue", "read-closed-issue"]],
    ["closeBeforeApply", "close-failed-before-apply", "OPEN", "closed",
      ["read-issue", "read-reply", "close-issue", "read-closed-issue"]],
    ["replyReadbackUnavailable", "reply-readback-failed", "OPEN", "closed",
      ["read-issue", "read-reply", "close-issue", "read-closed-issue"]],
    ["closeResponseLost", "close-response-lost", "CLOSED", "already-completed",
      ["read-issue", "read-closed-issue"]],
  ]) {
    await t.test(fault, async () => {
      const simulation = createSimulation({}, { [fault]: 1 });
      const first = await simulation.run(candidate);
      assert.deepEqual([first.status, first.reason], ["retryable-error", reason]);
      const before = simulation.inspect(7);
      assert.equal(before.state, state);
      assert.equal(before.comments.length, 1);
      if (fault === "replyReadbackUnavailable") assert.ok(!first.steps.includes("close-issue"));
      const retry = await simulation.run(candidate);
      assert.equal(retry.status, retryStatus);
      assert.deepEqual(retry.steps, retrySteps);
      assert.equal(simulation.inspect(7).state, "CLOSED");
      assert.deepEqual(simulation.inspect(7).comments, before.comments);
    });
  }
});

test("a different reply for the same delivery after a failed close needs review", async () => {
  const simulation = createSimulation({}, { closeBeforeApply: 1 });
  assert.equal((await simulation.run(candidate)).status, "retryable-error");
  const changed = { ...candidate, reply: `Corrected reply.\n\n${marker}` };
  assert.equal((await simulation.run(changed)).reason, "conflicting-reply");
  const issue = simulation.inspect(7);
  assert.equal(issue.state, "OPEN");
  assert.equal(issue.comments.length, 1);
});
