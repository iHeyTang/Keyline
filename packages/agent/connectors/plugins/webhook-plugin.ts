import { createHash, createHmac, randomUUID } from "node:crypto";
import { webhookSlug, webhookSource } from "./webhook-capabilities.ts";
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

/** HTTP success does not imply the webhook accepted the message. */
async function readWebhookReceipt(res: Response, format: WebhookPayloadFormat) {
  const raw = (await res.text()).trim();
  if (!res.ok) throw new Error(`Webhook 返回 HTTP ${res.status}。`);
  let data: Record<string, unknown> | undefined;
  if (raw.startsWith("{")) {
    try { data = JSON.parse(raw); } catch { throw new Error("Webhook 回执格式错误，发送结果未知。"); }
  }
  if (data?.ok === false || data?.success === false || data?.error
      || (data?.errcode != null && Number(data.errcode) !== 0)
      || (format === "generic" && Number(data?.code) >= 400)
      || (format === "wecom" && String(data?.errcode) !== "0")
      || (format === "slack" && raw !== "ok" && data?.ok !== true)
      || (format === "discord" && data?.code != null && Number(data.code) !== 0)) {
    const code = data?.errcode ?? data?.code;
    throw new Error(`Webhook 未确认消息成功${code != null ? "（错误码 " + code + "）" : ""}，请先核对接收端。`);
  }
  return res.headers.get("x-request-id") || res.headers.get("x-message-id")
    || (typeof data?.id === "string" ? data.id : null);
}

function verificationMessage(ctx: ConnectorPluginContext): OutboundMessage {
  return {
    title: "Keyline Webhook 连通性测试",
    text: `来自 Keyline「${ctx.endpoint.label || "Webhook"}」的连接验证消息。`,
    format: "text",
  };
}

// The manager creates one context per batch. Invalidation lookups share a cursor-free snapshot.
const snapshots = new WeakMap<ConnectorPluginContext, Promise<NormalizedInboundEvent[]>>();

