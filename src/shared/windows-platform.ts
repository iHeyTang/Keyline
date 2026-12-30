import { isWindowsPlatform } from "./platform-copy.ts";

let windowsCjkFontPromise: Promise<unknown> | null = null;

/**
 * Load Noto Sans SC Variable on Windows so 500 (medium) and 600 (semibold) CJK
 * weights render with real variable glyphs instead of snapping Microsoft YaHei
 * UI directly to 700 bold. macOS uses system PingFang SC and skips this chunk.
 */
export function ensureWindowsCjkFont(
  platform?: string,
  loader: () => Promise<unknown> = () => import("@fontsource-variable/noto-sans-sc"),
): Promise<unknown> | null {
  if (!isWindowsPlatform(platform)) return null;
  if (!windowsCjkFontPromise) {
    windowsCjkFontPromise = loader().catch(() => {
      windowsCjkFontPromise = null;
    });
  }
  return windowsCjkFontPromise;
}

export function initWindowsDesktopPlatform(
  doc: Document = document,
  platform?: string,
  loader?: () => Promise<unknown>,
): boolean {
  if (!isWindowsPlatform(platform)) return false;
  doc.documentElement.dataset.desktopPlatform = "windows";
  void ensureWindowsCjkFont(platform, loader);
  return true;
}

export function resetWindowsCjkFontForTest(): void {
  windowsCjkFontPromise = null;
}
