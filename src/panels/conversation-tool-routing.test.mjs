import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  resolveConversationSidebarTools,
  resolveToolInternalLinkDestination,
} from "./conversation-tool-routing.ts";

const PROJECT_KEYLINE = {
  id: "proj:keyline",
  orgId: "org:default",
  name: "Keyline",
  slug: "keyline",
  color: "#4a6cf7",
  archived: false,
  createdAt: 1,
  updatedAt: 1,
};

const PROJECT_OTHER = {
  id: "proj:other",
  orgId: "org:default",
  name: "Other",
  slug: "other",
  color: "#10b981",
  archived: false,
  createdAt: 2,
  updatedAt: 2,
};

function makeTool(overrides) {
  return {
    id: "tool:download-stats",
    slug: "download-stats",
    title: "下载统计",
    description: "查看官网与 GitHub 下载次数",
    version: "1.4.1",
    sourceKind: "micro_tool",
    enabled: true,
    showInLauncher: true,
    permissions: [],
    inputSchema: { type: "object", properties: {} },
    humanRunCount: 0,
    agentRunCount: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

test("resolveToolInternalLinkDestination opens enabled tools in sidebar when inside active task or partner chat", () => {
  const globalTool = makeTool({ id: "tool:download-stats", slug: "download-stats" });
  const projectTool = makeTool({
    id: "tool:release-check",
    slug: "release-check",
    projectId: PROJECT_KEYLINE.id,
    scopeMode: "project",
  });
  const sharedTool = makeTool({
    id: "tool:git-panel",
    slug: "git-panel",
    scopeMode: "project_bound",
  });
  const disabledTool = makeTool({
    id: "tool:disabled-one",
    slug: "disabled-one",
    projectId: PROJECT_KEYLINE.id,
    scopeMode: "project",
    enabled: false,
  });

  // In a mounted Task/Matter detail view -> opens in task right sidebar regardless of global/project/shared scope
  assert.deepEqual(
    resolveToolInternalLinkDestination({
      toolId: globalTool.id,
      matchedTool: globalTool,
      section: "tasks",
      partnerConfigOpen: false,
      mountedMatterId: "matter-1",
      projects: [PROJECT_KEYLINE, PROJECT_OTHER],
    }),
    { kind: "matter_sidebar", toolId: "tool:download-stats" },
  );

  assert.deepEqual(
    resolveToolInternalLinkDestination({
      toolId: projectTool.id,
      matchedTool: projectTool,
      section: "tasks",
      partnerConfigOpen: false,
      mountedMatterId: "matter-1",
      projects: [PROJECT_KEYLINE, PROJECT_OTHER],
    }),
    { kind: "matter_sidebar", toolId: "tool:release-check", projectId: "proj:keyline" },
  );

  assert.deepEqual(
    resolveToolInternalLinkDestination({
      toolId: sharedTool.id,
      matchedTool: sharedTool,
      section: "tasks",
      partnerConfigOpen: false,
      mountedMatterId: "matter-1",
      projects: [PROJECT_KEYLINE, PROJECT_OTHER],
    }),
    { kind: "matter_sidebar", toolId: "tool:git-panel" },
  );

  // In Direct Partner Chat -> opens in chat right sidebar
  assert.deepEqual(
    resolveToolInternalLinkDestination({
      toolId: globalTool.id,
      matchedTool: globalTool,
      section: "chat",
      partnerConfigOpen: false,
      mountedMatterId: null,
      projects: [PROJECT_KEYLINE, PROJECT_OTHER],
    }),
    { kind: "partner_sidebar", toolId: "tool:download-stats" },
  );

  assert.deepEqual(
    resolveToolInternalLinkDestination({
      toolId: projectTool.id,
      matchedTool: projectTool,
      section: "chat",
      partnerConfigOpen: false,
      mountedMatterId: null,
      projects: [PROJECT_KEYLINE, PROJECT_OTHER],
    }),
    { kind: "partner_sidebar", toolId: "tool:release-check" },
  );

  // Disabled tool falls back to full page so user can re-enable it
  assert.deepEqual(
    resolveToolInternalLinkDestination({
      toolId: disabledTool.id,
      matchedTool: disabledTool,
      section: "tasks",
      partnerConfigOpen: false,
      mountedMatterId: "matter-1",
      projects: [PROJECT_KEYLINE, PROJECT_OTHER],
    }),
    { kind: "project_tools", projectId: "proj:keyline", toolId: "tool:disabled-one" },
  );

  // Outside a mounted conversation (e.g., Project Wiki / Automations / Partner Config / Tools) -> full page
  assert.deepEqual(
    resolveToolInternalLinkDestination({
      toolId: projectTool.id,
      matchedTool: projectTool,
      section: "tasks",
      partnerConfigOpen: false,
      mountedMatterId: null,
      projects: [PROJECT_KEYLINE, PROJECT_OTHER],
    }),
    { kind: "project_tools", projectId: "proj:keyline", toolId: "tool:release-check" },
  );

  // Inside top-level Automations section: mounted inline matter detail opens side-by-side; list/config opens full page
  assert.deepEqual(
    resolveToolInternalLinkDestination({
      toolId: globalTool.id,
      matchedTool: globalTool,
      section: "automations",
      partnerConfigOpen: false,
      mountedMatterId: "matter-auto-1",
      projects: [PROJECT_KEYLINE, PROJECT_OTHER],
    }),
    { kind: "matter_sidebar", toolId: "tool:download-stats" },
  );
  assert.deepEqual(
    resolveToolInternalLinkDestination({
      toolId: projectTool.id,
      matchedTool: projectTool,
      section: "automations",
      partnerConfigOpen: false,
      mountedMatterId: null,
      projects: [PROJECT_KEYLINE, PROJECT_OTHER],
    }),
    { kind: "project_tools", projectId: "proj:keyline", toolId: "tool:release-check" },
  );

  assert.deepEqual(
    resolveToolInternalLinkDestination({
      toolId: globalTool.id,
      matchedTool: globalTool,
      section: "chat",
      partnerConfigOpen: true,
      mountedMatterId: null,
      projects: [PROJECT_KEYLINE, PROJECT_OTHER],
    }),
    { kind: "global_tools", toolId: "tool:download-stats" },
  );

  // keyline://tools (no toolId) always navigates to Tools workbench
  assert.deepEqual(
    resolveToolInternalLinkDestination({
      section: "chat",
      partnerConfigOpen: false,
      mountedMatterId: null,
      projects: [PROJECT_KEYLINE],
    }),
    { kind: "global_tools" },
  );
});

test("resolveConversationSidebarTools supports global, project, and project_bound tools with or without a current project", () => {
  const globalTool = makeTool({ id: "tool:download-stats", slug: "download-stats" });
  const keylineTool = makeTool({
    id: "tool:release-check",
    slug: "release-check",
    projectId: PROJECT_KEYLINE.id,
    scopeMode: "project",
  });
  const otherProjectTool = makeTool({
    id: "tool:other-tool",
    slug: "other-tool",
    projectId: PROJECT_OTHER.id,
    scopeMode: "project",
  });
  const sharedTool = makeTool({
    id: "tool:git-panel",
    slug: "git-panel",
    scopeMode: "project_bound",
  });
  const allTools = [globalTool, keylineTool, otherProjectTool, sharedTool];

  // Unassigned task or partner chat (project = null) without explicit selection shows no tools tab
  const emptyNoProject = resolveConversationSidebarTools({
    project: null,
    projects: [PROJECT_KEYLINE, PROJECT_OTHER],
    tools: allTools,
    selectedToolId: null,
  });
  assert.equal(emptyNoProject.enabledTools.length, 0);
  assert.equal(emptyNoProject.activeTool, null);

  // Direct chat / unassigned task explicitly opens global tool
  const chatGlobal = resolveConversationSidebarTools({
    project: null,
    projects: [PROJECT_KEYLINE, PROJECT_OTHER],
    tools: allTools,
    selectedToolId: "tool:download-stats",
  });
  assert.deepEqual(chatGlobal.enabledTools.map((t) => t.id), ["tool:download-stats"]);
  assert.equal(chatGlobal.activeTool?.id, "tool:download-stats");
  assert.equal(chatGlobal.activeToolScope, "global");
  assert.equal(chatGlobal.activeToolProject, null);

  // Direct chat explicitly opens project-dedicated tool -> resolves its owning project context
  const chatProjectTool = resolveConversationSidebarTools({
    project: null,
    projects: [PROJECT_KEYLINE, PROJECT_OTHER],
    tools: allTools,
    selectedToolId: "release-check",
  });
  assert.equal(chatProjectTool.activeTool?.id, "tool:release-check");
  assert.equal(chatProjectTool.activeToolScope, "project");
  assert.equal(chatProjectTool.activeToolProject?.id, PROJECT_KEYLINE.id);

  // Direct chat explicitly opens project_bound tool -> falls back to first active project
  const chatSharedTool = resolveConversationSidebarTools({
    project: null,
    projects: [PROJECT_KEYLINE, PROJECT_OTHER],
    tools: allTools,
    selectedToolId: "tool:git-panel",
  });
  assert.equal(chatSharedTool.activeTool?.id, "tool:git-panel");
  assert.equal(chatSharedTool.activeToolScope, "project_bound");
  assert.equal(chatSharedTool.activeToolProject?.id, PROJECT_KEYLINE.id);

  // Project task opens a global tool -> appends global tool alongside project tools and clears project context
  const projectTaskWithGlobal = resolveConversationSidebarTools({
    project: PROJECT_KEYLINE,
    projects: [PROJECT_KEYLINE, PROJECT_OTHER],
    tools: allTools,
    selectedToolId: "tool:download-stats",
  });
  assert.deepEqual(
    projectTaskWithGlobal.enabledTools.map((t) => t.id),
    ["tool:release-check", "tool:git-panel", "tool:download-stats"],
  );
  assert.equal(projectTaskWithGlobal.activeTool?.id, "tool:download-stats");
  assert.equal(projectTaskWithGlobal.activeToolProject, null);

  // Direct chat explicitly opens project_bound tool with explicit selectedProjectId -> honors selectedProjectId
  const chatSharedToolExplicitProject = resolveConversationSidebarTools({
    project: null,
    projects: [PROJECT_KEYLINE, PROJECT_OTHER],
    tools: allTools,
    selectedToolId: "tool:git-panel",
    selectedProjectId: PROJECT_OTHER.id,
  });
  assert.equal(chatSharedToolExplicitProject.activeTool?.id, "tool:git-panel");
  assert.equal(chatSharedToolExplicitProject.activeToolScope, "project_bound");
  assert.equal(chatSharedToolExplicitProject.activeToolProject?.id, PROJECT_OTHER.id);

  // Project task opens another project's tool -> resolves that tool's owning project
  const projectTaskWithOtherProject = resolveConversationSidebarTools({
    project: PROJECT_KEYLINE,
    projects: [PROJECT_KEYLINE, PROJECT_OTHER],
    tools: allTools,
    selectedToolId: "tool:other-tool",
  });
  assert.equal(projectTaskWithOtherProject.activeTool?.id, "tool:other-tool");
  assert.equal(projectTaskWithOtherProject.activeToolProject?.id, PROJECT_OTHER.id);
});

test("AgentWorkspaceWindow and MatterXrayView wire tool links to conversation sidebars without closing on re-open", () => {
  const workspaceSource = readFileSync(join(import.meta.dirname, "AgentWorkspaceWindow.tsx"), "utf8");
  const matterSource = readFileSync(join(import.meta.dirname, "MatterXrayView.tsx"), "utf8");
  const extensionSource = readFileSync(join(import.meta.dirname, "ConversationToolsExtension.tsx"), "utf8");
  const inlineToolWinSource = readFileSync(join(import.meta.dirname, "../a2ui/InlineA2UIToolWindow.tsx"), "utf8");

  assert.match(workspaceSource, /resolveToolInternalLinkDestination\(/);
  assert.match(workspaceSource, /openToolInPartnerSidebar\(/);
  assert.match(workspaceSource, /partnerToolsExt\s*=\s*useConversationToolsExtension\(/);
  assert.match(workspaceSource, /toggle:\s*false/);
  assert.match(workspaceSource, /onOpenToolInSidebar=/);
  assert.match(matterSource, /onMountedMatterChange/);
  assert.match(matterSource, /const\s+requestedTool\s*=\s*tools\.find\(/);
  assert.match(matterSource, /toolHandoff:\s*companionToolHandoff/);
  assert.match(extensionSource, /initialInput=\{activeToolHandoff\?\.initialInput\}/);

  // Inline A2UI tool mini-window opens in the right sidebar instead of a standalone pinned window
  assert.match(inlineToolWinSource, /<span>(?:在侧边栏打开|\{tr\("在侧边栏打开",[^}]*\})<\/span>/);
  assert.match(inlineToolWinSource, /workspace\.onOpenToolInSidebar/);
  assert.doesNotMatch(inlineToolWinSource, /<span>独立窗口<\/span>/);
  assert.doesNotMatch(inlineToolWinSource, /在独立置顶窗口中打开/);
});
