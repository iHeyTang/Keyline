import assert from "node:assert/strict";
import test from "node:test";
import { getSettingsGroups, resolveSettingsLocation, searchSettings } from "./settings-navigation.ts";

test("settings navigation keeps every page in one group in both languages", () => {
  const expected = [
    ["partner", "general", "appearance", "shortcuts", "browser"],
    ["account", "services", "backup"],
    ["runtimes", "usage", "skills", "plugins", "mcp", "connections"],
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
    ["关闭推荐", "general", "proactive-help"], ["适时建议", "general", "proactive-help"],
    ["建议", "general", "proactive-help"], ["suggestions", "general", "proactive-help"],
    ["运行中", "general", "running-send"], ["排错日志", "general", "diagnostics"],
    ["检查更新", "general", "updates"], ["时光机", "backup", "backup-auto"],
    ["换机", "backup", "backup-manual"], ["导入备份", "backup", "backup-manual"],
    ["云同步", "backup", "backup-sync"], ["WebDAV", "backup", "backup-sync"],
    ["Cloud Sync", "backup", "backup-sync"], ["双向同步", "backup", "backup-sync"],
    ["我的设备", "account", undefined], ["近期记录", "account", undefined],
    ["模型", "runtimes", "assistant-model"], ["审批", "notifications", "mobile-approval"],
    ["远程拍板", "notifications", "mobile-approval"], ["桌宠提醒", "notifications", "pet-alerts"],
    ["灵动岛通知", "notifications", "island-alerts"], ["通知权限", "permissions", "permission-notifications"],
    ["安全 沙箱", "security", "sandbox"], ["工作区隔离", "security", "execution"], ["能力插件", "plugins", undefined],
    ["外部 mcp", "mcp", "mcp-servers"], ["消息频道与授权", "connections", "channels"],
    ["伙伴形象", "partner", "appearance"], ["记忆库", "partner", "memory"], ["人设", "partner", "instructions"], ["专属提示词", "partner", "instructions"],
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

test("legacy sync and retired partner sub-section links redirect cleanly", () => {
  assert.deepEqual(resolveSettingsLocation({page: "sync"}), {page: "backup", target: "backup-sync"});
  assert.deepEqual(resolveSettingsLocation({page: "partner", target: "skills"}), {page: "skills"});
  assert.deepEqual(resolveSettingsLocation({page: "partner", target: "tools"}), {page: "mcp", target: "mcp-servers"});
  assert.deepEqual(resolveSettingsLocation({page: "partner", target: "connectors"}), {page: "connections", target: "channels"});
  assert.deepEqual(resolveSettingsLocation({page: "partner", target: "permissions"}), {page: "security", target: "execution"});
  assert.deepEqual(resolveSettingsLocation({page: "partner", target: "context"}), {page: "context"});
  assert.deepEqual(resolveSettingsLocation({page: "partner", target: "prompt"}), {page: "partner", target: "instructions"});
  assert.deepEqual(resolveSettingsLocation({page: "partner", target: "workspace"}), {page: "partner", target: "memory"});
  assert.deepEqual(resolveSettingsLocation({page: "partner", target: "general"}), {page: "partner", target: "appearance"});
  for (const location of [{page: "backup"}, {page: "backup", target: "backup-auto"}]) {
    assert.equal(resolveSettingsLocation(location), location);
  }
});
