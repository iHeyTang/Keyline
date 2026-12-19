import type { PlatformEndpoint, PlatformEndpointUpsertInput } from "../../../packages/agent/protocol.ts";
import type { ConnectorQrSnippetCard } from "../../panels/agent-snippets.ts";
import { tr } from "../../shared/i18n.ts";

const domesticDomain = "https://open.feishu.cn";
const regionArgs = (region: string | undefined) => ({
  feishuRegion: region === "lark" ? "lark" as const : "feishu" as const,
});

type EndpointDraft = {
  endpointId?: string;
  label: string;
  enabled: boolean;
  pluginFields: Record<string, string>;
};

function serialize(fields: Record<string, string>) {
  const appId = fields.appId?.trim(), appSecret = fields.appSecret?.trim();
  const domain = fields.domain?.trim();
  return {
    externalAppId: appId || undefined,
    config: domain ? { domain } : {},
    secrets: { ...(appId ? { appId } : {}), ...(appSecret ? { appSecret } : {}) },
  };
}

function endpointInput(form: EndpointDraft, ownerIds: string[], t: typeof tr): PlatformEndpointUpsertInput {
  const { externalAppId, config, secrets } = serialize(form.pluginFields);
  return {
    ...(form.endpointId ? { endpointId: form.endpointId } : {}),
    platform: "feishu",
    identityKind: "bot",
    label: form.label.trim() || t("飞书机器人", "Feishu Bot"),
    enabled: form.enabled,
    externalAppId,
    config: { domain: config.domain || domesticDomain, ...(ownerIds.length ? { ownerCanonicalIds: ownerIds } : {}) },
    ...(Object.keys(secrets).length ? { secrets } : {}),
  };
}

const personalAuthorization = {
  poll: (sessionId: string) => ({ method: "feishu_oauth_poll", args: { sessionId } }),
  begin: (card: ConnectorQrSnippetCard, agentId?: string) => ({
    method: "feishu_oauth_begin",
    args: {
      ...(card.endpointId ? { endpointId: card.endpointId } : {}),
      ...(agentId ? { agentId } : {}),
      ...(card.scopes?.length ? { scopes: card.scopes } : {}),
    },
  }),
  hint: (platform: string) => tr("请使用手机{platform}扫码确认个人权限", "Scan with {platform} on your phone to authorize personal access", {platform}),
  connectedLabel: (platform: string) => tr("{platform}个人权限已授权", "{platform} personal access authorized", {platform}),
  success: (count: number, appId: string) => count > 0
    ? tr("已完成授权（{count} 项权限，复用现有机器人 {appId}），可回到对话继续操作",
        "Authorized ({count} permissions, reusing bot {appId}). Return to chat to continue.", { count, appId })
    : tr("已完成个人身份授权，可回到对话继续操作", "Personal authorization complete. Return to chat to continue."),
  permissionError: () => tr("无法重新生成授权二维码，请检查飞书应用权限", "Unable to regenerate authorization QR code. Please check Feishu app permissions"),
  adminLink: () => tr("前往飞书后台开通权限", "Open Feishu Admin Console"),
};

export const feishuConnection = {
  platform: "feishu" as const,
  qrFlow: "feishu_user_oauth" as const,
  legacyQrAlias: "feishu_oauth",
  qrOptions: (record: Record<string, unknown>) => {
    const value = record.feishuRegion ?? record.region;
    const region = typeof value === "string" ? value.trim().toLowerCase() : "";
    return region === "feishu" || region === "lark" ? regionArgs(region) : {};
  },
  authorization: personalAuthorization,
  regionArgs,
  cardArgs: (card: ConnectorQrSnippetCard) => regionArgs(card.feishuRegion),
  cardName: (card: ConnectorQrSnippetCard) => card.feishuRegion === "lark" ? "Lark" : tr("飞书", "Feishu"),
  scanHint: () => tr("请打开手机飞书 / Lark 扫码确认", "Open Feishu / Lark on your phone to scan and confirm"),
  read: (endpoint?: PlatformEndpoint) => ({
    appId: endpoint?.externalAppId ?? "", appSecret: "", domain: endpoint?.config.domain || domesticDomain,
  }),
  serialize,
  endpointInput,
  label: (t: typeof tr) => t("飞书 / Lark", "Feishu / Lark"),
  shortLabel: (t: typeof tr) => t("飞书", "Feishu"),
  defaultLabel: (t: typeof tr, agentName?: string) => agentName === undefined
    ? t("飞书机器人", "Feishu Bot")
    : t("{agentName} · 飞书机器人", "{agentName} · Feishu Bot", {agentName}),
  shareBridge: true,
  allowListedOutbound: true,
  supportsMobileDecisions: true,
  supportsChatSync: true,
  sessionHint: () => tr(
    "把机器人拉入飞书群或开始私聊后会自动同步到这里。若刚拉群尚未显示，可点击下方「刷新群聊」。",
    "Add the bot to a Feishu group or start a DM and it will sync here automatically. If a newly joined group hasn't appeared yet, click Refresh Groups below.",
  ),
  typingLabel: () => tr("「在做了」表情反馈", "\"Working on it\" emoji reaction"),
  typingDescription: () => tr("接到消息开始工作时，自动给原消息挂上「在做了」表情，处理完成后取消",
    "Automatically adds a \"Working on it\" reaction to the incoming message while processing, and removes it when done."),
};
