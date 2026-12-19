import type { PlatformEndpointUpsertInput } from "../types.ts";
import type { BundledQrProvider } from "./bundled-qr.ts";

const DINGTALK_REGISTRATION_BASE = "https://oapi.dingtalk.com";
const DINGTALK_REGISTRATION_SOURCE = "DING_DWS_CLAW";

export const dingtalkQr: BundledQrProvider = {
  platform: "dingtalk",
  async begin(_options, {fetchJson}) {
    const headers = { "Content-Type": "application/json" };

    const initRes = await fetchJson(`${DINGTALK_REGISTRATION_BASE}/app/registration/init`, {
      method: "POST",
      headers,
      body: JSON.stringify({ source: DINGTALK_REGISTRATION_SOURCE }),
    });
    if (initRes.status >= 400 || Number(initRes.data.errcode) !== 0) {
      const errmsg = typeof initRes.data.errmsg === "string" ? initRes.data.errmsg : "初始化失败";
      throw new Error(`无法启动钉钉扫码注册（${errmsg}），请改用「手动填写凭证」。`);
    }
    const nonce = typeof initRes.data.nonce === "string" ? initRes.data.nonce.trim() : "";
    if (!nonce) {
      throw new Error("钉钉扫码注册初始化返回缺少 nonce。");
    }

    const beginRes = await fetchJson(`${DINGTALK_REGISTRATION_BASE}/app/registration/begin`, {
      method: "POST",
      headers,
      body: JSON.stringify({ nonce }),
    });
    if (beginRes.status >= 400 || Number(beginRes.data.errcode) !== 0) {
      const errmsg = typeof beginRes.data.errmsg === "string" ? beginRes.data.errmsg : "获取二维码失败";
      throw new Error(`无法获取钉钉扫码链接（${errmsg}）。`);
    }

    const deviceCode = typeof beginRes.data.device_code === "string" ? beginRes.data.device_code.trim() : "";
    const verificationUri = typeof beginRes.data.verification_uri_complete === "string"
      ? beginRes.data.verification_uri_complete.trim()
      : (typeof beginRes.data.verification_uri === "string" ? beginRes.data.verification_uri.trim() : "");
    if (!deviceCode || !verificationUri) {
      throw new Error("钉钉扫码接口返回缺少授权二维码信息。");
    }

    const expiresInRaw = Number(beginRes.data.expires_in ?? 600);
    const expiresInSeconds = Number.isFinite(expiresInRaw) && expiresInRaw > 0 ? Math.min(expiresInRaw, 7200) : 600;
    const intervalRaw = Number(beginRes.data.interval ?? 3);
    const intervalSeconds = Number.isFinite(intervalRaw) && intervalRaw >= 2 ? Math.min(intervalRaw, 30) : 3;
    const userCode = typeof beginRes.data.user_code === "string" && beginRes.data.user_code.trim()
      ? beginRes.data.user_code.trim()
      : undefined;
    const session = {
      deviceCode,
      baseUrl: DINGTALK_REGISTRATION_BASE,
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
        const res = await fetchJson(`${session.baseUrl}/app/registration/poll`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ device_code: session.deviceCode }),
        });

        if (res.status >= 400 || Number(res.data.errcode) !== 0) {
          // Transient API hiccup: let caller keep polling until expiry
          return { status: "pending", intervalSeconds: session.intervalSeconds };
        }

        const rawStatus = typeof res.data.status === "string" ? res.data.status.trim().toUpperCase() : "";
        if (rawStatus === "WAITING" || !rawStatus) {
          return { status: "pending", intervalSeconds: session.intervalSeconds };
        }
        if (rawStatus === "SUCCESS") {
          const clientId = typeof res.data.client_id === "string" ? res.data.client_id.trim() : "";
          const clientSecret = typeof res.data.client_secret === "string" ? res.data.client_secret.trim() : "";
          if (!clientId || !clientSecret) {
            return { status: "failed", error: "授权成功但未返回有效凭证，请重试。" };
          }
          const defaultLabel = input.agentId
            ? `${input.agentName?.trim() || "伙伴"} · 钉钉`
            : "钉钉机器人";
          const endpointPayload: PlatformEndpointUpsertInput = {
            platform: "dingtalk",
            identityKind: "bot",
            label: input.label?.trim() || defaultLabel,
            enabled: true,
            externalAppId: clientId,
            config: {},
            secrets: { clientSecret },
          };
          return {
            status: "authorized",
            credentials: endpointPayload,
            binding: {
              modes: ["interactive", "observe_and_digest"],
              scope: {
                allowDm: true,
                dmPolicy: "open",
                ownerCanonicalIds: [],
                groupPolicy: "mention_only",
                allowChatIds: [],
              },
              outboundPolicy: "require_approval",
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
          };
        }
        if (rawStatus === "EXPIRED") {
          return { status: "expired", error: "二维码已过期，请刷新重新扫码。" };
        }
        const failReason = typeof res.data.fail_reason === "string" && res.data.fail_reason.trim()
          ? res.data.fail_reason.trim()
          : "钉钉扫码授权失败，请重试或改用手动填写凭证。";
        return { status: "failed", error: failReason };
      },
    };
  },
};
