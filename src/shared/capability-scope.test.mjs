import test from "node:test";
import assert from "node:assert/strict";
import {
  countProjectToolboxItems,
  filterPlaybooksForProject,
  filterToolsForProject,
  partitionPlaybooksByScope,
  partitionToolsByScope,
  selectPlaybooksForComposer,
  selectPlaybooksForFlash,
  selectToolsForContextPanel,
  selectToolsForLauncher,
} from "./capability-scope.ts";

const PROJECT_SUPERUN = {
  id: "proj:superun",
  orgId: "org:default",
  name: "superun",
  description: "",
  color: "#2563eb",
  archived: false,
  sortOrder: 0,
  createdAt: 1,
  updatedAt: 1,
};

const PROJECT_KEYLINE = {
  id: "proj:keyline",
  orgId: "org:default",
  name: "Keyline",
  description: "",
  color: "#16a34a",
  archived: false,
  sortOrder: 1,
  createdAt: 2,
  updatedAt: 2,
};

const PROJECT_ARCHIVED = {
  id: "proj:old",
  orgId: "org:default",
  name: "旧活动",
  description: "",
  color: "#6b7280",
  archived: true,
  sortOrder: 2,
  createdAt: 3,
  updatedAt: 3,
};

const PROJECTS = [PROJECT_SUPERUN, PROJECT_KEYLINE, PROJECT_ARCHIVED];

