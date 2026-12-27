import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

test("retired partner-creation continuation: single partner handles followups in v32 without spawning extra partners", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-partner-continuation-retired-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  engine.tickBackground = () => ({ needsConnection: false });
  t.after(() => {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const org = store.workspace.upsertOrganization({ name: "单伙伴接续空间" });
  store.workspace.setActiveOrganizationId(org.id);
  const partner = store.workspace.upsertAgent({ orgId: org.id, name: "总伙伴" });

  // Creating a second partner is rejected.
  assert.throws(
    () => store.workspace.upsertAgent({ orgId: org.id, name: "闪豆" }),
    /唯一一位总伙伴/,
  );

  // Follow-ups in a Matter always continue on the workspace's sole primary partner.
  const matter = engine.handle("matter_create", {
    orgId: org.id,
    title: "购物清单整理",
    text: "帮我整理牛奶和水果",
  });
  assert.equal(matter.task.assigneeAgentId, partner.id);

  await engine.handle("matter_instruct", { taskId: matter.task.id, instruction: "再加一包酸奶" });
  const followups = store.background.listFollowupsForMatter(matter.task.id);
  assert.equal(followups.length, 1);
  assert.equal(followups[0].assigneeAgentId, partner.id);
  assert.equal(store.workspace.listAgents(false, org.id).length, 1);
});
