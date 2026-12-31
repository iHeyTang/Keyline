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
      'export { useEmbeddedMatterShell, useToolConversationActions } from "./ToolConversationContext.tsx";',
      'export { IsolatedAgentComposer } from "./AgentComposer.tsx";',
      'export { browserWorkbenchSource } from "./ConversationBrowserExtension.tsx";',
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
const { ToolsWorkspaceView, useToolWorkbench, useEmbeddedMatterShell, useToolConversationActions } = module.exports;
const render = (component, props) => renderToStaticMarkup(React.createElement(component, props));

const tool = { id: "report", title: "Superun GA 日报", slug: "ga", sourceKind: "agent_authored", enabled: true, inputSchema: {} };
const agents = [
  { id: "archive", name: "归档伙伴", archived: true },
  { id: "product", slug: "product", name: "产品伙伴" },
  { id: "data", slug: "data", name: "数据伙伴", isSecretary: true },
];
const matters = ["第一项", "第二项", "第三项"].map((title, index) => ({
  task: { id: String(index), title, updatedAt: index + 1, text: title, status: "completed" },
  ownerAgentId: "product", matterPhase: "completed", disposition: index === 2 ? "closed" : "needs_action",
  pendingDecisionCount: 0, bossSummary: "核对渠道变化",
}));
const fail = () => assert.fail("rendering the sidebar must not create, reassign or open a task or chat");
function EmbeddedComposer() {
  const shell = useEmbeddedMatterShell();
  return React.createElement(
    "div",
    null,
    shell ? React.createElement("header", { className: "pp-xray-embedded-head" }, shell.backLabel, "|", shell.openLabel) : null,
    "真实任务内容",
    useToolConversationActions(),
  );
}
const task = {
  matterId: "0", viewKey: "report:42:0:org", content: React.createElement(EmbeddedComposer),
  onOpen: fail, onClose: fail, onReference: fail,
};
const partner = {
  agentId: "product", channelId: "direct", viewKey: task.viewKey, content: "伙伴私聊记录",
  onOpen: fail, onClose: fail, onReference: fail,
};
const partners = { getSide: () => ({ tab: "partners", open: true }), patchSide: fail, showTask: fail };
const actions = { onCreateToolTask: fail, onSelectToolMatter: fail, onSelectToolPartner: fail };
const workspace = props => render(ToolsWorkspaceView, {
  tools: [tool], agents, matters, activeOrgId: "org", launchRequest: { toolId: tool.id, nonce: 42 },
  ...actions, ...props,
});

function workbench(props = {}) {
  let result;
  render(() => {
    result = useToolWorkbench({
      tool, viewKey: task.viewKey, orgId: "org", agents, matters, defaultOpen: true,
      captureContext: { current: null }, ...actions, ...props,
    });
    return null;
  });
  return result;
}

const tasksSession = { getSide: () => ({ tab: "tasks", open: true }), patchSide: fail, showTask: fail };

