import assert from "node:assert/strict";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

test("retired multi-partner handoff-brief: v32 single-partner workspace rejects extra peer agents", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-handoff-retired-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  engine.tickBackground = () => {};

  const org = engine.handle("organization_upsert", { name: "交接测试" });
  const partner = engine.handle("agent_upsert", { orgId: org.id, name: "唯一总伙伴" });
  assert.throws(
    () => engine.handle("agent_upsert", { orgId: org.id, name: "乙" }),
    /唯一一位总伙伴/,
  );

  const root = engine.handle("matter_create", {
    title: "账目核查",
    text: "只能核查，不要修改。",
    orgId: org.id,
  }).task;
  assert.equal(root.assigneeAgentId, partner.id);
  assert.equal(store.workspace.listAgents(false, org.id).length, 1);
});
