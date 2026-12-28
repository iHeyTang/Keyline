import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  resolveConversationSidebarTools,
  resolveToolInternalLinkDestination,
} from "./conversation-tool-routing.ts";
import { filterTools } from "./tool-search.ts";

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
    { kind: "matter_sidebar", toolId: "tool:release-check" },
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

  // A direct partner chat opens the tool workspace. Other chat surfaces retain their sidebar behavior.
  assert.deepEqual(
    resolveToolInternalLinkDestination({
      toolId: globalTool.id,
      matchedTool: globalTool,
      section: "chat",
      partnerConfigOpen: false,
      directPartnerChat: true,
      mountedMatterId: null,
    }),
    { kind: "global_tools", toolId: globalTool.id },
  );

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
    { kind: "global_tools", toolId: "tool:disabled-one" },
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
    { kind: "global_tools", toolId: "tool:release-check" },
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
    { kind: "global_tools", toolId: "tool:release-check" },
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

test("conversations without the task picker only expose explicitly selected tools", () => {
  const tools = [
    makeTool({ projectId: PROJECT_KEYLINE.id, scopeMode: "project" }),
    makeTool({ id: "other", slug: "other", scopeMode: "project_bound" }),
    makeTool({ id: "disabled", slug: "disabled", enabled: false }),
  ];
  for (const project of [null, PROJECT_KEYLINE, PROJECT_OTHER]) {
    for (const selectedToolId of [null, "", "disabled", "missing"]) {
      assert.deepEqual(resolveConversationSidebarTools({ tools, project, selectedToolId }),
        { activeTool: null, enabledTools: [] });
    }
    for (const tool of tools.slice(0, 2)) {
      assert.deepEqual(resolveConversationSidebarTools({ tools, project, selectedToolId: tool.slug }),
        { activeTool: tool, enabledTools: [tool] });
    }
  }
});

test("the task picker lists enabled tools but never selects one implicitly", () => {
  const daily = makeTool({ id: "tool:ga", slug: "superun-daily", title: "Superun GA 日报" });
  const disabled = makeTool({ id: "tool:off", slug: "off", enabled: false });
  const other = makeTool({ projectId: PROJECT_OTHER.id, scopeMode: "project" });
  const tools = [daily, disabled, other];
  const resolve = (selectedToolId, registry = tools) => resolveConversationSidebarTools({
    tools: registry, selectedToolId, taskPicker: true,
  });
  for (const selected of [null, "", disabled.id, disabled.slug, "removed"]) {
    assert.deepEqual(resolve(selected), { activeTool: null, enabledTools: [daily, other] });
  }
  assert.deepEqual(resolve(null, [daily]), { activeTool: null, enabledTools: [daily] });
  assert.deepEqual(resolve(daily.id, [disabled]), { activeTool: null, enabledTools: [] });
  assert.deepEqual(resolve(daily.slug), { activeTool: daily, enabledTools: [daily, other] });
  assert.deepEqual(resolve(other.id), { activeTool: other, enabledTools: [daily, other] });
});

test("the task picker and tool workspace share title, keyword and identifier search", () => {
  const daily = makeTool({
    id: "tool:stats-ga", slug: "platform-report", title: "Superun GA 日报",
    description: "查看注册渠道与活跃用户", keywords: ["analytics", "增长"],
  });
  const tools = [makeTool({}), daily];
  for (const query of ["  Superun ga ", "日报", "活跃", "增长", "ANALYTICS", "platform", "tool:stats"]) {
    assert.deepEqual(filterTools(tools, query), [daily]);
  }
  assert.deepEqual(filterTools(tools, "  "), tools);
  assert.deepEqual(filterTools(tools, "missing"), []);
});

test("the permanent task tools tab renders a picker, a selected tool or an empty state without changing partner chats", async () => {
  const require = createRequire(import.meta.url);
  const result = await build({
    entryPoints: [join(import.meta.dirname, "ConversationToolsExtension.tsx")],
    bundle: true, write: false, format: "esm", platform: "node", jsx: "automatic",
    loader: { ".css": "empty", ".png": "dataurl", ".svg": "dataurl", ".woff2": "empty" },
    plugins: [{
      name: "ssr-tools",
      setup(ctx) {
        ctx.onResolve({ filter: /^(react|react\/jsx-runtime|react-dom)$/ }, ({ path }) => ({
          path: pathToFileURL(require.resolve(path)).href, external: true,
        }));
      },
    }],
  });
  const { useConversationToolsExtension } = await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64"));
  const daily = makeTool({ id: "tool:ga", slug: "superun-daily", title: "Superun GA 日报" });
  const disabled = makeTool({ enabled: false });
  function Sidebar(props) {
    const { extension } = useConversationToolsExtension({
      tools: [daily, disabled], selectedToolId: null,
      onSelectToolId: () => assert.fail("render must not select a tool"),
      onOpenGlobalTools() {}, onReferenceToolView() {}, ...props,
    });
    const ctx = { open: true, active: true, usesExternalHeader: true };
    return React.createElement(React.Fragment, null, extension?.renderHeaderActions?.(ctx), extension?.renderContent(ctx));
  }
  const render = (props) => renderToStaticMarkup(React.createElement(Sidebar, props));
  const taskPickerScope = "task:demo";
  assert.equal(render({}), "");
  const picker = render({ taskPickerScope });
  assert.match(picker, /搜索工具|Search tools/);
  assert.match(picker, /Superun GA 日报/);
  assert.doesNotMatch(picker, /下载统计|pp-task-tool-promote|引用当前视图/);
  assert.match(render({ taskPickerScope, tools: [disabled] }), /暂无已启用的工具|No enabled tools/);
  const selected = render({ taskPickerScope, selectedToolId: daily.id });
  assert.match(selected, /pp-task-tool-switch/);
  assert.match(selected, /在工具工作台打开|Open in tool workspace/);
  assert.match(selected, /引用当前视图|Reference current view/);
  assert.doesNotMatch(selected, /pp-task-tool-picker/);
  const partner = render({ selectedToolId: daily.id });
  assert.match(partner, /pp-ws-tools-single-title/);
  assert.doesNotMatch(partner, /pp-task-tool-/);
});

test("no project chooser or project toolbox is offered for micro-tools", () => {
  for (const file of ["AgentWorkspaceWindow", "ToolsWorkspaceView", "ToolSettingsModal", "PaperclipViews", "ProjectEditorModal", "Launcher", "ContextPanel"]) {
    const source = readFileSync(join(import.meta.dirname, file + ".tsx"), "utf8");
    assert.doesNotMatch(source, /按项目使用|使用方式与试用项目|项目工具箱|项目小工具|project_bound|onOpenProjectTools|tool\.projectId|tool_set_scope|onSelectProjectTool/);
  }
  const workspace = readFileSync(join(import.meta.dirname, "AgentWorkspaceWindow.tsx"), "utf8");
  assert.match(workspace, /taskModalIntent === "task" && activeProjects.length > 0 && \(\s*<CapsuleSelect\s+id="task-project"/);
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
