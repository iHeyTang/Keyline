import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

test("first agent in an organization auto-binds as default quick-action handler and supports per-action overrides", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-qa-routing-"));
  try {
    const store = new AgentStore(dir);
    const org = store.workspace.upsertOrganization({ name: "研发团队", mission: "高效交付" });
    store.workspace.setActiveOrganizationId(org.id);

    // Before any agent exists in the new org, no quick-action handler is resolved.
    assert.equal(store.workspace.resolveQuickActionAgent("translate", { orgId: org.id }), undefined);

    // Creating the first agent automatically sets it as the default handler for all quick actions.
    const first = store.workspace.upsertAgent({
      orgId: org.id,
      name: "一号伙伴",
      description: "全能首发伙伴",
    });
    const routingAfterFirst = store.workspace.getQuickActionRouting(org.id);
    assert.equal(routingAfterFirst.defaultAgentId, first.id);
    assert.equal(store.workspace.resolveQuickActionAgent("translate_image", { orgId: org.id })?.id, first.id);
    assert.equal(store.workspace.resolveQuickActionAgent("ocr_image", { orgId: org.id })?.id, first.id);

    // Creating a second specialist agent does not steal the default handler,
    // and allows overriding individual scenario actions while others still follow default.
    const codeSpecialist = store.workspace.upsertAgent({
      orgId: org.id,
      name: "代码专家",
      description: "专精报错与代码优化",
    });
    const visionSpecialist = store.workspace.upsertAgent({
      orgId: org.id,
      name: "视觉翻译官",
      description: "专精截屏翻译与 OCR",
    });
    assert.equal(store.workspace.getQuickActionRouting(org.id).defaultAgentId, first.id);

    store.workspace.setQuickActionRouting({
      actionAgents: {
        explain_error: codeSpecialist.id,
        translate_image: visionSpecialist.id,
      },
    }, org.id);

    assert.equal(store.workspace.resolveQuickActionAgent("explain_error", { orgId: org.id })?.id, codeSpecialist.id);
    assert.equal(store.workspace.resolveQuickActionAgent("translate_image", { orgId: org.id })?.id, visionSpecialist.id);
    assert.equal(store.workspace.resolveQuickActionAgent("polish", { orgId: org.id })?.id, first.id);

    // Explicit agent override (e.g. a bound Playbook) wins over per-action routing.
    assert.equal(
      store.workspace.resolveQuickActionAgent("explain_error", { orgId: org.id, explicitAgentId: visionSpecialist.id })?.id,
      visionSpecialist.id,
    );

    // Switching org default updates all non-overridden actions while keeping custom overrides intact.
    store.workspace.setQuickActionRouting({ defaultAgentId: codeSpecialist.id }, org.id);
    assert.equal(store.workspace.resolveQuickActionAgent("polish", { orgId: org.id })?.id, codeSpecialist.id);
    assert.equal(store.workspace.resolveQuickActionAgent("translate_image", { orgId: org.id })?.id, visionSpecialist.id);

    // Archiving an overridden agent cleans up its override so that action falls back cleanly to default.
    store.workspace.setAgentArchived(visionSpecialist.id, true);
    assert.equal(store.workspace.getQuickActionRouting(org.id).actionAgents.translate_image, undefined);
    assert.equal(store.workspace.resolveQuickActionAgent("translate_image", { orgId: org.id })?.id, codeSpecialist.id);

    // Archiving the default agent rebinds cleanly to the remaining active agent.
    store.workspace.setAgentArchived(codeSpecialist.id, true);
    assert.equal(store.workspace.getQuickActionRouting(org.id).defaultAgentId, first.id);
    assert.equal(store.workspace.resolveQuickActionAgent("explain_error", { orgId: org.id })?.id, first.id);

    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentEngine exposes quick_action_routing_get, quick_action_routing_update, and bundle routing", () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-qa-engine-"));
  try {
    const store = new AgentStore(dir);
    const engine = new AgentEngine(store, async () => ({}), () => {});
    try {
      const org = engine.handle("organization_upsert", { name: "产品部", mission: "打造丝滑桌面体验" });
      const first = engine.handle("agent_upsert", { orgId: org.id, name: "一号伙伴", description: "默认承接" });
      const translator = engine.handle("agent_upsert", { orgId: org.id, name: "翻译官", description: "专精多语种" });

      const initial = engine.handle("quick_action_routing_get", { orgId: org.id });
      assert.equal(initial.routing.defaultAgentId, first.id);
      assert.equal(initial.resolvedDefaultAgentId, first.id);
      assert.equal(initial.resolvedActionAgents.translate_image, first.id);
      assert.equal(initial.resolvedActionAgents.explain_error, first.id);
      assert.equal(initial.agents.length, 2);

      const updated = engine.handle("quick_action_routing_update", {
        orgId: org.id,
        defaultAgentId: first.id,
        actionAgents: { translate: translator.id, translate_image: translator.id },
      });
      assert.equal(updated.routing.actionAgents.translate, translator.id);
      assert.equal(updated.routing.actionAgents.translate_image, translator.id);
      assert.equal(updated.resolvedActionAgents.translate_image, translator.id);
      assert.equal(updated.resolvedActionAgents.polish, first.id);

      const reset = engine.handle("quick_action_routing_update", {
        orgId: org.id,
        resetActionOverrides: true,
      });
      assert.deepEqual(reset.routing.actionAgents, {});
      assert.equal(reset.resolvedActionAgents.translate_image, first.id);

      const reapplied = engine.handle("quick_action_routing_update", {
        orgId: org.id,
        actionAgents: { translate: translator.id },
      });
      assert.equal(reapplied.routing.actionAgents.translate, translator.id);

      const bundle = engine.handle("channel_workspace_bundle", { orgId: org.id });
      assert.equal(bundle.quickActionRouting.defaultAgentId, first.id);
      assert.equal(bundle.quickActionRouting.actionAgents.translate, translator.id);
    } finally {
      engine.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
