import { randomBytes, randomUUID } from "node:crypto";
import { renderWeChatPayloads } from "../outbound-renderer.ts";
import type {
  ConnectorPlugin,
  ConnectorPluginContext,
  ConnectorVerifyResult,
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

interface IlinkMessageItem {
  type?: number;
  text_item?: { text?: string };
  image_item?: { url?: string; aeskey?: string };
  voice_item?: { text?: string; playtime?: number };
  file_item?: { file_name?: string; len?: string | number };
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
  if (!text) return null;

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
    text,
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
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    if (timedOut && !outerSignal?.aborted) {
      return { ok: true, status: 200, data: {}, timedOut: true };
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
      const ret = typeof res.data.ret === "number" ? res.data.ret : 0;
      if (res.status === 401 || res.status === 403 || errcode === -14) {
        throw new Error("微信 Bot Token 已失效，请重新扫码绑定。");
      }
      if (!res.ok || (ret !== 0 && errcode !== 0)) {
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
      if (res.status === 401 || res.status === 403 || errcode === -14) {
        throw new Error("微信 Bot Token 已失效，请重新扫码绑定。");
      }
      if (!res.timedOut && !res.ok) {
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
      if (res.status === 401 || res.status === 403 || errcode === -14) {
        throw new Error("微信登录凭证已失效（errcode=-14），请重新扫码绑定。");
      }
      if (!res.ok || (ret !== 0 && errcode !== 0)) {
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

    const chunks = renderWeChatPayloads(message);
    let lastClientId = "";
    for (const chunk of chunks) {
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
            item_list: [
              {
                type: 1,
                text_item: { text: chunk },
              },
            ],
            context_token: contextToken,
          },
          base_info: { channel_version: ILINK_CHANNEL_VERSION },
        },
        REQUEST_TIMEOUT_MS,
      );
      const errcode = typeof res.data.errcode === "number" ? res.data.errcode : 0;
      const ret = typeof res.data.ret === "number" ? res.data.ret : 0;
      if (res.status === 401 || res.status === 403 || errcode === -14) {
        throw new Error("微信登录凭证已失效，请重新扫码绑定。");
      }
      if (!res.ok || (ret !== 0 && errcode !== 0)) {
        const errmsg = typeof res.data.errmsg === "string" && res.data.errmsg.trim()
          ? res.data.errmsg.trim()
          : `HTTP ${res.status} (ret=${ret}, errcode=${errcode})`;
        throw new Error(`微信发送消息失败：${errmsg}`);
      }
      lastClientId = clientId;
    }

    return {
      externalMessageId: lastClientId || `wx-out-${Date.now()}`,
      chunksSent: chunks.length,
    };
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
