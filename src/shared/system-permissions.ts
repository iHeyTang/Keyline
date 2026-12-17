import { invoke, isTauri } from "@tauri-apps/api/core";
import { tr } from "./i18n.ts";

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
    get title() {
      return tr("需要「麦克风」权限", "Microphone Permission Required");
    },
    get shortTitle() {
      return tr("需要麦克风权限", "Microphone access needed");
    },
    get subtitle() {
      return tr(
        "在系统设置中允许 Keyline 访问麦克风后，即可使用语音输入",
        "Allow Keyline to access the microphone in System Settings to use voice input",
      );
    },
    get settingsPath() {
      return tr("系统设置 → 隐私与安全性 → 麦克风", "System Settings → Privacy & Security → Microphone");
    },
  },
  speech_recognition: {
    get title() {
      return tr("需要「语音识别」权限", "Speech Recognition Permission Required");
    },
    get shortTitle() {
      return tr("需要语音识别权限", "Speech Recognition needed");
    },
    get subtitle() {
      return tr(
        "在系统设置中允许 Keyline 使用语音识别后，即可将口述实时转为文字",
        "Allow Keyline to use Speech Recognition in System Settings for live voice-to-text",
      );
    },
    get settingsPath() {
      return tr("系统设置 → 隐私与安全性 → 语音识别", "System Settings → Privacy & Security → Speech Recognition");
    },
  },
  screen_recording: {
    get title() {
      return tr("需要「屏幕录制」权限", "Screen Recording Permission Required");
    },
    get shortTitle() {
      return tr("需要屏幕录制权限", "Screen Recording needed");
    },
    get subtitle() {
      return tr(
        "在系统设置中允许 Keyline 录制屏幕后，即可使用全局截屏与屏幕取色",
        "Allow Keyline to record the screen in System Settings for global screenshots and color picking",
      );
    },
    get settingsPath() {
      return tr("系统设置 → 隐私与安全性 → 屏幕录制", "System Settings → Privacy & Security → Screen Recording");
    },
  },
  accessibility: {
    get title() {
      return tr("需要「辅助功能」权限", "Accessibility Permission Required");
    },
    get shortTitle() {
      return tr("需要辅助功能权限", "Accessibility needed");
    },
    get subtitle() {
      return tr(
        "开启后支持自动读取其他应用选区并原地替换改写结果",
        "Enable to automatically read text selections in other apps and replace rewrites in place",
      );
    },
    get settingsPath() {
      return tr("系统设置 → 隐私与安全性 → 辅助功能", "System Settings → Privacy & Security → Accessibility");
    },
  },
  input_monitoring: {
    get title() {
      return tr("需要「输入监控」权限", "Input Monitoring Permission Required");
    },
    get shortTitle() {
      return tr("需要输入监控权限", "Input Monitoring needed");
    },
    get subtitle() {
      return tr(
        "开启后支持双击 Command 浮窗闪派与长按右键闪派",
        "Enable for double-tap Command Launcher Quick Dispatch and long-press right-click Quick Dispatch",
      );
    },
    get settingsPath() {
      return tr("系统设置 → 隐私与安全性 → 输入监控", "System Settings → Privacy & Security → Input Monitoring");
    },
  },
  notifications: {
    get title() {
      return tr("需要「系统通知」权限", "Notifications Permission Required");
    },
    get shortTitle() {
      return tr("需要通知权限", "Notifications needed");
    },
    get subtitle() {
      return tr(
        "开启后可在任务完成、需要拍板确认或异常时收到原生桌面提醒",
        "Enable to receive native desktop alerts when tasks finish, need a decision, or run into errors",
      );
    },
    get settingsPath() {
      return tr("系统设置 → 通知 → Keyline", "System Settings → Notifications → Keyline");
    },
  },
};

export function getPermissionPromptMeta(kind: SystemPermissionKind): PermissionPromptMeta {
  const meta = PERMISSION_PROMPT_META[kind];
  return {
    title: meta.title,
    shortTitle: meta.shortTitle,
    subtitle: meta.subtitle,
    settingsPath: meta.settingsPath,
  };
}

export function detectSystemPermissionFromMessage(message?: string | null): SystemPermissionKind | null {
  if (!message) return null;
  const text = message.trim();
  if (!text) return null;
  const mentionsAuth = /权限|允许|授权|系统设置|隐私与安全性|开启/.test(text)
    || /\b(?:permission|allow|authorized?|system settings|privacy\s*&\s*security|access)\b/i.test(text);
  if (!mentionsAuth) return null;
  if (text.includes("麦克风") || /\bmicrophone\b/i.test(text)) return "microphone";
  if (text.includes("语音识别") || /\bspeech recognition\b/i.test(text)) return "speech_recognition";
  if (text.includes("屏幕录制") || text.includes("截屏") || /\b(?:screen recording|screenshot)\b/i.test(text)) return "screen_recording";
  if (text.includes("辅助功能") || /\baccessibility\b/i.test(text)) return "accessibility";
  if (text.includes("输入监控") || /\binput monitoring\b/i.test(text)) return "input_monitoring";
  if (text.includes("通知") || /\bnotifications?\b/i.test(text)) return "notifications";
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
