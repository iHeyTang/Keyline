import assert from "node:assert/strict";
import test from "node:test";
import {
  SYSTEM_LAUNCHER_ACTIONS,
  rankLocalHits,
  shouldQueryLocalDesktop,
} from "../../src/shared/launcher-local-search.ts";

const SAMPLE_APPS = [
  { id: 0, name: "Safari 浏览器", alias: "Safari", englishName: "Safari", location: "系统应用", icon: null },
  { id: 1, name: "微信", alias: "WeChat", englishName: "WeChat", location: "应用程序", icon: null },
  { id: 2, name: "Visual Studio Code", alias: "Visual Studio Code", englishName: "Visual Studio Code", location: "应用程序", icon: null },
  { id: 3, name: "访达", alias: "Finder", englishName: "Finder", location: "系统应用", icon: null },
  { id: 4, name: "计算器", alias: "Calculator", englishName: "Calculator", location: "系统应用", icon: null },
  { id: 5, name: "Google Chrome", alias: "Google Chrome", englishName: "Google Chrome", location: "应用程序", icon: null },
  { id: 6, name: "系统设置", alias: "System Settings", englishName: "System Settings", location: "系统应用", icon: null },
  { id: 7, name: "Safari Technology Preview", alias: "Safari Technology Preview", englishName: "Safari Technology Preview", location: "应用程序", icon: null },
];

const SAMPLE_FILES = [
  {
    path: "/Users/alice/Documents/report.pdf",
    name: "report.pdf",
    parentLabel: "~/Documents",
    isDir: false,
    ext: "pdf",
    modifiedMs: 1_750_000_000_000,
  },
  {
    path: "/Users/alice/Desktop/report-q4.md",
    name: "report-q4.md",
    parentLabel: "~/Desktop",
    isDir: false,
    ext: "md",
    modifiedMs: 1_749_000_000_000,
  },
  {
    path: "/Users/alice/Documents/Safari-bookmarks.html",
    name: "Safari-bookmarks.html",
    parentLabel: "~/Documents",
    isDir: false,
    ext: "html",
    modifiedMs: 1_748_000_000_000,
  },
];

const DEFAULT_OPTS = {
  hasAttachments: false,
  pickerOpen: false,
  playbooksDrawerOpen: false,
  quickPeekOpen: false,
};

test("shouldQueryLocalDesktop suppresses natural language, slash/mention, long text, and busy UI states", () => {
  assert.equal(shouldQueryLocalDesktop("帮我总结这份报告", DEFAULT_OPTS), false);
  assert.equal(shouldQueryLocalDesktop("什么是量子计算？", DEFAULT_OPTS), false);
  assert.equal(shouldQueryLocalDesktop("@coder 修bug", DEFAULT_OPTS), false);
  assert.equal(shouldQueryLocalDesktop("/周报", DEFAULT_OPTS), false);
  assert.equal(shouldQueryLocalDesktop("请帮我润色一段话", DEFAULT_OPTS), false);
  assert.equal(shouldQueryLocalDesktop("翻译这段英文", DEFAULT_OPTS), false);
  assert.equal(shouldQueryLocalDesktop("对比 React 和 Vue", DEFAULT_OPTS), false);
  assert.equal(shouldQueryLocalDesktop("how to center a div", DEFAULT_OPTS), false);
  assert.equal(shouldQueryLocalDesktop("what is rust borrow checker", DEFAULT_OPTS), false);
  assert.equal(shouldQueryLocalDesktop("why did CI fail", DEFAULT_OPTS), false);
  assert.equal(shouldQueryLocalDesktop("please check logs", DEFAULT_OPTS), false);
  assert.equal(shouldQueryLocalDesktop("help me debug", DEFAULT_OPTS), false);
  assert.equal(shouldQueryLocalDesktop("你好，世界", DEFAULT_OPTS), false);
  assert.equal(shouldQueryLocalDesktop("https://example.com", DEFAULT_OPTS), false);
  assert.equal(shouldQueryLocalDesktop("a".repeat(27), DEFAULT_OPTS), false);
  assert.equal(shouldQueryLocalDesktop("   ", DEFAULT_OPTS), false);

  assert.equal(shouldQueryLocalDesktop("Safari", { ...DEFAULT_OPTS, hasAttachments: true }), false);
  assert.equal(shouldQueryLocalDesktop("Safari", { ...DEFAULT_OPTS, pickerOpen: true }), false);
  assert.equal(shouldQueryLocalDesktop("Safari", { ...DEFAULT_OPTS, playbooksDrawerOpen: true }), false);
  assert.equal(shouldQueryLocalDesktop("Safari", { ...DEFAULT_OPTS, quickPeekOpen: true }), false);
  assert.equal(shouldQueryLocalDesktop("Safari", { ...DEFAULT_OPTS, hasSelectedTarget: true }), false);
  assert.equal(shouldQueryLocalDesktop("1280 * 0.5", { ...DEFAULT_OPTS, hasInstantLocalResult: true }), false);

  // Crisp desktop queries pass cleanly
  assert.equal(shouldQueryLocalDesktop("Safari", DEFAULT_OPTS), true);
  assert.equal(shouldQueryLocalDesktop("WeChat", DEFAULT_OPTS), true);
  assert.equal(shouldQueryLocalDesktop("wx", DEFAULT_OPTS), true);
  assert.equal(shouldQueryLocalDesktop("vscode", DEFAULT_OPTS), true);
  assert.equal(shouldQueryLocalDesktop("深浅色", DEFAULT_OPTS), true);
  assert.equal(shouldQueryLocalDesktop("计算器", DEFAULT_OPTS), true);
  assert.equal(shouldQueryLocalDesktop("report.pdf", DEFAULT_OPTS), true);
  assert.equal(shouldQueryLocalDesktop("Visual Studio Code", DEFAULT_OPTS), true);
});

