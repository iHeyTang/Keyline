import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  reconcileTaskFiltersForMatter,
  upsertMatterSummary,
} from "./task-create-navigation.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

function makeMatter(id, { projectId, ownerAgentId = "agent-1", collaboratorIds = [] } = {}) {
  return {
    task: {
      id,
      title: `Task ${id}`,
      text: `Body ${id}`,
      ...(projectId ? { projectId } : {}),
    },
    ownerAgentId,
    collaboratorIds,
  };
}

test("upsertMatterSummary prepends new matters and updates existing ones in place", () => {
  const m1 = makeMatter("m-1");
  const m2 = makeMatter("m-2");
  const m3 = makeMatter("m-3");

  assert.deepEqual(
    upsertMatterSummary(undefined, m1).map((m) => m.task.id),
    ["m-1"],
  );

  const inserted = upsertMatterSummary([m1, m2], m3);
  assert.deepEqual(
    inserted.map((m) => m.task.id),
    ["m-3", "m-1", "m-2"],
  );

  const m2Updated = { ...m2, ownerAgentId: "agent-9" };
  const replaced = upsertMatterSummary(inserted, m2Updated);
  assert.deepEqual(
    replaced.map((m) => m.task.id),
    ["m-3", "m-1", "m-2"],
  );
  assert.equal(replaced[2].ownerAgentId, "agent-9");
});

test("reconcileTaskFiltersForMatter keeps matching scopes and switches conflicting project/agent filters", () => {
  const projAMatter = makeMatter("m-a", { projectId: "proj-a", ownerAgentId: "agent-dev", collaboratorIds: ["agent-qa"] });
  const projBMatter = makeMatter("m-b", { projectId: "proj-b", ownerAgentId: "agent-design" });
  const unassignedMatter = makeMatter("m-u", { ownerAgentId: "agent-dev" });

  // All tasks scope already contains every open matter
  assert.deepEqual(
    reconcileTaskFiltersForMatter({ projectFilter: "all", agentFilter: "all" }, projAMatter),
    { projectFilter: "all", agentFilter: "all" },
  );
  assert.deepEqual(
    reconcileTaskFiltersForMatter({ projectFilter: "all", agentFilter: "all" }, unassignedMatter),
    { projectFilter: "all", agentFilter: "all" },
  );

  // Same project keeps filter
  assert.deepEqual(
    reconcileTaskFiltersForMatter({ projectFilter: "proj-a", agentFilter: "all" }, projAMatter),
    { projectFilter: "proj-a", agentFilter: "all" },
  );

  // Different project switches to created matter's project
  assert.deepEqual(
    reconcileTaskFiltersForMatter({ projectFilter: "proj-a", agentFilter: "all" }, projBMatter),
    { projectFilter: "proj-b", agentFilter: "all" },
  );

  // Unassigned matter created while viewing a specific project falls back to "all"
  assert.deepEqual(
    reconcileTaskFiltersForMatter({ projectFilter: "proj-a", agentFilter: "all" }, unassignedMatter),
    { projectFilter: "all", agentFilter: "all" },
  );

  // Project matter created while viewing "unassigned" switches to its project
  assert.deepEqual(
    reconcileTaskFiltersForMatter({ projectFilter: "unassigned", agentFilter: "all" }, projBMatter),
    { projectFilter: "proj-b", agentFilter: "all" },
  );
  assert.deepEqual(
    reconcileTaskFiltersForMatter({ projectFilter: "unassigned", agentFilter: "all" }, unassignedMatter),
    { projectFilter: "unassigned", agentFilter: "all" },
  );

  // Agent filter preserved when owner or collaborator matches; cleared otherwise
  assert.deepEqual(
    reconcileTaskFiltersForMatter({ projectFilter: "all", agentFilter: "agent-dev" }, projAMatter),
    { projectFilter: "all", agentFilter: "agent-dev" },
  );
  assert.deepEqual(
    reconcileTaskFiltersForMatter({ projectFilter: "all", agentFilter: "agent-qa" }, projAMatter),
    { projectFilter: "all", agentFilter: "agent-qa" },
  );
  assert.deepEqual(
    reconcileTaskFiltersForMatter({ projectFilter: "proj-a", agentFilter: "agent-dev" }, projBMatter),
    { projectFilter: "proj-b", agentFilter: "all" },
  );
});

test("AgentWorkspaceWindow focuses created tasks optimistically without TasksView race fallback", () => {
  const workspaceSrc = fs.readFileSync(
    path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"),
    "utf8",
  );
  const viewsSrc = fs.readFileSync(
    path.join(repoRoot, "src/panels/PaperclipViews.tsx"),
    "utf8",
  );

  assert.match(workspaceSrc, /upsertMatterSummary\(prev\.matters,\s*created\)/);
  assert.match(workspaceSrc, /await focusCreatedMatter\(created\)/);
  assert.match(workspaceSrc, /await focusCreatedMatterRef\.current\(created\)/);
  assert.match(workspaceSrc, /await focusMatterByIdRef\.current\(target\.taskId\)/);
  assert.match(viewsSrc, /prevSelectedMatterIdRef/);
  assert.match(viewsSrc, /setSelectedExternalItemId\(null\)/);
});
