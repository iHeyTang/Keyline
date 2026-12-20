import type { ConnectorPlatform } from "../../packages/agent/protocol.ts";
import type { tr } from "../shared/i18n";
import dingtalkLogoUrl from "../panels/assets/connectors/dingtalk.png";
import { connectorPlugins, connectorPlugin, connectorLogos } from "./connectors";
import redditLogoUrl from "../panels/assets/connectors/reddit.svg";
import githubLogoUrl from "../panels/assets/connectors/github.svg";
import wechatLogoUrl from "../panels/assets/connectors/wechat.svg";
import wecomLogoUrl from "../panels/assets/connectors/wecom.svg";
import { githubPlugin } from "./github/ConnectionFields";

const accountPlugins = [githubPlugin];
export const accountPlugin = (platform: string) => accountPlugins.find(p => p.platform === platform);
export const sharesAccountBridge = (platform: string) => accountPlugin(platform)?.shareBridge || connectorPlugin(platform)?.shareBridge;
export const defaultSettingsPlatform = githubPlugin.platform;
export const defaultPartnerPlatform = connectorPlugins[0]?.platform ?? "wechat";

export const WEBHOOK_LOGO_DATA_URL = `data:image/svg+xml;utf8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><rect width="24" height="24" rx="6" fill="#4F46E5"/><path d="M12 6a2.3 2.3 0 1 0 0 4.6A2.3 2.3 0 0 0 12 6Zm0 4.6v2.1m0 0-3.4 3.6m3.4-3.6 3.4 3.6M7.2 15.8a1.9 1.9 0 1 0 2.6.6m7-0.6a1.9 1.9 0 1 1-2.6.6" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
)}`;

function makeMonogramSvg(bg: string, letter: string): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="${bg}"/><text x="12" y="16" text-anchor="middle" fill="#fff" font-family="system-ui,sans-serif" font-size="12" font-weight="700">${letter}</text></svg>`,
  )}`;
}

export const SLACK_LOGO_DATA_URL = makeMonogramSvg("#4A154B", "S");
export const TELEGRAM_LOGO_DATA_URL = makeMonogramSvg("#229ED9", "T");
export const EMAIL_LOGO_DATA_URL = makeMonogramSvg("#2563EB", "@");
export const CALDAV_LOGO_DATA_URL = makeMonogramSvg("#059669", "C");
export const LINEAR_LOGO_DATA_URL = makeMonogramSvg("#5E6AD2", "L");

export const PLATFORM_LOGOS: Record<string, string> = {
  github: githubLogoUrl,
  ...connectorLogos,
  wechat: wechatLogoUrl,
  "ext:agent-wechat": wechatLogoUrl,
  "ext:keyline-connector-agent-wechat": wechatLogoUrl,
  wecom: wecomLogoUrl,
  dingtalk: dingtalkLogoUrl,
  webhook: WEBHOOK_LOGO_DATA_URL,
  "ext:slack": SLACK_LOGO_DATA_URL,
  "ext:keyline-connector-slack": SLACK_LOGO_DATA_URL,
  "ext:telegram": TELEGRAM_LOGO_DATA_URL,
  "ext:keyline-connector-telegram": TELEGRAM_LOGO_DATA_URL,
  "ext:email": EMAIL_LOGO_DATA_URL,
  "ext:keyline-connector-email": EMAIL_LOGO_DATA_URL,
  "ext:caldav": CALDAV_LOGO_DATA_URL,
  "ext:keyline-connector-caldav": CALDAV_LOGO_DATA_URL,
  "ext:linear": LINEAR_LOGO_DATA_URL,
  "ext:keyline-connector-linear": LINEAR_LOGO_DATA_URL,
  "ext:reddit": redditLogoUrl,
  "ext:keyline-connector-reddit": redditLogoUrl,
};