function makeTool(id, overrides = {}) {
  return {
    id,
    slug: id.replace(/^tool:/, ""),
    title: id,
    description: "",
    sourceKind: "agent_authored",
    version: "1.0.0",
    hasCustomView: true,
    inputSchema: {},
    outputSchema: {},
    permissions: [],
    showInLauncher: true,
    enabled: true,
    humanRunCount: 0,
    agentRunCount: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makePlaybook(id, overrides = {}) {
  return {
    id,
    title: id,
    description: "",
    kind: "agent_prompt",
    promptTemplate: `run ${id}`,
    autoSend: true,
    openInWindow: false,
    showInLauncher: true,
    showInContext: true,
    acceptsInput: "any",
    pinned: true,
    sortOrder: 10,
    isBuiltin: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

test("partitionToolsByScope separates global, active project, and archived project tools", () => {
  const tools = [
    makeTool("keyline.qr-code", { sourceKind: "builtin", projectId: "proj:superun" }), // builtins stay global
    makeTool("tool:global-csv"),
    makeTool("tool:superun-branches", { projectId: "proj:superun" }),
    makeTool("tool:superun-disabled", { projectId: "proj:superun", enabled: false }),
    makeTool("tool:keyline-release", { projectId: "proj:keyline" }),
    makeTool("tool:old-campaign", { projectId: "proj:old" }),
    makeTool("tool:orphan", { projectId: "proj:deleted" }),
  ];

  const parted = partitionToolsByScope(tools, PROJECTS);
  assert.deepEqual(
    parted.globalTools.map((t) => t.id),
    ["keyline.qr-code", "tool:global-csv", "tool:orphan"],
  );
  assert.deepEqual(
    parted.activeProjectTools.map((t) => t.id),
    ["tool:superun-branches", "tool:superun-disabled", "tool:keyline-release"],
  );
  assert.deepEqual(parted.archivedProjectTools.map((t) => t.id), ["tool:old-campaign"]);
  assert.deepEqual(parted.projectGroups.map((g) => g.project.id), ["proj:superun", "proj:keyline"]);
  assert.deepEqual(filterToolsForProject(tools, "proj:superun").map((t) => t.id), [
    "tool:superun-branches",
    "tool:superun-disabled",
  ]);
});

test("partitionPlaybooksByScope and countProjectToolboxItems accurately track global vs project counts", () => {
  const tools = [
    makeTool("tool:superun-branches", { projectId: "proj:superun", enabled: true }),
    makeTool("tool:superun-off", { projectId: "proj:superun", enabled: false }),
    makeTool("tool:global-clean"),
  ];
  const playbooks = [
    makePlaybook("qa:translate", { isBuiltin: true, projectId: "proj:superun" }), // builtins stay global
    makePlaybook("qa:summary"),
    makePlaybook("qa:superun-pr", { projectId: "proj:superun" }),
    makePlaybook("qa:old-report", { projectId: "proj:old" }),
  ];

  const parted = partitionPlaybooksByScope(playbooks, PROJECTS);
  assert.deepEqual(parted.globalPlaybooks.map((p) => p.id), ["qa:translate", "qa:summary"]);
  assert.deepEqual(parted.activeProjectPlaybooks.map((p) => p.id), ["qa:superun-pr"]);
  assert.deepEqual(parted.archivedProjectPlaybooks.map((p) => p.id), ["qa:old-report"]);
  assert.deepEqual(filterPlaybooksForProject(playbooks, "proj:superun").map((p) => p.id), ["qa:superun-pr"]);

  const counts = countProjectToolboxItems(tools, playbooks, "proj:superun");
  assert.deepEqual(counts, { enabledTools: 1, totalTools: 2, playbooks: 1, total: 2 });
});

test("selectPlaybooksForComposer prioritizes current project playbooks and hides other projects unless searching", () => {
  const playbooks = [
    makePlaybook("qa:translate", { isBuiltin: true }),
    makePlaybook("qa:superun-branch", { projectId: "proj:superun" }),
    makePlaybook("qa:keyline-build", { projectId: "proj:keyline" }),
    makePlaybook("qa:old-one", { projectId: "proj:old" }),
  ];

  // Global chat, no query -> only global
  assert.deepEqual(
    selectPlaybooksForComposer(playbooks, PROJECTS, { activeProjectId: null, query: "" }).map((p) => p.id),
    ["qa:translate"],
  );

  // Global chat, with query -> global + active projects (excluding archived)
  assert.deepEqual(
    selectPlaybooksForComposer(playbooks, PROJECTS, { activeProjectId: null, query: "branch" }).map((p) => p.id),
    ["qa:translate", "qa:superun-branch", "qa:keyline-build"],
  );

  // Inside superun, no query -> superun first, then global; hides keyline & archived
  assert.deepEqual(
    selectPlaybooksForComposer(playbooks, PROJECTS, { activeProjectId: "proj:superun", query: "" }).map((p) => p.id),
    ["qa:superun-branch", "qa:translate"],
  );

  // Inside superun, with query -> superun first, then global, then other active projects (still excluding archived)
  assert.deepEqual(
    selectPlaybooksForComposer(playbooks, PROJECTS, { activeProjectId: "proj:superun", query: "build" }).map((p) => p.id),
    ["qa:superun-branch", "qa:translate", "qa:keyline-build"],
  );
});

test("Launcher and ContextPanel keep everyday surfaces clean while allowing search across active projects", () => {
  const tools = [
    makeTool("keyline.qr-code", { sourceKind: "builtin" }),
    makeTool("tool:global-csv"),
    makeTool("tool:superun-branches", { projectId: "proj:superun" }),
    makeTool("tool:superun-hidden", { projectId: "proj:superun", showInLauncher: false }),
    makeTool("tool:old-tool", { projectId: "proj:old" }),
  ];
  const playbooks = [
    makePlaybook("qa:translate", { isBuiltin: true }),
    makePlaybook("qa:superun-pr", { projectId: "proj:superun" }),
    makePlaybook("qa:old-pr", { projectId: "proj:old" }),
  ];

  // Launcher without query -> global only
  assert.deepEqual(
    selectToolsForLauncher(tools, PROJECTS, { query: "" }).map((t) => t.id),
    ["keyline.qr-code", "tool:global-csv"],
  );
  // Launcher with query -> global + active project tools (still excluding showInLauncher=false and archived)
  assert.deepEqual(
    selectToolsForLauncher(tools, PROJECTS, { query: "superun" }).map((t) => t.id),
    ["keyline.qr-code", "tool:global-csv", "tool:superun-branches"],
  );

  // Flash / ContextPanel without query -> strictly global
  assert.deepEqual(
    selectPlaybooksForFlash(playbooks, PROJECTS, { query: "" }).map((p) => p.id),
    ["qa:translate"],
  );
  // Launcher `/` with query -> includes active project playbooks, never archived
  assert.deepEqual(
    selectPlaybooksForFlash(playbooks, PROJECTS, { query: "superun" }).map((p) => p.id),
    ["qa:translate", "qa:superun-pr"],
  );
  // ContextPanel micro-tools without matched project -> global only
  assert.deepEqual(
    selectToolsForContextPanel(tools, PROJECTS).map((t) => t.id),
    ["keyline.qr-code", "tool:global-csv"],
  );
  // ContextPanel micro-tools with matched project -> matched project prioritized before global
  assert.deepEqual(
    selectToolsForContextPanel(tools, PROJECTS, { activeProjectId: "proj:superun" }).map((t) => t.id),
    ["tool:superun-branches", "tool:superun-hidden", "keyline.qr-code", "tool:global-csv"],
  );
});
