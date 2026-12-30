import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { resetLocaleForTest, setLocaleForTest } from "./i18n.ts";
import {
  fileManagerName,
  formatShortcutKey,
  isMacPlatform,
  isWindowsPlatform,
  openInFileManagerLabel,
  osCredentialStoreInline,
  osCredentialStoreSavedPill,
  osCredentialStoreShort,
  osCredentialStoreTitle,
  shortcutModLabel,
  shortRevealInFileManagerLabel,
  showInFileManagerLabel,
} from "./platform-copy.ts";
import { rankLocalHits } from "./launcher-local-search.ts";
import {
  ensureWindowsCjkFont,
  initWindowsDesktopPlatform,
  resetWindowsCjkFontForTest,
} from "./windows-platform.ts";

test("platform-copy adapts Finder, Keychain, and shortcut labels across macOS, Windows, and Linux", () => {
  try {
    setLocaleForTest("zh-CN");
    assert.equal(isMacPlatform("MacIntel"), true);
    assert.equal(isWindowsPlatform("Win32"), true);
    assert.equal(fileManagerName("MacIntel"), "访达");
    assert.equal(fileManagerName("Win32"), "资源管理器");
    assert.equal(fileManagerName("Linux x86_64"), "文件管理器");

    assert.equal(openInFileManagerLabel("MacIntel"), "在访达中打开");
    assert.equal(openInFileManagerLabel("Win32"), "在资源管理器中打开");
    assert.equal(showInFileManagerLabel("MacIntel"), "在访达中显示");
    assert.equal(showInFileManagerLabel("Win32"), "在资源管理器中显示");
    assert.equal(shortRevealInFileManagerLabel("MacIntel"), "访达显示");
    assert.equal(shortRevealInFileManagerLabel("Win32"), "定位文件");

    assert.equal(osCredentialStoreTitle("MacIntel"), "系统钥匙串");
    assert.equal(osCredentialStoreTitle("Win32"), "系统凭据库");
    assert.equal(osCredentialStoreInline("Win32"), "系统凭据库");
    assert.equal(osCredentialStoreShort("Win32"), "凭据库");
    assert.equal(osCredentialStoreSavedPill("MacIntel"), "已存入钥匙串");
    assert.equal(osCredentialStoreSavedPill("Win32"), "已存入凭据库");

    assert.equal(shortcutModLabel("MacIntel"), "⌘");
    assert.equal(shortcutModLabel("Win32"), "Ctrl");
    assert.equal(formatShortcutKey("S", "MacIntel"), "⌘S");
    assert.equal(formatShortcutKey("S", "Win32"), "Ctrl+S");

    setLocaleForTest("en-US");
    assert.equal(fileManagerName("MacIntel"), "Finder");
    assert.equal(fileManagerName("Win32"), "File Explorer");
    assert.equal(fileManagerName("Linux x86_64"), "File Manager");
    assert.equal(osCredentialStoreInline("MacIntel"), "system keychain");
    assert.equal(osCredentialStoreInline("Win32"), "system credential store");
    assert.equal(osCredentialStoreSavedPill("Win32"), "Saved in Credential Store");
  } finally {
    resetLocaleForTest();
  }
});

test("launcher local search localizes Trash action as Recycle Bin on Windows", () => {
  try {
    setLocaleForTest("zh-CN");
    const winRes = rankLocalHits({ apps: [], files: [], query: "回收站", isMac: false });
    const winTrash = winRes.hits.find((h) => h.kind === "system" && h.action.id === "open_trash");
    assert.ok(winTrash && winTrash.kind === "system");
    assert.equal(winTrash.action.title, "打开回收站");
    assert.doesNotMatch(winTrash.action.subtitle, /访达/);

    const macRes = rankLocalHits({ apps: [], files: [], query: "废纸篓", isMac: true });
    const macTrash = macRes.hits.find((h) => h.kind === "system" && h.action.id === "open_trash");
    assert.ok(macTrash && macTrash.kind === "system");
    assert.equal(macTrash.action.title, "打开废纸篓");

    setLocaleForTest("en-US");
    const winEnRes = rankLocalHits({ apps: [], files: [], query: "recycle", isMac: false });
    const winEnTrash = winEnRes.hits.find((h) => h.kind === "system" && h.action.id === "open_trash");
    assert.ok(winEnTrash && winEnTrash.kind === "system");
    assert.equal(winEnTrash.action.title, "Open Recycle Bin");
    assert.doesNotMatch(winEnTrash.action.subtitle, /Finder/);
  } finally {
    resetLocaleForTest();
  }
});

