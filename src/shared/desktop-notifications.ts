import { tr } from "./i18n.ts";

export type NativeNotificationDeliveryStatus =
  | "submitted"
  | "delivered"
  | "delivered_to_pet"
  | "delivered_to_island"
  | "delivered_to_both"
  | "banners_disabled"
  | "delivered_quietly"
  | "denied"
  | "unsupported"
  | "failed";

export interface NativeNotificationDeliveryReport {
  status: NativeNotificationDeliveryStatus;
  alertStyle: "none" | "banner" | "alert" | "pet_bubble" | "dynamic_island" | "both_overlays" | "unknown";
  displayMirrored: boolean;
  detail?: string | null;
}

export interface DesktopNotificationTestFeedback {
  notice?: string;
  error?: string;
  permissionDenied?: boolean;
}

export function formatNotificationTestReport(
  report: NativeNotificationDeliveryReport | null | undefined,
): DesktopNotificationTestFeedback {
  if (!report) {
    return { notice: tr("已发送测试通知", "Test notification sent") };
  }
  switch (report.status) {
    case "submitted":
      return { notice: report.detail || tr("已提交给 Windows，实际显示取决于系统通知和勿扰设置。", "Submitted to Windows. Notification and Do Not Disturb settings determine whether it appears.") };
    case "delivered":
      return { notice: tr("已送达系统通知", "Delivered to system notifications") };
    case "delivered_to_pet":
      return { notice: tr("已在桌面宠物弹出测试提醒", "Test alert shown on Desktop Pet") };
    case "delivered_to_island":
      return { notice: tr("已在灵动岛弹出测试提醒", "Test alert shown on Dynamic Island") };
    case "delivered_to_both":
      return { notice: tr("已同步在灵动岛与桌面宠物弹出提醒", "Test alert synced to Dynamic Island & Desktop Pet") };
    case "banners_disabled":
      return {
        notice: tr("已送达通知中心", "Delivered to Notification Center"),
        error: tr(
          "测试通知已进入通知中心，但当前横幅样式为「无」，请在「系统设置 → 通知」中改为「横幅」或「提醒」。",
          "The test notification reached Notification Center, but alert style is set to \"None\". Change it to \"Banners\" or \"Alerts\" in System Settings → Notifications.",
        ),
      };
    case "delivered_quietly":
      return {
        notice: tr("已送达通知中心", "Delivered to Notification Center"),
        error: report.displayMirrored
          ? tr(
            "测试通知已送达，但当前处于屏幕镜像状态，macOS 默认隐藏横幅；如需显示请在「系统设置 → 通知」开启「镜像或共享显示器时允许通知」。",
            "The test notification was delivered, but macOS hides banners while mirroring your display. Enable \"Allow notifications when mirroring or sharing the display\" in System Settings → Notifications to show them.",
          )
          : tr(
            "测试通知已静默送达右上角通知中心；如需弹出横幅，请在「系统设置 → 通知」开启横幅提醒。",
            "The test notification was delivered quietly to Notification Center. Enable banner alerts in System Settings → Notifications to show pop-up banners.",
          ),
      };
    case "denied":
      return {
        permissionDenied: true,
        error: tr(
          "系统未开启 Keyline 通知权限，请先在「系统设置 → 通知」中开启允许通知。",
          "Notifications are disabled for Keyline. Enable \"Allow Notifications\" in System Settings → Notifications first.",
        ),
      };
    case "unsupported":
      return {
        error: report.detail || tr(
          "当前运行环境不支持原生系统横幅通知。",
          "Native system banner notifications are not supported in this environment.",
        ),
      };
    case "failed":
    default:
      return {
        error: report.detail || tr("发送测试通知失败。", "Failed to send test notification."),
      };
  }
}
