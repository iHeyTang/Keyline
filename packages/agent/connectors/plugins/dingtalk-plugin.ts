import {
  MAX_CONNECTOR_ATTACHMENTS_PER_MESSAGE,
  MAX_CONNECTOR_MEDIA_BYTES,
  defaultAttachmentName,
  detectMimeFromBuffer,
  formatOutboundAttachmentFallback,
  isSafeHttpUrl,
  readBoundedResponseBuffer,
} from "../media-utils.ts";
import { renderDingTalkPayloads } from "../outbound-renderer.ts";
import type {
  ConnectorPlugin,
  ConnectorPluginContext,
  ConnectorVerifyResult,
  DownloadedAttachment,
  ExternalMention,
  InboundAttachment,
  NormalizedInboundEvent,
  OutboundMessage,
  OutboundTarget,
} from "../types.ts";

const DEFAULT_DINGTALK_API = "https://api.dingtalk.com";

interface CachedToken {
  token: string;
  expiresAt: number;
}

const tokenCache = new Map<string, CachedToken>();

function getCredentials(ctx: ConnectorPluginContext): {
  clientId: string;
  clientSecret: string;
  robotCode: string;
  baseUrl: string;
} {
  const clientId = (ctx.secrets.clientId || ctx.endpoint.externalAppId || "").trim();
  const clientSecret = (ctx.secrets.clientSecret || "").trim();
  const robotCode = (ctx.secrets.robotCode || ctx.endpoint.config.robotCode || clientId).trim();
  const baseUrl = (ctx.endpoint.config.domain || DEFAULT_DINGTALK_API).trim().replace(/\/+$/, "");
  if (!clientId || !clientSecret) {
    throw new Error("钉钉连接缺少 Client ID (AppKey) 或 Client Secret (AppSecret)。");
  }
  return { clientId, clientSecret, robotCode, baseUrl };
}

async function fetchAccessToken(ctx: ConnectorPluginContext): Promise<string> {
  const { clientId, clientSecret, baseUrl } = getCredentials(ctx);
  const key = `${baseUrl}::${clientId}`;
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt > Date.now() + 120_000) return cached.token;
  const res = await fetch(`${baseUrl}/v1.0/oauth2/accessToken`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }),
  });
  const data = await res.json() as { accessToken?: string; expireIn?: number; message?: string };
  if (!res.ok || !data.accessToken) {
    throw new Error(`获取钉钉 AccessToken 失败：${data.message || res.statusText}`);
  }
  const expireSec = typeof data.expireIn === "number" && data.expireIn > 60 ? data.expireIn : 7200;
  tokenCache.set(key, { token: data.accessToken, expiresAt: Date.now() + expireSec * 1000 });
  return data.accessToken;
}

function extractDingTalkMedia(
  payload: Record<string, unknown>,
  msgId: string,
): { attachments: InboundAttachment[]; fallbackText: string } {
  const msgtype = String(payload.msgtype ?? "text").trim().toLowerCase();
  const contentObj = payload.content && typeof payload.content === "object" && !Array.isArray(payload.content)
    ? (payload.content as Record<string, unknown>)
    : {};
  const attachments: InboundAttachment[] = [];
  const textParts: string[] = [];

  if (msgtype === "picture") {
    const downloadCode = String(
      contentObj.downloadCode ?? contentObj.pictureDownloadCode ?? payload.downloadCode ?? "",
    ).trim();
    if (downloadCode) {
      attachments.push({
        kind: "image",
        name: "dingtalk-image.png",
        mime: "image/png",
        externalMediaKey: downloadCode,
        messageId: msgId,
      });
    }
    textParts.push("[图片]");
  } else if (msgtype === "file") {
    const downloadCode = String(contentObj.downloadCode ?? payload.downloadCode ?? "").trim();
    const fileName = String(contentObj.fileName ?? payload.fileName ?? "").trim() || "dingtalk-file";
    if (downloadCode) {
      attachments.push({
        kind: "file",
        name: fileName,
        externalMediaKey: downloadCode,
        messageId: msgId,
      });
    }
    textParts.push(fileName ? `[文件: ${fileName}]` : "[文件]");
  } else if (msgtype === "richtext") {
    const richItems = Array.isArray(contentObj.richText) ? contentObj.richText as Array<Record<string, unknown>> : [];
    for (const item of richItems) {
      if (typeof item.text === "string" && item.text.trim()) {
        textParts.push(item.text.trim());
      } else if (typeof item.downloadCode === "string" && item.downloadCode.trim()) {
        attachments.push({
          kind: "image",
          name: "dingtalk-image.png",
          mime: "image/png",
          externalMediaKey: item.downloadCode.trim(),
          messageId: msgId,
        });
        textParts.push("[图片]");
      }
    }
  }

  return { attachments, fallbackText: textParts.join("\n").trim() };
}

