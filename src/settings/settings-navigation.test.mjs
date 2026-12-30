import assert from "node:assert/strict";
import test from "node:test";
import {
  clearPartnerConfigModeOnSettingsNavigate,
  getSettingsGroups,
  isAdvancedSettingsPage,
  isPureSubtabTarget,
  resolveAccountTab,
  resolveDataTab,
  resolveDesktopTab,
  resolveExtensionsTab,
  resolvePartnerSettingsNavigation,
  resolveSecurityTab,
  resolveSettingsLocation,
  searchSettings,
} from "./settings-navigation.ts";

test("settings navigation keeps 7 core items (with extensions promoted) and 2 collapsible advanced items in both languages", () => {
  const expected = [
    ["general", "appearance", "partner", "runtimes", "account", "extensions", "desktop"],
    ["security", "data"],
  ];
  for (const locale of ["zh-CN", "en-US"]) {
    const groups = getSettingsGroups(locale);
    assert.deepEqual(groups.map(g => g.items.map(i => i.id)), expected);
    assert.deepEqual(groups.map(g => g.collapsible), [false, true]);
    for (const { id, label, description } of groups.flatMap(g => g.items)) {
      assert.ok(description.trim().length > 0, `missing description for ${id}`);
      assert.ok(searchSettings(label, locale).some(hit => hit.page === id && !hit.target), label);
    }
  }
  assert.equal(isAdvancedSettingsPage("general"), false);
  assert.equal(isAdvancedSettingsPage("appearance"), false);
  assert.equal(isAdvancedSettingsPage("desktop"), false);
  assert.equal(isAdvancedSettingsPage("extensions"), false);
  assert.equal(isAdvancedSettingsPage("plugins"), false);
  assert.equal(isAdvancedSettingsPage("connections"), false);
  assert.equal(isAdvancedSettingsPage("permissions"), true);
  assert.equal(isAdvancedSettingsPage("backup"), true);
});

test("new and previous terms locate settings without changing the interface language", () => {
  for (const [query, page, target] of [
    ["开机", "general", "startup"], [" AutoStart ", "general", "startup"],
    ["关闭推荐", "general", "proactive-help"], ["适时建议", "general", "proactive-help"],
    ["建议", "general", "proactive-help"], ["suggestions", "general", "proactive-help"],
    ["运行中", "general", "running-send"], ["排错日志", "general", "diagnostics"],
    ["检查更新", "general", "updates"], ["深色", "appearance", "appearance-mode"],
    ["外观", "appearance", undefined], ["Appearance", "appearance", undefined],
    ["外观与主题", "appearance", undefined], ["侧边栏布局", "appearance", "sidebar-layout"],
    ["自定义主题", "appearance", "custom-theme"],
    ["时光机", "data", "backup-auto"],
    ["换机", "data", "backup-manual"], ["导入备份", "data", "backup-manual"],
    ["云同步", "data", "backup-sync"], ["WebDAV", "data", "backup-sync"],
    ["Cloud Sync", "data", "backup-sync"], ["双向同步", "data", "backup-sync"],
    ["浏览器", "data", "browser"], ["Browser", "data", "browser"],
    ["内置浏览器", "data", "browser"], ["书签", "data", "browsing"],
    ["我的设备", "account", "profile"], ["近期记录", "account", "profile"],
    ["余额", "account", "benefits"], ["Balance", "account", "benefits"],
    ["用量", "account", "usage"], ["Usage", "account", "usage"], ["用量统计", "account", "usage"],
    ["AI", "runtimes", undefined], ["系统辅助模型", "runtimes", "assistant-model"], ["System Assistant Model", "runtimes", "assistant-model"], ["后台辅助", "runtimes", "assistant-model"], ["后台辅助与自动维护（高级）", "runtimes", "assistant-model"], ["Background Assistant & Automation (Advanced)", "runtimes", "assistant-model"], ["执行引擎", "runtimes", undefined],
    ["伙伴", "partner", undefined], ["形象", "partner", "appearance"], ["avatar", "partner", "appearance"],
    ["提醒", "desktop", "notifications"], ["Alerts", "desktop", "notifications"],
    ["审批", "security", "approvals"], ["手机审批", "desktop", "mobile-approval"],
    ["远程拍板", "desktop", "mobile-approval"], ["桌宠提醒", "desktop", "pet-alerts"],
    ["灵动岛通知", "desktop", "island-alerts"], ["通知权限", "security", "permission-notifications"],
    ["安全 沙箱", "security", "sandbox"], ["工作区隔离", "security", "execution"], ["能力插件", "extensions", "plugins"],
    ["外部 mcp", "extensions", "mcp-servers"], ["消息频道与授权", "extensions", "channels"],
    ["伙伴形象", "partner", "appearance"], ["记忆库", "partner", "memory"], ["人设", "partner", "instructions"], ["专属提示词", "partner", "instructions"],
  ]) {
    for (const locale of ["zh-CN", "en-US"]) {
      const [match] = searchSettings(query, locale);
      assert.deepEqual([match?.page, match?.target], [page, target], `${query} (${locale})`);
    }
  }
  assert.deepEqual(searchSettings("   ", "en-US"), []);
  assert.deepEqual(searchSettings("does-not-exist", "zh-CN"), []);
});

