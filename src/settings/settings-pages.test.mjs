import assert from "node:assert/strict";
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
      'export { AccountSettings } from "./AccountSettings";',
      'export { BackupAndDeeplinkPreferences } from "./UsageBackupSettings";',
    ].join("\n"),
    resolveDir: import.meta.dirname,
  },
  bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
  external: ["react", "react-dom"],
  loader: { ".css": "empty", ".svg": "empty", ".png": "empty" },
  define: { "import.meta.env.DEV": "false", "navigator.platform": '"MacIntel"' },
});
const module = { exports: {} };
new Function("require", "module", "exports", outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
const { DesktopPetSettings, DynamicIslandSettings, NotificationsPreferences } = module.exports;
const { GeneralPreferences, ShortcutPreferences, BackupAndDeeplinkPreferences, AccountSettings } = module.exports;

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

test("account promotes access to the original device and backup keeps sync behind explicit navigation", () => {
  const guest = renderToStaticMarkup(createElement(AccountSettings));
  assert.match(guest, /我的设备|My Devices/);
  assert.doesNotMatch(guest, /云同步|Cloud Sync|双向同步|two-way sync/i);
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
