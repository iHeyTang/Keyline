import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_RUNNING_SEND_MODE,
  formatRunningSendPlaceholder,
  formatRunningSendSubmitTooltip,
  isAlternateSubmitKeyEvent,
  oppositeRunningSendMode,
  parseRunningSendMode,
  readRunningSendMode,
  resolveComposerSubmitDeliveryMode,
  runningSendModeToDeliveryMode,
  writeRunningSendMode,
} from "./running-send-mode.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

test("parseRunningSendMode normalizes legacy steer/interrupt/auto values to insert and defaults to queue", () => {
  assert.equal(DEFAULT_RUNNING_SEND_MODE, "queue");
  assert.equal(parseRunningSendMode("queue"), "queue");
  assert.equal(parseRunningSendMode("insert"), "insert");
  assert.equal(parseRunningSendMode("steer"), "insert");
  assert.equal(parseRunningSendMode("interrupt"), "insert");
  assert.equal(parseRunningSendMode("auto"), "insert");
  assert.equal(parseRunningSendMode(undefined), "queue");
  assert.equal(parseRunningSendMode("unknown"), "queue");
});

test("runningSendModeToDeliveryMode maps insert to unified backend auto and queue to queue", () => {
  assert.equal(runningSendModeToDeliveryMode("queue"), "queue");
  assert.equal(runningSendModeToDeliveryMode("insert"), "auto");
  assert.equal(oppositeRunningSendMode("queue"), "insert");
  assert.equal(oppositeRunningSendMode("insert"), "queue");
});

test("resolveComposerSubmitDeliveryMode routes Enter to default mode and Cmd+Enter to alternate mode during active turn", () => {
  // Inactive turn always queues cleanly regardless of default or modifier
  assert.equal(
    resolveComposerSubmitDeliveryMode({ hasActiveLeadTurn: false, defaultMode: "insert", useAlternateMode: false }),
    "queue",
  );
  assert.equal(
    resolveComposerSubmitDeliveryMode({ hasActiveLeadTurn: false, defaultMode: "queue", useAlternateMode: true }),
    "queue",
  );

  // Active turn with default=queue: Enter -> queue, Cmd+Enter -> auto (insert)
  assert.equal(
    resolveComposerSubmitDeliveryMode({ hasActiveLeadTurn: true, defaultMode: "queue", useAlternateMode: false }),
    "queue",
  );
  assert.equal(
    resolveComposerSubmitDeliveryMode({ hasActiveLeadTurn: true, defaultMode: "queue", useAlternateMode: true }),
    "auto",
  );

  // Active turn with default=insert: Enter -> auto (insert), Cmd+Enter -> queue
  assert.equal(
    resolveComposerSubmitDeliveryMode({ hasActiveLeadTurn: true, defaultMode: "insert", useAlternateMode: false }),
    "auto",
  );
  assert.equal(
    resolveComposerSubmitDeliveryMode({ hasActiveLeadTurn: true, defaultMode: "insert", useAlternateMode: true }),
    "queue",
  );
});

test("isAlternateSubmitKeyEvent distinguishes platform modifier keys", () => {
  assert.equal(isAlternateSubmitKeyEvent({ metaKey: true, ctrlKey: false }, true), true);
  assert.equal(isAlternateSubmitKeyEvent({ metaKey: false, ctrlKey: true }, true), false);
  assert.equal(isAlternateSubmitKeyEvent({ metaKey: false, ctrlKey: false }, true), false);
  assert.equal(isAlternateSubmitKeyEvent({ metaKey: false, ctrlKey: true }, false), true);
  assert.equal(isAlternateSubmitKeyEvent({ metaKey: true, ctrlKey: false }, false), false);
});

test("hover tooltip and placeholder describe default Enter and alternate Cmd+Enter shortcuts", () => {
  assert.equal(
    formatRunningSendSubmitTooltip("queue", true),
    "回车排队等待 · ⌘+回车立即插入 · Shift+回车换行",
  );
  assert.equal(
    formatRunningSendSubmitTooltip("insert", true),
    "回车立即插入 · ⌘+回车排队等待 · Shift+回车换行",
  );
  assert.equal(
    formatRunningSendSubmitTooltip("queue", false),
    "回车排队等待 · Ctrl+回车立即插入 · Shift+回车换行",
  );
  assert.equal(
    formatRunningSendPlaceholder("queue", true),
    "任务进行中：回车排队等待，⌘+回车立即插入…",
  );
  assert.equal(
    formatRunningSendPlaceholder("insert", true),
    "任务进行中：回车立即插入，⌘+回车排队等待…",
  );
});

test("readRunningSendMode and writeRunningSendMode persist and recover cleanly", () => {
  const map = new Map();
  const mockStorage = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
  };
  assert.equal(readRunningSendMode(mockStorage), "queue");
  writeRunningSendMode("insert", mockStorage);
  assert.equal(readRunningSendMode(mockStorage), "insert");
  writeRunningSendMode("queue", mockStorage);
  assert.equal(readRunningSendMode(mockStorage), "queue");
});

test("MatterXrayView removes standalone interrupt picker and delegates running send shortcuts to AgentComposer", () => {
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const composerSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentComposer.tsx"), "utf8");
  const settingsSrc = fs.readFileSync(path.join(repoRoot, "src/settings/ShortcutPreferences.tsx"), "utf8");

  assert.doesNotMatch(xraySrc, /MatterDeliveryModePicker/);
  assert.doesNotMatch(xraySrc, /打断并执行/);
  assert.doesNotMatch(xraySrc, /运行中发送方式/);
  assert.match(xraySrc, /submitTooltip=\{hasActiveLeadTurn/);
  assert.match(xraySrc, /resolveComposerSubmitDeliveryMode\(/);
  assert.match(composerSrc, /isAlternateSubmitKeyEvent\(event,\s*isMac\)/);
  assert.match(composerSrc, /submitTooltip \?\? (?:"回车发送 · Shift\+回车换行"|tr\("回车发送 · Shift\+回车换行",)/);
  assert.match(settingsSrc, /运行中默认发送方式/);
});
