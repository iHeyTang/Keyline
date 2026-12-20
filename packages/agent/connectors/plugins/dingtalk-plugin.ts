import { createHash } from "node:crypto";
import {
  MAX_CONNECTOR_MEDIA_BYTES,
  defaultAttachmentName,
  detectMimeFromBuffer,
  isSafeHttpUrl,
  readBoundedResponseBuffer,
} from "../media-utils.ts";
import { prepareOutboundMedia, type OutboundMedia } from "./outbound-media.ts";
import {
  approvalCardUpdate, buildDingTalkApproval, DingTalkApprovals, dingTalkApprovalTemplate, DINGTALK_APPROVAL_TOPIC,
} from "./dingtalk-approval.ts";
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
  credential: string;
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
  const key = `${ctx.endpoint.id}::${baseUrl}::${clientId}`;
  const credential = createHash("sha256").update(clientSecret).digest("hex");
  const cached = tokenCache.get(key);
  if (cached?.credential === credential && cached.expiresAt > Date.now() + 120_000) return cached.token;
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
  tokenCache.set(key, { credential, token: data.accessToken, expiresAt: Date.now() + expireSec * 1000 });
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

async function requireDingTalkReceipt(res: Response, label: string) {
  const data = await res.json().catch(() => null) as Record<string, unknown> | null;
  if (!res.ok || !data || data.success === false || data.ok === false || data.error ||
      Number(data.errcode ?? 0) !== 0 || (data.code != null && !["0", "200", "OK"].includes(String(data.code))) ||
      [data.invalidStaffIdList, data.flowControlledStaffIdList, data.robotCodeNotExistStaffIdList]
        .some(list => Array.isArray(list) && list.length)) {
    const code = data?.errcode ?? data?.code;
    throw new Error(`钉钉${label}失败（HTTP ${res.status}${code != null ? "，错误码 " + code : ""}）。`);
  }
  return data;
}

async function uploadDingTalkMedia(ctx: ConnectorPluginContext, { name, kind, bytes, mime }: OutboundMedia) {
  const { baseUrl } = getCredentials(ctx);
  const upload = new URL((baseUrl === DEFAULT_DINGTALK_API ? "https://oapi.dingtalk.com" : baseUrl) + "/media/upload");
  upload.searchParams.set("type", kind);
  upload.searchParams.set("access_token", await fetchAccessToken(ctx));
  const form = new FormData();
  form.append("media", new Blob([new Uint8Array(bytes)], { type: mime || "application/octet-stream" }), name);
  const res = await fetch(upload.href, { method: "POST", body: form, signal: AbortSignal.timeout(30_000), redirect: "error" });
  const data = await requireDingTalkReceipt(res, "附件上传");
  const id = data.media_id;
  if (typeof id !== "string" || !id) throw new Error("钉钉上传未返回媒体标识，消息未发送。");
  return kind === "image"
    ? { msgKey: "sampleImageMsg", msgParam: JSON.stringify({ photoURL: id }) }
    : { msgKey: "sampleFile", msgParam: JSON.stringify({ mediaId: id, fileName: name, fileType: name.split(".").pop() || "bin" }) };
}

const activeCards = new Map<string, DingTalkApprovals>();

async function cardApi(ctx: ConnectorPluginContext, method: "POST" | "PUT", body: Record<string, unknown>) {
  const { baseUrl } = getCredentials(ctx);
  const token = await fetchAccessToken(ctx);
  const res = await fetch(baseUrl + "/v1.0/card/instances" + (method === "POST" ? "/createAndDeliver" : ""), {
    method,
    headers: { "content-type": "application/json", "x-acs-dingtalk-access-token": token },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
  });
  return requireDingTalkReceipt(res, "审批卡片");
}

