import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  LEGACY_PARTNER_CREATION,
  legacyPartnerCreation,
  partnerCreationReply,
  partnerCreationTimeline,
  projectLegacyPartnerReply,
  shouldBufferDraft,
} from "./partner-creation-reply.ts";
import { AgentStore } from "./store.ts";

test("retired partner-creation-reply compatibility helpers preserve safe no-op behavior in v32", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-creation-reply-retired-"));
  const store = new AgentStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  assert.equal(LEGACY_PARTNER_CREATION, "0");
  assert.equal(legacyPartnerCreation(undefined), undefined);
  assert.equal(legacyPartnerCreation({ phase: "draft", revision: 1, startedAt: 1, replyRunId: "run:1" }), undefined);
  assert.deepEqual(
    legacyPartnerCreation({ phase: "draft", revision: 1, startedAt: 1 }),
    { phase: "draft", revision: 1, startedAt: 1 },
  );
  assert.equal(shouldBufferDraft("{\"name\":\"x\"}"), true);
  assert.equal(shouldBufferDraft("```keyline-card\n{}"), true);
  assert.equal(shouldBufferDraft("普通回复文本"), false);

  const card = partnerCreationReply("task:1", "run:1");
  assert.equal(card, '```keyline-card\n{"type":"partner_creation","taskId":"task:1","runId":"run:1"}\n```');
  assert.equal(projectLegacyPartnerReply(store.db, { id: "m1", runId: "r1", text: "原文不变" }), "原文不变");
  assert.deepEqual(partnerCreationTimeline({ id: "task:1" }), []);

  // v32 schema no longer has background_tasks.partner_creation_json column.
  const cols = store.db.prepare("PRAGMA table_info(background_tasks)").all().map((c) => c.name);
  assert.equal(cols.includes("partner_creation_json"), false);
});
