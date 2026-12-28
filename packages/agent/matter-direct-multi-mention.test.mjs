import assert from "node:assert/strict";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

test("retired matter-direct-multi-mention: single partner executes matters directly without multi-partner fan-out", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-multi-mention-retired-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  engine.tickBackground = () => {};
  engine.scheduleMatterOverviewCuration = () => {};
  engine.scheduleMatterTitleGeneration = () => {};

  const org = engine.handle("organization_upsert", { name: "Product Org" });
  const partner = engine.handle("agent_upsert", { orgId: org.id, name: "唯一伙伴" });
  assert.throws(
    () => engine.handle("agent_upsert", { orgId: org.id, name: "架构师" }),
    /唯一一位总伙伴/,
  );

  const space = engine.handle("project_upsert", { orgId: org.id, name: "Keyline Core" });
  const matter = engine.handle("matter_create", {
    orgId: org.id,
    projectId: space.id,
    text: "评估 SQLite WAL 并发性能",
  });
  assert.equal(matter.task.assigneeAgentId, partner.id);
  assert.equal(store.listSubtasksForMatter(matter.task.id, false).length, 0);
});
