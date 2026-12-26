import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createImeCompositionGuard } from "../shared/ime-guard.ts";
import { shouldHandleLauncherKey } from "./launcher-keys.ts";

function key(name, options = {}) {
  return {
    key: name,
    getModifierState: () => false,
    ...options,
  };
}

test("Windows dispatch accepts only Enter and Ctrl+Enter from the prompt", () => {
  const ime = createImeCompositionGuard();
  for (const ctrlKey of [false, true]) {
    assert.equal(shouldHandleLauncherKey(key("Enter", { ctrlKey }), ime, true, true), true);
    assert.equal(shouldHandleLauncherKey(key("Enter", { ctrlKey }), ime, true, false), false);
    for (const blocked of ["altKey", "shiftKey", "metaKey", "repeat", "defaultPrevented"]) {
      assert.equal(shouldHandleLauncherKey(key("Enter", { ctrlKey, [blocked]: true }), ime, true, true), false);
    }
  }
});

test("Windows leaves AltGr, native editing and reverse focus navigation alone", () => {
  const ime = createImeCompositionGuard();
  for (const name of ["1", "2", "3", "4", ",", "c", "C"]) {
    assert.equal(shouldHandleLauncherKey(key(name, { ctrlKey: true }), ime, true, false), true);
    assert.equal(shouldHandleLauncherKey(key(name, { ctrlKey: true, altKey: true }), ime, true, true), false);
    assert.equal(shouldHandleLauncherKey(key(name, { ctrlKey: true, getModifierState: k => k === "AltGraph" }), ime, true, true), false);
  }
  assert.equal(shouldHandleLauncherKey(key("Escape"), ime, true, false), true);
  for (const name of ["Tab", "Backspace", "ArrowDown", "ArrowUp"]) {
    assert.equal(shouldHandleLauncherKey(key(name), ime, true, true), true);
    assert.equal(shouldHandleLauncherKey(key(name), ime, true, false), false);
    assert.equal(shouldHandleLauncherKey(key(name, { ctrlKey: true }), ime, true, true), false);
    assert.equal(shouldHandleLauncherKey(key(name, { shiftKey: true }), ime, true, true), false);
  }
});

test("IME confirmation and one trailing Enter are consumed before launcher actions on either platform", () => {
  for (const windows of [true, false]) {
    const ime = createImeCompositionGuard();
    const handle = event => shouldHandleLauncherKey(event, ime, windows, true);
    assert.equal(handle(key("Enter", { nativeEvent: { keyCode: 229 } })), false);
    assert.equal(handle(key("Enter", { nativeEvent: { isComposing: true } })), false);
    ime.onCompositionStart();
    assert.equal(handle(key("Enter", { ctrlKey: true })), false);
    ime.onCompositionEnd({ timeStamp: 100 });
    assert.equal(handle(key("Enter", { timeStamp: 102 })), false);
    assert.equal(handle(key("Enter", { timeStamp: 130 })), true);
  }
  assert.equal(shouldHandleLauncherKey(key("Enter", { metaKey: true }), createImeCompositionGuard(), false, true), true);
});

test("Quick Launcher dispatches regular prompts via unified matter_create/matter_instruct and opens Tasks on continue", () => {
  const launcherSrc = readFileSync(new URL("./Launcher.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(launcherSrc, /invoke[^(]*\("agent_send"/, "Launcher must not call legacy agent_send");
  assert.doesNotMatch(launcherSrc, /ensureDirectChannelForAgent/, "Launcher must not ensure legacy direct channels");
  assert.match(launcherSrc, /method:\s*"matter_create"/);
  assert.match(launcherSrc, /method:\s*"matter_instruct"/);
  assert.match(launcherSrc, /method:\s*"matter_stop_turn"/);
  assert.match(launcherSrc, /openDesk\(\{\s*section:\s*"tasks",\s*taskId:\s*activeMatterId/);
  assert.match(launcherSrc, /extractLauncherMatterTurns/);
});
