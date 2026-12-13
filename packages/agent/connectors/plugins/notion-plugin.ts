import type {
  ConnectorPlugin,
  ConnectorPluginContext,
  ConnectorVerifyResult,
  NormalizedInboundEvent,
  OutboundMessage,
  OutboundTarget,
} from "../types.ts";

const NOTION_API_DEFAULT = "https://api.notion.com/v1";
const NOTION_VERSION = "2022-06-28";

function resolveNotionConfig(ctx: ConnectorPluginContext): { token: string; apiBase: string } {
  const sec = ctx.secrets as Record<string, string | undefined>;
  const cfg = ctx.endpoint.config as Record<string, unknown>;
  const token = String(sec.notionToken || sec.apiToken || "").trim();
  if (!token) {
    throw new Error("请配置 Notion Integration Token（ntn_... 或 secret_...）。");
  }
  const apiBase = String(cfg.notionApiBase || NOTION_API_DEFAULT).replace(/\/+$/, "");
  return { token, apiBase };
}

async function notionFetch<T = Record<string, unknown>>(
  apiBase: string,
  token: string,
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<T> {
  const resp = await fetch(`${apiBase}${path}`, {
    method: options.method ?? "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json; charset=utf-8",
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(12_000),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(`Notion API ${path} 失败（HTTP ${resp.status}）：${errText.slice(0, 180)}`);
  }
  return (await resp.json()) as T;
}

function extractNotionTitle(obj: Record<string, unknown>): string {
  const props = obj.properties as Record<string, Record<string, unknown>> | undefined;
  if (props) {
    for (const val of Object.values(props)) {
      const titleArr = val?.title as { plain_text?: string }[] | undefined;
      if (Array.isArray(titleArr) && titleArr.length > 0) {
        return titleArr.map((t) => t.plain_text ?? "").join("").trim();
      }
    }
  }
  const titleArr = obj.title as { plain_text?: string }[] | undefined;
  if (Array.isArray(titleArr) && titleArr.length > 0) {
    return titleArr.map((t) => t.plain_text ?? "").join("").trim();
  }
  return String(obj.id || "(Untitled)");
}

export async function searchNotionPages(
  ctx: ConnectorPluginContext,
  query = "",
  limit = 15,
): Promise<{ id: string; title: string; url: string; object: string; lastEditedTime?: string }[]> {
  const { token, apiBase } = resolveNotionConfig(ctx);
  const res = await notionFetch<{ results?: Record<string, unknown>[] }>(apiBase, token, "/search", {
    method: "POST",
    body: {
      ...(query.trim() ? { query: query.trim() } : {}),
      page_size: Math.max(1, Math.min(50, limit)),
      sort: { direction: "descending", timestamp: "last_edited_time" },
    },
  });
  return (res.results ?? []).map((item) => ({
    id: String(item.id || ""),
    title: extractNotionTitle(item),
    url: String(item.url || ""),
    object: String(item.object || "page"),
    lastEditedTime: typeof item.last_edited_time === "string" ? item.last_edited_time : undefined,
  }));
}

export async function readNotionPageText(
  ctx: ConnectorPluginContext,
  pageId: string,
): Promise<{ id: string; title: string; url: string; content: string }> {
  const { token, apiBase } = resolveNotionConfig(ctx);
  const cleanId = pageId.trim();
  const page = await notionFetch<Record<string, unknown>>(apiBase, token, `/pages/${encodeURIComponent(cleanId)}`);
  const blocks = await notionFetch<{ results?: Record<string, unknown>[] }>(
    apiBase,
    token,
    `/blocks/${encodeURIComponent(cleanId)}/children?page_size=100`,
  );
  const lines: string[] = [];
  for (const blk of blocks.results ?? []) {
    const type = String(blk.type || "");
    const payload = blk[type] as { rich_text?: { plain_text?: string }[] } | undefined;
    const text = (payload?.rich_text ?? []).map((t) => t.plain_text ?? "").join("").trim();
    if (!text) continue;
    if (type.startsWith("heading_1")) lines.push(`# ${text}`);
    else if (type.startsWith("heading_2")) lines.push(`## ${text}`);
    else if (type.startsWith("heading_3")) lines.push(`### ${text}`);
    else if (type.includes("list_item")) lines.push(`- ${text}`);
    else lines.push(text);
  }
  return {
    id: cleanId,
    title: extractNotionTitle(page),
    url: String(page.url || ""),
    content: lines.join("\n\n"),
  };
}

export async function createNotionPage(
  ctx: ConnectorPluginContext,
  input: { parentPageId: string; title: string; contentMarkdown: string },
): Promise<{ id: string; url: string }> {
  const { token, apiBase } = resolveNotionConfig(ctx);
  const paragraphs = input.contentMarkdown
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .slice(0, 50)
    .map((p) => ({
      object: "block",
      type: "paragraph",
      paragraph: {
        rich_text: [{ type: "text", text: { content: p.slice(0, 1_900) } }],
      },
    }));
  const created = await notionFetch<{ id: string; url?: string }>(apiBase, token, "/pages", {
    method: "POST",
    body: {
      parent: { page_id: input.parentPageId.trim() },
      properties: {
        title: [{ type: "text", text: { content: input.title.trim() || "Keyline Note" } }],
      },
      children: paragraphs,
    },
  });
  return { id: created.id, url: created.url || "" };
}

export const notionPlugin: ConnectorPlugin = {
  platform: "notion",
  label: "Notion",
  capabilities: {
    ingestion: ["pull_poll"],
    identities: ["user_oauth"],
    outbound: {
      canReply: true,
      canSendProactive: true,
      supportsThreads: false,
      supportsInteractiveCard: false,
      maxTextChars: 16_000,
    },
  },

  async verify(ctx: ConnectorPluginContext): Promise<ConnectorVerifyResult> {
    try {
      const { token, apiBase } = resolveNotionConfig(ctx);
      const me = await notionFetch<{ id?: string; name?: string }>(apiBase, token, "/users/me");
      return {
        ok: true,
        message: `Notion Integration 校验通过（${me.name || me.id || "Connected"}）。`,
        ...(me.id ? { externalActorId: me.id } : {}),
        ...(me.name ? { externalActorName: me.name } : {}),
      };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : "Notion 校验失败。" };
    }
  },

  async poll(ctx: ConnectorPluginContext, _signal: AbortSignal): Promise<NormalizedInboundEvent[]> {
    const cursor = ctx.getCursor("notion_last_edited") ?? "";
    const pages = await searchNotionPages(ctx, "", 10);
    let maxTime = cursor;
    const events: NormalizedInboundEvent[] = [];
    for (const p of pages) {
      const edited = p.lastEditedTime || "";
      if (cursor && edited && edited <= cursor) continue;
      if (edited > maxTime) maxTime = edited;
      events.push({
        endpointId: ctx.endpoint.id,
        platform: "notion",
        externalEventId: `notion:${p.id}:${edited}`,
        externalMessageId: p.id,
        externalChatId: p.id,
        externalTitle: p.title,
        sourceKind: "feed",
        senderOpenId: "notion",
        senderName: "Notion",
        text: `Notion 页面更新：《${p.title}》\n链接：${p.url}\n更新时间：${edited}`,
        sourceUrl: p.url,
        mentions: [],
        mentionsBotSelf: false,
        mentionsAll: false,
        timestamp: edited ? Date.parse(edited) || Date.now() : Date.now(),
      });
    }
    if (maxTime && maxTime !== cursor) {
      ctx.setCursor("notion_last_edited", maxTime);
    }
    return events;
  },

  async send(ctx: ConnectorPluginContext, target: OutboundTarget, message: OutboundMessage) {
    const { token, apiBase } = resolveNotionConfig(ctx);
    const created = await notionFetch<{ id: string }>(apiBase, token, "/comments", {
      method: "POST",
      body: {
        parent: { page_id: target.externalChatId },
        rich_text: [{ type: "text", text: { content: message.text.slice(0, 1_900) } }],
      },
    });
    return { externalMessageId: created.id || `notion-${Date.now()}`, chunksSent: 1 };
  },
};