export function getPlatformLabels(trFn: typeof tr): Record<string, string> {
  return {
    github: "GitHub",
    ...Object.fromEntries(connectorPlugins.map(p => [p.platform, p.label(trFn)])),
    wechat: trFn("微信（个人号）", "WeChat (Personal)"),
    wecom: trFn("企业微信", "WeCom"),
    dingtalk: trFn("钉钉", "DingTalk"),
    webhook: trFn("通用 Webhook", "Generic Webhook"),
  };
}

export function getPlatformShortLabels(trFn: typeof tr): Record<string, string> {
  return {
    github: "GitHub",
    ...Object.fromEntries(connectorPlugins.map(p => [p.platform, p.shortLabel(trFn)])),
    wechat: trFn("微信", "WeChat"),
    wecom: trFn("企业微信", "WeCom"),
    dingtalk: trFn("钉钉", "DingTalk"),
    desktop: trFn("本机", "Local"),
    webhook: "Webhook",
  };
}

export interface PlatformCatalogItem {
  platform: ConnectorPlatform;
  name: string;
  category: string;
  tagline: string;
  capabilities: readonly string[];
}

// Both pages use the same registry. The Partner flow emphasizes binding a chat
// while Settings describes app-wide capabilities.
function nativeTiles(t: typeof tr, partner: boolean) {
  const labels = getPlatformLabels(t);
  return {
    wechat: {
      platform: "wechat",
      name: labels.wechat,
      ...(partner ? {
        category: t("即时通讯", "Messaging"),
        tagline: t(
          "微信官方 iLink 协议，手机微信扫码登录即用，免公网接入 1 对 1 私聊对话与输入状态提示",
          "Official WeChat iLink protocol — scan with mobile WeChat to start 1-on-1 DMs and typing indicators without a public server.",
        ),
        capabilities: [t("扫码即用", "QR Sign-In"), t("1 对 1 私聊", "1-on-1 DM"), t("免公网部署", "No Public Server")],
      } : {
        category: t("即时通讯", "Instant Messaging"),
        tagline: t(
          "微信官方 iLink 协议，扫码直连免公网部署；可用于手机远程拍板或绑定给伙伴私聊",
          "Official WeChat iLink protocol — scan QR to connect with no public server needed. Use for mobile remote approvals or bind to a Partner for direct chat.",
        ),
        capabilities: [
          t("扫码即用", "QR Setup"),
          t("1 对 1 私聊", "1-on-1 DM"),
          t("远程拍板", "Remote Approval"),
        ],
      }),
    },
    wecom: {
      platform: "wecom",
      name: labels.wecom,
      ...(partner ? {
        category: t("办公协作", "Team Collaboration"),
        tagline: t(
          "企业微信智能机器人 WebSocket 长连接，填写 Bot ID 与 Secret 免公网接入私聊与群聊",
          "WeCom Smart Bot via persistent WebSocket — enter Bot ID and Secret to connect DMs and group chats with no public server.",
        ),
        capabilities: [t("WebSocket 长连接", "WebSocket"), t("私聊 / 群聊", "DM & Groups"), t("流式思考反馈", "Streaming Status")],
      } : {
        category: t("办公协作", "Workplace Collaboration"),
        tagline: t(
          "企业微信智能机器人 WebSocket 长连接，支持私聊、群聊与手机审批推送",
          "WeCom smart bot over persistent WebSocket — supports direct chat, group chat, and mobile approval notifications.",
        ),
        capabilities: [
          t("WebSocket 长连接", "WebSocket Stream"),
          t("私聊 / 群聊", "DM / Group Chat"),
          t("远程拍板", "Remote Approval"),
        ],
      }),
    },
    dingtalk: {
      platform: "dingtalk",
      name: labels.dingtalk,
      ...(partner ? {
        category: t("办公协作", "Team Collaboration"),
        tagline: t(
          "Stream 模式直连企业群与单聊机器人，支持消息分诊与审批外发",
          "Connect directly to group and DM bots in Stream mode with message triage and outbound approval.",
        ),
        capabilities: [t("Stream 长连接", "Stream Mode"), t("观察汇总", "Observe & Digest"), t("审批外发", "Outbound Approval")],
      } : {
        category: t("办公协作", "Workplace Collaboration"),
        tagline: t(
          "Stream 长连接直连企业群与单聊机器人，支持扫码快速注册",
          "Direct Stream connection for group and DM bots with quick QR registration.",
        ),
        capabilities: [
          t("Stream 长连接", "Stream Connection"),
          t("扫码注册", "QR Registration"),
          t("远程拍板", "Remote Approval"),
        ],
      }),
    },
    webhook: {
      platform: "webhook",
      name: labels.webhook,
      ...(partner ? {
        category: t("开放集成", "Open Integration"),
        tagline: t(
          "推送定时汇报与监听结果到 Slack、Discord、企业微信、n8n 或任意 HTTP 服务，支持 HMAC-SHA256 签名",
          "Push scheduled reports and alerts to Slack, Discord, WeCom, n8n, or any HTTP endpoint with optional HMAC-SHA256 signing.",
        ),
        capabilities: [t("Slack / Discord / 企微", "Slack / Discord / WeCom"), t("HMAC 签名", "HMAC Signing"), t("定时/监听直推", "Scheduled & Live Push")],
      } : {
        category: t("开放集成", "Open Integration"),
        tagline: t(
          "推送定时汇报与监听结果到 Slack、Discord、企微群或自定义 HTTP 服务",
          "Push scheduled briefings and watcher events to Slack, Discord, WeCom groups, or custom HTTP endpoints.",
        ),
        capabilities: [
          t("HMAC 签名", "HMAC Signing"),
          t("定时/监听推送", "Scheduled / Watcher Push"),
        ],
      }),
    },
  } satisfies Record<string, PlatformCatalogItem>;
}

