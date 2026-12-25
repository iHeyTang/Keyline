import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { resolveWorkspaceShellVisibility } from "./workspace-shell-visibility.ts";
import { readDeskCss } from "./read-desk-css.mjs";

const BASE = {
  hasBundle: false,
  hasError: false,
  section: "tasks",
  showOrgOnboarding: false,
  showFirstAgentOnboarding: false,
  needsFirstOrg: false,
  needsFirstAgent: false,
};

test("hides the sidebar and shows full-window WorkspaceLoading for every workspace section before bundle loads", () => {
  for (const section of ["tasks", "chat", "tools", "browser", "automations", "marketplace"]) {
    assert.deepEqual(
      resolveWorkspaceShellVisibility({ ...BASE, section }),
      {
        isWorkspaceLoading: true,
        isOnboardingCard: false,
        hideSidebar: true,
      },
      `section=${section} should stay full-bleed without sidebar while loading`,
    );
  }
});

test("keeps settings accessible without WorkspaceLoading during deep links or error recovery", () => {
  assert.deepEqual(
    resolveWorkspaceShellVisibility({ ...BASE, section: "settings" }),
    {
      isWorkspaceLoading: false,
      isOnboardingCard: false,
      hideSidebar: false,
    },
  );
  assert.deepEqual(
    resolveWorkspaceShellVisibility({ ...BASE, hasError: true, section: "tasks" }),
    {
      isWorkspaceLoading: false,
      isOnboardingCard: false,
      hideSidebar: false,
    },
  );
});

test("reveals the sidebar once the workspace bundle is ready and preserves onboarding full-bleed rules", () => {
  assert.deepEqual(
    resolveWorkspaceShellVisibility({ ...BASE, hasBundle: true, section: "tasks" }),
    {
      isWorkspaceLoading: false,
      isOnboardingCard: false,
      hideSidebar: false,
    },
  );
  assert.deepEqual(
    resolveWorkspaceShellVisibility({
      ...BASE,
      hasBundle: true,
      section: "tasks",
      needsFirstOrg: true,
      showOrgOnboarding: true,
    }),
    {
      isWorkspaceLoading: false,
      isOnboardingCard: true,
      hideSidebar: true,
    },
  );
  assert.deepEqual(
    resolveWorkspaceShellVisibility({
      ...BASE,
      hasBundle: true,
      section: "settings",
      needsFirstAgent: true,
    }),
    {
      isWorkspaceLoading: false,
      isOnboardingCard: false,
      hideSidebar: true,
    },
  );
});

test("AgentWorkspaceWindow wires full-bleed loading visibility, drag region, view gating, and shortcut guards", () => {
  const workspaceSrc = readFileSync(join(import.meta.dirname, "AgentWorkspaceWindow.tsx"), "utf8");
  assert.match(workspaceSrc, /resolveWorkspaceShellVisibility\s*\(\s*\{/);
  assert.match(workspaceSrc, /data-full-bleed=\{hideSidebar \? "true" : undefined\}/);
  assert.match(workspaceSrc, /data-workspace-loading=\{isWorkspaceLoading \? "true" : undefined\}/);
  assert.match(workspaceSrc, /<main className="pp-main" data-tauri-drag-region=\{isWorkspaceLoading \? "" : undefined\}>/);
  assert.match(workspaceSrc, /\{isWorkspaceLoading && <WorkspaceLoading \/>\}/);
  assert.match(
    workspaceSrc,
    /\{bundle && !showOrgOnboarding && \(section === "tools" \|\| section === "browser" \|\| \(section === "chat" && !showFirstAgentOnboarding\)\)/,
  );
  assert.match(workspaceSrc, /else if \(isWorkspaceLoading \|\| showOrgOnboarding \|\| showFirstAgentOnboarding\)/);

  const deskCss = readDeskCss(join(import.meta.dirname, "paperclip-desk.css"));
  assert.match(
    deskCss,
    /\.pp-desk\[data-windows-layout\]\[data-workspace-loading\]:not\(:has\(\.pp-org-switcher\)\)\s+\.pp-shell-header/,
  );
});