test("independent tools render dynamic tabbed sidebar starting on blank launcher, and open Tasks list cleanly", () => {
  const { extensions, sidebar, tabGroup, returnScope } = workbench();
  assert.deepEqual(extensions.map(ext => ext.id), ["tasks", "partners"]);
  assert.equal(sidebar.activeExtensionId, "blank");
  assert.equal(tabGroup.tabs[0]?.extensionId, "blank");
  assert.equal(returnScope, undefined);
  const blankHtml = workspace({ recentMatterId: "1" });
  assert.match(blankHtml, /tools-ws-stage[\s\S]*pp-ws-drawer[\s\S]*pp-ws-launcher-search/);
  assert.match(blankHtml, /pp-ws-launcher-tile-label">任务</);
  assert.match(blankHtml, /pp-ws-launcher-tile-label">伙伴</);
  assert.match(blankHtml, /第二项[\s\S]*(刚才的任务|Recent task)/);
  assert.doesNotMatch(blankHtml, /真实任务内容|伙伴私聊记录|tools-side-start/);

  const tasksHtml = workspace({ recentMatterId: "1", workbenchSession: tasksSession });
  assert.match(tasksHtml, /tools-ws-stage[\s\S]*pp-ws-drawer[\s\S]*tools-side-list/);
  assert.match(tasksHtml, /搜索任务|Search tasks/);
  assert.match(tasksHtml, /新建任务|New task/);
  assert.match(tasksHtml, /第二项[\s\S]*(刚才|Recent)[\s\S]*第一项[\s\S]*(已完成|Completed)[\s\S]*第三项/);
  assert.doesNotMatch(tasksHtml, /真实任务内容|伙伴私聊记录|tools-side-start/);
  assert.doesNotMatch(workspace({ tools: [{ ...tool, enabled: false }] }), /pp-ws-drawer/);
  assert.doesNotMatch(workspace({ launchRequest: { toolId: tool.id, intent: "manage", nonce: 43 } }), /pp-ws-drawer/);

  // When browser host callbacks are provided, Tools sidebar also exposes built-in Browser
  const withBrowser = workbench({ onOpenFullBrowser: fail });
  assert.deepEqual(withBrowser.extensions.map(ext => ext.id), ["tasks", "partners", "browser"]);
});

test("the Tasks tab embeds the selected task via single-row shell context without duplicating tools-side-top", () => {
  const html = workspace({ toolTask: task, toolPartner: partner });
  assert.doesNotMatch(html, /class="tools-side-top"/);
  assert.match(html, /pp-xray-embedded-head[^>]*>(返回任务列表|Back to task list)\|(在任务工作台打开|Open task workbench)/);
  assert.match(html, /真实任务内容[\s\S]*tools-side-prefill[\s\S]*(新建任务|New task)/);
  assert.doesNotMatch(html, /搜索任务|Search tasks|伙伴私聊记录/);
});

test("the Partners tab lists available partners, then shows the selected direct chat", () => {
  const props = { workbenchSession: partners, toolTask: task };
  const list = workspace(props);
  assert.match(list, /搜索伙伴|Search partners/);
  assert.match(list, /产品伙伴/);
  assert.match(list, /数据伙伴/);
  assert.doesNotMatch(list, /归档伙伴|真实任务内容|伙伴私聊记录/);
  const chat = workspace({ ...props, toolPartner: partner });
  assert.match(chat, /返回伙伴列表|Back to partner list/);
  assert.match(chat, /产品伙伴[\s\S]*(新建任务|New task)[\s\S]*(在伙伴页打开|Open in Partners)/);
  assert.match(chat, /伙伴私聊记录/);
  assert.doesNotMatch(chat, /搜索伙伴|Search partners|真实任务内容/);
  const loading = workspace({ ...props, toolPartner: { ...partner, channelId: null, content: "加载中" } });
  assert.match(loading, /产品伙伴[\s\S]*<button[^>]*tools-side-open[^>]*disabled[\s\S]*加载中/);
});

test("only the active tab's target can receive tool output and references", () => {
  const both = { task, partner };
  assert.equal(workbench(both).returnScope, "task:0");
  assert.equal(workbench({ ...both, session: partners }).returnScope, "channel:direct");
  assert.equal(workbench({ partner }).returnScope, undefined);
  assert.equal(workbench({ task, session: partners }).returnScope, undefined);
  const loading = workbench({ task, session: partners, partner: { ...partner, channelId: null } });
  assert.equal(loading.returnScope, undefined);
  assert.equal(loading.quoteDisabled, true);
  assert.match(workbench().quoteLabel, /引用并新建任务|New task with reference/);
  assert.match(workbench(both).quoteLabel, /引用到任务|Reference in task/);
  assert.match(workbench({ ...both, session: partners }).quoteLabel, /引用到伙伴对话|Reference in partner chat/);
});

test("a stale launch, unavailable partner or another organization restores the list", () => {
  for (const viewKey of ["report:41:0:org", "report:42:0:other", "other:42:0:org"]) {
    assert.doesNotMatch(workspace({ toolTask: { ...task, viewKey } }), /真实任务内容/);
    assert.doesNotMatch(workspace({ toolPartner: { ...partner, viewKey }, workbenchSession: partners }), /伙伴私聊记录/);
  }
  for (const roster of [agents.slice(2), [{ ...agents[1], archived: true }], [{ ...agents[1], orgId: "other" }]]) {
    const html = workspace({ agents: roster, toolPartner: partner, workbenchSession: partners });
    assert.doesNotMatch(html, /伙伴私聊记录|产品伙伴/);
    assert.match(html, /搜索伙伴|Search partners/);
  }
});

test("selecting a partner opens their chat, while only the new-task action requests creation", () => {
  const calls = [];
  const { extensions } = workbench({
    onCreateToolTask: (...args) => calls.push(["create", ...args]),
    onSelectToolMatter: (...args) => calls.push(["task", ...args]),
    onSelectToolPartner: (...args) => calls.push(["partner", ...args]),
  });
  const [tasks, roster] = extensions.map(ext => ext.renderContent({ open: true }).props);
  tasks.onSelect(matters[0]);
  roster.onChoose(agents[1]);
  tasks.onCreate();
  assert.deepEqual(calls, [
    ["task", tool, task.viewKey, matters[0]],
    ["partner", tool, task.viewKey, agents[1]],
    ["create", tool, task.viewKey, undefined],
  ]);
});

test("automatic workbench context stays silent in chat and task composers", () => {
  const composer = (text, extra) => {
    const draft = { text, attachments: [], requestId: "draft" };
    return render(module.exports.IsolatedAgentComposer, {
      composer: { current: null }, available: true, pending: false,
      showCommandButtons: true, mentionAgents: [agents[1]],
      draftStore: { getSnapshot: () => draft, subscribe: fail, update: fail },
      onSubmit: fail, ...extra,
    });
  };
  const workbenchContext = { kind: "tools", label: tool.title, onRemove: fail };
  for (const submitLabel of [undefined, "派发任务"]) {
    const empty = composer("", { workbenchContext, submitLabel });
    assert.equal(empty, composer("", { submitLabel }));
    assert.doesNotMatch(empty, /agent-composer-chip|Superun GA 日报/);
    assert.match(empty, /<button(?=[^>]*type="submit")[^>]*disabled/);
    const filled = composer("新增为什么下降了？", { workbenchContext, submitLabel });
    assert.equal(filled, composer("新增为什么下降了？", { submitLabel }));
    assert.match(filled, /<textarea[^>]*>新增为什么下降了？<\/textarea>/);
    assert.doesNotMatch(filled, /<button(?=[^>]*type="submit")[^>]*disabled/);
  }
});

test("browser context uses the displayed page identity, with only a bounded host as its label", () => {
  const { browserWorkbenchSource } = module.exports;
  const tab = { tabId: "one", url: "https://shop.example/dashboard?token=private#details", title: "Private page" };
  const source = browserWorkbenchSource(tab);
  assert.equal(source.kind, "browser");
  assert.equal(source.label, "shop.example");
  assert.deepEqual(source.browserTab, { tabId: tab.tabId, url: tab.url });
  assert.notEqual(source.key, browserWorkbenchSource({ ...tab, tabId: "two" }).key);
  assert.notEqual(source.key, browserWorkbenchSource({ ...tab, url: tab.url + "2" }).key);
  assert.equal(browserWorkbenchSource(null), null);
  for (const url of ["", "about:blank", "https://", "file:///notes", "data:text/plain,hi"]) {
    assert.equal(browserWorkbenchSource({ ...tab, url }), null);
  }
  const long = "http://" + "abc.".repeat(25) + "example";
  assert.equal(browserWorkbenchSource({ ...tab, url: long }).label.length, 80);
});

test("embedded task shell converges to a single 44px header and unified 820px thread column without meta strip or CSS max-width hacks", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const panelsDir = import.meta.dirname;
  const xraySrc = fs.readFileSync(path.join(panelsDir, "MatterXrayView.tsx"), "utf8");
  const toolSideSrc = fs.readFileSync(path.join(panelsDir, "ToolWorkbenchSidebar.tsx"), "utf8");
  const browserWsSrc = fs.readFileSync(path.join(panelsDir, "BrowserWorkspaceView.tsx"), "utf8");
  const toolSideCss = fs.readFileSync(path.join(panelsDir, "tool-workbench-sidebar.css"), "utf8");
  const wsDiffCss = fs.readFileSync(path.join(panelsDir, "styles/desk-workspace-and-diff.css"), "utf8");

  assert.doesNotMatch(xraySrc, /pp-xray-embedded-meta/);
  assert.match(xraySrc, /useEmbeddedMatterShell\(\)/);
  assert.match(xraySrc, /className="pp-phase-pill pp-xray-embedded-status"/);
  assert.match(xraySrc, /className="pp-xray-embedded-open"/);
  assert.match(toolSideSrc, /<EmbeddedMatterShellContext\.Provider/);
  assert.match(browserWsSrc, /<EmbeddedMatterShellContext\.Provider/);
  assert.doesNotMatch(toolSideCss, /pp-xray-embedded-head:not\(:has\(button\)\)/);
  assert.doesNotMatch(wsDiffCss, /\.pp-xray-embedded-meta\b/);
  assert.doesNotMatch(wsDiffCss, /\.pp-xray-embedded\s+\.pp-task-thread-inner\s*\{[^}]*max-width:\s*100%/s);
});