test("matching platforms and plugins resolve cleanly under extensions", () => {
  const catalog = [
    ["platform:wechat", "微信（个人号）", "WeChat (Personal)"],
    ["platform:ext:agent-wechat", "微信（Agent WeChat）", "Agent WeChat"],
    ["plugin-account:example", "示例账号", "Example Account"],
  ];
  assert.deepEqual(searchSettings("微信", "en-US", { connections: catalog }).map(item => [item.page, item.target]), catalog.slice(0, 2).map(i => ["extensions", i[0]]));
  assert.deepEqual(
    [searchSettings("EXAMPLE account", "zh-CN", { connections: catalog })[0]?.page, searchSettings("EXAMPLE account", "zh-CN", { connections: catalog })[0]?.target],
    ["extensions", "plugin-account:example"],
  );

  const plugins = [["plugin:keyline-github", "GitHub 插件", "GitHub Plugin", "keyline-github"]];
  const [pluginHit] = searchSettings("keyline-github", "zh-CN", { plugins });
  assert.deepEqual([pluginHit?.page, pluginHit?.target], ["extensions", "plugin:keyline-github"]);
});

test("legacy page IDs and retired partner sub-section links redirect cleanly to canonical pages and sub-tabs", () => {
  assert.deepEqual(resolveSettingsLocation({ page: "appearance" }), { page: "appearance" });
  assert.deepEqual(resolveSettingsLocation({ page: "general", target: "general" }), { page: "general" });
  assert.deepEqual(resolveSettingsLocation({ page: "general", target: "appearance" }), { page: "appearance" });
  assert.deepEqual(resolveSettingsLocation({ page: "general", target: "appearance-mode" }), { page: "appearance", target: "appearance-mode" });
  assert.deepEqual(resolveSettingsLocation({ page: "general", target: "sidebar-layout" }), { page: "appearance", target: "sidebar-layout" });
  assert.deepEqual(resolveSettingsLocation({ page: "general", target: "themes" }), { page: "appearance", target: "themes" });
  assert.deepEqual(resolveSettingsLocation({ page: "general", target: "custom-theme" }), { page: "appearance", target: "custom-theme" });
  assert.deepEqual(resolveSettingsLocation({ page: "services" }), { page: "account", target: "benefits" });
  assert.deepEqual(resolveSettingsLocation({ page: "services", target: "personal-files" }), { page: "account", target: "personal-files" });
  assert.deepEqual(resolveSettingsLocation({ page: "usage" }), { page: "account", target: "usage" });
  assert.deepEqual(resolveSettingsLocation({ page: "shortcuts" }), { page: "desktop", target: "shortcuts" });
  assert.deepEqual(resolveSettingsLocation({ page: "context" }), { page: "desktop", target: "context" });
  assert.deepEqual(resolveSettingsLocation({ page: "dynamic-island" }), { page: "desktop", target: "dynamic-island" });
  assert.deepEqual(resolveSettingsLocation({ page: "desktop-pet" }), { page: "desktop", target: "desktop-pet" });
  assert.deepEqual(resolveSettingsLocation({ page: "notifications", target: "island-alerts" }), { page: "desktop", target: "island-alerts" });
  assert.deepEqual(resolveSettingsLocation({ page: "connections" }), { page: "extensions", target: "plugins" });
  assert.deepEqual(resolveSettingsLocation({ page: "connections", target: "accounts" }), { page: "extensions", target: "accounts" });
  assert.deepEqual(resolveSettingsLocation({ page: "connections", target: "channels" }), { page: "extensions", target: "channels" });
  assert.deepEqual(resolveSettingsLocation({ page: "skills" }), { page: "extensions", target: "skills" });
  assert.deepEqual(resolveSettingsLocation({ page: "plugins" }), { page: "extensions", target: "plugins" });
  assert.deepEqual(resolveSettingsLocation({ page: "mcp" }), { page: "extensions", target: "mcp-servers" });
  assert.deepEqual(resolveSettingsLocation({ page: "permissions" }), { page: "security", target: "permissions" });
  assert.deepEqual(resolveSettingsLocation({ page: "permissions", target: "permission-notifications" }), { page: "security", target: "permission-notifications" });
  assert.deepEqual(resolveSettingsLocation({ page: "backup" }), { page: "data", target: "backup" });
  assert.deepEqual(resolveSettingsLocation({ page: "backup", target: "backup-auto" }), { page: "data", target: "backup-auto" });
  assert.deepEqual(resolveSettingsLocation({ page: "sync" }), { page: "data", target: "backup-sync" });
  assert.deepEqual(resolveSettingsLocation({ page: "browser" }), { page: "data", target: "browser" });

  assert.deepEqual(resolveSettingsLocation({ page: "partner", target: "skills" }), { page: "extensions", target: "skills" });
  assert.deepEqual(resolveSettingsLocation({ page: "partner", target: "tools" }), { page: "extensions", target: "mcp-servers" });
  assert.deepEqual(resolveSettingsLocation({ page: "partner", target: "connectors" }), { page: "extensions", target: "channels" });
  assert.deepEqual(resolveSettingsLocation({ page: "partner", target: "permissions" }), { page: "security", target: "execution" });
  assert.deepEqual(resolveSettingsLocation({ page: "partner", target: "context" }), { page: "desktop", target: "context" });
  assert.deepEqual(resolveSettingsLocation({ page: "partner", target: "prompt" }), { page: "partner", target: "instructions" });
  assert.deepEqual(resolveSettingsLocation({ page: "partner", target: "workspace" }), { page: "partner", target: "memory" });
  assert.deepEqual(resolveSettingsLocation({ page: "partner", target: "general" }), { page: "partner", target: "appearance" });

  for (const location of [{ page: "data" }, { page: "data", target: "backup-auto" }, { page: "appearance" }]) {
    assert.equal(resolveSettingsLocation(location), location);
  }

  assert.equal(resolveAccountTab("personal-files"), "benefits");
  assert.equal(resolveAccountTab("usage"), "usage");
  assert.equal(resolveAccountTab(undefined), "profile");
  assert.equal(resolveDesktopTab("pet-alerts"), "notifications");
  assert.equal(resolveDesktopTab("dynamic-island"), "dynamic-island");
  assert.equal(resolveExtensionsTab(undefined), "plugins");
  assert.equal(resolveExtensionsTab("plugin:demo"), "plugins");
  assert.equal(resolveExtensionsTab("accounts"), "plugins");
  assert.equal(resolveExtensionsTab("channels"), "plugins");
  assert.equal(resolveExtensionsTab("skills"), "skills");
  assert.equal(resolveExtensionsTab("mcp-servers"), "mcp");
  assert.equal(resolveSecurityTab(undefined), "permissions");
  assert.equal(resolveSecurityTab("execution"), "sandbox");
  assert.equal(resolveSecurityTab("approvals"), "approvals");
  assert.equal(resolveDataTab("browsing"), "browser");
  assert.equal(resolveDataTab("backup-sync"), "backup");
});