export function parseDingTalkBotCallback(
  endpointId: string,
  payload: Record<string, unknown>,
): NormalizedInboundEvent | null {
  const conversationId = String(payload.conversationId ?? "").trim();
  const msgId = String(payload.msgId ?? "").trim();
  if (!conversationId || !msgId) return null;

  const isGroup = String(payload.conversationType ?? "1") === "2";
  const textObj = (payload.text ?? {}) as { content?: string };
  const media = extractDingTalkMedia(payload, msgId);
  const rawText = (typeof textObj.content === "string"
    ? textObj.content
    : typeof payload.content === "string"
      ? payload.content
      : "").trim();
  const text = rawText || media.fallbackText;

  const chatbotUserId = typeof payload.chatbotUserId === "string" ? payload.chatbotUserId : undefined;
  const atUsersRaw = Array.isArray(payload.atUsers) ? payload.atUsers as Array<{ dingtalkId?: string; staffId?: string }> : [];
  const mentions: ExternalMention[] = atUsersRaw.map((u) => ({
    ...(u.dingtalkId ? { openId: u.dingtalkId } : {}),
    ...(u.staffId ? { userId: u.staffId, unionId: u.staffId } : {}),
    isBotSelf: Boolean(chatbotUserId && u.dingtalkId === chatbotUserId),
  }));

  const senderStaffId = typeof payload.senderStaffId === "string" ? payload.senderStaffId : undefined;
  const senderId = typeof payload.senderId === "string" ? payload.senderId : senderStaffId;
  const senderNick = typeof payload.senderNick === "string" ? payload.senderNick : undefined;
  const title = typeof payload.conversationTitle === "string" && payload.conversationTitle.trim()
    ? payload.conversationTitle.trim()
    : (senderNick ? `钉钉 · ${senderNick}` : undefined);

  const createAt = Number(payload.createAt ?? Date.now());
  const timestamp = Number.isFinite(createAt) && createAt > 0 ? createAt : Date.now();

  return {
    externalEventId: msgId,
    externalMessageId: msgId,
    platform: "dingtalk",
    endpointId,
    sourceKind: isGroup ? "group" : "peer_dm",
    externalChatId: conversationId,
    ...(title ? { externalTitle: title } : {}),
    ...(senderId ? { senderOpenId: senderId } : {}),
    ...(senderStaffId ? { senderCanonicalId: senderStaffId, senderUserId: senderStaffId } : {}),
    ...(senderNick ? { senderName: senderNick } : {}),
    senderType: "user",
    text,
    ...(media.attachments.length > 0 ? { attachments: media.attachments } : {}),
    rawContent: payload,
    mentions,
    // DingTalk Stream only delivers @-bot messages in groups and all messages in 1:1 DMs
    mentionsBotSelf: true,
    mentionsAll: false,
    replyContext: {
      conversationId,
      conversationType: isGroup ? "2" : "1",
      ...(typeof payload.sessionWebhook === "string" ? { sessionWebhook: payload.sessionWebhook } : {}),
      ...(typeof payload.sessionWebhookExpiredTime === "number"
        ? { sessionWebhookExpiredTime: payload.sessionWebhookExpiredTime }
        : {}),
      ...(senderStaffId ? { senderStaffId } : {}),
      ...(chatbotUserId ? { chatbotUserId } : {}),
    },
    timestamp,
  };
}

