import assert from "node:assert/strict";
import test from "node:test";
import { isChatSystemNoticeMessage, parseChatSystemNotice } from "./chat-system-notice.ts";

test("parseChatSystemNotice folds async background command completion prompts (system and legacy user)", () => {
  const raw = [
    "【Keyline 异步后台命令完成通知】",
    "- 任务标签：Inspect Keyline-Cloud dev schema and SSH aliases（jobId: acmd_66e41b0b4a）",
    "- 执行结果：成功完成（exitCode=0），总耗时 195ms",
    "- 工作目录：/Users/example/Keyline",
    "- 完整日志：`/tmp/acmd_66e41b0b4a.log`（共 22221 字节）",
  ].join("\n\n");

  const notice = parseChatSystemNotice({ text: raw, senderType: "user" });
  assert.ok(notice);
  assert.equal(notice.kind, "async_command_completed");
  assert.equal(notice.tone, "accent");
  assert.equal(notice.icon, "clock");
  assert.match(notice.label, /后台命令已完成/);
  assert.match(notice.label, /Inspect Keyline-Cloud dev schema/);
  assert.match(notice.label, /195ms/);
  assert.equal(notice.detail, raw);
  assert.equal(isChatSystemNoticeMessage({ text: raw, senderType: "system" }), true);

  const failed = parseChatSystemNotice({
    text: "【Keyline 异步后台命令完成通知】\n- 任务标签：Build app（jobId: acmd_2）\n- 执行结果：执行失败（exitCode=1），总耗时 3.2s",
    senderType: "system",
  });
  assert.ok(failed);
  assert.equal(failed.kind, "async_command_completed");
  assert.equal(failed.tone, "warn");
  assert.equal(failed.icon, "alert");
  assert.match(failed.label, /后台命令执行失败/);
});

test("parseChatSystemNotice folds async wakeup watch notifications and generic system turns", () => {
  const wakeup = parseChatSystemNotice({
    text: [
      "【Keyline 长周期异步唤醒通知】",
      "- 监听名称：CI 流水线监测（watchId: watch_1）",
      "- 唤醒原因：监听条件已命中（第 1/1 次触发）",
    ].join("\n"),
    senderType: "system",
  });
  assert.ok(wakeup);
  assert.equal(wakeup.kind, "async_wakeup_triggered");
  assert.equal(wakeup.tone, "accent");
  assert.match(wakeup.label, /CI 流水线监测/);

  const timeout = parseChatSystemNotice({
    text: "【Keyline 长周期异步唤醒通知】\n- 监听名称：等待 PR 审批\n- 唤醒原因：已达到你预设的最长等待时间（超时唤醒）",
    senderType: "user",
  });
  assert.ok(timeout);
  assert.equal(timeout.tone, "warn");
  assert.equal(timeout.icon, "alert");

  const generic = parseChatSystemNotice({ text: "内部自动续跑指令\n补充细节", senderType: "system" });
  assert.ok(generic);
  assert.equal(generic.kind, "system");
  assert.equal(generic.label, "内部自动续跑指令");

  assert.equal(parseChatSystemNotice({ text: "帮我查一下最近的扣费记录", senderType: "user" }), null);
  assert.equal(isChatSystemNoticeMessage({ text: "帮我查一下最近的扣费记录", senderType: "user" }), false);
});
