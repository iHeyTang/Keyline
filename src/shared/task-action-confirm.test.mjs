import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  describeTaskActionConfirm,
  formatProjectMoveConfirmPrompt,
} from "./task-action-confirm.ts";

test("describeTaskActionConfirm returns clear Chinese confirmation copy and tones for all task actions", () => {
  const shelve = describeTaskActionConfirm("shelve");
  assert.equal(shelve.tone, "warn");
  assert.equal(shelve.title, "确认搁置任务？");
  assert.equal(shelve.confirmLabel, "确认搁置");
  assert.equal(shelve.secondaryLabel, "设置条件…");

  const complete = describeTaskActionConfirm("complete");
  assert.equal(complete.tone, "ready");
  assert.equal(complete.title, "确认标记完成？");
  assert.equal(complete.confirmLabel, "确认完成");
  assert.equal(complete.secondaryLabel, undefined);

  const resume = describeTaskActionConfirm("resume");
  assert.equal(resume.tone, "accent");
  assert.equal(resume.confirmLabel, "确认恢复");

  const reopen = describeTaskActionConfirm("reopen");
  assert.equal(reopen.tone, "accent");
  assert.equal(reopen.confirmLabel, "重新打开");

  const stop = describeTaskActionConfirm("stop");
  assert.equal(stop.tone, "destructive");
  assert.equal(stop.title, "确认终止任务？");
  assert.equal(stop.confirmLabel, "确认终止");
  assert.equal(stop.busyLabel, "终止中…");
});

test("formatProjectMoveConfirmPrompt formats target project and unassigned prompts cleanly", () => {
  assert.equal(formatProjectMoveConfirmPrompt("superun"), "移入「superun」？");
  assert.equal(formatProjectMoveConfirmPrompt("  Keyline  "), "移入「Keyline」？");
  assert.equal(formatProjectMoveConfirmPrompt(null), "移出至「未分类」？");
  assert.equal(formatProjectMoveConfirmPrompt("   "), "移出至「未分类」？");
});

test("task rail menu actions, header status bar actions, and project move picker require second-step confirmation", () => {
  const viewsSrc = readFileSync(new URL("../panels/PaperclipViews.tsx", import.meta.url), "utf8");
  const xraySrc = readFileSync(new URL("../panels/MatterXrayView.tsx", import.meta.url), "utf8");
  const pickerSrc = readFileSync(new URL("../panels/TaskProjectPickerPopover.tsx", import.meta.url), "utf8");
  const cssSrc = readFileSync(new URL("../panels/styles/desk-workbench-and-rail.css", import.meta.url), "utf8");

  // Both rail entry points use one menu. Only its confirmation can change disposition.
  assert.match(viewsSrc, /<TaskActionConfirmPopover\b/);
  for (const kind of ["shelve", "resume", "complete", "reopen"]) {
    assert.ok(viewsSrc.includes('onClick={() => confirmAction("' + kind + '")}'));
  }
  assert.match(viewsSrc, /setRailPopup\(\{ \.\.\.railPopup, kind: action \}\)/);
  assert.equal(viewsSrc.match(/runQuickDisposition\(/g)?.length, 1);
  assert.match(viewsSrc, /onConfirm=\{\(\) => runQuickDisposition\(/);

  assert.match(viewsSrc, /onSecondaryAction=\{kind === "shelve" && onRequestWaitMatter/);

  // Task detail header bar and compact overflow menu route disposition changes through TaskActionConfirmPopover
  assert.match(xraySrc, /<TaskActionConfirmPopover\b/);
  assert.match(xraySrc, /openActionConfirm\("shelve",\s*(?:e\.currentTarget|anchorEl \?\? headerMoreBtnRef\.current)\)/);
  assert.match(xraySrc, /openActionConfirm\("resume",\s*(?:e\.currentTarget|anchorEl \?\? headerMoreBtnRef\.current)\)/);
  assert.match(xraySrc, /openActionConfirm\("reopen",\s*(?:e\.currentTarget|anchorEl \?\? headerMoreBtnRef\.current)\)/);
  assert.match(xraySrc, /openActionConfirm\("complete",\s*(?:e\.currentTarget|anchorEl \?\? headerMoreBtnRef\.current)\)/);

  // Project move popover confirms before applying project change
  assert.match(pickerSrc, /const \[pendingTarget,\s*setPendingTarget\]/);
  assert.match(pickerSrc, /handleConfirmProjectMove/);
  assert.match(pickerSrc, /pp-task-move-confirm/);

  // Composer stop button ONLY aborts the current conversation stream, while header/info buttons terminate the task via confirmation popover
  assert.match(xraySrc, /onClick=\{\(\) => \{ void handleStopTurn\(\); \}\}/);
  assert.match(xraySrc, /aria-label=\{isStoppingTurn \? (?:"正在停止回复"|tr\("正在停止回复",[^)]*\)) : (?:"停止当前回复"|tr\("停止当前回复",[^)]*\))\}/);
  assert.match(xraySrc, /openActionConfirm\("stop",\s*e\.currentTarget\)/);

  // Styles define confirmation popover and inline move confirmation bar
  assert.match(cssSrc, /\.pp-task-confirm-popover\s*\{/);
  assert.match(cssSrc, /\.pp-task-move-confirm\s*\{/);
});
