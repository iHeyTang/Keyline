import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

test("retired partner-matter-engine: partner_creation_action rejects and Spaces isolate workflows instead of specialist partners", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-partner-matter-retired-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  engine.tickBackground = () => {};
  t.after(() => {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const org = store.workspace.upsertOrganization({ name: "单伙伴工作区" });
  store.workspace.setActiveOrganizationId(org.id);
  const partner = store.workspace.upsertAgent({ orgId: org.id, name: "唯一伙伴" });

  // Creating multiple Spaces under the single partner works cleanly.
  const spaceA = engine.handle("project_upsert", { orgId: org.id, name: "日常待办空间" });
  const spaceB = engine.handle("project_upsert", { orgId: org.id, name: "研发空间" });
  assert.notEqual(spaceA.id, spaceB.id);

  const matter = engine.handle("matter_create", {
    orgId: org.id,
    projectId: spaceA.id,
    title: "整理今日待办",
    text: "整理今日待办清单",
  });
  assert.equal(matter.task.assigneeAgentId, partner.id);
  assert.equal(matter.task.projectId, spaceA.id);

  // Legacy partner_creation_action is cleanly rejected.
  await assert.rejects(
    () => engine.handle("partner_creation_action", { taskId: matter.task.id, revision: 1, action: "confirm" }),
    /唯一伙伴 \+ 空间/,
  );
  assert.equal(store.workspace.listAgents(false, org.id).length, 1);
});
