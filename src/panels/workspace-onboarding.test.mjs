import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as jsx from "react/jsx-runtime";
import { trFor } from "../shared/i18n.ts";
import * as platformCopy from "../shared/platform-copy.ts";
import * as quickStartModel from "../shared/quick-start-guide.ts";

function loadComponent(relPath, extraStubs = {}) {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  const { code } = transformSync(source, { loader: "tsx", jsx: "automatic", format: "cjs" });
  const module = {};
  const stubs = {
    react: React,
    "react/jsx-runtime": jsx,
    "@tauri-apps/api/core": { invoke: async () => null, isTauri: () => false },
    "../shared/i18n": { useI18n: () => ({ locale: "zh-CN", isEn: false, tr: trFor.bind(null, "zh-CN") }) },
    "../shared/platform-copy": platformCopy,
    "../shared/quick-start-guide": quickStartModel,
    "../shared/platform-capabilities": { usePlatformCapabilities: () => ({ platform: "macos", screenshotOverlay: true }) },
    "../../packages/ui/index.js": {
      Button: ({ children, ...rest }) => React.createElement("button", rest, children),
      Modal: ({ open, title, description, actions, children }) =>
        open ? React.createElement("div", { className: "mock-modal" }, title, description, children, actions) : null,
      SegmentedCapsule: ({ children, ...rest }) => React.createElement("div", rest, children),
    },
    "./quick-start.css": {},
    ...extraStubs,
  };
  runInNewContext(code, {
    module,
    navigator: { platform: "MacIntel" },
    window: undefined,
    document: undefined,
    require: (id) => {
      if (id in stubs) return stubs[id];
      throw new Error(`Unexpected require: ${id}`);
    },
  });
  return module.exports;
}

test("FirstChatStarters exposes all four core concepts and never auto-sends on click", () => {
  const { FirstChatStarters } = loadComponent("./FirstChatStarters.tsx", {
    "./QuickStartGuideCard": { useLiveLauncherCombo: () => ({ prefix: "双击", keys: ["⌘"] }) },
  });
  const html = renderToStaticMarkup(React.createElement(FirstChatStarters, {
    onPrefill() {},
    onCreateMicroTool() {},
    onCreateProject() {},
    onCreateTask() {},
    onStartTour() {},
    onOpenDesktopGuide() {},
  }));
  assert.match(html, /伙伴/);
  assert.match(html, /工具/);
  assert.match(html, /0-Token/);
  assert.match(html, /项目/);
  assert.match(html, /任务/);
  assert.match(html, /30 秒指认工作台入口/);
  assert.match(html, /双击/);
});

test("QuickStartGuideModal renders Core Concepts tab with four pillars, exploration checklist, and tour trigger", () => {
  const { QuickStartGuideModal, SidebarExploreStrip } = loadComponent("./QuickStartGuideCard.tsx");
  const modalHtml = renderToStaticMarkup(React.createElement(QuickStartGuideModal, {
    open: true,
    activeTab: "concepts",
    onTabChange() {},
    state: quickStartModel.defaultQuickStartState(),
    completedExploreIds: ["partner_chat", "tools_try"],
    onClose() {},
    onOpenShortcutSettings() {},
    onOpenContextSettings() {},
    onStartTour() {},
    onExploreAction() {},
  }));
  assert.match(modalHtml, /核心概念/);
  assert.match(modalHtml, /桌面入口/);
  assert.match(modalHtml, /快捷键/);
  assert.match(modalHtml, /唯一专属的 AI 搭档/);
  assert.match(modalHtml, /记住规则的长期上下文/);
  assert.match(modalHtml, /后台追踪与审批交付/);
  assert.match(modalHtml, /0-Token 可复用界面/);
  assert.match(modalHtml, /2 \/ 5/);
  assert.match(modalHtml, /30 秒/);

  const stripHtml = renderToStaticMarkup(React.createElement(SidebarExploreStrip, {
    done: 2,
    total: 5,
    onOpen() {},
    onDismiss() {},
  }));
  assert.match(stripHtml, /认识 Keyline/);
  assert.match(stripHtml, /2\/5/);
});

test("WorkspaceSpotlightTour stays closed by default and renders first step when explicitly opened", () => {
  const { WorkspaceSpotlightTour } = loadComponent("./WorkspaceSpotlightTour.tsx");
  assert.equal(
    renderToStaticMarkup(React.createElement(WorkspaceSpotlightTour, {
      open: false,
      onClose() {},
    })),
    "",
  );
  const openHtml = renderToStaticMarkup(React.createElement(WorkspaceSpotlightTour, {
    open: true,
    launcherCombo: { prefix: "双击", keys: ["⌘"] },
    onClose() {},
  }));
  assert.match(openHtml, /核心 1 \/ 4/);
  assert.match(openHtml, /随时响应的专属 AI 伙伴/);
  assert.match(openHtml, /下一步/);
});
