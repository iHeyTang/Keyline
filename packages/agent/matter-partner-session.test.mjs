import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import {
  extractMatterRelayInfoFromMail,
  findRelayUserInstruction,
  usesTemporaryMatterSession,
} from "./matter-relay.ts";

test("A check keeps the originating instruction through handoffs, even when a later change is queued", () => {
  const mails = [
    { kind: "boss_instruction", body: "只检查，不改原件", metadata: { fanoutTaskIds: ["task1", "task2"] } },
    { kind: "handoff", metadata: { matterRelay: true, sourceTaskId: "task2", wokenTaskId: "task3" } },
    { kind: "boss_instruction", body: "修改第二份", metadata: { followupTaskId: "task4" } },
    { kind: "review_request", metadata: { matterRelay: true, sourceTaskId: "task3", wokenTaskId: "task5" } },
  ];
  assert.equal(findRelayUserInstruction(mails, "task5"), "只检查，不改原件");
  assert.equal(findRelayUserInstruction(mails, "task4"), "修改第二份");
  assert.equal(findRelayUserInstruction(mails, "unknown"), undefined);
  mails[1].metadata.sourceTaskId = "task5";
  assert.equal(findRelayUserInstruction(mails, "task5"), undefined);
});

test("Explicit session mode takes precedence over legacy review flags", () => {
  const read = (metadata) => extractMatterRelayInfoFromMail({
    kind: "review_request", metadata: { matterRelay: true, ...metadata },
  }).contextMode;
  assert.equal(read({}), "clean");
  assert.equal(read({ freshContext: false }), "continue");
  assert.equal(read({ contextMode: "continue", freshContext: true }), "continue");
  assert.equal(read({ contextMode: "clean", freshContext: false }), "clean");
});

test("Only one-off checks and explicit fresh handoffs bypass the partner's normal session", () => {
  for (const id of ["boss-review:t:1", "independent-review:t:1", "review:t:round:3", "relay:review:fresh:1"]) {
    assert.equal(usesTemporaryMatterSession("review", id), true, id);
  }
  assert.equal(usesTemporaryMatterSession("review", "relay:review:1"), false);
  assert.equal(usesTemporaryMatterSession("subtask", "relay:collaborate:fresh:1"), true);
  assert.equal(usesTemporaryMatterSession("subtask", "fanout:1:clean:agent:b"), false);
  assert.equal(usesTemporaryMatterSession("subtask", "fanout:1:continue:agent:b"), false);
  assert.equal(usesTemporaryMatterSession("subtask", "fanout:1:fresh:agent:b"), true);
  assert.equal(usesTemporaryMatterSession("followup", "boss-instruct:t:1"), false);
});

test("retired multi-partner session isolation: v32 enforces a single active partner per workspace", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-partner-session-retired-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const org = engine.handle("organization_upsert", { name: "报价组" });
  const partner = engine.handle("agent_upsert", { orgId: org.id, name: "唯一伙伴" });
  assert.equal(store.workspace.listAgents(false, org.id).length, 1);
  assert.equal(store.workspace.getPrimaryPartner(org.id)?.id, partner.id);
  assert.throws(
    () => engine.handle("agent_upsert", { orgId: org.id, name: "财务伙伴" }),
    /唯一一位总伙伴/,
  );
});
