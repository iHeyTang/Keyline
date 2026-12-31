import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { WORKSPACE_METHODS } from "./remote-workspace.ts";
import { logicalKeyForAgent } from "./sync-conflicts.ts";
import { exportFullWorkspaceBackupArchive, restoreFullWorkspaceBackupArchive } from "./workspace-backup-v2.ts";

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), "keyline-canon-partner-"));
  const store = new AgentStore(dir);
  return {
    dir,
    store,
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("primary partner identity fields, revision bumping, and adoptPrimaryPartnerIdentity preserve local id and device settings", () => {
  const { store, cleanup } = makeTempStore();
  try {
    const org = store.workspace.listOrganizations(false)[0]
      ?? store.workspace.upsertOrganization({ name: "个人空间" });
    store.workspace.setActiveOrganizationId(org.id);

    const provider = store.workspace.listProviders()[0]
      ?? store.workspace.upsertProvider({
        id: "rt:local-codex",
        name: "Local Codex",
        kind: "cli_process",
        preset: "codex",
        command: "codex",
      });

    const existingPrimary = store.workspace.listAgents(false, org.id)[0];
    const localPartner = store.workspace.upsertAgent({
      ...(existingPrimary ? { id: existingPrimary.id } : {}),
      orgId: org.id,
      name: "大管家",
      description: "帮我整理资料、安排日程，处理工作和生活中的琐事。",
      systemPrompt: "默认提示词",
      runtimeProviderId: provider.id,
      defaultCwd: "/tmp/device-b-repo",
      isUnboundDefault: true,
    });

    assert.ok(localPartner.canonicalId?.startsWith("canon:"));
    assert.equal(localPartner.isUnboundDefault, true);
    assert.equal(localPartner.identityRevision, 1);

    const summaryBefore = store.workspace.getPrimaryPartnerIdentitySummary(org.id);
    assert.ok(summaryBefore);
    assert.equal(summaryBefore.agentId, localPartner.id);
    assert.equal(summaryBefore.isUnboundDefault, true);
    assert.equal(summaryBefore.isCustomized, false);

    // Adopt authoritative identity from Device A
    const adopted = store.workspace.adoptPrimaryPartnerIdentity({
      orgId: org.id,
      canonicalId: "canon:device-a-chief",
      identityRevision: 4,
      name: "幕僚长",
      description: "统筹组织目标、拆解复杂事项。",
      avatar: { icon: "sparkles", color: "#4A80F0" },
      systemPrompt: "你是个人空间的幕僚长。",
    });

    // Local row ID and device-local settings stay intact
    assert.equal(adopted.id, localPartner.id);
    assert.equal(adopted.canonicalId, "canon:device-a-chief");
    assert.equal(adopted.identityRevision, 4);
    assert.equal(adopted.isUnboundDefault, undefined);
    assert.equal(adopted.name, "幕僚长");
    assert.equal(adopted.description, "统筹组织目标、拆解复杂事项。");
    assert.equal(adopted.systemPrompt, "你是个人空间的幕僚长。");
    assert.equal(adopted.runtimeProviderId, provider.id);
    assert.equal(adopted.defaultCwd, "/tmp/device-b-repo");

    const summaryAfter = store.workspace.getPrimaryPartnerIdentitySummary(org.id);
    assert.ok(summaryAfter);
    assert.equal(summaryAfter.canonicalId, "canon:device-a-chief");
    assert.equal(summaryAfter.isUnboundDefault, false);
    assert.equal(summaryAfter.isCustomized, true);
  } finally {
    cleanup();
  }
});

test("logicalKeyForAgent uses fixed agent::primary for primary partner and backup restore silently adopts into unbound default shell", async () => {
  assert.equal(logicalKeyForAgent("幕僚长", { isPrimary: true }), "agent::primary");
  assert.equal(logicalKeyForAgent("大管家", { isPrimary: true }), "agent::primary");
  assert.equal(logicalKeyForAgent("大管家"), "agent::name:大管家");

  const src = makeTempStore();
  const dst = makeTempStore();
  try {
    const srcOrg = src.store.workspace.listOrganizations(false)[0]
      ?? src.store.workspace.upsertOrganization({ name: "个人空间" });
    src.store.workspace.setActiveOrganizationId(srcOrg.id);
    const srcExisting = src.store.workspace.listAgents(false, srcOrg.id)[0];
    src.store.workspace.upsertAgent({
      ...(srcExisting ? { id: srcExisting.id } : {}),
      orgId: srcOrg.id,
      canonicalId: "canon:chief-shared",
      identityRevision: 3,
      isUnboundDefault: false,
      name: "幕僚长",
      description: "统筹全局。",
      systemPrompt: "你是幕僚长。",
    });

    const dstOrg = dst.store.workspace.listOrganizations(false)[0]
      ?? dst.store.workspace.upsertOrganization({ name: "个人空间" });
    dst.store.workspace.setActiveOrganizationId(dstOrg.id);
    const dstExisting = dst.store.workspace.listAgents(false, dstOrg.id)[0];
    const dstLocal = dst.store.workspace.upsertAgent({
      ...(dstExisting ? { id: dstExisting.id } : {}),
      orgId: dstOrg.id,
      canonicalId: "canon:unbound-steward",
      identityRevision: 1,
      isUnboundDefault: true,
      name: "大管家",
      description: "默认描述",
      systemPrompt: "默认提示词",
    });

    const exported = await exportFullWorkspaceBackupArchive(src.store, {
      includeToolData: false,
    });
    await restoreFullWorkspaceBackupArchive(dst.store, {
      base64: exported.base64,
      conflictMode: "merge_new",
    });

    const converged = dst.store.workspace.getAgent(dstLocal.id);
    assert.equal(converged.id, dstLocal.id);
    assert.equal(converged.canonicalId, "canon:chief-shared");
    assert.equal(converged.name, "幕僚长");
    assert.equal(converged.isUnboundDefault, undefined);

    // Reverse protection: remote unbound default shell must never overwrite customized local primary partner
    const unboundExport = await exportFullWorkspaceBackupArchive(src.store, { includeToolData: false });
    assert.ok(unboundExport.base64);
    const freshUnbound = makeTempStore();
    try {
      const uOrg = freshUnbound.store.workspace.listOrganizations(false)[0]
        ?? freshUnbound.store.workspace.upsertOrganization({ name: "个人空间" });
      freshUnbound.store.workspace.setActiveOrganizationId(uOrg.id);
      const uExisting = freshUnbound.store.workspace.listAgents(false, uOrg.id)[0];
      freshUnbound.store.workspace.upsertAgent({
        ...(uExisting ? { id: uExisting.id } : {}),
        orgId: uOrg.id,
        name: "大管家",
        systemPrompt: "默认",
        isUnboundDefault: true,
      });
      const uArchive = await exportFullWorkspaceBackupArchive(freshUnbound.store, { includeToolData: false });
      await restoreFullWorkspaceBackupArchive(dst.store, {
        base64: uArchive.base64,
        conflictMode: "overwrite",
      });
      const stillCustomized = dst.store.workspace.getAgent(dstLocal.id);
      assert.equal(stillCustomized.name, "幕僚长");
      assert.equal(stillCustomized.canonicalId, "canon:chief-shared");
      assert.equal(stillCustomized.isUnboundDefault, undefined);
    } finally {
      freshUnbound.cleanup();
    }
  } finally {
    src.cleanup();
    dst.cleanup();
  }
});

test("remote workspace allowlist exposes partner identity RPCs and two fresh stores get distinct random canonicalIds", () => {
  assert.equal(WORKSPACE_METHODS.has("partner_identity_summary"), true);
  assert.equal(WORKSPACE_METHODS.has("partner_identity_adopt"), true);

  const a = makeTempStore();
  const b = makeTempStore();
  try {
    const sumA = a.store.workspace.getPrimaryPartnerIdentitySummary();
    const sumB = b.store.workspace.getPrimaryPartnerIdentitySummary();
    assert.ok(sumA?.canonicalId);
    assert.ok(sumB?.canonicalId);
    assert.notEqual(sumA.canonicalId, sumB.canonicalId);
  } finally {
    a.cleanup();
    b.cleanup();
  }
});


test("confirmed convergence preserves both devices’ existing tasks and direct-chat history", () => {
  const first = makeTempStore();
  const second = makeTempStore();
  try {
    function populate(device, label) {
      const org = device.store.workspace.upsertOrganization({ name: "个人空间" });
      device.store.workspace.setActiveOrganizationId(org.id);
      const agent = device.store.workspace.upsertAgent({
        orgId: org.id,
        name: label,
        isUnboundDefault: true,
      });
      const channel = device.store.workspace.ensureAgentDirectChannel(agent);
      const task = device.store.createBackgroundTask({
        requestId: `task:${label}`, title: label, text: "已有任务",
        channelId: channel.id, assigneeAgentId: agent.id, orgId: org.id,
      });
      const turn = device.store.recordQuickRunTurn({
        channelId: channel.id, agentId: agent.id,
        userText: `${label} 的旧消息`, assistantText: "已有回复",
        externalOrigin: {
          platform: "quick_dispatch",
          platformLabel: "闪派",
          sourceKind: "quick_dispatch",
          isOwner: true,
        },
      });
      return { org, agent, channel, task, turn };
    }
    const a = populate(first, "设备 A");
    const b = populate(second, "设备 B");
    const winner = first.store.workspace.getPrimaryPartnerIdentitySummary(a.org.id);
    const target = second.store.workspace.getPrimaryPartnerIdentitySummary(b.org.id);
    assert.notEqual(winner.canonicalId, target.canonicalId);
    assert.equal(target.isUnboundDefault, false);
    const selection = {
      orgId: b.org.id, canonicalId: winner.canonicalId, name: winner.name,
      expectedAgentId: b.agent.id, expectedCanonicalId: target.canonicalId,
      expectedRevision: target.identityRevision,
    };
    assert.throws(() => second.store.workspace.adoptPrimaryPartnerIdentity({
      ...selection, onlyIfUnbound: true,
    }), /需要确认/);
    assert.throws(() => second.store.workspace.adoptPrimaryPartnerIdentity({
      ...selection, expectedRevision: 999,
    }), /档案已变化/);
    const adopted = second.store.workspace.adoptPrimaryPartnerIdentity(selection);
    const replay = second.store.workspace.adoptPrimaryPartnerIdentity(selection);
    assert.equal(adopted.id, b.agent.id);
    assert.equal(replay.identityRevision, adopted.identityRevision);
    for (const [device, fixture, originalName] of [[first, a, "设备 A"], [second, b, "设备 B"]]) {
      assert.equal(device.store.workspace.getAgent(fixture.agent.id).canonicalId, winner.canonicalId);
      assert.equal(device.store.getMatterXray(fixture.task.id).matter.task.assigneeAgentId, fixture.agent.id);
      assert.equal(device.store.workspace.getChannel(fixture.channel.id).primaryAgentId, fixture.agent.id);
      assert.equal(device.store.messageReference(fixture.turn.userMessageId).text, `${originalName} 的旧消息`);
      assert.equal(device.store.hasRun(fixture.turn.runId), true);
    }
  } finally {
    first.cleanup();
    second.cleanup();
  }
});
