import assert from "node:assert/strict";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

test("retired matter-partner-intervention: followups stay on the sole primary partner in v32", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-partner-intervene-retired-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  engine.tickBackground = () => {};

  const org = engine.handle("organization_upsert", { name: "Superun" });
  const space = engine.handle("project_upsert", { orgId: org.id, name: "Superun iOS" });
  const partner = engine.handle("agent_upsert", { orgId: org.id, name: "唯一伙伴" });

  assert.throws(
    () => engine.handle("agent_upsert", { orgId: org.id, name: "运维专员" }),
    /唯一一位总伙伴/,
  );

  const matter = engine.handle("matter_create", {
    orgId: org.id,
    projectId: space.id,
    title: "App Store 重新提审",
    text: "推进 App Store 重新提审的最后 3 步收口",
  });
  assert.equal(matter.task.assigneeAgentId, partner.id);

  engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: "帮我把 Glow 发生产并验收两个协议页",
  });
  const followups = store.listFollowupsForMatter(matter.task.id, false);
  assert.equal(followups.length, 1);
  assert.equal(followups[0].assigneeAgentId, partner.id);
  assert.equal(followups[0].projectId, space.id);
});
