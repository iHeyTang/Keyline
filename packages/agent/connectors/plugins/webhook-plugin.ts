import { createHash, createHmac, randomUUID } from "node:crypto";
import { chunkText } from "../outbound-renderer.ts";
import type {
  ConnectorPlugin,
  ConnectorPluginContext,
  ConnectorVerifyResult,
  NormalizedInboundEvent,
  OutboundMessage,
  OutboundTarget,
} from "../types.ts";

export type WebhookPayloadFormat = "generic" | "slack" | "discord" | "wecom";

export function signWebhookBody(body: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

export function buildWebhookPayload(
  format: WebhookPayloadFormat,
  target: OutboundTarget,
  message: OutboundMessage,
  meta?: { label?: string; chunkIndex?: number; totalChunks?: number },
): Record<string, unknown> {
  const title = message.title?.trim() || "";
  const text = message.text.trim();
  const combined = title ? `${title}\n\n${text}` : text;

  if (format === "slack") {
    return {
      text: title ? `*${title}*\n${text}` : text,
    };
  }
  if (format === "discord") {
    const content = title ? `**${title}**\n${text}` : text;
    return {
      content: content.slice(0, 1_990),
    };
  }
  if (format === "wecom") {
    return {
      msgtype: "markdown",
      markdown: {
        content: title ? `### ${title}\n${text}` : text,
      },
    };
  }
  return {
    event: "keyline.message",
    source: "keyline",
    ...(meta?.label ? { connector: meta.label } : {}),
    ...(title ? { title } : {}),
    text,
    content: combined,
    format: message.format ?? "markdown",
    chatId: target.externalChatId || "webhook:default",
    ...(meta?.totalChunks && meta.totalChunks > 1
      ? { chunk: { index: (meta.chunkIndex ?? 0) + 1, total: meta.totalChunks } }
      : {}),
    timestamp: new Date().toISOString(),
  };
}

function resolveWebhookUrl(ctx: ConnectorPluginContext): string {
  const raw = (ctx.secrets.webhookUrl || ctx.endpoint.config.webhookUrl || "").trim();
  if (!/^https?:\/\/\S+$/i.test(raw)) {
    throw new Error("请填写合法的 Webhook URL（需以 http:// 或 https:// 开头）。");
  }
  return raw;
}

function resolveFormat(ctx: ConnectorPluginContext): WebhookPayloadFormat {
  const fmt = ctx.endpoint.config.webhookFormat;
  if (fmt === "slack" || fmt === "discord" || fmt === "wecom") return fmt;
  return "generic";
}

function buildHeaders(ctx: ConnectorPluginContext, body: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "User-Agent": ctx.endpoint.config.userAgent?.trim() || "Keyline-Webhook/1.0",
  };
  if (ctx.endpoint.config.webhookHeaders && typeof ctx.endpoint.config.webhookHeaders === "object") {
    for (const [k, v] of Object.entries(ctx.endpoint.config.webhookHeaders)) {
      const key = k.trim();
      if (key && typeof v === "string" && !/^host$/i.test(key)) {
        headers[key] = v;
      }
    }
  }
  const secret = ctx.secrets.webhookSecret?.trim();
  if (secret) {
    headers["X-Keyline-Signature"] = signWebhookBody(body, secret);
  }
  return headers;
}