export function getPlatformCatalog(t: typeof tr): readonly PlatformCatalogItem[] {
  const { wechat, wecom, dingtalk, webhook } = nativeTiles(t, false);
  return [
    {
      platform: "github",
      name: "GitHub",
      category: t("代码与协作", "Code & Collaboration"),
      tagline: t(
        "软件层统一绑定个人或企业 GitHub 账号（支持多账号）；全部伙伴可按需读仓库与 Issue/PR，配合「自动化监听」自动响应指定仓库动态",
        "Connect personal or enterprise GitHub accounts at the app level (multi-account supported). All Partners can access repos and Issues/PRs, and pair with Automation watchers to react to repo activity.",
      ),
      capabilities: [
        t("多账号支持", "Multi-account"),
        t("Issue / PR 桥接", "Issue / PR Bridge"),
        t("仓库监听自动化", "Repo Watchers"),
      ],
    },
    ...connectorPlugins.map(plugin => plugin.settingsCatalog(t)),
    wechat, wecom, dingtalk, webhook,
  ];
}

export function getPartnerCatalog(t: typeof tr): readonly PlatformCatalogItem[] {
  const { wechat, wecom, dingtalk, webhook } = nativeTiles(t, true);
  return [wechat, wecom, ...connectorPlugins.map(plugin => plugin.partnerCatalog(t)), dingtalk, webhook];
}

export const settingsDescription = (t: typeof tr) => t(
  "在软件层统一接入 GitHub、微信等账号与机器人（支持同平台多实例）。系统通知、文档与仓库工具直接走这里桥接；伙伴侧可随时一键绑定或换绑。",
  "Connect GitHub, WeChat, and other accounts or bots at the app level (multiple instances per platform supported). System notifications, docs, and repository tools bridge through here, and Partners can bind or rebind in one click.",
);

export const connectionLabelExample = (t: typeof tr) => t("例如：个人 GitHub / 公司机器人", "e.g., Personal GitHub / Company Bot");
export const directMessageScanHint = (t: typeof tr) => t("打开手机微信扫一扫并点击确认，授权后自动绑定 1 对 1 私聊", "Scan with mobile WeChat and tap Confirm to automatically bind 1-on-1 DM");
