import type { PlatformEndpointUpsertInput } from "../types.ts";
import type { BundledQrProvider } from "./bundled-qr.ts";

export interface FeishuQrOptions {
  feishuRegion?: "feishu" | "lark";
}

const FEISHU_ACCOUNTS_BASE = "https://accounts.feishu.cn";
const LARK_ACCOUNTS_BASE = "https://accounts.larksuite.com";

export const feishuQr: BundledQrProvider = {
  platform: "feishu",
  async begin(options, {fetchJson}) {
    const isLark = options.feishuRegion === "lark";
    const baseUrl = isLark ? LARK_ACCOUNTS_BASE : FEISHU_ACCOUNTS_BASE;
    const endpoint = `${baseUrl}/oauth/v1/app/registration`;
    const headers = { "Content-Type": "application/x-www-form-urlencoded" };

    const initRes = await fetchJson(endpoint, {
      method: "POST",
      headers,
      body: new URLSearchParams({ action: "init" }).toString(),
    });
    const methods = Array.isArray(initRes.data.supported_auth_methods)
      ? initRes.data.supported_auth_methods
      : [];
    if (initRes.status >= 400 || !methods.includes("client_secret")) {
      throw new Error("当前环境暂不支持飞书扫码注册，请改用「手动填写凭证」。");
    }

    const beginRes = await fetchJson(endpoint, {
      method: "POST",
      headers,
      body: new URLSearchParams({
        action: "begin",
        archetype: "PersonalAgent",
        auth_method: "client_secret",
        request_user_info: "open_id",
      }).toString(),
    });
    const deviceCode = typeof beginRes.data.device_code === "string" ? beginRes.data.device_code.trim() : "";
    const rawUri = typeof beginRes.data.verification_uri_complete === "string"
      ? beginRes.data.verification_uri_complete.trim()
      : (typeof beginRes.data.verification_uri === "string" ? beginRes.data.verification_uri.trim() : "");
    if (beginRes.status >= 400 || !deviceCode || !rawUri) {
      const desc = typeof beginRes.data.error_description === "string"
        ? beginRes.data.error_description
        : "无法获取飞书扫码授权链接。";
      throw new Error(desc);
    }

    let verificationUri = rawUri;
    try {
      const parsed = new URL(rawUri);
      parsed.searchParams.set("from", "onboard");
      verificationUri = parsed.toString();
    } catch {
      /* keep raw URI if non-standard */
    }

    const expiresInRaw = Number(beginRes.data.expire_in ?? beginRes.data.expires_in ?? 600);
    const expiresInSeconds = Number.isFinite(expiresInRaw) && expiresInRaw > 0 ? Math.min(expiresInRaw, 3600) : 600;
    const intervalRaw = Number(beginRes.data.interval ?? 5);
    const intervalSeconds = Number.isFinite(intervalRaw) && intervalRaw >= 2 ? Math.min(intervalRaw, 30) : 5;
    const userCode = typeof beginRes.data.user_code === "string" && beginRes.data.user_code.trim()
      ? beginRes.data.user_code.trim()
      : undefined;
    const session = {
      deviceCode,
      baseUrl,
      isLark,
      switchedToLark: isLark,
      intervalSeconds,
    };
    return {
      display: {
        verificationUri,
        ...(userCode ? { userCode } : {}),
        expiresInSeconds,
        intervalSeconds,
      },
      async poll(input) {
        const pollOnce = async (baseUrl: string) => fetchJson(
          `${baseUrl}/oauth/v1/app/registration`,
          {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              action: "poll",
              device_code: session.deviceCode,
            }).toString(),
          },
        );

        let res = await pollOnce(session.baseUrl);
        const userInfo = res.data.user_info && typeof res.data.user_info === "object"
          ? (res.data.user_info as Record<string, unknown>)
          : undefined;
        if (userInfo?.tenant_brand === "lark" && !session.switchedToLark) {
          session.isLark = true;
          session.switchedToLark = true;
          session.baseUrl = LARK_ACCOUNTS_BASE;
          res = await pollOnce(session.baseUrl);
        }

        const clientId = typeof res.data.client_id === "string" ? res.data.client_id.trim() : "";
        const clientSecret = typeof res.data.client_secret === "string" ? res.data.client_secret.trim() : "";
        if (clientId && clientSecret) {
          const finalUserInfo = res.data.user_info && typeof res.data.user_info === "object"
            ? (res.data.user_info as Record<string, unknown>)
            : userInfo;
          const isLark = session.isLark || finalUserInfo?.tenant_brand === "lark";
          const openDomain = isLark ? "https://open.larksuite.com" : "https://open.feishu.cn";
          const ownerOpenId = typeof finalUserInfo?.open_id === "string" && finalUserInfo.open_id.trim()
            ? finalUserInfo.open_id.trim()
            : undefined;
          const ownerUnionId = typeof finalUserInfo?.union_id === "string" && finalUserInfo.union_id.trim()
            ? finalUserInfo.union_id.trim()
            : undefined;
          const ownerCanonicalIds = [...new Set([ownerUnionId, ownerOpenId].filter((v): v is string => Boolean(v)))];
          const defaultLabel = input.agentId
            ? `${input.agentName?.trim() || "伙伴"} · ${isLark ? "Lark" : "飞书"}`
            : `${isLark ? "Lark" : "飞书"}机器人`;
          const endpointPayload: PlatformEndpointUpsertInput = {
            platform: "feishu",
            identityKind: "bot",
            label: input.label?.trim() || defaultLabel,
            enabled: true,
            externalAppId: clientId,
            config: {
              domain: openDomain,
              ...(ownerCanonicalIds.length ? { ownerCanonicalIds } : {}),
              ...(ownerOpenId ? { ownerOpenIds: [ownerOpenId] } : {}),
            },
            secrets: { appSecret: clientSecret },
          };
          return {
            status: "authorized",
            credentials: endpointPayload,
            binding: {
              modes: ["interactive", "observe_and_digest"],
              scope: {
                allowDm: true,
                dmPolicy: ownerOpenId ? "owner_only" : "open",
                ownerCanonicalIds,
                groupPolicy: "mention_only",
                allowChatIds: [],
              },
              outboundPolicy: "auto_in_allowlist",
              relayPolicy: {
                allowInternalCollab: true,
                allowInGroupRelay: true,
                maxGroupRelayHops: 2,
              },
              triagePolicy: {
                enabled: true,
                notifyOnUrgency: "P1",
                urgentKeywords: [],
              },
            },
            ...(ownerOpenId ? { ownerOpenId } : {}),
            domain: openDomain,
          };
        }

        const errCode = typeof res.data.error === "string" ? res.data.error : "";
        if (errCode === "authorization_pending" || (!errCode && res.status < 400)) {
          return { status: "pending", intervalSeconds: session.intervalSeconds };
        }
        if (errCode === "slow_down") {
          session.intervalSeconds = Math.min(session.intervalSeconds + 5, 30);
          return { status: "pending", intervalSeconds: session.intervalSeconds };
        }
        if (errCode === "access_denied") {
          return { status: "denied", error: "已在手机端取消授权。" };
        }
        if (errCode === "expired_token") {
          return { status: "expired", error: "二维码已过期，请刷新重新扫码。" };
        }

        const errDesc = typeof res.data.error_description === "string" && res.data.error_description.trim()
          ? res.data.error_description.trim()
          : (errCode || "授权未能完成，请重试或改用手动填写凭证。");
        return { status: "failed", error: errDesc };
      },
    };
  },
};
