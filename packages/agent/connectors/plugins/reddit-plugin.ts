import { renderRedditPayloads } from "../outbound-renderer.ts";
import type {
  ConnectorPlugin,
  ConnectorPluginContext,
  ConnectorVerifyResult,
  NormalizedInboundEvent,
  OutboundMessage,
  OutboundTarget,
} from "../types.ts";

const DEFAULT_OAUTH_BASE = "https://oauth.reddit.com";
const DEFAULT_PUBLIC_BASE = "https://www.reddit.com";
const DEFAULT_USER_AGENT = "keyline-desktop-agent/0.4.0";

interface CachedRedditToken {
  accessToken: string;
  expiresAt: number;
}

interface RateLimitState {
  remaining: number;
  resetAt: number;
}

const tokenCache = new Map<string, CachedRedditToken>();
const rateLimits = new Map<string, RateLimitState>();

function getUrls(ctx: ConnectorPluginContext) {
  return {
    oauthBase: (ctx.endpoint.config.oauthBaseUrl || DEFAULT_OAUTH_BASE).trim().replace(/\/+$/, ""),
    authBase: (ctx.endpoint.config.authBaseUrl || ctx.endpoint.config.publicBaseUrl || DEFAULT_PUBLIC_BASE).trim().replace(/\/+$/, ""),
    publicBase: (ctx.endpoint.config.publicBaseUrl || DEFAULT_PUBLIC_BASE).trim().replace(/\/+$/, ""),
    userAgent: (ctx.endpoint.config.userAgent || DEFAULT_USER_AGENT).trim(),
  };
}

function hasOAuthCredentials(ctx: ConnectorPluginContext): boolean {
  if (ctx.secrets.redditAccessToken?.trim()) return true;
  return Boolean(ctx.secrets.redditClientId?.trim() && ctx.secrets.redditRefreshToken?.trim());
}

function updateRateLimit(endpointId: string, headers: Headers) {
  const remaining = Number(headers.get("x-ratelimit-remaining"));
  const resetSec = Number(headers.get("x-ratelimit-reset"));
  if (Number.isFinite(remaining)) {
    rateLimits.set(endpointId, {
      remaining,
      resetAt: Date.now() + (Number.isFinite(resetSec) && resetSec > 0 ? resetSec * 1000 : 60_000),
    });
  }
}

function isRateLimited(endpointId: string): boolean {
  const state = rateLimits.get(endpointId);
  if (!state) return false;
  if (Date.now() >= state.resetAt) {
    rateLimits.delete(endpointId);
    return false;
  }
  return state.remaining < 4;
}

