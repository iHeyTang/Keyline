import test from "node:test";
import assert from "node:assert/strict";
import { matchesPanelShortcut } from "./workspace-panel-shortcuts.ts";

test("workspace panel shortcuts follow the manifest and the platform, without capturing normal input", () => {
  const key = { key: "j", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false };
  assert.equal(matchesPanelShortcut("Mod+J", key, false), true);
  assert.equal(matchesPanelShortcut("Mod+J", key, true), false);
  assert.equal(matchesPanelShortcut("Mod+Shift+K", { ...key, key: "K", metaKey: true, ctrlKey: false, shiftKey: true }, true), true);
  assert.equal(matchesPanelShortcut("Ctrl+Alt+J", { ...key, altKey: true }, true), true);
  for (const shortcut of [undefined, "J", "Cmd+J", "Ctrl+X", "Ctrl+Unknown+J"]) {
    assert.equal(matchesPanelShortcut(shortcut, key, false), false);
  }
  for (const flag of ["altKey", "shiftKey", "isComposing", "repeat", "defaultPrevented"]) {
    assert.equal(matchesPanelShortcut("Mod+J", { ...key, [flag]: true }, false), false);
  }
});
