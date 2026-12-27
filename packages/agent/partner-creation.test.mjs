import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { PartnerCreationService } from "./partner-creation.ts";
import { AgentStore } from "./store.ts";

test("PartnerCreationService is retired in v32 Single Partner + Spaces mode", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-partner-creation-retired-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const org = store.workspace.upsertOrganization({ name: "演示空间" });
  store.workspace.setActiveOrganizationId(org.id);

  // Direct PartnerCreationService.start and .action reject cleanly with the v32 retirement message.
  const service = new PartnerCreationService({
    store,
    publish() {},
    saved() {},
    checkRuntime: async () => ({}),
    generate: async () => ({ text: null }),
  });
  assert.throws(
    () => service.start({ orgId: org.id, brief: "帮我建一个周报助手" }),
    /唯一伙伴 \+ 空间/,
  );
  await assert.rejects(
    () => service.action({ taskId: "task:legacy", revision: 1, action: "confirm" }),
    /唯一伙伴 \+ 空间/,
  );
  assert.equal(service.replyPrompt({}), "");
  assert.equal(await service.acceptReply({}, "run:1", "plain reply"), "plain reply");
  service.close();

  // Engine RPC partner_creation_start (when org has no partner yet) and partner_creation_action also reject.
  assert.throws(
    () => engine.handle("partner_creation_start", { orgId: org.id, brief: "帮我建一个新助手", requestId: "pc-retired" }),
    /唯一伙伴 \+ 空间/,
  );
  await assert.rejects(
    () => engine.handle("partner_creation_action", { taskId: "task:legacy", revision: 1, action: "confirm" }),
    /唯一伙伴 \+ 空间/,
  );

  // Single-partner invariant: one active partner per org; creating a second specialist is rejected.
  const primary = store.workspace.upsertAgent({ orgId: org.id, name: "唯一总伙伴" });
  assert.equal(store.workspace.listAgents(false, org.id).length, 1);
  assert.equal(store.workspace.getPrimaryPartner(org.id)?.id, primary.id);
  assert.throws(
    () => store.workspace.upsertAgent({ orgId: org.id, name: "第二个专职助手" }),
    /唯一一位总伙伴/,
  );
});
