import { tr } from "./i18n.ts";

function resolvePlatformHint(platform?: string): string {
  if (typeof platform === "string") return platform.toLowerCase();
  if (typeof navigator !== "undefined" && typeof navigator.platform === "string") {
    return navigator.platform.toLowerCase();
  }
  return "";
}

export function isMacPlatform(platform?: string): boolean {
  return resolvePlatformHint(platform).includes("mac");
}

export function isWindowsPlatform(platform?: string): boolean {
  return resolvePlatformHint(platform).includes("win");
}

export function fileManagerName(platform?: string): string {
  if (isMacPlatform(platform)) return tr("访达", "Finder");
  if (isWindowsPlatform(platform)) return tr("资源管理器", "File Explorer");
  return tr("文件管理器", "File Manager");
}

export function openInFileManagerLabel(platform?: string): string {
  if (isMacPlatform(platform)) return tr("在访达中打开", "Reveal in Finder");
  if (isWindowsPlatform(platform)) return tr("在资源管理器中打开", "Open in File Explorer");
  return tr("在文件管理器中打开", "Reveal in File Manager");
}

export function showInFileManagerLabel(platform?: string): string {
  if (isMacPlatform(platform)) return tr("在访达中显示", "Reveal in Finder");
  if (isWindowsPlatform(platform)) return tr("在资源管理器中显示", "Show in File Explorer");
  return tr("在文件管理器中显示", "Show in File Manager");
}

export function shortRevealInFileManagerLabel(platform?: string): string {
  if (isMacPlatform(platform)) return tr("访达显示", "Show in Finder");
  if (isWindowsPlatform(platform)) return tr("定位文件", "Show in Explorer");
  return tr("定位文件", "Show in Folder");
}

export function osCredentialStoreTitle(platform?: string): string {
  return isMacPlatform(platform)
    ? tr("系统钥匙串", "System Keychain")
    : tr("系统凭据库", "System Credential Store");
}

export function osCredentialStoreInline(platform?: string): string {
  return isMacPlatform(platform)
    ? tr("系统钥匙串", "system keychain")
    : tr("系统凭据库", "system credential store");
}

export function osCredentialStoreShort(platform?: string): string {
  return isMacPlatform(platform)
    ? tr("钥匙串", "keychain")
    : tr("凭据库", "credential store");
}

export function osCredentialStoreSavedPill(platform?: string): string {
  return isMacPlatform(platform)
    ? tr("已存入钥匙串", "Saved in Keychain")
    : tr("已存入凭据库", "Saved in Credential Store");
}

export function shortcutModLabel(platform?: string): string {
  return isMacPlatform(platform) ? "⌘" : "Ctrl";
}

export function formatShortcutKey(key: string, platform?: string): string {
  return isMacPlatform(platform) ? `⌘${key}` : `Ctrl+${key}`;
}