async function getOAuthAccessToken(ctx: ConnectorPluginContext, signal?: AbortSignal): Promise<string> {
  if (ctx.secrets.redditAccessToken?.trim() && !ctx.secrets.redditRefreshToken?.trim()) {
    return ctx.secrets.redditAccessToken.trim();
  }
  const clientId = (ctx.secrets.redditClientId || "").trim();
  const clientSecret = (ctx.secrets.redditClientSecret || "").trim();
  const refreshToken = (ctx.secrets.redditRefreshToken || "").trim();
  if (!clientId || !refreshToken) {
    throw new Error("Reddit OAuth 缺少 Client ID 或 Refresh Token。");
  }
  const cacheKey = `${ctx.endpoint.id}::${clientId}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 90_000) return cached.accessToken;

  const { authBase, userAgent } = getUrls(ctx);
  const basic = Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString("base64");
  const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken });
  const res = await fetch(`${authBase}/api/v1/access_token`, {
    method: "POST",
    headers: {
      authorization: `Basic ${basic}`,
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": userAgent,
    },
    body: body.toString(),
    signal,
  });
  const data = await res.json() as { access_token?: string; expires_in?: number; error?: string };
  if (!res.ok || !data.access_token) {
    throw new Error(`刷新 Reddit OAuth Token 失败：${data.error || res.statusText}`);
  }
  const expiresSec = typeof data.expires_in === "number" && data.expires_in > 60 ? data.expires_in : 3600;
  tokenCache.set(cacheKey, {
    accessToken: data.access_token,
    expiresAt: Date.now() + expiresSec * 1000,
  });
  return data.access_token;
}

function decodeXmlEntities(input: string): string {
  return input
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", "\"")
    .replaceAll("&#39;", "'")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseRedditAtomFeed(
  endpointId: string,
  subreddit: string,
  xml: string,
): NormalizedInboundEvent[] {
  const entries: NormalizedInboundEvent[] = [];
  const entryRegex = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  let match: RegExpExecArray | null;
  while ((match = entryRegex.exec(xml)) !== null) {
    const block = match[1] ?? "";
    const tag = (name: string) => {
      const m = new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, "i").exec(block);
      return m?.[1]?.trim() ?? "";
    };
    const linkMatch = /<link[^>]+href="([^"]+)"/i.exec(block);
    const id = tag("id") || linkMatch?.[1] || "";
    if (!id) continue;
    const title = decodeXmlEntities(tag("title"));
    const authorBlock = tag("author");
    const authorNameMatch = /<name[^>]*>([\s\S]*?)<\/name>/i.exec(authorBlock);
    const author = decodeXmlEntities(authorNameMatch?.[1] ?? "reddit-user").replace(/^\/u\//i, "");
    const content = decodeXmlEntities(tag("content") || tag("summary"));
    const updatedRaw = tag("updated") || tag("published");
    const timestamp = updatedRaw ? (Date.parse(updatedRaw) || Date.now()) : Date.now();
    const link = linkMatch?.[1] ?? undefined;
    const text = content && content !== title ? `${title}\n${content.slice(0, 600)}` : title;

    entries.push({
      externalEventId: id,
      externalMessageId: id,
      platform: "reddit",
      endpointId,
      sourceKind: "feed",
      externalChatId: `r/${subreddit}`,
      externalThreadId: id,
      externalTitle: `r/${subreddit}`,
      senderOpenId: author,
      senderCanonicalId: author,
      senderName: `u/${author}`,
      senderType: "user",
      text,
      mentions: [],
      mentionsBotSelf: false,
      mentionsAll: false,
      ...(link ? { sourceUrl: link } : {}),
      replyContext: { subreddit, thingId: id },
      timestamp,
    });
  }
  return entries;
}

function configuredSubreddits(ctx: ConnectorPluginContext): string[] {
  const raw = ctx.endpoint.config.subreddits ?? [];
  return [...new Set(raw.map((s) => s.trim().replace(/^\/?r\//i, "")).filter(Boolean))];
}

export const redditPlugin: ConnectorPlugin = {
  platform: "reddit",
  label: "Reddit (OAuth / RSS)",
  capabilities: {
    ingestion: ["pull_poll"],
    identities: ["user_oauth", "feed_public"],
    outbound: {
      canReply: true,
      canSendProactive: false,
      supportsThreads: true,
      supportsInteractiveCard: false,
      maxTextChars: 9_200,
    },
  },

  async verify(ctx: ConnectorPluginContext): Promise<ConnectorVerifyResult> {
    const { oauthBase, publicBase, userAgent } = getUrls(ctx);
    if (hasOAuthCredentials(ctx)) {
      const token = await getOAuthAccessToken(ctx);
      const res = await fetch(`${oauthBase}/api/v1/me`, {
        headers: { authorization: `Bearer ${token}`, "user-agent": userAgent },
      });
      updateRateLimit(ctx.endpoint.id, res.headers);
      const data = await res.json() as { name?: string; id?: string; message?: string };
      if (!res.ok || !data.name) {
        return { ok: false, message: `Reddit OAuth 校验失败：${data.message || res.statusText}` };
      }
      return {
        ok: true,
        message: `Reddit 账号 u/${data.name} 连接校验成功`,
        externalActorId: data.id ?? data.name,
        externalActorName: `u/${data.name}`,
      };
    }

    const subs = configuredSubreddits(ctx);
    if (!subs.length) {
      return { ok: false, message: "请配置 Reddit OAuth 凭据，或至少填写一个要监听的 Subreddit（RSS 只读模式）。" };
    }
    const first = subs[0]!;
    const res = await fetch(`${publicBase}/r/${encodeURIComponent(first)}/new/.rss`, {
      headers: { "user-agent": userAgent, accept: "application/atom+xml, application/xml, text/xml" },
    });
    if (!res.ok) {
      return { ok: false, message: `Reddit RSS 校验失败 (r/${first})：HTTP ${res.status}` };
    }
    return {
      ok: true,
      message: `Reddit RSS 只读订阅校验成功（已监听 ${subs.map((s) => `r/${s}`).join(", ")}）`,
      externalActorName: `RSS (${subs.length} 个版块)`,
    };
  },

  async poll(ctx, signal) {
    if (isRateLimited(ctx.endpoint.id)) return [];
    const { oauthBase, publicBase, userAgent } = getUrls(ctx);
    const events: NormalizedInboundEvent[] = [];
    const subs = configuredSubreddits(ctx);
    const useOAuth = hasOAuthCredentials(ctx);

    if (useOAuth) {
      const token = await getOAuthAccessToken(ctx, signal);
      // 1. Poll inbox unread (comment replies, mentions, private messages)
      const inboxRes = await fetch(`${oauthBase}/message/unread.json?limit=25`, {
        headers: { authorization: `Bearer ${token}`, "user-agent": userAgent },
        signal,
      });
      updateRateLimit(ctx.endpoint.id, inboxRes.headers);
      if (inboxRes.ok) {
        const listing = await inboxRes.json() as {
          data?: { children?: Array<{ kind?: string; data?: Record<string, unknown> }> };
        };
        const lastInboxId = ctx.getCursor("inbox");
        const children = listing.data?.children ?? [];
        const fresh: NormalizedInboundEvent[] = [];
        for (const item of children) {
          const d = item.data ?? {};
          const thingId = String(d.name ?? `${item.kind ?? "t4"}_${d.id ?? ""}`).trim();
          if (!thingId) continue;
          if (lastInboxId && thingId === lastInboxId) break;
          const author = String(d.author ?? "reddit-user");
          const subreddit = typeof d.subreddit === "string" ? d.subreddit : undefined;
          const subject = typeof d.subject === "string" ? d.subject : "";
          const body = typeof d.body === "string" ? d.body : "";
          const contextPath = typeof d.context === "string" ? d.context : undefined;
          const createdUtc = Number(d.created_utc ?? 0);
          fresh.push({
            externalEventId: thingId,
            externalMessageId: thingId,
            platform: "reddit",
            endpointId: ctx.endpoint.id,
            sourceKind: "forum_thread",
            externalChatId: subreddit ? `r/${subreddit}` : "reddit:inbox",
            externalThreadId: String(d.link_id ?? d.parent_id ?? thingId),
            externalTitle: subreddit ? `Reddit · r/${subreddit}` : `Reddit 收件箱 (${author})`,
            senderOpenId: author,
            senderCanonicalId: author,
            senderName: `u/${author}`,
            senderType: "user",
            text: subject ? `[${subject}] ${body}`.trim() : body.trim(),
            rawContent: d,
            mentions: [],
            mentionsBotSelf: true,
            mentionsAll: false,
            ...(contextPath ? { sourceUrl: `${publicBase}${contextPath}` } : {}),
            replyContext: { thingId, subreddit },
            timestamp: createdUtc > 0 ? createdUtc * 1000 : Date.now(),
          });
        }
        if (children[0]?.data?.name) {
          ctx.setCursor("inbox", String(children[0].data.name));
        }
        events.push(...fresh.reverse());
      }

      // 2. Poll configured subreddits via OAuth listing
      for (const sub of subs) {
        if (isRateLimited(ctx.endpoint.id) || signal.aborted) break;
        const subRes = await fetch(`${oauthBase}/r/${encodeURIComponent(sub)}/new.json?limit=15`, {
          headers: { authorization: `Bearer ${token}`, "user-agent": userAgent },
          signal,
        });
        updateRateLimit(ctx.endpoint.id, subRes.headers);
        if (!subRes.ok) continue;
        const listing = await subRes.json() as {
          data?: { children?: Array<{ data?: Record<string, unknown> }> };
        };
        const cursorKey = `sub:${sub}`;
        const lastId = ctx.getCursor(cursorKey);
        const children = listing.data?.children ?? [];
        const fresh: NormalizedInboundEvent[] = [];
        for (const item of children) {
          const d = item.data ?? {};
          const thingId = String(d.name ?? `t3_${d.id ?? ""}`).trim();
          if (!thingId) continue;
          if (lastId && thingId === lastId) break;
          const author = String(d.author ?? "reddit-user");
          const title = String(d.title ?? "").trim();
          const selftext = String(d.selftext ?? "").trim();
          const permalink = typeof d.permalink === "string" ? d.permalink : undefined;
          const createdUtc = Number(d.created_utc ?? 0);
          fresh.push({
            externalEventId: thingId,
            externalMessageId: thingId,
            platform: "reddit",
            endpointId: ctx.endpoint.id,
            sourceKind: "feed",
            externalChatId: `r/${sub}`,
            externalThreadId: thingId,
            externalTitle: `r/${sub}`,
            senderOpenId: author,
            senderCanonicalId: author,
            senderName: `u/${author}`,
            senderType: "user",
            text: selftext ? `${title}\n${selftext.slice(0, 600)}` : title,
            rawContent: d,
            mentions: [],
            mentionsBotSelf: false,
            mentionsAll: false,
            ...(permalink ? { sourceUrl: `${publicBase}${permalink}` } : {}),
            replyContext: { thingId, subreddit: sub },
            timestamp: createdUtc > 0 ? createdUtc * 1000 : Date.now(),
          });
        }
        if (children[0]?.data?.name) {
          ctx.setCursor(cursorKey, String(children[0].data.name));
        }
        events.push(...fresh.reverse());
      }
      return events;
    }

    // RSS/Atom fallback mode (zero-auth read-only subreddit monitoring)
    for (const sub of subs) {
      if (signal.aborted) break;
      const res = await fetch(`${publicBase}/r/${encodeURIComponent(sub)}/new/.rss`, {
        headers: { "user-agent": userAgent, accept: "application/atom+xml, application/xml, text/xml" },
        signal,
      });
      if (!res.ok) continue;
      const xml = await res.text();
      const parsed = parseRedditAtomFeed(ctx.endpoint.id, sub, xml);
      const cursorKey = `rss:${sub}`;
      const lastId = ctx.getCursor(cursorKey);
      const fresh: NormalizedInboundEvent[] = [];
      for (const item of parsed) {
        if (lastId && item.externalEventId === lastId) break;
        fresh.push(item);
      }
      if (parsed[0]?.externalEventId) {
        ctx.setCursor(cursorKey, parsed[0].externalEventId);
      }
      events.push(...fresh.reverse());
    }
    return events;
  },

  async send(ctx, target: OutboundTarget, message: OutboundMessage) {
    if (!hasOAuthCredentials(ctx)) {
      throw new Error("当前 Reddit 连接处于 RSS 只读模式，无法发送评论回复，请先配置 OAuth 凭据。");
    }
    const thingId = String(target.replyToMessageId || target.replyContext?.thingId || target.externalThreadId || "").trim();
    if (!thingId) {
      throw new Error("Reddit 回复缺少目标帖子/评论标识 (thing_id)。");
    }
    const { oauthBase, userAgent } = getUrls(ctx);
    const token = await getOAuthAccessToken(ctx);
    const chunks = renderRedditPayloads(message);
    let lastId = `reddit-${Date.now()}`;

    for (const chunk of chunks) {
      const form = new URLSearchParams({ api_type: "json", thing_id: thingId, text: chunk });
      const res = await fetch(`${oauthBase}/api/comment`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/x-www-form-urlencoded",
          "user-agent": userAgent,
        },
        body: form.toString(),
      });
      updateRateLimit(ctx.endpoint.id, res.headers);
      const data = await res.json() as {
        json?: {
          errors?: unknown[];
          data?: { things?: Array<{ data?: { name?: string } }> };
        };
      };
      if (!res.ok || (Array.isArray(data.json?.errors) && data.json!.errors!.length > 0)) {
        throw new Error(`Reddit 回复发送失败：${JSON.stringify(data.json?.errors ?? res.statusText)}`);
      }
      const createdName = data.json?.data?.things?.[0]?.data?.name;
      if (createdName) lastId = createdName;
    }

    return { externalMessageId: lastId, chunksSent: chunks.length };
  },
};