test("ranks apps cleanly across exact, prefix, englishName, acronym/pinyin, and substring queries", () => {
  // Exact English name beats prefix of longer app name
  const safari = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "Safari" });
  assert.equal(safari.hits[0]?.kind, "app");
  assert.equal(safari.hits[0]?.kind === "app" ? safari.hits[0].app.id : -1, 0);
  assert.equal(safari.hits[1]?.kind === "app" ? safari.hits[1].app.id : -1, 7);
  assert.equal(safari.strongPrimaryMatch, true);

  // English name for localized Chinese app
  const wechat = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "WeChat" });
  assert.equal(wechat.hits[0]?.kind, "app");
  assert.equal(wechat.hits[0]?.kind === "app" ? wechat.hits[0].app.name : "", "微信");
  assert.equal(wechat.strongPrimaryMatch, true);

  // Pinyin initials and full pinyin
  const wx = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "wx" });
  assert.equal(wx.hits[0]?.kind === "app" ? wx.hits[0].app.name : "", "微信");
  assert.equal(wx.strongPrimaryMatch, true);

  const weixin = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "weixin" });
  assert.equal(weixin.hits[0]?.kind === "app" ? weixin.hits[0].app.name : "", "微信");
  assert.equal(weixin.strongPrimaryMatch, true);

  // Well-known acronyms: vscode, calc, finder, chrome
  const vscode = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "vscode" });
  assert.equal(vscode.hits[0]?.kind === "app" ? vscode.hits[0].app.name : "", "Visual Studio Code");
  assert.equal(vscode.strongPrimaryMatch, true);

  const calc = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "calc" });
  assert.equal(calc.hits[0]?.kind === "app" ? calc.hits[0].app.name : "", "计算器");
  assert.equal(calc.strongPrimaryMatch, true);

  const finder = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "finder" });
  assert.equal(finder.hits[0]?.kind === "app" ? finder.hits[0].app.name : "", "访达");
  assert.equal(finder.strongPrimaryMatch, true);

  const chrome = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "chrome" });
  assert.equal(chrome.hits[0]?.kind === "app" ? chrome.hits[0].app.name : "", "Google Chrome");
  assert.equal(chrome.strongPrimaryMatch, true);

  // Prefix match
  const safPrefix = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "Saf" });
  assert.equal(safPrefix.hits[0]?.kind === "app" ? safPrefix.hits[0].app.id : -1, 0);
  assert.equal(safPrefix.strongPrimaryMatch, true);

  // Substring match finds the app but does NOT assert strongPrimaryMatch
  const sub = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "fari" });
  assert.equal(sub.hits[0]?.kind === "app" ? sub.hits[0].app.id : -1, 0);
  assert.equal(sub.strongPrimaryMatch, false);
});

