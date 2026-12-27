import assert from "node:assert/strict";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

test("retired multi-partner self-organizing collab: single partner enforces one-partner-per-org and cross-engine reviews", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-matter-relay-retired-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  engine.tickBackground = () => {};

  const org = engine.handle("organization_upsert", { name: "Single Partner Org" });
  const partner = engine.handle("agent_upsert", {
    orgId: org.id,
    name: "总伙伴",
    description: "统筹研发、复核与交付",
  });

  // Multi-specialist squad creation is retired in v32.
  assert.throws(
    () => engine.handle("agent_upsert", { orgId: org.id, name: "独立代码审查专员" }),
    /唯一一位总伙伴/,
  );

  // Cross-engine review replaces multi-partner handoffs without reviewer_agent_id.
  const matter = engine.handle("matter_create", {
    orgId: org.id,
    title: "推送服务重构与跨引擎复核",
    text: "完成推送服务重构并执行跨引擎复核",
  });
  const review = store.workspace.createReview({
    taskId: matter.task.id,
    reviewerRuntimeProviderId: "rt:claude",
    reviewerModel: "claude-sonnet-4",
    reviewerLabel: "Claude Code · claude-sonnet-4",
  });
  assert.equal(matter.task.assigneeAgentId, partner.id);
  assert.equal(review.reviewerRuntimeProviderId, "rt:claude");
  assert.equal(review.reviewerLabel, "Claude Code · claude-sonnet-4");
});