export const dingtalkPlugin: ConnectorPlugin = {
  remoteCards: {
    approval: buildDingTalkApproval,
    isMessageId: id => id.startsWith("kl_"),
  },
  platform: "dingtalk",
  label: "钉钉 (Stream 模式)",
  capabilities: {
    ingestion: ["push_ws"],
    identities: ["bot"],
    outbound: {
      canReply: true,
      canSendProactive: true,
      supportsThreads: false,
      supportsInteractiveCard: true,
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
    const cards = new DingTalkApprovals(dingTalkApprovalTemplate(ctx));

    const openRes = await fetch(`${baseUrl}/v1.0/gateway/connections/open`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        clientId,
        clientSecret,
        subscriptions: [
          { type: "CALLBACK", topic: "/v1.0/im/bot/messages/get" },
          ...(cards.template && ctx.onCardAction ? [{ type: "CALLBACK", topic: DINGTALK_APPROVAL_TOPIC }] : []),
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
        if (activeCards.get(ctx.endpoint.id) === cards) activeCards.delete(ctx.endpoint.id);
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
        if (settled || signal.aborted) return;
        if (cards.template && ctx.onCardAction) activeCards.set(ctx.endpoint.id, cards);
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

          if (frame.type === "CALLBACK" && topic === DINGTALK_APPROVAL_TOPIC && activeCards.get(ctx.endpoint.id) === cards) {
            const payload = typeof frame.data === "string" ? JSON.parse(frame.data) : frame.data;
            if (!payload || typeof payload !== "object") return;
            // Acknowledge transport separately. The approval outcome is delivered via UpdateCard.
            ws.send(JSON.stringify({
              code: 200, headers: { contentType: "application/json", messageId },
              message: "OK", data: "{}",
            }));
            void cards.resolve(ctx, payload, messageId).catch(() => ctx.onStatus?.("connected", "审批回传失败，请在 Keyline 核对审批状态。"));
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
    const payloads = renderDingTalkPayloads(message).filter(chunk => chunk.body);
    const isGroup = target.sourceKind === "group" || target.replyContext?.conversationType === "2";
    if (target.replyContext?.conversationId && target.replyContext.conversationId !== target.externalChatId) {
      throw new Error("钉钉会话与回复目标不一致。");
    }
    const cards = activeCards.get(ctx.endpoint.id);
    if (cards && cards.template === dingTalkApprovalTemplate(ctx) && target.sourceKind === "owner_dm" &&
        !isGroup && message.cardPayload && !message.attachments?.length && typeof target.replyContext?.senderStaffId === "string") {
      const request = cards.prepare(message.cardPayload, target.replyContext.senderStaffId, target.externalChatId, robotCode);
      if (request) {
        try {
          const result = (await cardApi(ctx, "POST", request)).result as {
            outTrackId?: string; deliverResults?: Array<{ success?: boolean }>;
          } | undefined;
          if (result?.outTrackId !== request.outTrackId || !result.deliverResults?.length ||
              !result.deliverResults.every(d => d.success === true)) {
            throw new Error("未确认钉钉卡片投递，请核对会话后再重试。");
          }
          return { externalMessageId: request.outTrackId, chunksSent: 1 };
        } catch (error) {
          cards.drop(request.outTrackId);
          throw error;
        }
      }
    }
    const sessionWebhook = typeof target.replyContext?.sessionWebhook === "string"
      ? target.replyContext.sessionWebhook
      : undefined;
    const webhookExpiry = Number(target.replyContext?.sessionWebhookExpiredTime ?? 0);
    const canUseSessionWebhook = isSafeHttpUrl(sessionWebhook) && (webhookExpiry === 0 || webhookExpiry > Date.now() + 5_000);
    const media = [];
    for (const attachment of prepareOutboundMedia(message.attachments)) {
      media.push(await uploadDingTalkMedia(ctx, attachment));
    }
    if (!media.length && !payloads.length) throw new Error("钉钉消息内容为空。");
    const sendDirect = async (msgKey: string, msgParam: string, atUserIds: string[] = []) => {
      const token = await fetchAccessToken(ctx);
      const userId = typeof target.replyContext?.senderStaffId === "string" && target.replyContext.senderStaffId.trim()
        ? target.replyContext.senderStaffId : target.externalChatId;
      const path = isGroup ? "groupMessages/send" : "oToMessages/batchSend";
      const res = await fetch(baseUrl + "/v1.0/robot/" + path, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acs-dingtalk-access-token": token },
        body: JSON.stringify({
          msgKey, msgParam, robotCode,
          ...(isGroup ? { openConversationId: target.externalChatId, ...(atUserIds.length ? { atUserIds } : {}) } : { userIds: [userId] }),
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const data = await requireDingTalkReceipt(res, "消息发送");
      const key = data.processQueryKey;
      if (typeof key !== "string" || !key) throw new Error("钉钉未返回发送回执，结果未知，请先核对会话。");
      return key;
    };

    let lastId = "";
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
          signal: AbortSignal.timeout(15_000),
        });
        const data = await requireDingTalkReceipt(res, "会话回复");
        if (String(data.errcode) !== "0" && !data.processQueryKey) throw new Error("钉钉会话回执无效，请先核对会话。");
        lastId = String(data.processQueryKey || res.headers.get("x-request-id") || `dt-${Date.now()}`);
        continue;
      }

      const msgParam = chunk.msgtype === "markdown"
        ? JSON.stringify({ title: chunk.title, text: chunk.body })
        : JSON.stringify({ content: chunk.body });
      const msgKey = chunk.msgtype === "markdown" ? "sampleMarkdown" : "sampleText";

      lastId = await sendDirect(msgKey, msgParam, chunk.atUserIds);
    }
    for (const item of media) lastId = await sendDirect(item.msgKey, item.msgParam);
    return { externalMessageId: lastId, chunksSent: payloads.length + media.length };
  },

  async updateMessage(ctx, externalMessageId, message) {
    const session = activeCards.get(ctx.endpoint.id);
    if (!session || session.template !== dingTalkApprovalTemplate(ctx)) throw new Error("钉钉审批连接已变更。");
    const { approvalId, status, label } = approvalCardUpdate(message.cardPayload);
    session.complete(externalMessageId, approvalId);
    const response = await cardApi(ctx, "PUT", {
      outTrackId: externalMessageId, cardData: { cardParamMap: { status, result: label } },
      cardUpdateOptions: { updateCardDataByKey: true },
    });
    if (response.result !== true) throw new Error("钉钉未确认审批卡片更新结果。");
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
