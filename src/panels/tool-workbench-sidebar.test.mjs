import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const { outputFiles } = await build({
  stdin: {
    contents: [
      'export { ToolsWorkspaceView } from "./ToolsWorkspaceView.tsx";',
      'export { useToolWorkbench } from "./ToolWorkbenchSidebar.tsx";',
      'export { useToolConversationActions } from "./ToolConversationContext.tsx";',
      'export { composerDraftCache } from "./draft-cache.ts";',
    ].join("\n"),
    resolveDir: import.meta.dirname,
  },
  bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
  external: ["react", "react-dom", "vega*"],
  loader: { ".css": "empty", ".png": "empty", ".svg": "empty", ".woff2": "empty" },
  logLevel: "silent", define: { "import.meta.env.DEV": "false" },
});
const module = { exports: {} };
const require = createRequire(import.meta.url);
const load = id => id.startsWith("vega") ? {} : require(id);
new Function("require", "module", "exports", outputFiles[0].text)(load, module, module.exports);
const { ToolsWorkspaceView, useToolWorkbench, useToolConversationActions } = module.exports;
const render = (component, props) => renderToStaticMarkup(React.createElement(component, props));

const tool = { id: "report", title: "Superun GA 日报", slug: "ga", sourceKind: "agent_authored", enabled: true, inputSchema: {} };
const agents = [
  { id: "archive", name: "归档伙伴", archived: true },
  { id: "product", name: "产品伙伴" },
  { id: "data", name: "数据伙伴", isSecretary: true },
];
const matters = ["第一项", "第二项", "第三项"].map((title, index) => ({
  task: { id: String(index), title, updatedAt: index + 1, text: title, status: "completed" },
  ownerAgentId: "product", matterPhase: "completed", disposition: index === 2 ? "closed" : "needs_action",
  pendingDecisionCount: 0, bossSummary: "核对渠道变化",
}));
const fail = () => assert.fail("choosing a sidebar or rendering a draft must not create, reassign or open a task");
function EmbeddedComposer() {
  return React.createElement("div", null, "真实任务内容", useToolConversationActions());
}
const task = {
  matterId: "0", viewKey: "report:42:0:org", content: React.createElement(EmbeddedComposer),
  onOpen: fail, onClose: fail, onReference: fail,
};
const workspace = props => render(ToolsWorkspaceView, {
  tools: [tool], agents, matters, activeOrgId: "org", launchRequest: { toolId: tool.id, nonce: 42 },
  onSubmitToolQuestion: fail, onSelectToolMatter: fail, ...props,
});

test("independent tool opens a draft beside the tool without attaching the last task", () => {
  const html = workspace({ recentMatterId: "0" });
  assert.match(html, /tools-ws-stage[\s\S]*pp-ws-drawer[\s\S]*tools-side-start/);
  assert.match(html, /数据伙伴/);
  assert.match(html, /继续已有任务|Continue a task/);
  assert.match(html, /引用当前视图|Reference this view/);
  assert.doesNotMatch(html, /真实任务内容/);
  assert.doesNotMatch(workspace({ tools: [{ ...tool, enabled: false }] }), /pp-ws-drawer/);
  assert.doesNotMatch(workspace({ launchRequest: { toolId: tool.id, intent: "manage", nonce: 43 } }), /pp-ws-drawer/);
});

test("only a matching tool, launch and organization can show the embedded composer", () => {
  const html = workspace({ toolTask: task });
  assert.match(html, /第一项/);
  assert.match(html, /在任务工作台打开|Open task workbench/);
  assert.match(html, /真实任务内容[\s\S]*tools-side-prefill/);
  assert.doesNotMatch(html, /tools-side-start/);
  for (const viewKey of ["report:41:0:org", "report:42:0:other", "other:42:0:org"]) {
    assert.doesNotMatch(workspace({ toolTask: { ...task, viewKey } }), /真实任务内容/);
  }
});

function Tab({ id }) {
  const { extensions } = useToolWorkbench({
    tool, viewKey: task.viewKey, agents, matters, task, recentMatterId: "1",
    defaultOpen: true, captureContext: { current: null }, onSelect: fail, onSubmit: fail,
  });
  assert.deepEqual(extensions.map(ext => ext.id), ["conversation", "tasks", "partners"]);
  return extensions.find(ext => ext.id === id).renderContent({ open: true, active: true });
}

test("tool tasks sort recent first, distinguish the active and last task, and group closed tasks separately", () => {
  const html = render(Tab, { id: "tasks" });
  assert.match(html, /搜索任务|Search tasks/);
  assert.match(html, /新建任务|New task/);
  assert.match(html, /第二项[\s\S]*(刚才|Recent)[\s\S]*第一项[\s\S]*(当前|Current)[\s\S]*(已完成|Completed)[\s\S]*第三项/);
});

test("partner selection offers a new draft, preserves the current lead and excludes archived partners", () => {
  const html = render(Tab, { id: "partners" });
  assert.match(html, /产品伙伴[\s\S]*(当前负责人|Current lead)/);
  assert.match(html, /数据伙伴/);
  assert.match(html, /原任务负责人不会改变|The original task keeps its lead/);
  assert.doesNotMatch(html, /归档伙伴/);
});

test("an unavailable selected partner keeps their draft, without silently changing the recipient or organization", () => {
  const key = "tool-workbench:" + JSON.stringify(["org", tool.id, "archive"]);
  module.exports.composerDraftCache.set(key, { text: "归档前写的内容", requestId: "original", attachments: [] });
  const workbenchSession = {
    states: { [JSON.stringify(["org", tool.id])]: { ownerId: "archive" } },
    references: { [key]: { visibleText: "引用的日报" } },
    setStates: fail, setReferences: fail,
  };
  for (const roster of [agents, agents.slice(1), [{ ...agents[0], orgId: "other", archived: false }, ...agents.slice(1)]]) {
    const html = workspace({ agents: roster, workbenchSession });
    assert.match(html, /这位伙伴已不可用|partner is unavailable/);
    assert.match(html, /引用的日报/);
    assert.match(html, /归档前写的内容/);
    assert.doesNotMatch(html, /与数据伙伴开始新任务|Start a task with 数据伙伴/);
    assert.match(html, /<button(?=[^>]*type="submit")(?=[^>]*disabled)[^>]*>/);
  }
  const otherOrg = workspace({ workbenchSession, activeOrgId: "other" });
  assert.doesNotMatch(otherOrg, /归档前写的内容|引用的日报|这位伙伴已不可用|partner is unavailable/);
});
