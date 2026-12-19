import type { PlatformEndpointUpsertInput } from "../types.ts";
import type { BundledQrProvider } from "./bundled-qr.ts";
import { DEFAULT_WECHAT_ILINK_BASE } from "./wechat-plugin.ts";

const WECHAT_ILINK_BOT_TYPE = "3";

export const wechatQr: BundledQrProvider = {
  platform: "wechat",
  async begin(_options, {fetchJson}) {
    const baseUrl = DEFAULT_WECHAT_ILINK_BASE;
    const res = await fetchJson(
      `${baseUrl}/ilink/bot/get_bot_qrcode?bot_type=${WECHAT_ILINK_BOT_TYPE}`,
      {
        method: "GET",
        headers: { "iLink-App-ClientVersion": "1" },
      },
    );
    const qrcode = typeof res.data.qrcode === "string" ? res.data.qrcode.trim() : "";
    const verificationUri = typeof res.data.qrcode_img_content === "string"
      ? res.data.qrcode_img_content.trim()
      : "";
    if (res.status >= 400 || !qrcode || !verificationUri) {
      const errmsg = typeof res.data.errmsg === "string" && res.data.errmsg.trim()
        ? res.data.errmsg.trim()
        : "无法获取微信 iLink 登录二维码，请稍后重试。";
      throw new Error(errmsg);
    }

    const expiresInSeconds = 300;
    const intervalSeconds = 2;
    const session = {
      deviceCode: qrcode,
      baseUrl,
      intervalSeconds,
    };
    return {
      display: {
        verificationUri,
        expiresInSeconds,
        intervalSeconds,
      },
      async poll(input) {
        let res: { status: number; data: Record<string, unknown> };
        try {
          res = await fetchJson(
            `${session.baseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(session.deviceCode)}`,
            {
              method: "GET",
              headers: { "iLink-App-ClientVersion": "1" },
            },
          );
        } catch (err) {
          // iLink get_qrcode_status may hold the HTTP connection open as a long poll;
          // treat timeout as still waiting for the user to scan.
          if (err instanceof Error && err.message.includes("超时")) {
            return { status: "pending", intervalSeconds: session.intervalSeconds };
          }
          return { status: "pending", intervalSeconds: session.intervalSeconds };
        }

        if (res.status >= 400) {
          return { status: "pending", intervalSeconds: session.intervalSeconds };
        }

        const rawStatus = typeof res.data.status === "string" ? res.data.status.trim().toLowerCase() : "";
        if (!rawStatus || rawStatus === "wait") {
          return { status: "pending", intervalSeconds: session.intervalSeconds };
        }
        if (rawStatus === "scaned" || rawStatus === "scanned") {
          return { status: "pending", intervalSeconds: session.intervalSeconds, scanned: true };
        }
        if (rawStatus === "expired") {
          return { status: "expired", error: "微信二维码已过期，请刷新重新扫码。" };
        }
        if (rawStatus === "confirmed") {
          const botToken = typeof res.data.bot_token === "string" ? res.data.bot_token.trim() : "";
          const ilinkBotId = typeof res.data.ilink_bot_id === "string" ? res.data.ilink_bot_id.trim() : "";
          const ilinkUserId = typeof res.data.ilink_user_id === "string" ? res.data.ilink_user_id.trim() : "";
          const rawBaseUrl = typeof res.data.baseurl === "string" && res.data.baseurl.trim()
            ? res.data.baseurl.trim().replace(/\/+$/, "")
            : session.baseUrl;
          if (!botToken) {
            return { status: "failed", error: "微信授权成功但未返回有效 Bot Token，请重试。" };
          }
          const ownerCanonicalIds = ilinkUserId ? [ilinkUserId] : [];
          const defaultLabel = input.agentId
            ? `${input.agentName?.trim() || "伙伴"} · 微信`
            : "微信（个人号）";
          const endpointPayload: PlatformEndpointUpsertInput = {
            platform: "wechat",
            identityKind: "bot",
            label: input.label?.trim() || defaultLabel,
            enabled: true,
            ...(ilinkBotId ? { externalAppId: ilinkBotId } : {}),
            config: {
              domain: rawBaseUrl,
              ...(ownerCanonicalIds.length ? { ownerCanonicalIds, ownerOpenIds: ownerCanonicalIds } : {}),
            },
            secrets: { botToken },
          };
          return {
            status: "authorized",
            credentials: endpointPayload,
            binding: {
              modes: ["interactive", "observe_and_digest"],
              scope: {
                allowDm: true,
                dmPolicy: ilinkUserId ? "owner_only" : "open",
                ownerCanonicalIds,
                groupPolicy: "disabled",
                typingReaction: true,
                allowChatIds: [],
              },
              outboundPolicy: "auto_in_allowlist",
              relayPolicy: {
                allowInternalCollab: false,
                allowInGroupRelay: false,
                maxGroupRelayHops: 1,
              },
              triagePolicy: {
                enabled: true,
                notifyOnUrgency: "P1",
                urgentKeywords: [],
              },
            },
            ...(ilinkUserId ? { ownerOpenId: ilinkUserId } : {}),
            domain: rawBaseUrl,
          };
        }

        const errMsg = typeof res.data.errmsg === "string" && res.data.errmsg.trim()
          ? res.data.errmsg.trim()
          : "微信扫码授权未能完成，请刷新二维码重试。";
        return { status: "failed", error: errMsg };
      },
    };
  },
};