test("Windows P2-2 styles keep unlayered color-scheme, opaque select popups, and Windows font stacks", () => {
  const repoRoot = resolve(import.meta.dirname, "../..");
  const panelCss = readFileSync(join(repoRoot, "src/shared/panel.css"), "utf8");
  const controlsCss = readFileSync(join(repoRoot, "packages/ui/controls.css"), "utf8");
  const capsuleCss = readFileSync(join(repoRoot, "packages/ui/capsule.css"), "utf8");
  const tokensCss = readFileSync(join(repoRoot, "packages/ui/tokens.css"), "utf8");

  assert.match(panelCss, /:root\[data-desktop-platform="windows"\][^}]*Segoe UI Variable Text[^;]*Noto Sans SC Variable[^;]*Microsoft YaHei UI/s);
  assert.match(panelCss, /:root\[data-desktop-platform="windows"\][^}]*Cascadia Mono/s);
  assert.match(panelCss, /\[data-keyline-appearance="light"\]\s*\{\s*color-scheme:\s*light;/);
  assert.match(panelCss, /\[data-keyline-appearance="dark"\]\s*\{[^}]*color-scheme:\s*dark;/s);
  assert.match(panelCss, /select,\s*textarea\s*\{\s*font-family:\s*inherit;/);

  assert.match(controlsCss, /:where\(select\)\s*:where\(option,\s*optgroup\)\s*\{[^}]*background-color:\s*var\(--keyline-surface-dialog\)/s);
  assert.match(capsuleCss, /select\.keyline-select\s*:is\(option,\s*optgroup\)\s*\{[^}]*background-color:\s*var\(--keyline-surface-dialog\)/s);
  assert.match(tokensCss, /--keyline-font-sans:[^;]*Segoe UI Variable Text[^;]*PingFang SC[^;]*Noto Sans SC Variable[^;]*Microsoft YaHei UI/);
  assert.match(tokensCss, /--keyline-font-mono:[^;]*Cascadia Mono[^;]*Consolas/);

  const deskWindowsCss = readFileSync(join(repoRoot, "src/panels/styles/desk-windows.css"), "utf8");
  assert.doesNotMatch(
    deskWindowsCss,
    /\.pp-desk\[data-windows-layout\]\s*\{[^}]*Microsoft YaHei UI[^;]*var\(--keyline-font-sans\)/s,
    "desk-windows.css must not override --keyline-font-sans with Microsoft YaHei UI before Noto Sans SC Variable",
  );

  const webShellCss = readFileSync(join(repoRoot, "src/web/web-shell.css"), "utf8");
  assert.match(webShellCss, /font-family:[^;]*PingFang SC[^;]*Noto Sans SC Variable[^;]*Microsoft YaHei UI/);

  const viteConfig = readFileSync(join(repoRoot, "vite.config.ts"), "utf8");
  assert.match(viteConfig, /assetsInlineLimit:[^}\n]*\.woff2/);

  for (const rel of [
    "src/shared/skills-manager.css",
    "src/shared/skill-package.css",
    "src/panels/styles/desk-partner-settings.css",
  ]) {
    const css = readFileSync(join(repoRoot, rel), "utf8");
    assert.doesNotMatch(
      css,
      /font-family:\s*ui-monospace,\s*SFMono-Regular,\s*Menlo,\s*monospace/,
      `${rel} still hardcodes a macOS-only monospace font stack`,
    );
  }
});

test("windows-platform loads Noto Sans SC Variable lazily on Windows only", async () => {
  try {
    resetWindowsCjkFontForTest();
    let loads = 0;
    const loader = async () => {
      loads += 1;
    };

    assert.equal(ensureWindowsCjkFont("MacIntel", loader), null);
    assert.equal(loads, 0);

    const first = ensureWindowsCjkFont("Win32", loader);
    const second = ensureWindowsCjkFont("Win32", loader);
    assert.ok(first);
    assert.equal(first, second);
    await first;
    assert.equal(loads, 1);

    const fakeDoc = { documentElement: { dataset: {} } };
    assert.equal(initWindowsDesktopPlatform(fakeDoc, "MacIntel", loader), false);
    assert.equal(fakeDoc.documentElement.dataset.desktopPlatform, undefined);
    assert.equal(initWindowsDesktopPlatform(fakeDoc, "Win32", loader), true);
    assert.equal(fakeDoc.documentElement.dataset.desktopPlatform, "windows");
  } finally {
    resetWindowsCjkFontForTest();
  }
});
