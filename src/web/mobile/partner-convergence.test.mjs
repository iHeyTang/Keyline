import assert from "node:assert/strict";
import test from "node:test";
import { reconcileAllDevicesPartners } from "./partner-convergence.ts";

function makeAgent(overrides) {
  return {
    id: "agent:default",
    slug: "partner",
    name: "幕僚长",
    description: "",
    avatar: { icon: "sparkles" },
    runtimeProviderId: "rt:codex",
    systemPrompt: "",
    workspacePolicy: "isolated_dir",
    skillIds: [],
    extensionIds: [],
    mcpPolicy: { mode: "all" },
    memoryMode: "shared_global",
    maxConcurrency: 2,
    isBuiltin: false,
    archived: false,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

test("All Devices folds another device's primary partner into single primary and reports divergence instead of showing Collaborators", () => {
  const chief = makeAgent({
    id: "agent:chief-a",
    canonicalId: "canon:chief-a",
    identityRevision: 3,
    name: "幕僚长",
  });
  const steward = makeAgent({
    id: "agent:steward-b",
    canonicalId: "canon:steward-b",
    identityRevision: 2,
    name: "大管家",
  });

  const res = reconcileAllDevicesPartners({
    preferredDeviceId: "dev-a",
    entries: [
      {
        deviceId: "dev-a",
        deviceName: "MacBook Pro",
        offline: false,
        agents: [chief],
        secretaryAgentId: chief.id,
        channels: [],
        matters: [{ ownerAgentId: chief.id, task: { id: "t1", assigneeAgentId: chief.id } }],
        activeRunCountsByAgent: { [chief.id]: 2 },
      },
      {
        deviceId: "dev-b",
        deviceName: "Mac Studio",
        offline: false,
        agents: [steward],
        secretaryAgentId: steward.id,
        channels: [],
        matters: [{ ownerAgentId: steward.id, task: { id: "t2", assigneeAgentId: steward.id } }],
        activeRunCountsByAgent: { [steward.id]: 1 },
      },
    ],
  });

  assert.equal(res.primaryAgent?.id, chief.id);
  assert.deepEqual(res.mergedAgents.map((a) => a.id), [chief.id]);
  assert.equal(res.primaryAgentAliases.get(steward.id), chief.id);
  assert.equal(res.mergedActiveRunCountsByAgent[chief.id], 3);
  assert.equal(res.silentAdoptPlan, null);
  assert.ok(res.divergence);
  assert.deepEqual(res.divergence.otherPartnerNames, ["大管家"]);
  assert.equal(res.divergence.canConvergeNow, true);
});

test("All Devices produces silentAdoptPlan when the other online device only has an unbound default shell", () => {
  const chief = makeAgent({
    id: "agent:chief-a",
    canonicalId: "canon:chief-a",
    identityRevision: 2,
    name: "幕僚长",
  });
  const unboundSteward = makeAgent({
    id: "agent:steward-b",
    canonicalId: "canon:steward-b",
    identityRevision: 1,
    isUnboundDefault: true,
    name: "大管家",
  });

  const res = reconcileAllDevicesPartners({
    preferredDeviceId: "dev-a",
    entries: [
      {
        deviceId: "dev-a",
        deviceName: "MacBook Pro",
        offline: false,
        agents: [chief],
        secretaryAgentId: chief.id,
        channels: [],
        matters: [],
      },
      {
        deviceId: "dev-b",
        deviceName: "Mac Mini",
        offline: false,
        agents: [unboundSteward],
        secretaryAgentId: unboundSteward.id,
        channels: [],
        matters: [],
      },
    ],
  });

  assert.deepEqual(res.mergedAgents.map((a) => a.id), [chief.id]);
  assert.deepEqual(res.silentAdoptPlan, {
    sourceDeviceId: "dev-a",
    targetDeviceIds: ["dev-b"],
  });
  assert.equal(res.divergence, null);
});

test("All Devices reports no divergence once both devices share the same canonicalId", () => {
  const chiefA = makeAgent({
    id: "agent:local-a",
    canonicalId: "canon:shared-1",
    name: "幕僚长",
  });
  const chiefB = makeAgent({
    id: "agent:local-b",
    canonicalId: "canon:shared-1",
    name: "幕僚长",
  });

  const res = reconcileAllDevicesPartners({
    preferredDeviceId: "dev-a",
    entries: [
      {
        deviceId: "dev-a",
        deviceName: "MacBook Pro",
        offline: false,
        agents: [chiefA],
        secretaryAgentId: chiefA.id,
        channels: [],
        matters: [],
      },
      {
        deviceId: "dev-b",
        deviceName: "Mac Studio",
        offline: false,
        agents: [chiefB],
        secretaryAgentId: chiefB.id,
        channels: [],
        matters: [],
      },
    ],
  });

  assert.deepEqual(res.mergedAgents.map((a) => a.id), [chiefA.id]);
  assert.equal(res.divergence, null);
  assert.equal(res.silentAdoptPlan, null);
});

test("canConvergeNow is false when online devices are already aligned and only an offline device diverges", () => {
  const chiefA = makeAgent({ id: "agent:a", canonicalId: "canon:shared-1", name: "幕僚长" });
  const chiefB = makeAgent({ id: "agent:b", canonicalId: "canon:shared-1", name: "幕僚长" });
  const offlineSteward = makeAgent({ id: "agent:c", canonicalId: "canon:other-c", name: "大管家" });

  const res = reconcileAllDevicesPartners({
    preferredDeviceId: "dev-a",
    entries: [
      { deviceId: "dev-a", deviceName: "MacBook Pro", offline: false, agents: [chiefA], secretaryAgentId: chiefA.id, channels: [], matters: [] },
      { deviceId: "dev-b", deviceName: "Mac Studio", offline: false, agents: [chiefB], secretaryAgentId: chiefB.id, channels: [], matters: [] },
      { deviceId: "dev-c", deviceName: "Old Mac", offline: true, agents: [offlineSteward], secretaryAgentId: offlineSteward.id, channels: [], matters: [] },
    ],
  });

  assert.ok(res.divergence);
  assert.equal(res.divergence.canConvergeNow, false);
});
