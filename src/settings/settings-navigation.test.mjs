import assert from "node:assert/strict";
import test from "node:test";
import { getSettingsGroups, searchSettings } from "./settings-navigation.ts";

test("settings navigation keeps every page in one group in both languages", () => {
  const expected = [
    ["general", "appearance", "shortcuts", "browser"],
    ["account", "services", "sync", "backup"],
    ["runtimes", "usage", "skills", "plugins", "connections"],
    ["context", "notifications", "dynamic-island", "desktop-pet"],
    ["permissions", "security"],
  ];
  for (const locale of ["zh-CN", "en-US"]) {
    const groups = getSettingsGroups(locale);
    assert.deepEqual(groups.map(g => g.items.map(i => i.id)), expected);
    for (const { id, label } of groups.flatMap(g => g.items)) {
      assert.ok(searchSettings(label, locale).some(hit => hit.page === id && !hit.target), label);
    }
  }
});

test("new and previous terms locate settings without changing the interface language", () => {
  for (const [query, page, target] of [
    ["开机", "general", "startup"], [" AutoStart ", "general", "startup"],
    ["运行中", "general", "running-send"], ["排错日志", "general", "diagnostics"],
    ["检查更新", "general", "updates"], ["时光机", "backup", "backup-auto"],
    ["模型", "runtimes", "assistant-model"], ["审批", "notifications", "mobile-approval"],
    ["远程拍板", "notifications", "mobile-approval"], ["桌宠提醒", "notifications", "pet-alerts"],
    ["灵动岛通知", "notifications", "island-alerts"], ["通知权限", "permissions", "permission-notifications"],
    ["安全 沙箱", "security", "sandbox"], ["能力插件", "plugins", undefined],
  ]) {
    for (const locale of ["zh-CN", "en-US"]) {
      const [match] = searchSettings(query, locale);
      assert.deepEqual([match?.page, match?.target], [page, target], query);
    }
  }
  assert.deepEqual(searchSettings("   ", "en-US"), []);
  assert.deepEqual(searchSettings("does-not-exist", "zh-CN"), []);
});

test("matching platforms keep separate destinations, including installed plugin accounts", () => {
  const catalog = [
    ["platform:wechat", "微信（个人号）", "WeChat (Personal)"],
    ["platform:ext:agent-wechat", "微信（Agent WeChat）", "Agent WeChat"],
    ["plugin-account:example", "示例账号", "Example Account"],
  ];
  assert.deepEqual(searchSettings("微信", "en-US", {connections: catalog}).map(item => item.target), catalog.slice(0, 2).map(i => i[0]));
  assert.equal(searchSettings("EXAMPLE account", "zh-CN", {connections: catalog})[0].target, "plugin-account:example");
});
