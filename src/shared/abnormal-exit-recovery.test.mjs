import assert from "node:assert/strict";
import test from "node:test";
import {
  formatAbnormalExitItemBadge,
  formatAbnormalExitItemMeta,
  formatAbnormalExitModalCopy,
  formatAbnormalExitResumeWhisper,
} from "./abnormal-exit-recovery.ts";

test("formatAbnormalExitModalCopy distinguishes app crash vs worker crash and selection counts", () => {
  const items = [
    { id: "matter:1" },
    { id: "matter:2" },
    { id: "direct_chat:3" },
  ];

  const allSelected = formatAbnormalExitModalCopy({ reason: "app_crash", items }, 3, false);
  assert.equal(allSelected.title, "检测到上次应用异常退出");
  assert.match(allSelected.description, /3 个任务/);
  assert.equal(allSelected.primaryLabel, "一键全部继续（3）");
  assert.equal(allSelected.secondaryLabel, "暂不继续");

  const partial = formatAbnormalExitModalCopy({ reason: "app_crash", items }, 2, false);
  assert.equal(partial.primaryLabel, "继续所选任务（2）");

  const none = formatAbnormalExitModalCopy({ reason: "app_crash", items }, 0, false);
  assert.equal(none.primaryLabel, "请选择要继续的任务");

  const single = formatAbnormalExitModalCopy({ reason: "worker_crash", items: [{ id: "matter:1" }] }, 1, false);
  assert.equal(single.title, "检测到 Agent 运行时异常中断");
  assert.equal(single.primaryLabel, "立即继续任务");

  const busy = formatAbnormalExitModalCopy({ reason: "app_crash", items }, 3, true);
  assert.equal(busy.primaryLabel, "正在恢复…");
});

test("formatAbnormalExitItemBadge, Meta, and ResumeWhisper render clean user copy", () => {
  assert.equal(formatAbnormalExitItemBadge({ kind: "matter" }), "任务");
  assert.equal(formatAbnormalExitItemBadge({ kind: "direct_chat" }), "对话");

  assert.deepEqual(
    formatAbnormalExitItemMeta(
      { orgName: "研发部", projectName: "Keyline", agentName: "开发伙伴", detail: "主任务执行中中断" },
      true,
    ),
    ["研发部", "Keyline", "开发伙伴", "主任务执行中中断"],
  );
  assert.deepEqual(
    formatAbnormalExitItemMeta(
      { orgName: "研发部", projectName: "Keyline", agentName: "开发伙伴", detail: "主任务执行中中断" },
      false,
    ),
    ["Keyline", "开发伙伴", "主任务执行中中断"],
  );

  assert.equal(formatAbnormalExitResumeWhisper(3, 0), "已一键恢复 3 个中断任务，正在继续执行");
  assert.equal(formatAbnormalExitResumeWhisper(1, 0), "已恢复 1 个中断任务，正在继续执行");
  assert.equal(formatAbnormalExitResumeWhisper(0, 2), "所选任务已不在中断状态，无需重复恢复");
});
