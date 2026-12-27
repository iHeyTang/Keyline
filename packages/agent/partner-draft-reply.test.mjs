import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { PartnerCreationService } from "./partner-creation.ts";
import { AgentStore } from "./store.ts";

test("retired partner-draft-reply: PartnerCreationService passes reply text through untouched and rejects confirm/start", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-partner-draft-retired-"));
  const store = new AgentStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const org = store.workspace.upsertOrganization({ name: "草稿退役测试" });
  store.workspace.upsertAgent({ orgId: org.id, name: "总伙伴" });

  const service = new PartnerCreationService({
    store,
    publish() {},
    saved() {},
    checkRuntime: async () => ({}),
    generate: async () => {
      throw new Error("should never run legacy generation");
    },
  });

  const rawText = '请核对草稿\n\n```keyline-card\n{"type":"partner_creation","name":"奶酪球"}\n```';
  assert.equal(service.replyPrompt({}), "");
  assert.equal(await service.acceptReply({}, "run:1", rawText), rawText);
  assert.throws(() => service.start({ orgId: org.id, brief: "创建奶酪球" }), /唯一伙伴 \+ 空间/);
  await assert.rejects(() => service.action({ taskId: "task:1", revision: 1, action: "confirm" }), /唯一伙伴 \+ 空间/);
  assert.equal(store.workspace.listAgents(false, org.id).length, 1);
});