export const dingtalkPlugin: ConnectorPlugin = {
  platform: "dingtalk",
  label: "钉钉 (Stream 模式)",
  capabilities: {
    ingestion: ["push_ws"],
    identities: ["bot"],
    outbound: {
      canReply: true,
      canSendProactive: true,
      supportsThreads: false,
      supportsInteractiveCard: false,
      maxTextChars: 1_850,
    },
  },

  async verify(ctx: ConnectorPluginContext): Promise<ConnectorVerifyResult> {
    const { clientId, robotCode } = getCredentials(ctx);
    await fetchAccessToken(ctx);
    return {
      ok: true,
      message: "钉钉应用凭据校验成功（Stream 长连接就绪）",
      externalAppId: clientId,
      externalActorId: robotCode,
    };
  },

  async startStream(ctx, emit, signal) {
    const { clientId, clientSecret, baseUrl } = getCredentials(ctx);
    ctx.onStatus?.("connecting");

    const openRes = await fetch(`${baseUrl}/v1.0/gateway/connections/open`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        clientId,
        clientSecret,
        subscriptions: [
          { type: "CALLBACK", topic: "/v1.0/im/bot/messages/get" },
        ],
        ua: "keyline-connector/1.0",
      }),
      signal,
    });
    const openData = await openRes.json() as { endpoint?: string; ticket?: string; message?: string };
    if (!openRes.ok || !openData.endpoint || !openData.ticket) {
      throw new Error(`钉钉 Stream 建连失败：${openData.message || openRes.statusText}`);
    }

    const sep = openData.endpoint.includes("?") ? "&" : "?";
    const wsUrl = `${openData.endpoint}${sep}ticket=${encodeURIComponent(openData.ticket)}`;

    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        resolve();
        return;
      }

      const ws = new WebSocket(wsUrl);
      let settled = false;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve();
      };

      const onAbort = () => {
        try { ws.close(1000, "client shutdown"); } catch { /* ignore */ }
        finish();
      };
      signal.addEventListener("abort", onAbort, { once: true });

      ws.addEventListener("open", () => {
        ctx.onStatus?.("connected");
      });

      ws.addEventListener("message", (msgEvent) => {
        try {
          const text = typeof msgEvent.data === "string"
            ? msgEvent.data
            : Buffer.from(msgEvent.data as ArrayBuffer).toString("utf8");
          const frame = JSON.parse(text) as {
            type?: string;
            headers?: { topic?: string; messageId?: string; contentType?: string };
            data?: string;
          };
          const topic = frame.headers?.topic ?? "";
          const messageId = frame.headers?.messageId ?? "";

          if (frame.type === "SYSTEM") {
            if (topic === "ping") {
              ws.send(JSON.stringify({
                code: 200,
                headers: { contentType: "application/json", messageId },
                message: "OK",
                data: frame.data ?? JSON.stringify({ status: "SUCCESS" }),
              }));
            } else if (topic === "disconnect") {
              try { ws.close(1000, "server requested disconnect"); } catch { /* ignore */ }
            }
            return;
          }

          if (frame.type === "CALLBACK" && topic === "/v1.0/im/bot/messages/get") {
            const payload = typeof frame.data === "string"
              ? JSON.parse(frame.data) as Record<string, unknown>
              : (frame.data ?? {}) as Record<string, unknown>;
            const normalized = parseDingTalkBotCallback(ctx.endpoint.id, payload);

            ws.send(JSON.stringify({
              code: 200,
              headers: { contentType: "application/json", messageId },
              message: "OK",
              data: JSON.stringify({ status: "SUCCESS", message: "success" }),
            }));

            if (normalized) {
              void Promise.resolve(emit(normalized)).catch(() => { /* logged in manager */ });
            }
          }
        } catch {
          // Ignore malformed frame
        }
      });

      ws.addEventListener("error", () => {
        if (!signal.aborted) finish(new Error("钉钉 Stream 长连接异常。"));
      });

      ws.addEventListener("close", (ev) => {
        if (signal.aborted) finish();
        else finish(new Error(`钉钉 Stream 连接关闭 (code=${ev.code})`));
      });
    });
  },

  async send(ctx, target: OutboundTarget, message: OutboundMessage) {
    const { robotCode, baseUrl } = getCredentials(ctx);
    const attachmentNote = message.attachments?.length
      ? formatOutboundAttachmentFallback(message.attachments.slice(0, MAX_CONNECTOR_ATTACHMENTS_PER_MESSAGE))
      : "";
    const composedText = [message.text?.trim() ?? "", attachmentNote].filter(Boolean).join("\n\n");
    const payloads = renderDingTalkPayloads({ ...message, text: composedText || message.text });
    const sessionWebhook = typeof target.replyContext?.sessionWebhook === "string"
      ? target.replyContext.sessionWebhook
      : undefined;
    const webhookExpiry = typeof target.replyContext?.sessionWebhookExpiredTime === "number"
      ? target.replyContext.sessionWebhookExpiredTime
      : 0;
    const canUseSessionWebhook = Boolean(sessionWebhook && (webhookExpiry === 0 || webhookExpiry > Date.now() + 5_000));

    let lastId = `dt-${Date.now()}`;
    for (const chunk of payloads) {
      if (canUseSessionWebhook && sessionWebhook) {
        const body = chunk.msgtype === "markdown"
          ? {
            msgtype: "markdown",
            markdown: { title: chunk.title, text: chunk.body },
            ...(chunk.atUserIds.length ? { at: { atUserIds: chunk.atUserIds } } : {}),
          }
          : {
            msgtype: "text",
            text: { content: chunk.body },
            ...(chunk.atUserIds.length ? { at: { atUserIds: chunk.atUserIds } } : {}),
          };
        const res = await fetch(sessionWebhook, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error(`钉钉会话 Webhook 回复失败：HTTP ${res.status}`);
        continue;
      }

      const token = await fetchAccessToken(ctx);
      const isGroup = target.sourceKind === "group" || target.replyContext?.conversationType === "2";
      const msgParam = chunk.msgtype === "markdown"
        ? JSON.stringify({ title: chunk.title, text: chunk.body })
        : JSON.stringify({ content: chunk.body });
      const msgKey = chunk.msgtype === "markdown" ? "sampleMarkdown" : "sampleText";

      if (isGroup) {
        const res = await fetch(`${baseUrl}/v1.0/robot/groupMessages/send`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-acs-dingtalk-access-token": token },
          body: JSON.stringify({
            msgParam,
            msgKey,
            openConversationId: target.externalChatId,
            robotCode,
          }),
        });
        const data = await res.json() as { processQueryKey?: string; message?: string };
        if (!res.ok) throw new Error(`钉钉群消息发送失败：${data.message || res.statusText}`);
        if (data.processQueryKey) lastId = data.processQueryKey;
      } else {
        const userId = typeof target.replyContext?.senderStaffId === "string"
          ? target.replyContext.senderStaffId
          : target.externalChatId;
        const res = await fetch(`${baseUrl}/v1.0/robot/oToMessages/batchSend`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-acs-dingtalk-access-token": token },
          body: JSON.stringify({
            robotCode,
            userIds: [userId],
            msgKey,
            msgParam,
          }),
        });
        const data = await res.json() as { processQueryKey?: string; message?: string };
        if (!res.ok) throw new Error(`钉钉单聊发送失败：${data.message || res.statusText}`);
        if (data.processQueryKey) lastId = data.processQueryKey;
      }
    }

    return { externalMessageId: lastId, chunksSent: payloads.length };
  },

  async downloadAttachment(
    ctx: ConnectorPluginContext,
    attachment: InboundAttachment,
  ): Promise<DownloadedAttachment | null> {
    const downloadCode = attachment.externalMediaKey?.trim();
    if (!downloadCode) return null;
    try {
      const { robotCode, baseUrl } = getCredentials(ctx);
      const token = await fetchAccessToken(ctx);
      const metaRes = await fetch(`${baseUrl}/v1.0/robot/messageFiles/download`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-acs-dingtalk-access-token": token,
        },
        body: JSON.stringify({
          downloadCode,
          robotCode,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!metaRes.ok) return null;
      const metaData = await metaRes.json().catch(() => ({})) as { downloadUrl?: string };
      const downloadUrl = typeof metaData.downloadUrl === "string" ? metaData.downloadUrl.trim() : "";
      if (!downloadUrl || !isSafeHttpUrl(downloadUrl)) return null;

      const fileRes = await fetch(downloadUrl, { signal: AbortSignal.timeout(20_000) });
      if (!fileRes.ok) return null;
      const buf = await readBoundedResponseBuffer(fileRes, MAX_CONNECTOR_MEDIA_BYTES);
      if (buf.byteLength === 0) return null;
      const mime = detectMimeFromBuffer(buf, attachment.name, fileRes.headers.get("content-type") ?? undefined, attachment.mime);
      const name = defaultAttachmentName(attachment.kind, mime, attachment.name);
      return {
        name,
        mime,
        base64: buf.toString("base64"),
        sizeBytes: buf.byteLength,
      };
    } catch {
      return null;
    }
  },
};
