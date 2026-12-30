import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const repoRoot = path.resolve(import.meta.dirname, "../..");

const { outputFiles } = await build({
  stdin: {
    contents: [
      'export { ConversationSidebar, resolveSidebarTabShortcutAction } from "./ConversationSidebar.tsx";',
      'export { createInitialSidebarTabGroup, openExtensionInSidebarTabs, openNewBlankSidebarTab } from "./conversation-sidebar-tabs.ts";',
    ].join("\n"),
    resolveDir: import.meta.dirname,
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom"],
  loader: { ".css": "empty", ".png": "empty", ".svg": "empty", ".woff2": "empty" },
  logLevel: "silent",
  define: { "import.meta.env.DEV": "false" },
});

const mod = { exports: {} };
const require = createRequire(import.meta.url);
new Function("require", "module", "exports", outputFiles[0].text)(require, mod, mod.exports);
const {
  ConversationSidebar,
  resolveSidebarTabShortcutAction,
  createInitialSidebarTabGroup,
  openExtensionInSidebarTabs,
  openNewBlankSidebarTab,
} = mod.exports;

test("ConversationSidebar tabbed mode renders blank New Tab launcher, inline '+' button, and keep-alive background panes", () => {
  const extensions = [
    {
      id: "overview",
      label: "概览",
      icon: "overview",
      renderContent: () => React.createElement("div", { "data-pane": "overview" }, "Overview Body"),
    },
    {
      id: "files",
      label: "文件",
      icon: "files",
      renderContent: () => React.createElement("div", { "data-pane": "files" }, "Files Body"),
    },
    {
      id: "browser",
      label: "浏览器",
      icon: "browser",
      keepAlive: false,
      renderContent: () => React.createElement("div", { "data-pane": "browser" }, "Browser Body"),
    },
    {
      id: "plugin:keyline-terminal:terminal",
      label: "终端",
      icon: "terminal",
      shortcutHint: "⌘J",
      launcherGroup: "primary",
      keepAlive: true,
      renderContent: ({ active }) => React.createElement("div", { "data-pane": "terminal", "data-active": String(active) }, "Terminal Body"),
    },
    {
      id: "resource:feishu:docs",
      label: "飞书文档",
      icon: "resource",
      launcherGroup: "plugin",
      renderContent: () => React.createElement("div", { "data-pane": "feishu" }, "Feishu Body"),
    },
  ];

  // 1. Default sole blank state hides the unclosable "+ 新标签页" pill & redundant "+" button,
  // keeping a clean topbar above the Codex/Antigravity launcher
  const blankGroup = createInitialSidebarTabGroup("blank");
  const blankHtml = renderToStaticMarkup(React.createElement(ConversationSidebar, {
    open: true,
    contextLabel: "测试任务",
    extensions,
    tabGroup: blankGroup,
    onSelectTab: () => {},
    onNewTab: () => {},
    onCloseTab: () => {},
    onOpenExtensionInTab: () => {},
    onOpenUrlInTab: () => {},
    launcherRecommendations: [
      { id: "rec-1", title: "需求方案.md", subtitle: "文档", icon: "doc", onSelect: () => {} },
    ],
  }));

  assert.doesNotMatch(blankHtml, /pp-ws-tabs-group/);
  assert.doesNotMatch(blankHtml, /pp-ws-tab-pill/);
  assert.doesNotMatch(blankHtml, /pp-ws-tab-add/);
  assert.doesNotMatch(blankHtml, /pp-ws-tab-close/);
  assert.match(blankHtml, /pp-ws-topbar/);
  assert.match(blankHtml, /pp-ws-launcher-search/);
  assert.match(blankHtml, /终端[\s\S]*⌘J|⌘J[\s\S]*终端/);
  assert.match(blankHtml, /更多插件与扩展|Plugins &amp; Extensions/);
  assert.match(blankHtml, /需求方案\.md/);

  // 1b. Opening a blank tab alongside an existing real tab renders a closable blank tab pill
  // with a launcher grid glyph (distinct from the '+' add button) and the inline '+' button
  let withRealAndBlank = openExtensionInSidebarTabs(blankGroup, { extensionId: "files" });
  withRealAndBlank = openNewBlankSidebarTab(withRealAndBlank);
  const realAndBlankHtml = renderToStaticMarkup(React.createElement(ConversationSidebar, {
    open: true,
    contextLabel: "测试任务",
    extensions,
    tabGroup: withRealAndBlank,
    onSelectTab: () => {},
    onNewTab: () => {},
    onCloseTab: () => {},
    onOpenExtensionInTab: () => {},
  }));
  assert.match(realAndBlankHtml, /pp-ws-tabs-group/);
  assert.match(realAndBlankHtml, /pp-ws-tab-pill[^>]*data-active="true"[^>]*data-blank="true"/);
  assert.match(realAndBlankHtml, /新标签页|New Tab/);
  assert.match(realAndBlankHtml, /pp-ws-tab-add/);
  assert.equal((realAndBlankHtml.match(/class="pp-ws-tab-close"/g) ?? []).length, 2);
  assert.match(realAndBlankHtml, /data-blank="true"[\s\S]*?<rect x="2\.6" y="2\.6"/);

  // 1c. Shortcut guards protect normal editors while allowing launcher input & sole-blank collapse/refocus
  assert.equal(resolveSidebarTabShortcutAction({
    key: "w",
    insideSidebar: false,
    fullscreen: true,
    isEditableTarget: true,
    isLauncherInput: false,
    isSoleBlankTab: true,
    hasActiveTab: true,
    canNewTab: true,
    canCloseTab: true,
    canCollapse: true,
  }), null, "Fullscreen Cmd+W must not collapse sidebar while typing in an external textarea");
  assert.equal(resolveSidebarTabShortcutAction({
    key: "w",
    insideSidebar: true,
    fullscreen: false,
    isEditableTarget: true,
    isLauncherInput: false,
    isSoleBlankTab: false,
    hasActiveTab: true,
    canNewTab: true,
    canCloseTab: true,
    canCollapse: true,
  }), null, "Cmd+W inside contenteditable/input in sidebar must not close active tab");
  assert.equal(resolveSidebarTabShortcutAction({
    key: "w",
    insideSidebar: true,
    fullscreen: false,
    isEditableTarget: true,
    isLauncherInput: true,
    isSoleBlankTab: true,
    hasActiveTab: true,
    canNewTab: true,
    canCloseTab: true,
    canCollapse: true,
  }), "collapse-sidebar", "Cmd+W in sole-blank launcher search collapses sidebar");
  assert.equal(resolveSidebarTabShortcutAction({
    key: "t",
    insideSidebar: true,
    fullscreen: false,
    isEditableTarget: true,
    isLauncherInput: true,
    isSoleBlankTab: true,
    hasActiveTab: true,
    canNewTab: false,
    canCloseTab: true,
    canCollapse: true,
  }), "focus-launcher", "Cmd+T on sole-blank tab focuses launcher without creating duplicate blank tabs");
  assert.equal(resolveSidebarTabShortcutAction({
    key: "w",
    insideSidebar: true,
    fullscreen: false,
    isEditableTarget: false,
    isLauncherInput: false,
    isSoleBlankTab: false,
    hasActiveTab: true,
    canNewTab: true,
    canCloseTab: true,
    canCollapse: true,
  }), "close-tab", "Cmd+W in multi-tab state closes active tab");

  // 2. Multiple open tabs: keepAlive terminal stays mounted (hidden), non-keepAlive browser unmounts when inactive
  let multi = openExtensionInSidebarTabs(blankGroup, { extensionId: "plugin:keyline-terminal:terminal" });
  multi = openExtensionInSidebarTabs(multi, { extensionId: "browser" });
  multi = openExtensionInSidebarTabs(multi, { extensionId: "files" });

  const multiHtml = renderToStaticMarkup(React.createElement(ConversationSidebar, {
    open: true,
    contextLabel: "测试任务",
    extensions,
    tabGroup: multi,
    onSelectTab: () => {},
    onNewTab: () => {},
    onCloseTab: () => {},
    onOpenExtensionInTab: () => {},
  }));

  assert.match(multiHtml, /pp-ws-tab-close/);
  assert.match(multiHtml, /data-pane="files"/);
  assert.match(multiHtml, /data-pane="terminal"[^>]*data-active="false"/);
  assert.doesNotMatch(multiHtml, /data-pane="browser"/, "Inactive non-keepAlive browser tab must not mount WKWebView host");

  // 3. Multi-open: opening two instances of the same extension mounts two separate tab pills without blue singleton highlight
  let dup = openExtensionInSidebarTabs(multi, { extensionId: "files", multiInstance: true });
  const dupHtml = renderToStaticMarkup(React.createElement(ConversationSidebar, {
    open: true,
    contextLabel: "测试任务",
    extensions,
    tabGroup: dup,
    onSelectTab: () => {},
    onNewTab: () => {},
    onCloseTab: () => {},
    onOpenExtensionInTab: () => {},
  }));
  assert.equal((dupHtml.match(/class="pp-ws-tab-pill-label">文件<\/span>/g) ?? []).length, 2);

  // 4. Tab leading icon slot: each tab instance can register its own leading icon (favicon, file icon, avatar, etc.)
  // while returning null falls back cleanly to the default SidebarExtensionGlyph.
  const slottedExtensions = [
    {
      id: "browser",
      label: "浏览器",
      icon: "browser",
      resolveTabLabel: (tab) => (tab.browserTabId === "btab-1" ? "百度一下" : "浏览器"),
      renderTabIcon: (tab) => (tab.browserTabId === "btab-1"
        ? React.createElement("img", { className: "pp-ws-tab-favicon", src: "data:image/png;base64,AA==" })
        : null),
      renderContent: () => React.createElement("div", null, "Browser"),
    },
    {
      id: "files",
      label: "文件",
      icon: "files",
      resolveTabLabel: () => "design.pdf",
      renderTabIcon: () => React.createElement("span", { className: "pp-ws-tab-file-icon", "data-kind": "pdf" }, "PDF"),
      renderContent: () => React.createElement("div", null, "Files"),
    },
  ];
  let slottedGroup = createInitialSidebarTabGroup("blank");
  slottedGroup = openExtensionInSidebarTabs(slottedGroup, { extensionId: "browser", browserTabId: "btab-1" });
  slottedGroup = openExtensionInSidebarTabs(slottedGroup, { extensionId: "browser", multiInstance: true });
  slottedGroup = openExtensionInSidebarTabs(slottedGroup, { extensionId: "files" });
  const slottedHtml = renderToStaticMarkup(React.createElement(ConversationSidebar, {
    open: true,
    contextLabel: "测试任务",
    extensions: slottedExtensions,
    tabGroup: slottedGroup,
    onSelectTab: () => {},
    onNewTab: () => {},
    onCloseTab: () => {},
    onOpenExtensionInTab: () => {},
  }));
  assert.match(slottedHtml, /pp-ws-tab-pill-icon" data-slot-custom="true"[^>]*><img class="pp-ws-tab-favicon"/);
  assert.match(slottedHtml, /pp-ws-tab-pill-icon" data-slot-custom="true"[^>]*><span class="pp-ws-tab-file-icon" data-kind="pdf"/);
  assert.match(slottedHtml, /class="pp-ws-tab-pill-icon" aria-hidden="true"><svg/, "Unbound browser tab falls back to default glyph");
});

test("Task, Partner, and primary Browser views wire dynamic sidebar tabs, sidebar plugin slots, and primary Browser navigation", () => {
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const browserWsSrc = fs.readFileSync(path.join(repoRoot, "src/panels/BrowserWorkspaceView.tsx"), "utf8");
  const drawerSrc = fs.readFileSync(path.join(repoRoot, "src/panels/WorkspaceBottomDrawer.tsx"), "utf8");
  const helpersSrc = fs.readFileSync(path.join(repoRoot, "src/panels/workspace-window-helpers.tsx"), "utf8");

  // Bottom drawer slot remains intact in Keyline core while sidebarPanels also honor panel shortcuts (e.g. Mod+J)
  assert.match(drawerSrc, /slot === "conversation\.bottom_drawer"/);
  assert.match(drawerSrc, /slot === "conversation\.sidebar"/);
  assert.match(drawerSrc, /sidebarPanels\.find\(\(panel\) => matchesPanelShortcut\(/);
  assert.match(drawerSrc, /onToggleSidebarPanel\?/);

  // Task detail wires dynamic tabs + plugin sidebar extensions + launcher recommendations
  assert.match(xraySrc, /tabGroup=\{resolvedTabGroup\}/);
  assert.match(xraySrc, /buildPluginSidebarExtensions\(/);
  assert.match(xraySrc, /onToggleSidebarPanel:\s*handleTogglePluginSidebarPanel/);
  assert.match(xraySrc, /launcherRecommendations=\{taskLauncherRecommendations\}/);

  // External messages reader stays focused without a right workspace sidebar drawer
  assert.doesNotMatch(workspaceSrc, /<ConversationSidebarDrawer\b/);
  assert.match(workspaceSrc, /<ExternalMessagesReaderBar/);

  // Browser promoted to primary navigation alongside Tasks, Partners, and Tools, with its own dynamic right sidebar
  assert.match(helpersSrc, /export type DeskSection =[^;]*"browser"/);
  assert.match(helpersSrc, /case "browser":/);
  assert.match(workspaceSrc, /<NavIcon kind="browser" \/>/);
  assert.match(workspaceSrc, /<BrowserWorkspaceView\b/);
  assert.match(browserWsSrc, /<EmbeddedBrowserView[\s\S]*?standalone/);
  assert.match(browserWsSrc, /<ConversationSidebar[\s\S]*?tabGroup=\{tabGroup\}/);
  assert.match(browserWsSrc, /useWorkspacePluginContributions\(/);
  assert.match(browserWsSrc, /<ToolTaskChooser\b/);
  assert.match(browserWsSrc, /<ToolPartnerChooser\b/);

  // Tools workspace also uses the unified dynamic tabbed sidebar with Tasks, Partners, Browser, and sidebar plugins
  const toolsWsSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ToolsWorkspaceView.tsx"), "utf8");
  const toolSideSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ToolWorkbenchSidebar.tsx"), "utf8");
  assert.match(toolsWsSrc, /<ConversationSidebar[\s\S]*?tabGroup=\{tabGroup\}/);
  assert.match(toolsWsSrc, /onNewTab=\{onNewTab\}/);
  assert.match(toolSideSrc, /useConversationBrowserExtension\(/);
  assert.match(toolSideSrc, /useWorkspacePluginContributions\(/);
  assert.match(toolSideSrc, /buildPluginSidebarExtensions\(/);

  // Sidebar browser runs in single-tab mode (no nested inner eb-split-tabbar) and recycles closed user tabs,
  // while the standalone primary Browser workspace portals its tabs directly into DeskHeader's main slot
  // (removing the redundant second-row eb-split-tabbar and placing library/settings controls on the toolbar).
  const ebSrc = fs.readFileSync(path.join(repoRoot, "src/panels/EmbeddedBrowserView.tsx"), "utf8");
  const browserExtSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ConversationBrowserExtension.tsx"), "utf8");
  const deskHeaderSrc = fs.readFileSync(path.join(repoRoot, "src/panels/DeskHeader.tsx"), "utf8");
  assert.match(deskHeaderSrc, /onMainSlotChange\?:\s*\(el:\s*HTMLDivElement \| null\)\s*=>\s*void/);
  assert.match(deskHeaderSrc, /className="pp-shell-main-slot"/);
  assert.match(browserWsSrc, /onMainSlotChange=\{setHeaderMainSlotEl\}/);
  assert.match(browserWsSrc, /headerSlot=\{headerMainSlotEl\}/);
  assert.match(ebSrc, /const usesHeaderSlot = headerSlot !== undefined && !singleTab;/);
  assert.match(ebSrc, /\{usesHeaderSlot && headerSlot && createPortal\(/);
  assert.match(ebSrc, /\{!singleTab && !usesHeaderSlot && \(\s*<div className="eb-split-tabbar">/);
  assert.match(ebSrc, /data-single-tab=\{singleTab \? "true" : undefined\}/);
  assert.match(ebSrc, /data-header-slot=\{usesHeaderSlot \? "true" : undefined\}/);
  assert.match(ebSrc, /\{\(singleTab \|\| usesHeaderSlot\) && \(\s*<div className="eb-toolbar-actions">/);
  assert.match(browserExtSrc, /singleTab=\{useSingleTab\}/);
  assert.match(browserExtSrc, /boundTabId=\{boundTabId\}/);
  assert.match(browserExtSrc, /export function maybeCloseRecycledBrowserTab\(/);
  assert.match(xraySrc, /maybeCloseRecycledBrowserTab\(/);
  assert.match(workspaceSrc, /maybeCloseRecycledBrowserTab\(/);
  assert.match(toolSideSrc, /maybeCloseRecycledBrowserTab\(/);
  assert.doesNotMatch(browserWsSrc, /singleTab/);

  // Conversation links, capability tabs, and main browser URL opens all bind/propagate the created tabId & snapshot
  assert.match(workspaceSrc, /const revealBoundBrowserTab = \(targetTabId\?: string \| null\) =>/);
  assert.match(workspaceSrc, /revealBoundBrowserTab\(action\.tabId\)/);
  assert.match(workspaceSrc, /const createdTabId = result && "tabId" in result[\s\S]*?revealBoundBrowserTab\(createdTabId\)/);
  assert.doesNotMatch(workspaceSrc, /setWorkspaceSidebarTab\("browser"\)/);
  assert.match(xraySrc, /<CapabilityDock[^>]*onOpenTab=\{\(tabId\) => openTaskBrowserTab\(tabId\)\}/);
  assert.match(browserWsSrc, /const snap = res && "tabs" in res \? res : res\?\.snapshot;/);

  // Every tab instance extension registers its leading icon slot (favicon / file icon / tool glyph / task status / partner avatar / plugin icon)
  const filesExtSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ConversationFilesExtension.tsx"), "utf8");
  const wikiExtSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ConversationWikiExtension.tsx"), "utf8");
  const toolsExtSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ConversationToolsExtension.tsx"), "utf8");
  const partnerTasksSrc = fs.readFileSync(path.join(repoRoot, "src/panels/PartnerTasksExtension.tsx"), "utf8");
  const pluginExtSrc = fs.readFileSync(path.join(repoRoot, "src/panels/sidebar-plugin-extensions.tsx"), "utf8");
  assert.match(browserExtSrc, /renderTabIcon:[\s\S]*?<BrowserFavicon\b/);
  assert.match(filesExtSrc, /renderTabIcon:[\s\S]*?<FileTypeIcon\b/);
  assert.match(wikiExtSrc, /renderTabIcon:[\s\S]*?<FileTypeIcon\b/);
  assert.match(toolsExtSrc, /renderTabIcon\s*=\s*\(tabInstance[\s\S]*?<ToolGlyph\b/);
  assert.match(toolSideSrc, /renderTabIcon:[\s\S]*?<MatterStatusGlyph\b/);
  assert.match(toolSideSrc, /renderTabIcon:[\s\S]*?<PartnerAvatar\b/);
  assert.match(browserWsSrc, /renderTabIcon:[\s\S]*?<MatterStatusGlyph\b/);
  assert.match(browserWsSrc, /renderTabIcon:[\s\S]*?<PartnerAvatar\b/);
  assert.match(partnerTasksSrc, /renderTabIcon:[\s\S]*?<MatterStatusGlyph\b/);
  assert.match(pluginExtSrc, /renderTabIcon:\s*\(\)\s*=>\s*customIconNode/);

  // Task detail wires TaskSideChatExtension as a task-centric sidebar tab with unified topbar history/new actions and main-task handoffs
  const sideChatSrc = fs.readFileSync(path.join(repoRoot, "src/panels/TaskSideChatExtension.tsx"), "utf8");
  const chatChannelModelSrc = fs.readFileSync(path.join(repoRoot, "src/panels/chat-channel-model.ts"), "utf8");
  assert.match(xraySrc, /useTaskSideChatExtension\(/);
  assert.match(xraySrc, /taskSideChatExt\.extension \? \["sidechat"\]/);
  assert.match(xraySrc, /onReferenceToMainTask:\s*handleReferenceFromSideChat/);
  assert.match(sideChatSrc, /id:\s*"sidechat"/);
  assert.match(sideChatSrc, /parentTaskId:\s*matterId/);
  assert.doesNotMatch(sideChatSrc, /renderTabIcon:/);
  assert.doesNotMatch(sideChatSrc, /PartnerAvatar/);
  assert.doesNotMatch(sideChatSrc, /pp-sidechat-bar\b/);
  assert.match(sideChatSrc, /renderHeaderActions:[\s\S]*?<SideChatHeaderActions\b/);
  assert.match(sideChatSrc, /createPortal\(/);
  assert.match(sideChatSrc, /mentionAgents=\{\[\]\}/);
  assert.match(sideChatSrc, /<ChatTurnRow\b/);
  assert.match(sideChatSrc, /<IsolatedAgentComposer\b/);
  assert.match(sideChatSrc, /<ActiveAsyncCommandDock\b/);
  assert.match(sideChatSrc, /<ActiveWakeupWatchDock\b/);
  assert.match(sideChatSrc, /<CapabilityDock\b/);
  assert.match(sideChatSrc, /focusedApprovalId=\{focusedApprovalId\}/);
  assert.match(sideChatSrc, /引用回主任务/);
  assert.match(sideChatSrc, /转为新任务/);
  assert.match(chatChannelModelSrc, /export function isSideChatChannel\(/);

  // Side chat stream, docks, and composer share the centered --agent-column-width reading column
  // with higher specificity than .pp-chat-main .agent-history-inner / .agent-composer / .kl-cap-dock.
  const sideChatCss = fs.readFileSync(path.join(repoRoot, "src/panels/styles/task-side-chat.css"), "utf8");
  const deskShellCss = fs.readFileSync(path.join(repoRoot, "src/panels/styles/desk-shell.css"), "utf8");
  const lastMatchBody = (css, regex) => {
    const matches = [...css.matchAll(regex)];
    return matches.length > 0 ? matches[matches.length - 1][1] : null;
  };

  const streamInnerBody = lastMatchBody(
    sideChatCss,
    /\.pp-sidechat-pane\s+\.pp-sidechat-stream-inner\.agent-history-inner\s*\{([^}]*)\}/g,
  );
  assert.ok(streamInnerBody, "side chat stream inner must scope under .pp-sidechat-pane to beat .pp-chat-main .agent-history-inner");
  assert.match(streamInnerBody, /width:\s*min\(100%,\s*var\(--agent-column-width/);
  assert.match(streamInnerBody, /margin:\s*0\s+auto\b/);
  assert.doesNotMatch(sideChatCss, /\.pp-sidechat-stream-inner[^{]*\{[^}]*margin:\s*0\s*;/);

  const capDockBody = lastMatchBody(sideChatCss, /\.pp-sidechat-pane\s*>\s*\.kl-cap-dock\s*\{([^}]*)\}/g);
  assert.ok(capDockBody, "side chat CapabilityDock must align with the centered reading column");
  assert.match(capDockBody, /margin:\s*6px\s+auto\s+8px\b/);
  assert.doesNotMatch(sideChatCss, /\.kl-cap-dock[^{]*\{[^}]*width:\s*100%\s*;/);

  const dockWrapBody = lastMatchBody(sideChatCss, /\.pp-sidechat-pane\s+\.pp-sidechat-dock-wrap\s*\{([^}]*)\}/g);
  assert.ok(dockWrapBody, "side chat dock wrap must align with the centered reading column");
  assert.match(dockWrapBody, /width:\s*min\(100%,\s*var\(--agent-column-width/);
  assert.match(dockWrapBody, /margin:\s*0\s+auto\b/);

  const composerBody = lastMatchBody(
    sideChatCss,
    /\.pp-sidechat-pane\s+\.pp-sidechat-composer-shell\s+\.agent-composer-wrap,\s*\.pp-sidechat-pane\s+\.pp-sidechat-composer-shell\s+\.agent-composer\s*\{([^}]*)\}/g,
  );
  assert.ok(composerBody, "side chat composer must scope under .pp-sidechat-pane and center cleanly");
  assert.match(composerBody, /width:\s*min\(100%,\s*var\(--agent-column-width/);
  assert.match(composerBody, /margin-left:\s*auto\b/);
  assert.match(composerBody, /margin-right:\s*auto\b/);
  assert.doesNotMatch(sideChatCss, /\.pp-sidechat-composer-shell[^{]*\.agent-composer[^{]*\{[^}]*margin-(?:left|right):\s*0\b/);

  // Ensure desk-shell.css does not introduce a higher-specificity override on side chat history/composer.
  assert.doesNotMatch(deskShellCss, /\.pp-sidechat-pane[^{]*\.(?:agent-history-inner|agent-composer)\b/);
});

test("split-column layout gives primary and right side columns independent 42px topbars without header sidePane portals", () => {
  const deskHeaderSrc = fs.readFileSync(path.join(repoRoot, "src/panels/DeskHeader.tsx"), "utf8");
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const sidebarSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ConversationSidebar.tsx"), "utf8");
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const toolsSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ToolsWorkspaceView.tsx"), "utf8");
  const browserSrc = fs.readFileSync(path.join(repoRoot, "src/panels/BrowserWorkspaceView.tsx"), "utf8");
  const deskShellCss = fs.readFileSync(path.join(repoRoot, "src/panels/styles/desk-shell.css"), "utf8");
  const wsDiffCss = fs.readFileSync(path.join(repoRoot, "src/panels/styles/desk-workspace-and-diff.css"), "utf8");

  // DeskHeader no longer splits a topbar via sidePane / pp-shell-side-shell portals.
  assert.doesNotMatch(deskHeaderSrc, /DeskHeaderSidePane|pp-shell-side-shell|pp-shell-side-slot|--pp-header-side-width/);
  assert.match(deskHeaderSrc, /export function useDeskSideColumnSlot\(/);
  assert.match(deskHeaderSrc, /export function useDeskContentWidth\(/);

  // AgentWorkspaceWindow splits .pp-content-column horizontally into .pp-primary-column + .pp-side-column-slot.
  assert.match(workspaceSrc, /className="pp-primary-column"/);
  assert.match(workspaceSrc, /className="pp-side-column-slot"/);
  assert.match(workspaceSrc, /className="pp-shell-pinned-slot"/);
  assert.match(deskShellCss, /\.pp-content-column\s*\{[^}]*flex-direction:\s*row;/s);
  assert.doesNotMatch(deskShellCss, /\.pp-shell-side-shell\b|--pp-header-side-width/);

  // ConversationSidebarDrawer portals into sideColumnSlot and ConversationSidebar owns its own 42px .pp-ws-topbar.
  assert.match(sidebarSrc, /const sideColumnSlot = useDeskSideColumnSlot\(\);/);
  assert.match(sidebarSrc, /<header className="pp-ws-topbar" data-tauri-drag-region>/);
  assert.match(wsDiffCss, /\.pp-ws-topbar\s*\{[^}]*height:\s*calc\(var\(--pp-topbar-height,\s*42px\)\s*\+\s*1px\);/s);

  // Task, Tools, and Browser views all wire width onto ConversationSidebarDrawer without DeskHeader sidePane portals.
  for (const [label, src] of [["MatterXrayView", xraySrc], ["ToolsWorkspaceView", toolsSrc], ["BrowserWorkspaceView", browserSrc]]) {
    assert.doesNotMatch(src, /sidePane\s*=/, `${label} must not pass legacy sidePane to DeskHeader`);
    assert.doesNotMatch(src, /headerSlotEl/, `${label} must not pass legacy sidebar headerSlotEl to ConversationSidebar`);
    assert.match(src, /useDeskContentWidth\(\)/, `${label} should read total split width from DeskHeaderProvider`);
  }
});
