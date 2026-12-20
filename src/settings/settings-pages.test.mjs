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
const { GeneralPreferences, ShortcutPreferences, BackupAndDeeplinkPreferences } = module.exports;

test("general settings exposes startup, send behavior, language, updates, and logs before native status arrives", () => {
  const general = renderToStaticMarkup(createElement(GeneralPreferences));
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
  for (const target of ["backup-manual", "backup-auto"]) {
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
