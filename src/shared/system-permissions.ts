import { invoke, isTauri } from "@tauri-apps/api/core";

export type SystemPermissionKind =
  | "microphone"
  | "speech_recognition"
  | "screen_recording"
  | "accessibility"
  | "input_monitoring"
  | "notifications";

export type SystemPermissionStatus =
  | "granted"
  | "denied"
  | "not_determined"
  | "restricted"
  | "unsupported";

export interface SystemPermissionItem {
  kind: SystemPermissionKind;
  group: "input_capture" | "system_interaction";
  title: string;
  description: string;
  settingsPath: string;
  status: SystemPermissionStatus;
}

export interface SystemPermissionsSnapshot {
  supported: boolean;
  items: SystemPermissionItem[];
}

export interface PermissionPromptMeta {
  title: string;
  shortTitle: string;
  subtitle: string;
  settingsPath: string;
}

export const PERMISSION_PROMPT_META: Record<SystemPermissionKind, PermissionPromptMeta> = {
  microphone: {
    title: "需要「麦克风」权限",
    shortTitle: "需要麦克风权限",
    subtitle: "在系统设置中允许 Keyline 访问麦克风后，即可使用语音输入",
    settingsPath: "系统设置 → 隐私与安全性 → 麦克风",
  },
  speech_recognition: {
    title: "需要「语音识别」权限",
    shortTitle: "需要语音识别权限",
    subtitle: "在系统设置中允许 Keyline 使用语音识别后，即可将口述实时转为文字",
    settingsPath: "系统设置 → 隐私与安全性 → 语音识别",
  },
  screen_recording: {
    title: "需要「屏幕录制」权限",
    shortTitle: "需要屏幕录制权限",
    subtitle: "在系统设置中允许 Keyline 录制屏幕后，即可使用全局截屏与屏幕取色",
    settingsPath: "系统设置 → 隐私与安全性 → 屏幕录制",
  },
  accessibility: {
    title: "需要「辅助功能」权限",
    shortTitle: "需要辅助功能权限",
    subtitle: "开启后支持自动读取其他应用选区并原地替换改写结果",
    settingsPath: "系统设置 → 隐私与安全性 → 辅助功能",
  },
  input_monitoring: {
    title: "需要「输入监控」权限",
    shortTitle: "需要输入监控权限",
    subtitle: "开启后支持双击 Command 唤出闪派框与右键长按随境面板",
    settingsPath: "系统设置 → 隐私与安全性 → 输入监控",
  },
  notifications: {
    title: "需要「系统通知」权限",
    shortTitle: "需要通知权限",
    subtitle: "开启后可在任务完成、需要拍板确认或异常时收到原生桌面提醒",
    settingsPath: "系统设置 → 通知 → Keyline",
  },
};

export function detectSystemPermissionFromMessage(message?: string | null): SystemPermissionKind | null {
  if (!message) return null;
  const text = message.trim();
  if (!text) return null;
  const mentionsAuth = /权限|允许|授权|系统设置|隐私与安全性|开启/.test(text);
  if (!mentionsAuth) return null;
  if (text.includes("麦克风")) return "microphone";
  if (text.includes("语音识别")) return "speech_recognition";
  if (text.includes("屏幕录制") || text.includes("截屏")) return "screen_recording";
  if (text.includes("辅助功能")) return "accessibility";
  if (text.includes("输入监控")) return "input_monitoring";
  if (text.includes("通知")) return "notifications";
  return null;
}

export async function fetchSystemPermissions(): Promise<SystemPermissionsSnapshot | null> {
  if (!isTauri()) return null;
  return invoke<SystemPermissionsSnapshot>("system_permissions_status");
}

export async function requestSystemPermission(kind: SystemPermissionKind): Promise<SystemPermissionsSnapshot | null> {
  if (!isTauri()) return null;
  return invoke<SystemPermissionsSnapshot>("system_permission_request", { kind });
}

export async function openSystemPermissionSettings(kind: SystemPermissionKind): Promise<void> {
  if (!isTauri()) return;
  await invoke("system_permission_open_settings", { kind });
}