export const webhookPlugin: ConnectorPlugin = {
  subscriptionSlug: webhookSlug,
  webhookHistory: true,
  webhookSigningKey: true,
  supportsWebhook: (slug, sourceId) => slug === webhookSlug && sourceId === webhookSource,
  subscriptionIdentity(endpoint) {
    const raw = endpoint.config.pollUrl?.trim();
    if (!raw || !URL.canParse(raw)) throw new Error("请先配置订阅源（Polling URL）。");
    const url = new URL(raw);
    const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if ((!local && url.protocol !== "https:") || url.username || url.password) {
      throw new Error("签名回调需要使用不含账号和密码的 HTTPS 订阅源。");
    }
    return {
      externalAppId: createHash("sha256").update(url.href).digest("hex"),
      externalActorId: createHash("sha256").update(endpoint.id).digest("hex"),
    };
  },
  async readWebhookEvent(ctx, sourceId, resourceId) {
    if (sourceId !== webhookSource) throw new Error("订阅源不匹配。");
    let snapshot = snapshots.get(ctx);
    if (!snapshot) {
      snapshot = webhookPlugin.poll!({
        ...ctx, getCursor: () => null, setCursor: () => {}, onStatus: undefined,
      }, AbortSignal.timeout(15_000));
      snapshots.set(ctx, snapshot);
    }
    const event = (await snapshot).find(item => item.externalMessageId === resourceId);
    if (!event) throw new Error("尚未读到签名通知对应的订阅记录，等待重试。");
    // Preserve the polling event ID so simultaneous polls and replays cannot deliver twice.
    return event;
  },
  defaultPushTarget: "webhook:default",
  verifySendsMessage: true,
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

  previewVerification(ctx) {
    const url = new URL(resolveWebhookUrl(ctx));
    return { target: url.origin, summary: `${resolveFormat(ctx)} · ${verificationMessage(ctx).text}` };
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
      verificationMessage(ctx),
      { label: ctx.endpoint.label },
    ));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const res = await fetch(url, {
        method: "POST", redirect: "error",
        headers: buildHeaders(ctx, body),
        body,
        signal: controller.signal,
      });
      await readWebhookReceipt(res, format);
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
    if (message.attachments?.length) throw new Error("Webhook 不支持此附件格式，请先移除附件。");
    if (!message.text.trim() && !message.title?.trim()) throw new Error("Webhook 消息不能为空。");
    const maxChars = format === "discord" ? 1_900 - (message.title?.length || 0) : 7_500;
    if (maxChars < 1) throw new Error("Webhook 消息标题过长。");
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
          method: "POST", redirect: "error",
          headers: buildHeaders(ctx, body),
          body,
          signal: controller.signal,
        });
        const reqId = await readWebhookReceipt(res, format);
        if (reqId) lastId = reqId;
      } finally {
        clearTimeout(timer);
      }
    }

    return { externalMessageId: lastId, chunksSent: chunks.length };
  },

  async poll(ctx: ConnectorPluginContext, signal: AbortSignal): Promise<NormalizedInboundEvent[]> {
    const pollUrl = ctx.endpoint.config.pollUrl?.trim();
    if (!pollUrl) {
      ctx.onStatus?.("connected");
      return [];
    }
    if (!/^https?:\/\/\S+$/i.test(pollUrl)) throw new Error("Webhook 订阅地址无效。");
    const origin = new URL(pollUrl).origin;
    const visited = new Set<string>();
    const rawItems: unknown[] = [];
    let url = pollUrl;
    // Follow only explicit same-origin page links. If a page fails, leave the
    // cursor untouched so recovery can re-read the whole interval.
    while (url) {
      if (visited.has(url) || visited.size >= 50) throw new Error("Webhook 订阅分页循环或页数过多，未提交进度。");
      visited.add(url);
      const res = await fetch(url, {
        method: "GET", redirect: "error",
        headers: { Accept: "application/json", "User-Agent": ctx.endpoint.config.userAgent?.trim() || "Keyline-Webhook/1.0" },
        signal,
      });
      if (!res.ok) throw new Error(`Webhook 订阅源拉取失败（HTTP ${res.status}）`);
      const data = await res.json() as { items?: unknown[]; next?: unknown; nextUrl?: unknown; nextCursor?: unknown; next_cursor?: unknown; hasMore?: boolean; ok?: boolean; error?: unknown } | unknown[] | null;
      const page = Array.isArray(data) ? data : data?.items;
      if (!Array.isArray(page) || (!Array.isArray(data) && (data?.ok === false || data?.error))) {
        throw new Error("Webhook 订阅源未返回有效记录列表，未提交进度。");
      }
      if (page.length + rawItems.length > 10_000) throw new Error("Webhook 订阅数据超过单次处理上限，未提交进度。");
      rawItems.push(...page);
      const next = Array.isArray(data) ? null : data?.nextUrl ?? data?.next;
      if (!next) {
        if (Array.isArray(data) || !data || data.hasMore === false) break;
        const cursor = data.nextCursor ?? data.next_cursor;
        if (typeof cursor === "string" && cursor.trim()) {
          const href = new URL(pollUrl);
          href.searchParams.set("cursor", cursor);
          url = href.href;
          continue;
        }
        if (data.hasMore) throw new Error("Webhook 订阅源缺少下一页位置，未提交进度。");
        break;
      }
      if (typeof next !== "string") throw new Error("Webhook 下一页地址无效。");
      const href = new URL(next, url);
      if (href.origin !== origin || href.username || href.password) throw new Error("Webhook 下一页必须与订阅地址同源。");
      url = href.href;
    }

    const seenRaw = ctx.getCursor("webhook_seen_ids");
    const seen = new Set<string>(seenRaw ? seenRaw.split(",").filter(Boolean) : []);
    const events: NormalizedInboundEvent[] = [];
    for (const raw of rawItems) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const text = String(item.text ?? item.content ?? item.summary ?? item.title ?? "").trim();
      if (!text) continue;
      const id = String(item.id ?? item.guid ?? createHash("sha256").update(text).digest("hex").slice(0, 16));
      const cursorId = id.includes(",") || id.length > 128 ? "hash:" + createHash("sha256").update(id).digest("hex") : id;
      if (seen.delete(cursorId)) {
        seen.add(cursorId);
        continue;
      }
      seen.add(cursorId);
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

    const nextSeen = [...seen].slice(-Math.max(rawItems.length, 200)).join(",");
    if (nextSeen !== (seenRaw ?? "")) {
      ctx.setCursor("webhook_seen_ids", nextSeen);
    }
    ctx.onStatus?.("connected");
    return events;
  },
};
