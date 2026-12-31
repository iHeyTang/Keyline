import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const { outputFiles } = await build({
  stdin: {
    contents: [
      'export { DesktopPetSettings } from "./DesktopPetSettings";',
      'export { DynamicIslandSettings } from "./DynamicIslandSettings";',
      'export { NotificationsPreferences } from "./NotificationsPreferences";',
      'export { GeneralPreferences } from "./GeneralPreferences";',
      'export { ShortcutPreferences } from "./ShortcutPreferences";',
      'export { AccountSettings, loadAccountCloudStatus } from "./AccountSettings";',
      'export { RuntimeEngineFailoverModal } from "./RuntimeEngineFailoverModal";',
      'export { BackupAndDeeplinkPreferences } from "./UsageBackupSettings";',
      'export { default as McpServersSettings } from "./McpServersSettings";',
      'export { SecurityAuditSettings } from "./SecurityAuditSettings";',
      'export { SystemPermissionsPreferences } from "./SystemPermissionsPreferences";',
      'export { AppearanceSettings } from "./AppearanceSettings";',
      'export { PluginsSettings } from "./PluginsSettings";',
      'export { PartnerSettingsView } from "../panels/PartnerSettingsView";',
      'export { PartnerMemoryPanel } from "../panels/PartnerMemoryPanel";',
      'export { SettingsRail } from "./SettingsRail";',
    ].join("\n"),
    resolveDir: import.meta.dirname,
  },
  bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
  external: ["react", "react-dom", "vega", "vega-lite", "vega-canvas", "mermaid"],
  loader: { ".css": "empty", ".svg": "empty", ".png": "empty" },
  define: { "import.meta.env.DEV": "false", "navigator.platform": '"MacIntel"' },
});
const module = { exports: {} };
new Function("require", "module", "exports", outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
const { DesktopPetSettings, DynamicIslandSettings, NotificationsPreferences } = module.exports;
const { GeneralPreferences, ShortcutPreferences, BackupAndDeeplinkPreferences, AccountSettings, loadAccountCloudStatus } = module.exports;
const { McpServersSettings, SecurityAuditSettings, SystemPermissionsPreferences, AppearanceSettings, PluginsSettings, PartnerSettingsView, PartnerMemoryPanel, SettingsRail } = module.exports;

test("backup model pickers follow engine keys, support old policies and respect cloud availability", () => {
  const choices = ["codex", "claude", "keyline"].map((preset) => ({
    key: `preset:${preset}`,
    name: preset,
    provider: { id: `rt:${preset}`, name: preset, kind: "cli_process", preset, available: preset !== "keyline" },
  }));
  const mainProvider = { id: "rt:agy", name: "Antigravity", kind: "cli_process", preset: "agy", available: true };
  const render = (backupModels) => renderToStaticMarkup(createElement(module.exports.RuntimeEngineFailoverModal, {
    choices, engineKey: "preset:agy", engineName: "Antigravity", mainProvider, quotaReadable: true,
    policy: { backupEngineKeys: ["preset:claude", "preset:codex", "preset:keyline"], reservePercent: 10, backupModels },
  }));
  const original = render();
  assert.equal(original.match(/沿用默认模型|Use default model/g)?.length, 2);
  assert.match(original, /登录 Keyline 后可选择模型|Sign in to Keyline to choose a model/);
  const saved = render({ "preset:codex": "codex-model", "preset:claude": "claude-model" });
  assert.match(saved, /1\. claude[\s\S]*claude-model[\s\S]*2\. codex[\s\S]*codex-model/);
  assert.equal(saved.match(/class="pp-model-picker-trigger"/g)?.length, 2);

  // Unified multi-rule policy with specific source models, same-engine backup model, and multiple models on same backup engine
  const multiRuleHtml = renderToStaticMarkup(createElement(module.exports.RuntimeEngineFailoverModal, {
    choices, engineKey: "preset:agy", engineName: "Antigravity", mainProvider, quotaReadable: true,
    policy: {
      backupEngineKeys: ["preset:codex"],
      reservePercent: 20,
      rules: [
        {
          id: "claude-group",
          sourceModels: ["claude-opus-4-6", "claude-sonnet-4-6"],
          backups: [
            { engineKey: "preset:agy", model: "gemini-2.5-pro" },
            { engineKey: "preset:codex", model: "gpt-5.4" },
            { engineKey: "preset:codex", model: "gpt-5.4-mini" },
          ],
          reservePercent: 20,
        },
        {
          id: "gemini-group",
          sourceModels: ["gemini-2.5-pro"],
          backups: [
            { engineKey: "preset:agy", model: "gemini-2.5-flash" },
          ],
          reservePercent: 15,
        },
      ],
    },
  }));
  assert.match(multiRuleHtml, /Antigravity（当前引擎）|Antigravity \(Current Engine\)/);
  assert.match(multiRuleHtml, /data-fo-drop-zone="ungrouped"/);
  assert.match(multiRuleHtml, /data-fo-drop-zone="group:claude-group"/);
  assert.match(multiRuleHtml, /data-fo-drop-zone="group:gemini-group"/);
  assert.match(multiRuleHtml, /data-fo-drop-zone="new-group"/);
  assert.match(multiRuleHtml, /claude-opus-4-6[\s\S]*claude-sonnet-4-6/);
  assert.match(multiRuleHtml, /1\.[\s\S]*Antigravity[\s\S]*gemini-2\.5-pro[\s\S]*2\.[\s\S]*codex[\s\S]*gpt-5\.4[\s\S]*3\.[\s\S]*codex[\s\S]*gpt-5\.4-mini/);
  assert.match(multiRuleHtml, /gemini-2\.5-flash/);
  assert.equal(multiRuleHtml.match(/class="pp-model-picker-trigger"/g)?.length, 4);
});

test("general settings exposes startup, send behavior, language, updates, and logs before native status arrives", () => {
  const general = renderToStaticMarkup(createElement(GeneralPreferences));
  assert.doesNotMatch(general, /data-settings-target="local-workspace"/);
  const workspace = renderToStaticMarkup(createElement(GeneralPreferences, {
    localWorkspace: { name: "Studio work", onManage() {} },
  }));
  assert.match(workspace, /data-settings-target="local-workspace"/);
  assert.match(workspace, /Studio work/);
  assert.match(workspace, /管理工作区|Manage workspace/);
  const shortcuts = renderToStaticMarkup(createElement(ShortcutPreferences));
  const backup = renderToStaticMarkup(createElement(BackupAndDeeplinkPreferences));
  for (const target of ["startup", "running-send", "language", "updates", "diagnostics"]) {
    const attribute = `data-settings-target="${target}"`;
    assert.equal(general.split(attribute).length - 1, 1, target);
    assert.ok(!shortcuts.includes(attribute), target);
    assert.ok(!backup.includes(attribute), target);
  }
  assert.match(general, /Keyline v\d+\.\d+/);
  assert.match(general, />检查更新<|>Check for Updates</);
  assert.match(general, />导出日志包<|>Export Logs</);
  assert.doesNotMatch(general, /id="settings-update-feed"/);
  for (const target of ["backup-manual", "backup-auto", "backup-sync"]) {
    const attribute = `data-settings-target="${target}"`;
    assert.equal(backup.split(attribute).length - 1, 1, target);
    assert.ok(!general.includes(attribute), target);
  }
});

test("pet and island retain display controls and link to notification settings without duplicate switches", () => {
  for (const [component, displayId, sizeId] of [
    [DesktopPetSettings, "desktop-pet-visible", "desktop-pet-size"],
    [DynamicIslandSettings, "dynamic-island-visible", "dynamic-island-width"],
  ]) {
    const html = renderToStaticMarkup(createElement(component, { onOpenNotifications() {} }));
    assert.ok(html.includes(`id="${displayId}"`));
    assert.ok(html.includes(`id="${sizeId}"`));
    assert.match(html, /管理提醒|Manage Alerts/);
    assert.match(html, /当前隐藏|On · (Desktop Pet|Dynamic Island) hidden/);
    assert.doesNotMatch(html, /id="(desktop-pet-bubble-notifications|desktop-notifications-enabled|dynamic-island-alerts)"|测试通知|Send Test/);
  }
  const petHtml = renderToStaticMarkup(createElement(DesktopPetSettings, {
    primaryPartner: { id: "agent:chief", name: "幕僚长", isSecretary: true },
    onOpenNotifications() {},
    onOpenPartnerSettings() {},
  }));
  assert.ok(petHtml.includes('data-settings-target="desktop-pet-partner"'));
  assert.match(petHtml, /幕僚长/);
  assert.match(petHtml, /编辑伙伴形象|Edit Partner/);
  assert.doesNotMatch(petHtml, /id="desktop-pet-name"/);

  const islandHtml = renderToStaticMarkup(createElement(DynamicIslandSettings, { onOpenNotifications() {} }));
  assert.ok(islandHtml.includes('id="dynamic-island-quota-engine"'));
  assert.match(islandHtml, /自动跟随主力引擎|Auto-follow active engine/);
});

test("notifications provides one test action and unique destinations for all alert settings", () => {
  const html = renderToStaticMarkup(createElement(NotificationsPreferences, { onOpenPermissions() {} }));
  assert.equal(html.match(/>(测试通知|Send Test)<\/button>/g)?.length, 1);
  assert.match(html, /<h2>(手机审批通知|Mobile Approval Notifications)<\/h2>/);
  for (const target of ["alert-routing", "island-alerts", "pet-alerts", "system-alerts", "mobile-approval"]) {
    assert.equal(html.split(`data-settings-target="${target}"`).length - 1, 1, target);
  }
  for (const control of ["overlay-priority", "island-alerts-enabled", "pet-bubble-notifications", "notifications-enabled", "remote-approval-channel"]) {
    assert.ok(html.includes(`id="settings-${control}"`), control);
  }
});

test("account waits for snapshot before rendering guest prompt, and renders signed-in or guest state from initial snapshot", async () => {
  const baseStatus = {
    signedIn: false,
    serverUrl: "https://keyline.iheytang.com",
    defaultServerUrl: "https://keyline.iheytang.com",
    deviceId: "dev-1",
    deviceName: "MacBook Pro",
    platform: "darwin",
    arch: "arm64",
    user: null,
    wsStatus: "disconnected",
    devices: [],
    remotePendingApprovals: [],
    oauthProviders: [],
  };

  // Before cloud status resolves, AccountSettings must show loading state instead of the guest login card.
  const loading = renderToStaticMarkup(createElement(AccountSettings));
  assert.match(loading, /正在读取 Keyline 账号|Loading Keyline Account/);
  assert.doesNotMatch(loading, /登录 \/ 注册 Keyline 账号|Sign In \/ Sign Up|登录 Keyline|Sign in to Keyline/);

  // Explicit signed-out snapshot renders the guest card promoting access to the original device without legacy sync copy.
  const guest = renderToStaticMarkup(createElement(AccountSettings, { initialCloudStatus: baseStatus }));
  assert.match(guest, /登录 \/ 注册 Keyline 账号|Sign In \/ Sign Up/);
  assert.match(guest, /我的设备|My Devices/);
  assert.doesNotMatch(guest, /云同步|Cloud Sync|双向同步|two-way sync/i);

  // Explicit signed-in snapshot renders account details immediately without loading or guest fallback.
  const signedIn = renderToStaticMarkup(createElement(AccountSettings, {
    initialCloudStatus: {
      ...baseStatus,
      signedIn: true,
      wsStatus: "connected",
      user: { id: "u-1", email: "alex@example.test", displayName: "Alex", plan: "free", region: "cn" },
    },
  }));
  assert.match(signedIn, /Alex/);
  assert.match(signedIn, /alex@example\.test/);
  assert.doesNotMatch(signedIn, /登录 \/ 注册 Keyline 账号|Sign In \/ Sign Up|正在读取 Keyline 账号|Loading Keyline Account/);

  // Two-phase loader fetches the local snapshot first when empty, then refreshes meta/devices.
  const calls = [];
  const applied = [];
  await loadAccountCloudStatus({
    hasSnapshot: () => false,
    fetchStatus: async (args) => {
      calls.push(args ?? null);
      return args?.refreshDevices
        ? { ...baseStatus, signedIn: true, wsStatus: "connected" }
        : { ...baseStatus, signedIn: true, wsStatus: "connecting" };
    },
    onSnapshot: (status, source) => {
      applied.push({ source, wsStatus: status.wsStatus });
      return true;
    },
  });
  assert.deepEqual(calls, [null, { refreshMeta: true, refreshDevices: true }]);
  assert.deepEqual(applied, [
    { source: "local", wsStatus: "connecting" },
    { source: "refresh", wsStatus: "connected" },
  ]);

  // When a snapshot is already available (e.g. from parent state), skip the extra local fetch and refresh in background.
  const seededCalls = [];
  await loadAccountCloudStatus({
    hasSnapshot: () => true,
    fetchStatus: async (args) => {
      seededCalls.push(args ?? null);
      return { ...baseStatus, signedIn: true };
    },
    onSnapshot: () => true,
  });
  assert.deepEqual(seededCalls, [{ refreshMeta: true, refreshDevices: true }]);

  // When onSnapshot returns false (unmounted / superseded), abort before starting the network refresh.
  const abortedCalls = [];
  await loadAccountCloudStatus({
    hasSnapshot: () => false,
    fetchStatus: async (args) => {
      abortedCalls.push(args ?? null);
      return baseStatus;
    },
    onSnapshot: () => false,
  });
  assert.deepEqual(abortedCalls, [null]);

  const page = target => renderToStaticMarkup(createElement(BackupAndDeeplinkPreferences, {location: {page: "backup", target}}));
  const backup = page();
  assert.ok(backup.indexOf("backup-manual") < backup.indexOf("backup-auto"));
  assert.ok(backup.indexOf("backup-auto") < backup.indexOf("backup-sync"));
  assert.match(backup, /导出备份|Export Backup/);
  assert.match(backup, /选择备份文件|Choose Backup File/);
  assert.match(backup, /执行引擎|runtimes/);
  assert.match(backup, /aria-expanded="false"/);
  assert.doesNotMatch(backup, /iCloud|Dropbox|WebDAV|workspace_sync_/);
  assert.match(page("backup-sync"), /aria-expanded="true"/);
});

test("browser backups wait for an explicitly selected, online computer", () => {
  const previous = globalThis.document;
  try {
    globalThis.document = { documentElement: { dataset: { webShell: "true" } } };
    const html = renderToStaticMarkup(createElement(BackupAndDeeplinkPreferences, {location: {page: "backup", target: "backup-sync"}}));
    assert.match(html, /正在确认目标电脑|Checking the selected computer/);
    assert.doesNotMatch(html, /type="file"|type="password"|<button/);
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

test("single-partner settings render streamlined Partner, MCP, Memory, and Security execution boundary pages", () => {
  const samplePartner = {
    id: "agent:main",
    orgId: "org:main",
    slug: "main",
    name: "Keyline",
    description: "",
    avatar: { icon: "sparkles" },
    runtimeProviderId: "rt:codex",
    runtimeOverride: { model: "gpt-5.4" },
    systemPrompt: "结论先行。",
    workspacePolicy: "isolated_dir",
    skillIds: [],
    extensionIds: ["*"],
    mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: true, extensions: true, partnerAdmin: true },
    memoryMode: "shared_global",
    executionSafetyMode: "auto_approve",
    maxConcurrency: 2,
    isBuiltin: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
  };
  const providers = [
    { id: "rt:codex", name: "Codex CLI", kind: "cli_process", preset: "codex", available: true, config: { model: "gpt-5.4" } },
  ];

  // Streamlined single-page My Partner view
  const partnerHtml = renderToStaticMarkup(createElement(PartnerSettingsView, {
    inSettingsPage: true,
    agents: [samplePartner],
    providers,
    onSaveAgent: async () => samplePartner,
    onOpenRuntimeSettings() {},
  }));
  assert.match(partnerHtml, /class="pp-partner-page-head"/);
  assert.doesNotMatch(partnerHtml, /pp-partner-section-banner pp-partner-hero/);
  assert.match(partnerHtml, /data-settings-target="appearance"/);
  assert.match(partnerHtml, /data-settings-target="instructions"/);
  assert.match(partnerHtml, /data-settings-target="memory"/);
  const partnerCss = readFileSync(new URL("../panels/styles/desk-partner-settings.css", import.meta.url), "utf8");
  const memoryCss = readFileSync(new URL("../panels/styles/desk-workspace-and-diff.css", import.meta.url), "utf8");
  assert.match(partnerCss, /\.pp-partner-page-head\s*\{[^}]*align-items:\s*flex-start;[^}]*justify-content:\s*space-between;/);
  assert.match(memoryCss, /\.pp-set-card\s*>\s*\.pp-memory-panel\[data-compact\]\s*\{[^}]*padding:\s*14px 16px;/);
  assert.match(partnerHtml, /自定义指令|Custom Instructions/);
  assert.match(partnerHtml, /长期记忆|Long-Term Memory/);
  assert.doesNotMatch(partnerHtml, /前往「AI 与模型」修改|Change in AI &amp; Models|当前全局主力引擎/);
  assert.doesNotMatch(partnerHtml, /专属提示词|能力与安全档位|工作区与记忆|协作与权限|快捷呼出|移除伙伴|角色定位/);

  // Unified single-partner memory panel has no partner-private vs global split
  const memoryHtml = renderToStaticMarkup(createElement(PartnerMemoryPanel, { agent: samplePartner, compact: true }));
  assert.doesNotMatch(memoryHtml, /伙伴专属|所有伙伴共享/);

  // Global MCP Servers page
  const mcpHtml = renderToStaticMarkup(createElement(McpServersSettings));
  assert.match(mcpHtml, /data-settings-target="mcp-servers"/);
  assert.match(mcpHtml, /MCP 服务|MCP Servers/);
  assert.match(mcpHtml, /\+ 添加 MCP|\+ Add MCP/);

  // Security & Audit defaults to System Permissions tab for novices, while deep-linking execution opens Isolation tab
  const defaultSecHtml = renderToStaticMarkup(createElement(SecurityAuditSettings, {
    primaryPartner: samplePartner,
  }));
  assert.match(defaultSecHtml, /data-settings-target="permissions"[^>]*aria-selected="true"/);
  assert.match(defaultSecHtml, /系统权限|System Permissions/);

  // Security & Audit Isolation tab hosts Workspace Isolation, Global Read-Only Lock, and Fallback Working Directory
  const secHtml = renderToStaticMarkup(createElement(SecurityAuditSettings, {
    destination: { target: "execution" },
    primaryPartner: samplePartner,
  }));
  assert.match(secHtml, /data-settings-target="execution"/);
  assert.match(secHtml, /id="sec-workspace-policy"/);
  assert.match(secHtml, /id="sec-readonly-lock"/);
  assert.match(secHtml, /无空间任务默认目录|Fallback Working Directory/);

  // SettingsRail promotes Account to a top macOS-style card (not duplicated in core nav), keeps Advanced collapsed by default, and auto-expands on advanced pages
  const collapsedRail = renderToStaticMarkup(createElement(SettingsRail, {
    page: "general",
    onNavigate() {},
  }));
  assert.match(collapsedRail, /class="pp-settings-account-card"[^>]*data-state="loading"/);
  assert.doesNotMatch(collapsedRail, /pp-settings-account-cta/);
  assert.equal((collapsedRail.match(/账号与余额|Account &amp; Balance/g) ?? []).length, 1);
  assert.match(collapsedRail, /class="pp-settings-advanced-toggle"[^>]*aria-expanded="false"/);
  assert.match(collapsedRail, /我的伙伴|My Partner/);
  assert.match(collapsedRail, /AI 与模型|AI &amp; Models/);
  assert.match(collapsedRail, />通用<|>General</);
  assert.match(collapsedRail, />外观<|>Appearance</);
  assert.doesNotMatch(collapsedRail, /通用与外观|General &amp; Appearance/);
  assert.match(collapsedRail, /扩展能力|Extensions/);
  assert.doesNotMatch(collapsedRail, /外部连接|Connections/);
  assert.doesNotMatch(collapsedRail, /数据与浏览器|Data &amp; Browser/);

  const guestRail = renderToStaticMarkup(createElement(SettingsRail, {
    page: "general",
    cloudStatus: {
      signedIn: false,
      serverUrl: "https://keyline.iheytang.com",
      defaultServerUrl: "https://keyline.iheytang.com",
      deviceId: "dev-1",
      deviceName: "Mac Studio",
      platform: "darwin",
      arch: "arm64",
      user: null,
      regionRouting: null,
      wsStatus: "disconnected",
      devices: [],
      remotePendingApprovals: [],
      oauthProviders: [],
    },
    onSignIn() {},
    onNavigate() {},
  }));
  assert.match(guestRail, /class="pp-settings-account-card"[^>]*data-state="guest"/);
  assert.match(guestRail, /登录 Keyline|Sign in to Keyline/);
  assert.match(guestRail, /class="pp-settings-account-cta"/);

  // Without desktop Tauri host or explicit onSignIn (e.g. Web/Remote shell), suppress desktop auth CTA
  const webGuestRail = renderToStaticMarkup(createElement(SettingsRail, {
    page: "general",
    cloudStatus: {
      signedIn: false,
      serverUrl: "https://keyline.iheytang.com",
      defaultServerUrl: "https://keyline.iheytang.com",
      deviceId: "dev-1",
      deviceName: "Mac Studio",
      platform: "darwin",
      arch: "arm64",
      user: null,
      regionRouting: null,
      wsStatus: "disconnected",
      devices: [],
      remotePendingApprovals: [],
      oauthProviders: [],
    },
    onNavigate() {},
  }));
  assert.match(webGuestRail, /class="pp-settings-account-card"[^>]*data-state="guest"/);
  assert.doesNotMatch(webGuestRail, /pp-settings-account-cta/);

  const expiredRail = renderToStaticMarkup(createElement(SettingsRail, {
    page: "account",
    cloudStatus: {
      signedIn: false,
      sessionEndedReason: "刷新令牌已过期",
      serverUrl: "https://keyline.iheytang.com",
      defaultServerUrl: "https://keyline.iheytang.com",
      deviceId: "dev-1",
      deviceName: "Mac Studio",
      platform: "darwin",
      arch: "arm64",
      user: null,
      regionRouting: null,
      wsStatus: "disconnected",
      devices: [],
      remotePendingApprovals: [],
      oauthProviders: [],
    },
    onSignIn() {},
    onNavigate() {},
  }));
  assert.match(expiredRail, /class="pp-settings-account-card"[^>]*data-state="expired"[^>]*data-active="true"/);
  assert.match(expiredRail, /登录已失效|Sign-in expired/);
  assert.match(expiredRail, /pp-settings-account-cta is-expired/);

  const signedInRail = renderToStaticMarkup(createElement(SettingsRail, {
    page: "account",
    cloudStatus: {
      signedIn: true,
      serverUrl: "https://keyline.iheytang.com",
      defaultServerUrl: "https://keyline.iheytang.com",
      deviceId: "dev-1",
      deviceName: "Mac Studio",
      platform: "darwin",
      arch: "arm64",
      user: { id: "u-1", email: "alex@example.test", displayName: "Alex", plan: "free", region: "cn-hangzhou" },
      regionRouting: null,
      wsStatus: "connected",
      devices: [],
      remotePendingApprovals: [],
      oauthProviders: [],
    },
    onNavigate() {},
  }));
  assert.match(signedInRail, /class="pp-settings-account-card"[^>]*data-state="signed-in"[^>]*data-active="true"/);
  assert.match(signedInRail, /Alex/);
  assert.match(signedInRail, /alex@example\.test/);
  assert.doesNotMatch(signedInRail, /pp-settings-account-cta/);

  const expandedRail = renderToStaticMarkup(createElement(SettingsRail, {
    page: "security",
    onNavigate() {},
  }));
  assert.match(expandedRail, /class="pp-settings-advanced-toggle"[^>]*aria-expanded="true"/);
  assert.match(expandedRail, /扩展能力|Extensions/);
  assert.match(expandedRail, /权限与安全|Permissions &amp; Security/);
  assert.match(expandedRail, /数据与浏览器|Data &amp; Browser/);
});

test("web shell security settings default to approvals and render desktop-only permission notice without blank state", () => {
  const previous = globalThis.document;
  try {
    globalThis.document = { documentElement: { dataset: { webShell: "true" } } };
    const defaultWebSec = renderToStaticMarkup(createElement(SecurityAuditSettings));
    assert.match(defaultWebSec, /data-settings-target="approvals"[^>]*aria-selected="true"/);
    assert.doesNotMatch(defaultWebSec, /data-settings-target="permissions"[^>]*aria-selected="true"/);

    const explicitWebPerm = renderToStaticMarkup(createElement(SecurityAuditSettings, {
      destination: { target: "permissions" },
    }));
    assert.match(explicitWebPerm, /data-settings-target="permissions"[^>]*aria-selected="true"/);
    assert.match(explicitWebPerm, /仅桌面客户端需配置系统权限|System permissions apply to the desktop app/);

    const directPerm = renderToStaticMarkup(createElement(SystemPermissionsPreferences));
    assert.match(directPerm, /仅桌面客户端需配置系统权限|System permissions apply to the desktop app/);
    assert.doesNotMatch(directPerm, /正在检测系统权限状态|Checking system permissions/);
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

test("progressive disclosure collapses empty custom themes and runtime assistant model until targeted, and guards switch and refresh controls", () => {
  const collapsedThemes = renderToStaticMarkup(createElement(AppearanceSettings));
  assert.match(collapsedThemes, /data-settings-target="custom-theme"[\s\S]*aria-expanded="false"/);
  assert.doesNotMatch(collapsedThemes, />导入 JSON<|>Import JSON</);

  const expandedThemes = renderToStaticMarkup(createElement(AppearanceSettings, {
    destination: { target: "custom-theme" },
  }));
  assert.match(expandedThemes, /data-settings-target="custom-theme"[\s\S]*aria-expanded="true"/);
  assert.match(expandedThemes, />导入 JSON<|>Import JSON</);
  assert.match(expandedThemes, />新建主题<|>New Theme</);

  const runtimeSrc = readFileSync(new URL("./AgentRuntimeSettings.tsx", import.meta.url), "utf8");
  const runtimeCss = readFileSync(new URL("./agent-runtime-settings.css", import.meta.url), "utf8");
  assert.match(runtimeSrc, /const \[assistantOpen, setAssistantOpen\] = useState\(\(\) => destination\?\.target === "assistant-model"\);/);
  assert.match(runtimeSrc, /if \(destination\?\.target === "assistant-model"\) \{\s*setAssistantOpen\(true\);\s*\}\s*\}, \[destination\]\);/);
  assert.match(runtimeSrc, /data-settings-target="primary-brain"[\s\S]*data-settings-target="assistant-model"[\s\S]*<section className="settings-section" data-settings-target="engines">/);
  assert.doesNotMatch(runtimeSrc, /<SettingsGroup[^>]*data-settings-target="assistant-model"/);
  assert.match(runtimeSrc, /workspaceRpc<AgentProfile\[\]>\("agents_list"\)\.catch\(\(\) => null\)/);
  assert.match(runtimeSrc, /if \(orgAgents && partnerTicket > primaryPartnerAppliedRef\.current\)/);
  assert.match(runtimeSrc, /if \(partnerTicket > primaryPartnerAppliedRef\.current\) \{\s*primaryPartnerAppliedRef\.current = partnerTicket;\s*setPrimaryPartner\(saved\);\s*\}\s*const auxResolvedTicket = \+\+auxResolvedTicketRef\.current;\s*const nextAux = await workspaceRpc<SystemAssistantState>\("system_assistant_settings_get"\)/);
  assert.match(runtimeSrc, /if \(nextAux && auxResolvedTicket > auxResolvedAppliedRef\.current\) \{\s*auxResolvedAppliedRef\.current = auxResolvedTicket;\s*setSystemAssistant\(\(prev\) => \(prev \? \{ \.\.\.prev, resolved: nextAux\.resolved \} : nextAux\)\);/);
  assert.match(runtimeCss, /@container settings-content \(max-width: 520px\)\s*\{\s*\.rt-quota-group\b/);
  assert.match(runtimeSrc, /autoGenerateTitle:\s*e\.target\.checked/);
  assert.match(runtimeSrc, /autoCurateOverview:\s*e\.target\.checked/);
  assert.match(runtimeSrc, /autoCurateProjectWiki:\s*e\.target\.checked/);

  const securitySrc = readFileSync(new URL("./SecurityAuditSettings.tsx", import.meta.url), "utf8");
  assert.match(securitySrc, /if \(activeTab === "permissions"\) return;\s*void loadAll\(\);/);
  const permSrc = readFileSync(new URL("./SystemPermissionsPreferences.tsx", import.meta.url), "utf8");
  assert.match(permSrc, /perm-summary-card[\s\S]*onClick=\{\(\) => refresh\(false\)\}/);
  assert.doesNotMatch(permSrc, /<SettingsHeading[\s\S]*?actions=/);
  assert.match(permSrc, /未能读取系统权限状态|Could not read system permission status/);

  // PluginsSettings hosts plugin connections inline and opens full-width channels sub-view when targeted
  const pluginsHtml = renderToStaticMarkup(createElement(PluginsSettings, {
    primaryPartner: { id: "agent:main", name: "Keyline" },
  }));
  assert.equal(pluginsHtml.split('data-settings-target="accounts"').length - 1, 1);
  assert.doesNotMatch(pluginsHtml, /role="tab"[^>]*data-settings-target=/);

  const channelsHtml = renderToStaticMarkup(createElement(PluginsSettings, {
    destination: { target: "channels" },
    primaryPartner: { id: "agent:main", name: "Keyline" },
  }));
  assert.match(channelsHtml, /data-settings-target="channels"/);
  assert.match(channelsHtml, /返回插件列表|Back to Plugins/);

  const workspaceSrc = readFileSync(new URL("../panels/AgentWorkspaceWindow.tsx", import.meta.url), "utf8");
  assert.match(workspaceSrc, /const resolvedSettingsLocation = useMemo\(\(\) => resolveSettingsLocation\(settingsLocation\), \[settingsLocation\]\);/);
  assert.match(workspaceSrc, /const settingsPage = resolvedSettingsLocation\.page;/);
  assert.match(workspaceSrc, /clearPartnerConfigModeOnSettingsNavigate/);
  assert.match(workspaceSrc, /resolvePartnerSettingsNavigation/);
  assert.doesNotMatch(workspaceSrc, /设置 → 执行引擎|Settings → Runtimes/);
});
