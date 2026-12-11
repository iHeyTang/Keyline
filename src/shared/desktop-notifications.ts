export type NativeNotificationDeliveryStatus =
  | "delivered"
  | "delivered_to_pet"
  | "banners_disabled"
  | "delivered_quietly"
  | "denied"
  | "unsupported"
  | "failed";

export interface NativeNotificationDeliveryReport {
  status: NativeNotificationDeliveryStatus;
  alertStyle: "none" | "banner" | "alert" | "pet_bubble" | "unknown";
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
    return { notice: "已发送测试通知" };
  }
  switch (report.status) {
    case "delivered":
      return { notice: "已送达系统通知" };
    case "delivered_to_pet":
      return { notice: "已在桌面宠物弹出测试提醒" };
    case "banners_disabled":
      return {
        notice: "已送达通知中心",
        error: "测试通知已进入通知中心，但当前横幅样式为「无」，请在「系统设置 → 通知」中改为「横幅」或「提醒」。",
      };
    case "delivered_quietly":
      return {
        notice: "已送达通知中心",
        error: report.displayMirrored
          ? "测试通知已送达，但当前处于屏幕镜像状态，macOS 默认隐藏横幅；如需显示请在「系统设置 → 通知」开启「镜像或共享显示器时允许通知」。"
          : "测试通知已静默送达右上角通知中心；如需弹出横幅，请在「系统设置 → 通知」开启横幅提醒。",
      };
    case "denied":
      return {
        permissionDenied: true,
        error: "系统未开启 Keyline 通知权限，请先在「系统设置 → 通知」中开启允许通知。",
      };
    case "unsupported":
      return {
        error: report.detail || "当前运行环境不支持原生系统横幅通知。",
      };
    case "failed":
    default:
      return {
        error: report.detail || "发送测试通知失败。",
      };
  }
}
