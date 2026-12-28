import assert from "node:assert/strict";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

test("retired matter-owner-transfer: v32 single-partner mode removes ownerAgentId transfer and binds matters to the sole partner", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-owner-transfer-retired-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());
  engine.tickBackground = () => {};

  const org = engine.handle("organization_upsert", { name: "研发空间" });
  const partner = engine.handle("agent_upsert", { orgId: org.id, name: "唯一总伙伴" });

  assert.throws(
    () => engine.handle("agent_upsert", { orgId: org.id, name: "应用开发工程师" }),
    /唯一一位总伙伴/,
  );

  const space = engine.handle("project_upsert", { orgId: org.id, name: "研发产品" });
  const root = engine.handle("matter_create", {
    orgId: org.id,
    projectId: space.id,
    title: "智能体名称校验",
    text: "请补齐名称保存时的校验。",
  }).task;
  assert.equal(root.assigneeAgentId, partner.id);
  assert.equal(root.projectId, space.id);
  assert.equal("ownerAgentId" in root, false);

  await engine.handle("matter_instruct", { taskId: root.id, instruction: "已有名称不变时也能保存设置吗？" });
  const followups = store.listFollowupsForMatter(root.id, false);
  assert.equal(followups.length, 1);
  assert.equal(followups[0].assigneeAgentId, partner.id);
});