export const webhookPlugin: ConnectorPlugin = {
  platform: "webhook",
  label: "通用 Webhook",
  capabilities: {
    ingestion: ["pull_poll"],
    identities: ["bot"],
    outbound: {
      canReply: true,
      canSendProactive: true,
      supportsThreads: false,
      supportsInteractiveCard: false,
      maxTextChars: 8_000,
    },
  },

  async verify(ctx: ConnectorPluginContext): Promise<ConnectorVerifyResult> {
    let url: string;
    try {
      url = resolveWebhookUrl(ctx);
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : "Webhook URL 无效。" };
    }
    const format = resolveFormat(ctx);
    const body = JSON.stringify(buildWebhookPayload(
      format,
      { externalChatId: "webhook:verify" },
      {
        title: "Keyline Webhook 连通性测试",
        text: `来自 Keyline「${ctx.endpoint.label || "Webhook"}」的连接验证消息。`,
        format: "text",
      },
      { label: ctx.endpoint.label },
    ));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: buildHeaders(ctx, body),
        body,
        signal: controller.signal,
      });
      if (!res.ok) {
        const preview = (await res.text().catch(() => "")).trim().slice(0, 160);
        return {
          ok: false,
          message: `Webhook 返回 HTTP ${res.status}${preview ? `：${preview}` : ""}`,
        };
      }
      const host = new URL(url).host;
      return {
        ok: true,
        message: `Webhook 验证成功（HTTP ${res.status} · ${host}）。`,
        externalActorName: host,
      };
    } catch (err) {
      return {
        ok: false,
        message: `Webhook 请求失败：${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      clearTimeout(timer);
    }
  },

  async send(
    ctx: ConnectorPluginContext,
    target: OutboundTarget,
    message: OutboundMessage,
  ): Promise<{ externalMessageId: string; chunksSent: number }> {
    const url = resolveWebhookUrl(ctx);
    const format = resolveFormat(ctx);
    const maxChars = format === "discord" ? 1_900 : 7_500;
    const chunks = chunkText(message.text, maxChars);
    let lastId = `wh:${randomUUID().slice(0, 12)}`;

    for (let i = 0; i < chunks.length; i += 1) {
      const payload = buildWebhookPayload(
        format,
        target,
        {
          ...message,
          text: chunks[i] ?? "",
          ...(i > 0 && message.title ? { title: `${message.title} (${i + 1}/${chunks.length})` } : {}),
        },
        { label: ctx.endpoint.label, chunkIndex: i, totalChunks: chunks.length },
      );
      const body = JSON.stringify(payload);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12_000);
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: buildHeaders(ctx, body),
          body,
          signal: controller.signal,
        });
        if (!res.ok) {
          const detail = (await res.text().catch(() => "")).trim().slice(0, 180);
          throw new Error(`Webhook 推送失败（HTTP ${res.status}）${detail ? `：${detail}` : ""}`);
        }
        const reqId = res.headers.get("x-request-id") || res.headers.get("x-message-id");
        if (reqId) lastId = reqId;
      } finally {
        clearTimeout(timer);
      }
    }

    return { externalMessageId: lastId, chunksSent: chunks.length };
  },

  async poll(ctx: ConnectorPluginContext, signal: AbortSignal): Promise<NormalizedInboundEvent[]> {
    const pollUrl = ctx.endpoint.config.pollUrl?.trim();
    if (!pollUrl || !/^https?:\/\/\S+$/i.test(pollUrl)) {
      ctx.onStatus?.("connected");
      return [];
    }
    const res = await fetch(pollUrl, {
      method: "GET",
      headers: {
        Accept: "application/json, text/plain;q=0.9",
        "User-Agent": ctx.endpoint.config.userAgent?.trim() || "Keyline-Webhook/1.0",
      },
      signal,
    });
    if (!res.ok) {
      throw new Error(`Webhook 订阅源拉取失败（HTTP ${res.status}）`);
    }
    const data = await res.json().catch(() => null) as unknown;
    const rawItems = Array.isArray(data)
      ? data
      : data && typeof data === "object" && Array.isArray((data as { items?: unknown[] }).items)
        ? (data as { items: unknown[] }).items
        : [];

    const seenRaw = ctx.getCursor("webhook_seen_ids");
    const seen = new Set<string>(seenRaw ? seenRaw.split(",").filter(Boolean) : []);
    const events: NormalizedInboundEvent[] = [];

    for (const raw of rawItems.slice(0, 20)) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const text = String(item.text ?? item.content ?? item.summary ?? item.title ?? "").trim();
      if (!text) continue;
      const id = String(item.id ?? item.guid ?? createHash("sha256").update(text).digest("hex").slice(0, 16));
      if (seen.has(id)) continue;
      seen.add(id);
      events.push({
        externalEventId: `wh:${id}`,
        externalMessageId: id,
        platform: "webhook",
        endpointId: ctx.endpoint.id,
        sourceKind: "feed",
        externalChatId: `webhook:feed:${ctx.endpoint.id}`,
        externalTitle: typeof item.title === "string" && item.title.trim() ? item.title.trim() : ctx.endpoint.label,
        senderName: typeof item.author === "string" && item.author.trim() ? item.author.trim() : "Webhook Feed",
        senderType: "app",
        text,
        sourceUrl: typeof item.url === "string" ? item.url : undefined,
        mentions: [],
        mentionsBotSelf: false,
        mentionsAll: false,
        timestamp: typeof item.timestamp === "number" ? item.timestamp : Date.now(),
      });
    }

    const nextSeen = [...seen].slice(-200).join(",");
    if (nextSeen !== (seenRaw ?? "")) {
      ctx.setCursor("webhook_seen_ids", nextSeen);
    }
    ctx.onStatus?.("connected");
    return events;
  },
};
