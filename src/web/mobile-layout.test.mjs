import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  shouldCloseMobileListRailOnClick,
  shouldCloseMobileNavOnClick,
} from "../shared/mobile-web.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

function makeElement({ classes = [], attrs = {}, tag = "button", parent = null } = {}) {
  const classSet = new Set(classes);
  const tagLower = tag.toLowerCase();
  const el = {
    tagName: tag.toUpperCase(),
    parentElement: parent,
    hasAttribute: (name) => Object.prototype.hasOwnProperty.call(attrs, name),
    getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
    matches(selector) {
      return selector.split(",").some((raw) => {
        const part = raw.trim();
        if (!part) return false;
        // Support simple compound selectors like ".pp-org-popover button" via ancestor check
        const tokens = part.split(/\s+/);
        if (tokens.length > 1) {
          const leaf = tokens[tokens.length - 1];
          const ancestor = tokens.slice(0, -1).join(" ");
          return this.matches(leaf) && Boolean(this.parentElement?.closest(ancestor));
        }
        const attrMatch = part.match(/^\[([a-zA-Z0-9_-]+)(?:=['"]([^'"]+)['"])?\]$/);
        if (attrMatch) {
          const [, name, val] = attrMatch;
          if (!this.hasAttribute(name)) return false;
          return val === undefined || this.getAttribute(name) === val;
        }
        if (part.startsWith(".")) return classSet.has(part.slice(1));
        return part.toLowerCase() === tagLower;
      });
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
  };
  return el;
}

test("shouldCloseMobileNavOnClick keeps sidebar open for in-drawer popovers/accordions and closes for nav actions", () => {
  const sidebar = makeElement({ tag: "aside", classes: ["pp-sidebar"] });
  const orgTrigger = makeElement({
    tag: "button",
    classes: ["pp-org-switcher-btn"],
    attrs: { "aria-expanded": "false" },
    parent: sidebar,
  });
  const accountDock = makeElement({
    tag: "button",
    classes: ["pp-account-dock"],
    attrs: { "aria-haspopup": "dialog" },
    parent: sidebar,
  });
  const archivedToggle = makeElement({
    tag: "button",
    classes: ["pp-sidebar-archived-toggle"],
    attrs: { "aria-expanded": "false" },
    parent: sidebar,
  });
  const navTasks = makeElement({ tag: "button", classes: ["pp-nav-item"], parent: sidebar });
  const navSpan = makeElement({ tag: "span", classes: ["pp-nav-label"], parent: navTasks });
  const newTaskBtn = makeElement({ tag: "button", classes: ["pp-sidebar-new-task-btn"], parent: sidebar });
  const settingsBtn = makeElement({ tag: "button", classes: ["pp-foot-util-btn"], parent: sidebar });

  const orgPopover = makeElement({ tag: "div", classes: ["pp-org-popover"], parent: sidebar });
  const orgChoice = makeElement({ tag: "button", classes: ["pp-org-item"], parent: orgPopover });

  // Portaled account menu buttons (outside .pp-sidebar DOM subtree)
  const accountSettingsBtn = makeElement({
    tag: "button",
    classes: ["pp-account-pop-item"],
    attrs: { "data-mobile-nav-close": "true" },
  });
  const refreshStatusBtn = makeElement({
    tag: "button",
    classes: ["pp-account-pop-item"],
  });

  assert.equal(shouldCloseMobileNavOnClick(orgTrigger), false);
  assert.equal(shouldCloseMobileNavOnClick(accountDock), false);
  assert.equal(shouldCloseMobileNavOnClick(archivedToggle), false);
  assert.equal(shouldCloseMobileNavOnClick(refreshStatusBtn), false);

  assert.equal(shouldCloseMobileNavOnClick(navSpan), true);
  assert.equal(shouldCloseMobileNavOnClick(newTaskBtn), true);
  assert.equal(shouldCloseMobileNavOnClick(settingsBtn), true);
  assert.equal(shouldCloseMobileNavOnClick(orgChoice), true);
  assert.equal(shouldCloseMobileNavOnClick(accountSettingsBtn), true);
});

test("shouldCloseMobileListRailOnClick keeps secondary rail open for search/section toggles and closes on item selection", () => {
  const pane = makeElement({ tag: "aside", classes: ["pp-list-rail-pane"] });
  const searchWrap = makeElement({ tag: "label", classes: ["pp-chat-search"], parent: pane });
  const searchInput = makeElement({ tag: "input", parent: searchWrap });
  const sectionHead = makeElement({ tag: "button", classes: ["pp-rail-section-head"], parent: pane });
  const railItem = makeElement({ tag: "button", classes: ["pp-rail-item"], parent: pane });
  const railItemLabel = makeElement({ tag: "span", parent: railItem });
  const convRow = makeElement({ tag: "button", classes: ["pp-conv-row"], parent: pane });
  const archiveBtn = makeElement({ tag: "button", classes: ["pp-conv-archive-btn"], parent: convRow });

  assert.equal(shouldCloseMobileListRailOnClick(searchInput), false);
  assert.equal(shouldCloseMobileListRailOnClick(sectionHead), false);
  assert.equal(shouldCloseMobileListRailOnClick(archiveBtn), false);
  assert.equal(shouldCloseMobileListRailOnClick(railItemLabel), true);
  assert.equal(shouldCloseMobileListRailOnClick(convRow), true);
});

test("mobile web shell CSS and DeskListSidebar overlay rules prevent crushed sidebars and safe-area misalignment", () => {
  const webCss = fs.readFileSync(path.join(repoRoot, "src/web/web-shell.css"), "utf8");
  assert.match(webCss, /@media\s*\(max-width:\s*840px\)/);
  assert.match(webCss, /\.pp-list-rail-drawer\[data-mobile-overlay="true"\]/);
  assert.match(webCss, /\.pp-list-rail-mobile-backdrop/);
  assert.match(webCss, /\.pp-ws-drawer\[data-open="true"\]/);
  assert.match(webCss, /\.pp-settings-layout/);
  assert.match(webCss, /\.pp-partner-nav-pane/);
  assert.match(webCss, /\.pp-xray-thread-layout/);
  assert.match(webCss, /padding-top:\s*env\(safe-area-inset-top,\s*0px\)/);
  assert.match(webCss, /visibility:\s*hidden/);
  assert.match(webCss, /\.pp-dot-companion-stage/);
  assert.match(webCss, /\[data-ws-fullscreen-btn="true"\]/);

  // All 5 DeskListSidebar consumers wire onRequestClose so mobile overlay drawers dismiss cleanly
  for (const rel of [
    "src/panels/AgentWorkspaceWindow.tsx",
    "src/panels/PaperclipViews.tsx",
    "src/panels/ToolsWorkspaceView.tsx",
    "src/panels/AutomationsWorkspaceView.tsx",
    "src/panels/InboxView.tsx",
  ]) {
    const src = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    assert.match(src, /onRequestClose=/, `${rel} must pass onRequestClose to DeskListSidebar for mobile overlay dismissal`);
  }
});
