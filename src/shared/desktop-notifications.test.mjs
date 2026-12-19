import test from "node:test";
import assert from "node:assert/strict";
import { formatNotificationTestReport } from "./desktop-notifications.ts";

test("formatNotificationTestReport maps delivered report to clean notice without error", () => {
  const feedback = formatNotificationTestReport({
    status: "delivered",
    alertStyle: "banner",
    displayMirrored: false,
    detail: null,
  });
  assert.equal(feedback.notice, "已送达系统通知");
  assert.equal(feedback.error, undefined);
  assert.equal(feedback.permissionDenied, undefined);

  const petFeedback = formatNotificationTestReport({
    status: "delivered_to_pet",
    alertStyle: "pet_bubble",
    displayMirrored: false,
    detail: null,
  });
  assert.equal(petFeedback.notice, "已在桌面宠物弹出测试提醒");
  assert.equal(petFeedback.error, undefined);
  assert.equal(petFeedback.permissionDenied, undefined);
});

test("formatNotificationTestReport surfaces banners_disabled guidance", () => {
  const feedback = formatNotificationTestReport({
    status: "banners_disabled",
    alertStyle: "none",
    displayMirrored: false,
  });
  assert.equal(feedback.notice, "已送达通知中心");
  assert.match(feedback.error ?? "", /横幅样式为「无」/);
});

test("formatNotificationTestReport distinguishes mirrored display from provisional quiet delivery", () => {
  const mirrored = formatNotificationTestReport({
    status: "delivered_quietly",
    alertStyle: "banner",
    displayMirrored: true,
  });
  assert.equal(mirrored.notice, "已送达通知中心");
  assert.match(mirrored.error ?? "", /镜像或共享显示器时允许通知/);

  const provisional = formatNotificationTestReport({
    status: "delivered_quietly",
    alertStyle: "banner",
    displayMirrored: false,
  });
  assert.equal(provisional.notice, "已送达通知中心");
  assert.match(provisional.error ?? "", /静默送达/);
});

test("formatNotificationTestReport flags permission denied and failures", () => {
  const denied = formatNotificationTestReport({
    status: "denied",
    alertStyle: "none",
    displayMirrored: false,
  });
  assert.equal(denied.permissionDenied, true);
  assert.equal(denied.notice, undefined);
  assert.match(denied.error ?? "", /未开启/);

  const failed = formatNotificationTestReport({
    status: "failed",
    alertStyle: "unknown",
    displayMirrored: false,
    detail: "提交系统通知超时。",
  });
  assert.equal(failed.error, "提交系统通知超时。");
});

test("Windows submission and tray fallback do not claim confirmed delivery", () => {
  const report = { status: "submitted", alertStyle: "banner", displayMirrored: false };
  assert.match(formatNotificationTestReport(report).notice, /已提交给 Windows/);
  const detail = "已回退到托盘提醒，请在工作台查看任务。";
  assert.deepEqual(formatNotificationTestReport({ ...report, detail }), { notice: detail });
});
