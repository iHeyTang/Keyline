import { prepareOutboundMedia, type OutboundMedia } from "./outbound-media.ts";
import { createCipheriv, createHash, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import {
  MAX_CONNECTOR_ATTACHMENTS_PER_MESSAGE,
  MAX_CONNECTOR_MEDIA_BYTES,
  defaultAttachmentName,
  detectMimeFromBuffer,
  detectPlaintextMagicMime,
  formatOutboundAttachmentFallback,
  isSafeHttpUrl,
  readBoundedResponseBuffer,
} from "../media-utils.ts";
import { renderWeChatPayloads } from "../outbound-renderer.ts";
import type {
  ConnectorPlugin,
  ConnectorPluginContext,
  ConnectorVerifyResult,
  DownloadedAttachment,
  InboundAttachment,
  NormalizedInboundEvent,
  OutboundMessage,
  OutboundTarget,
} from "../types.ts";

export const DEFAULT_WECHAT_ILINK_BASE = "https://ilinkai.weixin.qq.com";
const ILINK_CHANNEL_VERSION = "1.0.0";
const LONG_POLL_TIMEOUT_MS = 38_000;
const REQUEST_TIMEOUT_MS = 15_000;
const TYPING_TICKET_TTL_MS = 12 * 60 * 60 * 1000;

interface TypingTicketCacheEntry {
  ticket: string;
  expiresAt: number;
}

const latestContextTokens = new Map<string, string>();
const typingTicketCache = new Map<string, TypingTicketCacheEntry>();

function contextCacheKey(endpointId: string, userId: string): string {
  return `${endpointId}::${userId}`;
}

export function buildWeChatIlinkHeaders(botToken: string): Record<string, string> {
  const uin = randomBytes(4).readUInt32BE(0);
  return {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    Authorization: `Bearer ${botToken}`,
    "X-WECHAT-UIN": Buffer.from(String(uin), "utf8").toString("base64"),
    "iLink-App-ClientVersion": "1",
  };
}

function getCredentials(ctx: ConnectorPluginContext): {
  botToken: string;
  botId: string;
  baseUrl: string;
} {
  const botToken = (ctx.secrets.botToken || "").trim();
  const botId = (ctx.endpoint.externalActorId || ctx.endpoint.externalAppId || "").trim();
  const baseUrl = (ctx.endpoint.config.domain || DEFAULT_WECHAT_ILINK_BASE).trim().replace(/\/+$/, "");
  if (!botToken) {
    throw new Error("微信连接缺少 Bot Token，请使用微信扫码接入或手动填写凭证。");
  }
  return { botToken, botId, baseUrl };
}

const ILINK_CDN = "https://novac2c.cdn.weixin.qq.com/c2c";
type IlinkMedia = { aes_key?: string; encrypt_query_param?: string; full_url?: string };

function ilinkMediaUrl(media?: IlinkMedia): string {
  if (media?.full_url?.trim()) return media.full_url.trim();
  return media?.encrypt_query_param
    ? ILINK_CDN + "/download?encrypted_query_param=" + encodeURIComponent(media.encrypt_query_param)
    : "";
}

interface IlinkMessageItem {
  type?: number;
  text_item?: { text?: string };
  image_item?: { url?: string; aeskey?: string; mid_size?: number; media?: IlinkMedia };
  voice_item?: { text?: string; playtime?: number };
  file_item?: { file_name?: string; len?: string | number; url?: string; media_id?: string; aeskey?: string; media?: IlinkMedia };
  video_item?: { video_size?: number };
  ref_msg?: {
    title?: string;
    message_item?: {
      type?: number;
      text_item?: { text?: string };
    };
  };
}

export interface WeChatIlinkRawMessage {
  message_id?: string | number;
  msg_id?: string | number;
  seq?: string | number;
  from_user_id?: string;
  to_user_id?: string;
  message_type?: number;
  message_state?: number;
  context_token?: string;
  create_time_ms?: number;
  create_time?: number;
  item_list?: IlinkMessageItem[];
}

function extractIlinkItemText(items: IlinkMessageItem[] | undefined): string {
  if (!Array.isArray(items) || items.length === 0) return "";
  const parts: string[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const refText = item.ref_msg?.message_item?.text_item?.text?.trim() || item.ref_msg?.title?.trim();
    if (refText) {
      parts.push(`> 引用：${refText}`);
    }
    if (item.type === 1 && typeof item.text_item?.text === "string" && item.text_item.text.trim()) {
      parts.push(item.text_item.text.trim());
    } else if (item.type === 2) {
      parts.push("[图片]");
    } else if (item.type === 3) {
      const transcript = item.voice_item?.text?.trim();
      parts.push(transcript || "[语音]");
    } else if (item.type === 4) {
      const name = item.file_item?.file_name?.trim();
      parts.push(name ? `[文件: ${name}]` : "[文件]");
    } else if (item.type === 5) {
      parts.push("[视频]");
    } else if (typeof item.text_item?.text === "string" && item.text_item.text.trim()) {
      parts.push(item.text_item.text.trim());
    }
  }
  return parts.join("\n").trim();
}

function extractIlinkAttachments(items: IlinkMessageItem[] | undefined, messageId: string): InboundAttachment[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const attachments: InboundAttachment[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (item.type === 2 || item.image_item) {
      const url = item.image_item?.url?.trim() || ilinkMediaUrl(item.image_item?.media);
      const aesKey = (item.image_item?.aeskey || item.image_item?.media?.aes_key || "").trim();
      const sizeBytes = typeof item.image_item?.mid_size === "number" && item.image_item.mid_size > 0
        ? item.image_item.mid_size
        : undefined;
      if (url || aesKey) {
        attachments.push({
          kind: "image",
          name: "wechat-image.jpg",
          mime: "image/jpeg",
          messageId,
          ...(url ? { downloadUrl: url } : {}),
          ...(aesKey ? { aesKey } : {}),
          ...(sizeBytes ? { sizeBytes } : {}),
        });
      }
    } else if (item.type === 4 || item.file_item) {
      const name = item.file_item?.file_name?.trim() || "wechat-file";
      const url = item.file_item?.url?.trim() || ilinkMediaUrl(item.file_item?.media);
      const mediaId = typeof item.file_item?.media_id === "string" ? item.file_item.media_id.trim() : "";
      const aesKey = (item.file_item?.aeskey || item.file_item?.media?.aes_key || "").trim();
      const lenNum = Number(item.file_item?.len);
      const sizeBytes = Number.isFinite(lenNum) && lenNum > 0 ? lenNum : undefined;
      if (url || mediaId) {
        attachments.push({
          kind: "file",
          name,
          messageId,
          ...(url ? { downloadUrl: url } : {}),
          ...(mediaId ? { externalMediaKey: mediaId } : {}),
          ...(aesKey ? { aesKey } : {}),
          ...(sizeBytes ? { sizeBytes } : {}),
        });
      }
    }
  }
  return attachments;
}

function decodeWeChatAes128Key(rawKey: string): Buffer | null {
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  if (/^[0-9a-f]{32}$/i.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  try {
    const b64 = Buffer.from(trimmed, "base64");
    if (b64.byteLength === 16) return b64;
    const asAscii = b64.toString("ascii").trim();
    if (/^[0-9a-f]{32}$/i.test(asAscii)) {
      return Buffer.from(asAscii, "hex");
    }
  } catch {
    // Ignore malformed key
  }
  return null;
}

function tryDecryptWeChatMedia(buf: Buffer, aesKey?: string): Buffer {
  if (!aesKey?.trim()) return buf;
  // Already plaintext PNG/JPEG/GIF/WebP/PDF/ZIP -> skip decryption
  if (detectPlaintextMagicMime(buf)) return buf;
  const key = decodeWeChatAes128Key(aesKey);
  if (!key || buf.byteLength < 16 || buf.byteLength % 16 !== 0) return buf;
  try {
    const decipher = createDecipheriv("aes-128-ecb", key, null);
    decipher.setAutoPadding(true);
    const decrypted = Buffer.concat([decipher.update(buf), decipher.final()]);
    return decrypted.byteLength > 0 ? decrypted : buf;
  } catch {
    return buf;
  }
}

export function parseWeChatIlinkMessage(
  endpointId: string,
  raw: WeChatIlinkRawMessage,
  botId?: string,
): NormalizedInboundEvent | null {
  if (!raw || typeof raw !== "object") return null;
  // message_type: 1 = User inbound, 2 = Bot outbound echo
  if (raw.message_type === 2) return null;
  const fromUserId = String(raw.from_user_id ?? "").trim();
  if (!fromUserId) return null;
  if (botId && fromUserId === botId) return null;

  const rawId = raw.message_id ?? raw.msg_id ?? raw.seq;
  const messageId = rawId !== undefined && rawId !== null && String(rawId).trim()
    ? String(rawId).trim()
    : `wx-${Date.now()}-${randomUUID().slice(0, 8)}`;

  const text = extractIlinkItemText(raw.item_list);
  const attachments = extractIlinkAttachments(raw.item_list, messageId);
  if (!text && attachments.length === 0) return null;

  const contextToken = typeof raw.context_token === "string" ? raw.context_token.trim() : "";
  if (contextToken) {
    latestContextTokens.set(contextCacheKey(endpointId, fromUserId), contextToken);
  }

  let timestamp = Date.now();
  if (typeof raw.create_time_ms === "number" && Number.isFinite(raw.create_time_ms) && raw.create_time_ms > 0) {
    timestamp = raw.create_time_ms;
  } else if (typeof raw.create_time === "number" && Number.isFinite(raw.create_time) && raw.create_time > 0) {
    timestamp = raw.create_time > 10_000_000_000 ? raw.create_time : raw.create_time * 1000;
  }

  return {
    externalEventId: messageId,
    externalMessageId: messageId,
    platform: "wechat",
    endpointId,
    sourceKind: "peer_dm",
    externalChatId: fromUserId,
    externalTitle: "微信私聊",
    senderOpenId: fromUserId,
    senderCanonicalId: fromUserId,
    senderUserId: fromUserId,
    senderType: "user",
    text: text || "[附件]",
    ...(attachments.length > 0 ? { attachments } : {}),
    rawContent: raw as unknown as Record<string, unknown>,
    mentions: [],
    mentionsBotSelf: true,
    mentionsAll: false,
    replyContext: {
      ...(contextToken ? { contextToken } : {}),
      ilinkUserId: fromUserId,
      ...(botId ? { ilinkBotId: botId } : {}),
    },
    timestamp,
  };
}

async function postIlinkJson(
  url: string,
  botToken: string,
  body: Record<string, unknown>,
  timeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<{ ok: boolean; status: number; data: Record<string, unknown>; timedOut?: boolean }> {
  const controller = new AbortController();
  let timedOut = false;
  const onOuterAbort = () => controller.abort();
  if (outerSignal) {
    if (outerSignal.aborted) {
      controller.abort();
    } else {
      outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: buildWeChatIlinkHeaders(botToken),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let data: Record<string, unknown> = {};
    if (text.trim()) {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          data = parsed as Record<string, unknown>;
        }
      } catch {
        data = { raw: text };
      }
    }
    const ok = res.ok && !("raw" in data) && data.ok !== false && data.success !== false
      && !data.error && Number(data.ret ?? 0) === 0 && Number(data.errcode ?? 0) === 0;
    return { ok, status: res.status, data };
  } catch (err) {
    if (timedOut && !outerSignal?.aborted) {
      if (outerSignal && url.endsWith("/getupdates")) return { ok: true, status: 200, data: {}, timedOut: true };
      throw new Error(url.endsWith("/sendmessage") ? "微信发送超时，结果未知，请先核对会话。" : "微信请求超时，未能确认结果。");
    }
    throw err;
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}

function resolveContextToken(ctx: ConnectorPluginContext, externalChatId: string, replyContext?: Record<string, unknown>): string {
  const fromTarget = typeof replyContext?.contextToken === "string" ? replyContext.contextToken.trim() : "";
  if (fromTarget) {
    latestContextTokens.set(contextCacheKey(ctx.endpoint.id, externalChatId), fromTarget);
    return fromTarget;
  }
  return latestContextTokens.get(contextCacheKey(ctx.endpoint.id, externalChatId)) ?? "";
}

async function resolveTypingTicket(
  ctx: ConnectorPluginContext,
  ilinkUserId: string,
  contextToken: string,
): Promise<string | null> {
  const key = contextCacheKey(ctx.endpoint.id, ilinkUserId);
  const cached = typingTicketCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.ticket;
  }
  const { botToken, baseUrl } = getCredentials(ctx);
  const res = await postIlinkJson(
    `${baseUrl}/ilink/bot/getconfig`,
    botToken,
    {
      ilink_user_id: ilinkUserId,
      ...(contextToken ? { context_token: contextToken } : {}),
      base_info: { channel_version: ILINK_CHANNEL_VERSION },
    },
    REQUEST_TIMEOUT_MS,
  );
  const ticket = typeof res.data.typing_ticket === "string" ? res.data.typing_ticket.trim() : "";
  if (!res.ok || !ticket) return null;
  typingTicketCache.set(key, { ticket, expiresAt: Date.now() + TYPING_TICKET_TTL_MS });
  return ticket;
}

// Tencent/openclaw-weixin docs/protocol.md describes the encrypted upload and CDN receipt.
async function uploadMedia(media: OutboundMedia, baseUrl: string, token: string, chatId: string) {
  const { bytes, name, kind } = media;
  const key = randomBytes(16);
  const filekey = randomBytes(16).toString("hex");
  const cipher = createCipheriv("aes-128-ecb", key, null);
  const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
  const info = await postIlinkJson(baseUrl + "/ilink/bot/getuploadurl", token, {
    filekey, media_type: kind === "image" ? 1 : 3, to_user_id: chatId,
    rawsize: bytes.length, rawfilemd5: createHash("md5").update(bytes).digest("hex"),
    filesize: body.length, no_need_thumb: true, aeskey: key.toString("hex"),
    base_info: { channel_version: ILINK_CHANNEL_VERSION },
  }, REQUEST_TIMEOUT_MS);
  const { upload_full_url: fullUrl, upload_param: param } = info.data;
  const url = typeof fullUrl === "string" && fullUrl || (typeof param === "string" && param
    ? ILINK_CDN + "/upload?encrypted_query_param=" + encodeURIComponent(param) + "&filekey=" + filekey : "");
  if (!info.ok || !url.startsWith("https://")) throw new Error("微信未返回有效的附件上传地址。");
  const receipt = await fetch(url, {
    method: "POST", body, headers: { "content-type": "application/octet-stream" }, signal: AbortSignal.timeout(30_000),
  });
  const reference = receipt.headers.get("x-encrypted-param")?.trim();
  if (receipt.status !== 200 || !reference) throw new Error("微信附件上传失败或未确认，消息未发送。");
  const ref = {
    encrypt_query_param: reference,
    aes_key: Buffer.from(key.toString("hex")).toString("base64"),
    encrypt_type: 1,
  };
  return kind === "image"
    ? { type: 2, image_item: { media: ref, mid_size: body.length } }
    : { type: 4, file_item: { media: ref, file_name: name, len: String(bytes.length) } };
}

export const wechatPlugin: ConnectorPlugin = {
  platform: "wechat",
  label: "微信（个人号 iLink）",
  capabilities: {
    ingestion: ["push_ws"],
    identities: ["bot"],
    outbound: {
      canReply: true,
      canSendProactive: false,
      supportsThreads: false,
      supportsInteractiveCard: false,
      maxTextChars: 2_000,
    },
  },

  async verify(ctx: ConnectorPluginContext): Promise<ConnectorVerifyResult> {
    const { botToken, botId, baseUrl } = getCredentials(ctx);
    const ownerId = ctx.endpoint.config.ownerOpenIds?.[0] || ctx.endpoint.config.ownerCanonicalIds?.[0];
    if (ownerId) {
      const res = await postIlinkJson(
        `${baseUrl}/ilink/bot/getconfig`,
        botToken,
        {
          ilink_user_id: ownerId,
          base_info: { channel_version: ILINK_CHANNEL_VERSION },
        },
        8_000,
      );
      const errcode = typeof res.data.errcode === "number" ? res.data.errcode : 0;
      if (res.status === 401 || res.status === 403 || errcode === -14 || Number(res.data.ret) === -14) {
        throw new Error("微信 Bot Token 已失效，请重新扫码绑定。");
      }
      if (!res.ok) {
        const errmsg = typeof res.data.errmsg === "string" ? res.data.errmsg : `HTTP ${res.status}`;
        throw new Error(`微信 iLink 凭证校验失败：${errmsg}`);
      }
    } else {
      const res = await postIlinkJson(
        `${baseUrl}/ilink/bot/getupdates`,
        botToken,
        {
          get_updates_buf: ctx.getCursor("get_updates_buf") ?? "",
          base_info: { channel_version: ILINK_CHANNEL_VERSION },
        },
        5_000,
      );
      const errcode = typeof res.data.errcode === "number" ? res.data.errcode : 0;
      if (res.status === 401 || res.status === 403 || errcode === -14 || Number(res.data.ret) === -14) {
        throw new Error("微信 Bot Token 已失效，请重新扫码绑定。");
      }
      if (!res.ok) {
        const errmsg = typeof res.data.errmsg === "string" ? res.data.errmsg : `HTTP ${res.status}`;
        throw new Error(`微信 iLink 凭证校验失败：${errmsg}`);
      }
    }
    return {
      ok: true,
      message: "微信 iLink 连接凭证校验成功（长轮询就绪）",
      ...(botId ? { externalAppId: botId, externalActorId: botId } : {}),
    };
  },

  async startStream(ctx, emit, signal) {
    const { botToken, botId, baseUrl } = getCredentials(ctx);
    ctx.onStatus?.("connecting");
    let cursor = ctx.getCursor("get_updates_buf") ?? "";
    let markedConnected = false;

    while (!signal.aborted) {
      const res = await postIlinkJson(
        `${baseUrl}/ilink/bot/getupdates`,
        botToken,
        {
          get_updates_buf: cursor,
          base_info: { channel_version: ILINK_CHANNEL_VERSION },
        },
        LONG_POLL_TIMEOUT_MS,
        signal,
      );

      if (signal.aborted) return;

      if (res.timedOut) {
        if (!markedConnected) {
          markedConnected = true;
          ctx.onStatus?.("connected");
        }
        continue;
      }

      const errcode = typeof res.data.errcode === "number" ? res.data.errcode : 0;
      const ret = typeof res.data.ret === "number" ? res.data.ret : 0;
      if (res.status === 401 || res.status === 403 || errcode === -14 || Number(res.data.ret) === -14) {
        throw new Error("微信登录凭证已失效（errcode=-14），请重新扫码绑定。");
      }
      if (!res.ok) {
        const errmsg = typeof res.data.errmsg === "string" && res.data.errmsg.trim()
          ? res.data.errmsg.trim()
          : `HTTP ${res.status} (ret=${ret}, errcode=${errcode})`;
        throw new Error(`微信长轮询拉取失败：${errmsg}`);
      }

      if (!markedConnected) {
        markedConnected = true;
        ctx.onStatus?.("connected");
      }

      const nextBuf = typeof res.data.get_updates_buf === "string" ? res.data.get_updates_buf : "";
      if (nextBuf && nextBuf !== cursor) {
        cursor = nextBuf;
        ctx.setCursor("get_updates_buf", nextBuf);
      }

      const msgs = Array.isArray(res.data.msgs) ? (res.data.msgs as WeChatIlinkRawMessage[]) : [];
      for (const raw of msgs) {
        const normalized = parseWeChatIlinkMessage(ctx.endpoint.id, raw, botId || undefined);
        if (normalized) {
          void Promise.resolve(emit(normalized)).catch(() => { /* logged in manager */ });
        }
      }
    }
  },

  async send(
    ctx: ConnectorPluginContext,
    target: OutboundTarget,
    message: OutboundMessage,
  ): Promise<{ externalMessageId: string; chunksSent: number }> {
    const { botToken, baseUrl } = getCredentials(ctx);
    const contextToken = resolveContextToken(ctx, target.externalChatId, target.replyContext);
    if (!contextToken) {
      throw new Error("个人微信回复需要会话 context_token，请先在微信私聊中发送一条消息后再回复。");
    }

    const allAttachments = message.attachments ?? [];
    if (allAttachments.length > MAX_CONNECTOR_ATTACHMENTS_PER_MESSAGE) throw new Error("一次发送的附件过多，请分批发送。");
    if (target.replyContext?.ilinkUserId && target.replyContext.ilinkUserId !== target.externalChatId) {
      throw new Error("微信会话与上下文不一致，请重新建联。");
    }
    const files = prepareOutboundMedia(allAttachments.filter(att => att.base64 != null || (att.artifactId && !att.url)));
    const items: Array<Record<string, unknown>> = [];
    const metadataOnly = allAttachments.filter(att => att.base64 == null && !att.artifactId && !att.url);
    if (metadataOnly.length && !message.text.trim()) throw new Error("缺少微信附件内容，消息未发送。");
    // Older hosts may provide only a descriptive attachment reference for a text reply.
    const summary = metadataOnly.length ? "仅附文件说明，原文件未发送。\n" + formatOutboundAttachmentFallback(metadataOnly) : "";
    const chunks = renderWeChatPayloads({ ...message, text: [message.text, summary].filter(Boolean).join("\n\n") }).filter(Boolean);
    for (const att of allAttachments.filter(att => att.base64 == null && att.url)) {
      if (!isSafeHttpUrl(att.url)) throw new Error("微信附件地址无效，消息未发送。");
      items.push(att.kind === "image" ? { type: 2, image_item: { url: att.url } }
        : { type: 4, file_item: { file_name: att.name, url: att.url, ...(att.sizeBytes ? { len: String(att.sizeBytes) } : {}) } });
    }
    for (const file of files) items.push(await uploadMedia(file, baseUrl, botToken, target.externalChatId));
    if (!items.length && !chunks.length) throw new Error("微信消息内容为空。");

    const sendItemList = async (itemList: Array<Record<string, unknown>>): Promise<string> => {
      const clientId = `keyline-${randomUUID()}`;
      const res = await postIlinkJson(
        `${baseUrl}/ilink/bot/sendmessage`,
        botToken,
        {
          msg: {
            from_user_id: "",
            to_user_id: target.externalChatId,
            client_id: clientId,
            message_type: 2,
            message_state: 2,
            item_list: itemList,
            context_token: contextToken,
          },
          base_info: { channel_version: ILINK_CHANNEL_VERSION },
        },
        REQUEST_TIMEOUT_MS,
      );
      const errcode = typeof res.data.errcode === "number" ? res.data.errcode : 0;
      const ret = typeof res.data.ret === "number" ? res.data.ret : 0;
      if (res.status === 401 || res.status === 403 || errcode === -14 || Number(res.data.ret) === -14) {
        throw new Error("微信登录凭证已失效，请重新扫码绑定。");
      }
      if (!res.ok) {
        const errmsg = typeof res.data.errmsg === "string" && res.data.errmsg.trim()
          ? res.data.errmsg.trim()
          : `HTTP ${res.status} (ret=${ret}, errcode=${errcode})`;
        throw new Error(`微信发送消息失败：${errmsg}`);
      }
      return clientId;
    };

    let lastClientId = "";
    let chunksSent = 0;
    for (const chunk of chunks) {
      lastClientId = await sendItemList([{ type: 1, text_item: { text: chunk } }]);
      chunksSent += 1;
    }

    for (const item of items) {
      lastClientId = await sendItemList([item]);
      chunksSent += 1;
    }

    return {
      externalMessageId: lastClientId || `wx-out-${Date.now()}`,
      chunksSent,
    };
  },

  async downloadAttachment(
    _ctx: ConnectorPluginContext,
    attachment: InboundAttachment,
  ): Promise<DownloadedAttachment | null> {
    const url = attachment.downloadUrl?.trim();
    if (!url || !isSafeHttpUrl(url)) return null;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) return null;
      const rawBuf = await readBoundedResponseBuffer(res, MAX_CONNECTOR_MEDIA_BYTES);
      if (rawBuf.byteLength === 0) return null;
      const finalBuf = tryDecryptWeChatMedia(rawBuf, attachment.aesKey);
      const mime = detectMimeFromBuffer(finalBuf, attachment.name, res.headers.get("content-type") ?? undefined, attachment.mime);
      const name = defaultAttachmentName(attachment.kind, mime, attachment.name);
      return {
        name,
        mime,
        base64: finalBuf.toString("base64"),
        sizeBytes: finalBuf.byteLength,
      };
    } catch {
      return null;
    }
  },

  async beginTypingIndicator(
    ctx: ConnectorPluginContext,
    target: { externalChatId: string; externalMessageId: string; replyContext?: Record<string, unknown> },
  ): Promise<string | null> {
    const contextToken = resolveContextToken(ctx, target.externalChatId, target.replyContext);
    const ticket = await resolveTypingTicket(ctx, target.externalChatId, contextToken);
    if (!ticket) return null;
    const { botToken, baseUrl } = getCredentials(ctx);
    const res = await postIlinkJson(
      `${baseUrl}/ilink/bot/sendtyping`,
      botToken,
      {
        ilink_user_id: target.externalChatId,
        typing_ticket: ticket,
        status: 1,
        base_info: { channel_version: ILINK_CHANNEL_VERSION },
      },
      REQUEST_TIMEOUT_MS,
    );
    return res.ok ? ticket : null;
  },

  async endTypingIndicator(
    ctx: ConnectorPluginContext,
    target: { externalChatId: string; externalMessageId: string; handle: string },
  ): Promise<void> {
    if (!target.handle) return;
    const { botToken, baseUrl } = getCredentials(ctx);
    await postIlinkJson(
      `${baseUrl}/ilink/bot/sendtyping`,
      botToken,
      {
        ilink_user_id: target.externalChatId,
        typing_ticket: target.handle,
        status: 2,
        base_info: { channel_version: ILINK_CHANNEL_VERSION },
      },
      REQUEST_TIMEOUT_MS,
    );
  },
};
