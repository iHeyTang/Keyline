import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeQuickStartProgress,
  defaultQuickStartState,
  defaultWorkspaceExploreState,
  dismissWorkspaceExploreStrip,
  formatAcceleratorTokens,
  formatLauncherBindingTokens,
  formatPttKeyCap,
  formatPttKeyLabel,
  loadQuickStartState,
  loadWorkspaceExploreState,
  markQuickStartStepDone,
  markWorkspaceExploreStepDone,
  markWorkspaceTourCompleted,
  normalizeQuickStartState,
  normalizeWorkspaceExploreState,
  reopenQuickStartGuide,
  reopenWorkspaceExploreStrip,
  resolveWorkspaceExploreProgress,
  saveQuickStartState,
  saveWorkspaceExploreState,
  toggleQuickStartStep,
  toLauncherKeyCombo,
} from "./quick-start-guide.ts";

describe("quick-start-guide state model", () => {
  it("normalizes corrupted or partial payloads safely", () => {
    assert.deepEqual(normalizeQuickStartState(null), defaultQuickStartState());
    assert.deepEqual(
      normalizeQuickStartState({
        completedIds: ["flash_launcher", "unknown_step", "flash_launcher", "context_menu"],
        dismissed: true,
        collapsed: false,
      }),
      {
        completedIds: ["flash_launcher", "context_menu"],
        dismissed: true,
        collapsed: false,
      },
    );
  });

  it("tracks completion, toggling, progress, and reopen cleanly", () => {
    let state = defaultQuickStartState();
    assert.deepEqual(computeQuickStartProgress(state), {
      done: 0,
      total: 4,
      allDone: false,
      percent: 0,
    });

    state = markQuickStartStepDone(state, "flash_launcher");
    state = markQuickStartStepDone(state, "flash_launcher");
    assert.deepEqual(state.completedIds, ["flash_launcher"]);

    state = toggleQuickStartStep(state, "screenshot_ask");
    state = toggleQuickStartStep(state, "context_menu");
    state = toggleQuickStartStep(state, "composer_syntax");
    assert.deepEqual(computeQuickStartProgress(state), {
      done: 4,
      total: 4,
      allDone: true,
      percent: 100,
    });

    state = toggleQuickStartStep(state, "screenshot_ask");
    assert.equal(computeQuickStartProgress(state).done, 3);

    const dismissed = { ...state, dismissed: true, collapsed: true };
    const reopened = reopenQuickStartGuide(dismissed);
    assert.equal(reopened.dismissed, false);
    assert.equal(reopened.collapsed, false);
    assert.deepEqual(reopened.completedIds, state.completedIds);
  });

  it("persists to and loads from storage", () => {
    const map = new Map();
    const storage = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => { map.set(k, v); },
    };
    const next = markQuickStartStepDone(defaultQuickStartState(), "composer_syntax");
    saveQuickStartState(storage, next);
    assert.deepEqual(loadQuickStartState(storage), next);
  });

  it("formats shortcut accelerators across macOS and Windows", () => {
    assert.deepEqual(formatAcceleratorTokens("Shift+Alt+KeyA", true), ["⇧", "⌥", "A"]);
    assert.deepEqual(formatAcceleratorTokens("Ctrl+Shift+KeyV", false), ["Ctrl", "Shift", "V"]);
    assert.deepEqual(formatLauncherBindingTokens({ kind: "doubleCommand" }, true), ["双击 ⌘"]);
    assert.deepEqual(toLauncherKeyCombo({ kind: "doubleCommand" }, true), { prefix: "双击", keys: ["⌘"] });
    assert.deepEqual(toLauncherKeyCombo({ kind: "chord", accelerator: "Alt+Space" }, true), { keys: ["⌥", "空格"] });
    assert.equal(formatPttKeyLabel("right_option"), "右 ⌥ Option");
    assert.equal(formatPttKeyCap("right_option"), "右 ⌥");
    assert.equal(formatPttKeyCap("fn"), "Fn");
  });

  it("tracks workspace exploration milestones from persisted state and live signals", () => {
    assert.deepEqual(normalizeWorkspaceExploreState(null), defaultWorkspaceExploreState());
    assert.deepEqual(
      normalizeWorkspaceExploreState({
        completedIds: ["partner_chat", "invalid", "partner_chat", "tools_try"],
        stripDismissed: true,
        tourCompleted: true,
      }),
      {
        completedIds: ["partner_chat", "tools_try"],
        stripDismissed: true,
        tourCompleted: true,
      },
    );

    let state = defaultWorkspaceExploreState();
    state = markWorkspaceExploreStepDone(state, "partner_chat");
    state = markWorkspaceExploreStepDone(state, "partner_chat");
    assert.deepEqual(state.completedIds, ["partner_chat"]);

    const progress = resolveWorkspaceExploreProgress(state, {
      hasChatTurn: false,
      hasToolOrPlaybook: true,
      hasProject: true,
      hasTask: false,
      hasDesktopEntry: false,
    });
    assert.deepEqual(progress, {
      completedIds: ["partner_chat", "tools_try", "project_create"],
      done: 3,
      total: 5,
      allDone: false,
      percent: 60,
    });

    const allDone = resolveWorkspaceExploreProgress(state, {
      hasChatTurn: true,
      hasToolOrPlaybook: true,
      hasProject: true,
      hasTask: true,
      hasDesktopEntry: true,
    });
    assert.equal(allDone.allDone, true);
    assert.equal(allDone.done, 5);
    assert.equal(allDone.percent, 100);

    const dismissed = dismissWorkspaceExploreStrip(state);
    assert.equal(dismissed.stripDismissed, true);
    assert.equal(reopenWorkspaceExploreStrip(dismissed).stripDismissed, false);
    assert.equal(markWorkspaceTourCompleted(state).tourCompleted, true);

    const map = new Map();
    const storage = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => { map.set(k, v); },
    };
    const saved = markWorkspaceTourCompleted(dismissed);
    saveWorkspaceExploreState(storage, saved);
    assert.deepEqual(loadWorkspaceExploreState(storage), saved);
  });
});
