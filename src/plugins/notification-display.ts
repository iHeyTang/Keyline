import type { useI18n } from "../shared/i18n";
type TrFn = ReturnType<typeof useI18n>["tr"];

export const REMOTE_APPROVAL_PLATFORM_ZH: Record<string, string> = {
  feishu: "飞书",
  wechat: "微信",
  wecom: "企业微信",
  dingtalk: "钉钉",
};

export function getRemoteApprovalPlatformLabel(platform: string, tr: TrFn): string {
  switch (platform) {
    case "feishu":
      return tr("飞书", "Feishu");
    case "wechat":
      return tr("微信", "WeChat");
    case "wecom":
      return tr("企业微信", "WeCom");
    case "dingtalk":
      return tr("钉钉", "DingTalk");
    default:
      return platform;
  }
}

export function approvalHint(platform: string, tr: TrFn) {
  return platform === "feishu"
                  ? tr(
      "飞书将以紧凑交互卡片推送，点击按钮直接拍板并原地刷新状态（需在飞书开放平台开启长连接回调「卡片回传交互」）。",
      "Feishu sends compact interactive cards so you can approve directly and refresh status in place (requires long-connection Card Action callback in Feishu Open Platform).",
    )
                  : tr(
      "超时转发后，可在手机端直接回复「批准」「驳回」或选项序号完成远程拍板。",
      "Once forwarded after timeout, reply Approve, Reject, or an option number on mobile to decide remotely.",
    );
}
