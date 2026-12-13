import { chunkText } from "../outbound-renderer.ts";
import type {
  ConnectorPlugin,
  ConnectorPluginContext,
  ConnectorVerifyResult,
  NormalizedInboundEvent,
  OutboundMessage,
  OutboundTarget,
} from "../types.ts";

const TELEGRAM_API_DEFAULT = "https://api.telegram.org";

function resolveTelegramConfig(ctx: ConnectorPluginContext): { botToken: string; apiBase: string } {
  const sec = ctx.secrets as Record<string, string | undefined>;
  const cfg = ctx.endpoint.config as Record<string, unknown>;
  const botToken = String(sec.telegramBotToken || sec.botToken || "").trim();
  if (!botToken) {
    throw new Error("请配置 Telegram Bot Token（来自 @BotFather）。");
  }
  const apiBase = String(cfg.telegramApiBase || TELEGRAM_API_DEFAULT).replace(/\/+$/, "");
  return { botToken, apiBase };
}

async function telegramApi<T = unknown>(
  apiBase: string,
  botToken: string,
  method: string,
  body?: Record<string, unknown>,
): Promise<T> {
  const resp = await fetch(`${apiBase}/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) throw new Error(`Telegram API ${method} 失败（HTTP ${resp.status}）。`);
  const parsed = (await resp.json()) as { ok: boolean; result?: T; description?: string };
  if (!parsed.ok) {
    throw new Error(`Telegram API ${method} 错误：${parsed.description || "unknown"}`);
  }
  return parsed.result as T;
}

export const telegramPlugin: ConnectorPlugin = {
  platform: "telegram",
  label: "Telegram",
  capabilities: {
    ingestion: ["pull_poll"],
    identities: ["bot"],
    outbound: {
      canReply: true,
      canSendProactive: true,
      supportsThreads: true,
      supportsInteractiveCard: false,
      maxTextChars: 4_000,
    },
  },

  async verify(ctx: ConnectorPluginContext): Promise<ConnectorVerifyResult> {
    try {
      const { botToken, apiBase } = resolveTelegramConfig(ctx);
      const me = await telegramApi<{ id: number; username?: string; first_name?: string }>(apiBase, botToken, "getMe");
      return {
        ok: true,
        message: `Telegram Bot 校验通过（@${me.username || me.first_name || me.id}）。`,
        externalActorId: String(me.id),
        externalActorName: me.username || me.first_name || String(me.id),
      };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : "Telegram 校验失败。" };
    }
  },

  async poll(ctx: ConnectorPluginContext, _signal: AbortSignal): Promise<NormalizedInboundEvent[]> {
    const { botToken, apiBase } = resolveTelegramConfig(ctx);
    const cursor = ctx.getCursor("telegram_offset") ?? undefined;
    const offset = cursor && /^\d+$/.test(cursor) ? Number(cursor) : undefined;
    const updates = await telegramApi<{
      update_id: number;
      message?: {
        message_id: number;
        date: number;
        text?: string;
        caption?: string;
        message_thread_id?: number;
        from?: { id: number; username?: string; first_name?: string; is_bot?: boolean };
        chat: { id: number; type: string; title?: string; username?: string; first_name?: string };
      };
    }[]>(apiBase, botToken, "getUpdates", {
      ...(offset !== undefined ? { offset } : {}),
      limit: 30,
      timeout: 0,
    });

    const botName = (ctx.endpoint.externalActorName || "").toLowerCase();
    let maxUpdateId = offset ? offset - 1 : 0;
    const events: NormalizedInboundEvent[] = [];

    for (const upd of updates ?? []) {
      if (upd.update_id > maxUpdateId) maxUpdateId = upd.update_id;
      const msg = upd.message;
      if (!msg || msg.from?.is_bot) continue;
      const text = (msg.text || msg.caption || "").trim();
      if (!text) continue;
      const isDm = msg.chat.type === "private";
      const mentioned = isDm || (botName ? text.toLowerCase().includes(`@${botName}`) : false);
      events.push({
        endpointId: ctx.endpoint.id,
        platform: "telegram",
        externalEventId: `tg:${msg.chat.id}:${msg.message_id}`,
        externalMessageId: String(msg.message_id),
        externalChatId: String(msg.chat.id),
        ...(msg.message_thread_id ? { externalThreadId: String(msg.message_thread_id) } : {}),
        externalTitle: msg.chat.title || msg.chat.first_name || msg.chat.username || `Telegram ${msg.chat.id}`,
        sourceKind: isDm ? "owner_dm" : "group",
        senderOpenId: String(msg.from?.id ?? msg.chat.id),
        senderName: msg.from?.first_name || msg.from?.username || "Telegram User",
        text,
        mentions: [],
        mentionsBotSelf: mentioned,
        mentionsAll: false,
        timestamp: (msg.date || Math.floor(Date.now() / 1000)) * 1000,
      });
    }

    if (maxUpdateId > 0) {
      ctx.setCursor("telegram_offset", String(maxUpdateId + 1));
    }
    return events;
  },

  async send(ctx: ConnectorPluginContext, target: OutboundTarget, message: OutboundMessage) {
    const { botToken, apiBase } = resolveTelegramConfig(ctx);
    const fullText = message.title ? `${message.title}\n\n${message.text}` : message.text;
    const chunks = chunkText(fullText, 4_000);
    let lastMsgId = "";
    for (const chunk of chunks) {
      const sent = await telegramApi<{ message_id: number }>(apiBase, botToken, "sendMessage", {
        chat_id: target.externalChatId,
        text: chunk,
        ...(target.replyToMessageId && /^\d+$/.test(target.replyToMessageId)
          ? { reply_to_message_id: Number(target.replyToMessageId) }
          : {}),
        ...(target.externalThreadId && /^\d+$/.test(target.externalThreadId)
          ? { message_thread_id: Number(target.externalThreadId) }
          : {}),
      });
      lastMsgId = String(sent.message_id);
    }
    return { externalMessageId: lastMsgId || `tg-${Date.now()}`, chunksSent: chunks.length };
  },
};
