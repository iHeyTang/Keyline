import test from "node:test";
import assert from "node:assert/strict";
import {
  filterPlaybooksForProject,
  matchesAppAndUrlRules,
  matchProjectFromDesktopContext,
  partitionPlaybooksByScope,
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

test("only quick actions are partitioned by project", () => {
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

test("tool discovery ignores legacy project metadata and keeps visibility and app filters", () => {
  const tools = [
    makeTool("keyline.qr-code", { sourceKind: "builtin" }),
    makeTool("tool:global-csv"),
    makeTool("tool:superun-branches", { projectId: "proj:superun" }),
    makeTool("tool:superun-hidden", { projectId: "proj:superun", showInLauncher: false }),
    makeTool("tool:old-tool", { projectId: "proj:old" }),
    makeTool("tool:old-shared", { scopeMode: "project_bound" }),
    makeTool("tool:disabled", { enabled: false }),
    makeTool("tool:mail", { contextRules: { apps: ["Mail"] } }),
  ];
  const playbooks = [
    makePlaybook("qa:translate", { isBuiltin: true }),
    makePlaybook("qa:superun-pr", { projectId: "proj:superun" }),
    makePlaybook("qa:old-pr", { projectId: "proj:old" }),
    makePlaybook("qa:foreign", { projectId: "proj:foreign" }),
  ];

  const visible = ["keyline.qr-code", "tool:global-csv", "tool:superun-branches", "tool:old-tool", "tool:old-shared"];
  assert.deepEqual(selectToolsForLauncher(tools, { appName: "Notes" }).map(t => t.id), visible);
  assert.deepEqual(selectToolsForLauncher(tools, { query: "mail", appName: "Notes" }).map(t => t.id), [...visible, "tool:mail"]);
  assert.deepEqual(selectToolsForContextPanel(tools, { appName: "Notes" }).map(t => t.id),
    [...visible.slice(0, 3), "tool:superun-hidden", ...visible.slice(3)]);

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
});

test("matchProjectFromDesktopContext matches paths, contextUrls, repo URL segments, and window titles safely", () => {
  const richProjects = [
    {
      ...PROJECT_SUPERUN,
      slug: "superun",
      defaultCwd: "/Users/dev/CodeRepo/superun",
      contextUrls: ["github.com/acme/superun", "feishu.cn/base/sr-board"],
    },
    {
      ...PROJECT_KEYLINE,
      slug: "keyline",
      defaultCwd: "/Users/dev/CodeRepo/Keyline",
      referencePaths: ["/Users/dev/Specs/KeylineDocs"],
    },
    {
      ...PROJECT_ARCHIVED,
      slug: "old-project",
      defaultCwd: "/Users/dev/CodeRepo/old-project",
      contextUrls: ["github.com/acme/old-project"],
    },
    {
      id: "proj:short",
      orgId: "org:default",
      name: "a",
      description: "",
      color: "#999999",
      defaultCwd: "/Users/dev/Desktop",
      archived: false,
      sortOrder: 3,
      createdAt: 4,
      updatedAt: 4,
    },
  ];

  // 1. Document / selected folder path match (highest confidence)
  const pathHit = matchProjectFromDesktopContext(
    { documentPath: "/Users/dev/CodeRepo/superun/src/App.tsx", windowTitle: "Keyline" },
    richProjects,
  );
  assert.equal(pathHit?.project.id, "proj:superun");

  // 2. Reference path match
  const refHit = matchProjectFromDesktopContext(
    { selectedFolderPaths: ["/Users/dev/Specs/KeylineDocs/v2"] },
    richProjects,
  );
  assert.equal(refHit?.project.id, "proj:keyline");

  // 3. Configured contextUrls match
  const urlHit = matchProjectFromDesktopContext(
    { pageUrl: "https://www.feishu.cn/base/sr-board/table/123" },
    richProjects,
  );
  assert.equal(urlHit?.project.id, "proj:superun");

  // 4. URL path segment fallback match
  const repoUrlHit = matchProjectFromDesktopContext(
    { pageUrl: "https://gitlab.internal.com/team/keyline/merge_requests/42" },
    richProjects,
  );
  assert.equal(repoUrlHit?.project.id, "proj:keyline");

  // 5. Window title match with word boundary
  const titleHit = matchProjectFromDesktopContext(
    { appName: "Cursor", windowTitle: "Launcher.tsx — superun" },
    richProjects,
  );
  assert.equal(titleHit?.project.id, "proj:superun");

  // 6. Archived projects are never auto-matched
  const archivedMiss = matchProjectFromDesktopContext(
    { documentPath: "/Users/dev/CodeRepo/old-project/index.ts", pageUrl: "https://github.com/acme/old-project" },
    richProjects,
  );
  assert.equal(archivedMiss, null);

  // 7. Short name / generic folder name ("Desktop", "a") never causes false positive
  const genericMiss = matchProjectFromDesktopContext(
    { windowTitle: "a note on Desktop" },
    richProjects,
  );
  assert.equal(genericMiss, null);
});

test("matchesAppAndUrlRules expands Chinese/English app aliases and enforces URL patterns", () => {
  assert.equal(matchesAppAndUrlRules({}, { appName: "Safari" }), true);
  assert.equal(
    matchesAppAndUrlRules({ apps: ["飞书"] }, { appName: "Lark", appId: "com.electron.lark" }),
    true,
  );
  assert.equal(
    matchesAppAndUrlRules({ apps: ["代码编辑器"] }, { appName: "Cursor", appId: "com.todesktop.230313mzl4w4u92" }),
    true,
  );
  assert.equal(
    matchesAppAndUrlRules({ apps: ["飞书"] }, { appName: "WeChat", appId: "com.tencent.xinWeChat" }),
    false,
  );
  assert.equal(
    matchesAppAndUrlRules({ urlPatterns: ["github.com"] }, { pageUrl: "https://github.com/org/repo/pull/1" }),
    true,
  );
  assert.equal(
    matchesAppAndUrlRules({ urlPatterns: ["github.com"] }, { pageUrl: "https://feishu.cn/docs/abc" }),
    false,
  );
  // Combined app + URL rules require both to match
  assert.equal(
    matchesAppAndUrlRules(
      { apps: ["浏览器"], urlPatterns: ["github.com"] },
      { appName: "Google Chrome", pageUrl: "https://github.com/org/repo" },
    ),
    true,
  );
  assert.equal(
    matchesAppAndUrlRules(
      { apps: ["浏览器"], urlPatterns: ["github.com"] },
      { appName: "Cursor", pageUrl: "https://github.com/org/repo" },
    ),
    false,
  );
});