test("matches built-in system actions across Chinese, English, and pinyin keywords", () => {
  assert.ok(SYSTEM_LAUNCHER_ACTIONS.length >= 7);

  const dark = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "深浅色" });
  assert.equal(dark.hits[0]?.kind, "system");
  assert.equal(dark.hits[0]?.kind === "system" ? dark.hits[0].action.id : "", "toggle_appearance");
  assert.equal(dark.strongPrimaryMatch, true);

  const darkEn = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "dark" });
  assert.equal(darkEn.hits[0]?.kind === "system" ? darkEn.hits[0].action.id : "", "toggle_appearance");
  assert.equal(darkEn.strongPrimaryMatch, true);

  const shot = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "jietu", isMac: true });
  assert.equal(shot.hits[0]?.kind === "system" ? shot.hits[0].action.id : "", "open_screenshot");
  assert.equal(shot.strongPrimaryMatch, true);

  // Non-macOS filters macOnly screenshot action cleanly
  const shotWin = rankLocalHits({ apps: [], files: [], query: "screenshot", isMac: false });
  assert.equal(shotWin.hits.some((h) => h.kind === "system" && h.action.id === "open_screenshot"), true);
  const appearanceWin = rankLocalHits({ apps: [], files: [], query: "dark", isMac: false });
  assert.equal(appearanceWin.hits.some((h) => h.kind === "system" && h.action.id === "toggle_appearance"), false);

  const lock = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "suoping" });
  assert.equal(lock.hits[0]?.kind === "system" ? lock.hits[0].action.id : "", "lock_screen");
  assert.equal(lock.strongPrimaryMatch, true);

  const trash = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "feizhilou" });
  assert.equal(trash.hits[0]?.kind === "system" ? trash.hits[0].action.id : "", "open_trash");
  assert.equal(trash.strongPrimaryMatch, true);

  const desk = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "zhihuitai" });
  assert.equal(desk.hits[0]?.kind === "system" ? desk.hits[0].action.id : "", "open_desk");
  assert.equal(desk.strongPrimaryMatch, true);

  const prefs = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "preferences" });
  assert.equal(prefs.hits[0]?.kind === "system" ? prefs.hits[0].action.id : "", "open_preferences");
  assert.equal(prefs.strongPrimaryMatch, true);

  // When macOS System Settings app is present, system action deduplicates instead of duplicating rows
  const sysSettingsWithApp = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "系统设置" });
  assert.equal(sysSettingsWithApp.hits[0]?.kind, "app");
  assert.equal(
    sysSettingsWithApp.hits.some((h) => h.kind === "system" && h.action.id === "open_system_settings"),
    false,
  );
  assert.equal(sysSettingsWithApp.strongPrimaryMatch, true);

  // Without app catalog, system settings action still resolves cleanly
  const sysSettingsFallback = rankLocalHits({ apps: [], files: [], query: "系统设置" });
  assert.equal(sysSettingsFallback.hits[0]?.kind === "system" ? sysSettingsFallback.hits[0].action.id : "", "open_system_settings");
  assert.equal(sysSettingsFallback.strongPrimaryMatch, true);
});

test("keeps strongPrimaryMatch false for weak partials, single characters, and file-only hits", () => {
  // Single-char query should never hijack Enter
  const oneChar = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "s" });
  assert.ok(oneChar.hits.length > 0);
  assert.equal(oneChar.strongPrimaryMatch, false);

  // Weak substring inside English name
  const weakSub = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "hat" });
  assert.equal(weakSub.hits[0]?.kind === "app" ? weakSub.hits[0].app.name : "", "微信");
  assert.equal(weakSub.strongPrimaryMatch, false);

  // Weak substring inside system action title
  const weakSys = rankLocalHits({ apps: SAMPLE_APPS, files: [], query: "模式" });
  assert.equal(weakSys.hits[0]?.kind === "system" ? weakSys.hits[0].action.id : "", "toggle_appearance");
  assert.equal(weakSys.strongPrimaryMatch, false);

  // File-only hits never set strongPrimaryMatch even on exact filename match
  const fileExact = rankLocalHits({ apps: SAMPLE_APPS, files: SAMPLE_FILES.slice(0, 2), query: "report.pdf" });
  assert.equal(fileExact.hits.length, 2);
  assert.equal(fileExact.hits[0]?.kind, "file");
  assert.equal(fileExact.hits[0]?.kind === "file" ? fileExact.hits[0].file.name : "", "report.pdf");
  assert.equal(fileExact.strongPrimaryMatch, false);

  // Combined App + File keeps strong App first and surfaces File right underneath
  const hybrid = rankLocalHits({ apps: SAMPLE_APPS, files: [SAMPLE_FILES[2]], query: "Safari" });
  assert.equal(hybrid.hits[0]?.kind, "app");
  assert.equal(hybrid.strongPrimaryMatch, true);
  assert.ok(hybrid.hits.some((h) => h.kind === "file" && h.file.name === "Safari-bookmarks.html"));
});
