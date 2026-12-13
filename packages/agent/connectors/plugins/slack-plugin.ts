import { chunkText } from "../outbound-renderer.ts";
import type {
  ConnectorPlugin,
  ConnectorPluginContext,
  ConnectorVerifyResult,
  DiscoveredExternalChat,
  NormalizedInboundEvent,
  OutboundMessage,
  OutboundTarget,
} from "../types.ts";

const SLACK_API_DEFAULT = "https://slack.com/api";

function resolveSlackConfig(ctx: ConnectorPluginContext): { botToken: string; apiBase: string } {
  const sec = ctx.secrets as Record<string, string | undefined>;
  const cfg = ctx.endpoint.config as Record<string, unknown>;
  const botToken = String(sec.slackBotToken || sec.botToken || "").trim();
  if (!botToken) {
    throw new Error("请配置 Slack Bot Token（xoxb-...）。");
  }
  const apiBase = String(cfg.slackApiBase || SLACK_API_DEFAULT).replace(/\/+$/, "");
  return { botToken, apiBase };
}

async function slackApi<T = Record<string, unknown>>(
  apiBase: string,
  botToken: string,
  method: string,
  body?: Record<string, unknown>,
): Promise<T & { ok: boolean; error?: string }> {
  const resp = await fetch(`${apiBase}/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${botToken}`,
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(12_000),
  });
  if (!resp.ok) throw new Error(`Slack API ${method} 失败（HTTP ${resp.status}）。`);
  const data = (await resp.json()) as T & { ok: boolean; error?: string };
  if (!data.ok) {
    throw new Error(`Slack API ${method} 返回错误：${data.error || "unknown_error"}`);
  }
  return data;
}

export const slackPlugin: ConnectorPlugin = {
  platform: "slack",
  label: "Slack",
  capabilities: {
    ingestion: ["pull_poll"],
    identities: ["bot"],
    outbound: {
      canReply: true,
      canSendProactive: true,
      supportsThreads: true,
      supportsInteractiveCard: false,
      maxTextChars: 3_800,
    },
  },

  async verify(ctx: ConnectorPluginContext): Promise<ConnectorVerifyResult> {
    try {
      const { botToken, apiBase } = resolveSlackConfig(ctx);
      const auth = await slackApi<{ user_id?: string; user?: string; team?: string }>(apiBase, botToken, "auth.test");
      return {
        ok: true,
        message: `Slack Bot 校验成功（${auth.team || "Workspace"} / @${auth.user || "bot"}）。`,
        ...(auth.user_id ? { externalActorId: auth.user_id } : {}),
        ...(auth.user ? { externalActorName: auth.user } : {}),
      };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : "Slack 校验失败。" };
    }
  },

  async listChats(ctx: ConnectorPluginContext): Promise<DiscoveredExternalChat[]> {
    const { botToken, apiBase } = resolveSlackConfig(ctx);
    const res = await slackApi<{
      channels?: { id: string; name?: string; is_im?: boolean; is_member?: boolean }[];
    }>(apiBase, botToken, "conversations.list", {
      types: "public_channel,private_channel,im",
      limit: 60,
    });
    return (res.channels ?? []).map((ch) => ({
      externalChatId: ch.id,
      title: ch.name ? `#${ch.name}` : ch.id,
      sourceKind: ch.is_im ? "owner_dm" : "group",
    }));
  },

  async poll(ctx: ConnectorPluginContext, _signal: AbortSignal): Promise<NormalizedInboundEvent[]> {
    const { botToken, apiBase } = resolveSlackConfig(ctx);
    const cursor = ctx.getCursor("slack_oldest") ?? undefined;
    const botId = ctx.endpoint.externalActorId || "";
    const channelIds = (ctx.endpoint.config as { allowChatIds?: string[] }).allowChatIds ?? [];
    let targets = channelIds.filter(Boolean);
    if (targets.length === 0) {
      const chats = await this.listChats!(ctx);
      targets = chats.slice(0, 8).map((c) => c.externalChatId);
    }
    const oldest = cursor || String(Math.floor((Date.now() - 300_000) / 1000));
    let newestTs = oldest;
    const events: NormalizedInboundEvent[] = [];

    for (const channelId of targets) {
      try {
        const hist = await slackApi<{
          messages?: { ts: string; user?: string; bot_id?: string; text?: string; thread_ts?: string }[];
        }>(apiBase, botToken, "conversations.history", { channel: channelId, oldest, limit: 20 });
        for (const msg of (hist.messages ?? []).reverse()) {
          if (!msg.ts || msg.ts <= oldest || msg.bot_id || (botId && msg.user === botId)) continue;
          if (msg.ts > newestTs) newestTs = msg.ts;
          const text = (msg.text || "").trim();
          if (!text) continue;
          const mentionedBot = botId ? text.includes(`<@${botId}>`) : false;
          events.push({
            endpointId: ctx.endpoint.id,
            platform: "slack",
            externalEventId: `${channelId}:${msg.ts}`,
            externalMessageId: msg.ts,
            externalChatId: channelId,
            externalThreadId: msg.thread_ts || msg.ts,
            externalTitle: `Slack ${channelId}`,
            sourceKind: channelId.startsWith("D") ? "owner_dm" : "group",
            senderOpenId: msg.user || "slack-user",
            senderName: msg.user || "Slack User",
            text,
            mentions: [],
            mentionsBotSelf: channelId.startsWith("D") || mentionedBot,
            mentionsAll: text.includes("<!channel>") || text.includes("<!here>"),
            timestamp: Math.round(Number(msg.ts) * 1000) || Date.now(),
          });
        }
      } catch {
        // Ignore single channel fetch errors so other channels keep polling
      }
    }
    if (newestTs && newestTs !== cursor) {
      ctx.setCursor("slack_oldest", newestTs);
    }
    return events;
  },

  async send(ctx: ConnectorPluginContext, target: OutboundTarget, message: OutboundMessage) {
    const { botToken, apiBase } = resolveSlackConfig(ctx);
    const chunks = chunkText(message.title ? `*${message.title}*\n${message.text}` : message.text, 3_800);
    let lastTs = "";
    for (const chunk of chunks) {
      const res = await slackApi<{ ts?: string }>(apiBase, botToken, "chat.postMessage", {
        channel: target.externalChatId,
        text: chunk,
        ...(target.externalThreadId ? { thread_ts: target.externalThreadId } : {}),
      });
      if (res.ts) lastTs = res.ts;
    }
    return { externalMessageId: lastTs || `slack-${Date.now()}`, chunksSent: chunks.length };
  },
};