test("isPureSubtabTarget suppresses tab-button highlights without blocking in-page targets", () => {
  assert.equal(isPureSubtabTarget("partner", "appearance"), false);
  assert.equal(isPureSubtabTarget("appearance", "appearance-mode"), false);
  assert.equal(isPureSubtabTarget("extensions", "plugins"), true);
  assert.equal(isPureSubtabTarget("extensions", "channels"), true);
  assert.equal(isPureSubtabTarget("extensions", "accounts"), false);
  assert.equal(isPureSubtabTarget("extensions", "add-connection"), false);
  for (const tab of ["permissions", "approvals", "sandbox", "audit"]) {
    assert.equal(isPureSubtabTarget("security", tab), true, tab);
  }
  assert.equal(isPureSubtabTarget("security", "execution"), false);
  assert.equal(isPureSubtabTarget("security", "permission-notifications"), false);
});

test("partner rail/search navigation clears stale edit partnerConfigMode and advances repeat scroll seq", () => {
  const validSections = ["appearance", "instructions", "memory", "general", "prompt", "workspace"];
  const editMode = { mode: "edit", initialSection: "memory", sectionRequestSeq: 3 };

  // Explicit navigation from Settings rail or search clears stale edit mode even when staying on partner
  const clearedForPartnerSearch = clearPartnerConfigModeOnSettingsNavigate(editMode, "partner", "instructions");
  assert.equal(clearedForPartnerSearch, null);
  assert.equal(clearPartnerConfigModeOnSettingsNavigate(editMode, "general"), null);

  // Create mode without a target remains active; with a target or another page it clears
  const createMode = { mode: "create" };
  assert.equal(clearPartnerConfigModeOnSettingsNavigate(createMode, "partner"), createMode);
  assert.equal(clearPartnerConfigModeOnSettingsNavigate(createMode, "partner", "appearance"), null);
  assert.equal(clearPartnerConfigModeOnSettingsNavigate(createMode, "runtimes"), null);

  // After clearing editMode, repeat search to the same partner section advances sectionRequestSeq
  assert.deepEqual(
    resolvePartnerSettingsNavigation({
      partnerConfigMode: clearedForPartnerSearch,
      location: { page: "partner", target: "instructions" },
      settingsNavSeq: 4,
      validSections,
    }),
    { initialSection: "instructions", sectionRequestSeq: 4 },
  );
  assert.deepEqual(
    resolvePartnerSettingsNavigation({
      partnerConfigMode: clearedForPartnerSearch,
      location: { page: "partner", target: "instructions" },
      settingsNavSeq: 5,
      validSections,
    }),
    { initialSection: "instructions", sectionRequestSeq: 5 },
  );
  // While still in active editMode (opened from external shortcut before rail navigation), editMode wins
  assert.deepEqual(
    resolvePartnerSettingsNavigation({
      partnerConfigMode: editMode,
      location: { page: "partner" },
      settingsNavSeq: 1,
      validSections,
    }),
    { initialSection: "memory", sectionRequestSeq: 3 },
  );
});
