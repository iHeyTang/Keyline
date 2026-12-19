import { buildFeishuApprovalCard } from "./feishu-approval-card.ts";
import { buildFeishuMatterHandoffCard } from "./feishu-handoff-card.ts";
import {
  decodePbbp2Frame,
  encodePbbp2Frame,
  getPbbp2Header,
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
  Pbbp2ChunkAssembler,
  type Pbbp2Frame,
} from "../pbbp2.ts";
import {
  MAX_CONNECTOR_ATTACHMENTS_PER_MESSAGE,
  MAX_CONNECTOR_MEDIA_BYTES,
  defaultAttachmentName,
  detectMimeFromBuffer,
  readBoundedResponseBuffer,
} from "../media-utils.ts";
import { renderFeishuPayloads } from "../outbound-renderer.ts";
import {
  isExternalMessageInThread,
  type ConnectorCardActionEvent,
  type ConnectorCardActionResult,
  type ConnectorPlugin,
  type ConnectorPluginContext,
  type ConnectorReplyMode,
  type ConnectorVerifyResult,
  type DiscoveredExternalChat,
  type DownloadedAttachment,
  type ExternalMention,
  type FetchedExternalMessage,
  type InboundAttachment,
  type NormalizedInboundEvent,
  type OutboundAttachment,
  type OutboundMessage,
  type OutboundTarget,
} from "../types.ts";

const DEFAULT_FEISHU_DOMAIN = "https://open.feishu.cn";

interface CachedToken {
  token: string;
  expiresAt: number;
}

const tokenCache = new Map<string, CachedToken>();

function normalizeDomain(domain?: string): string {
  const raw = (domain ?? "").trim();
  if (!raw) return DEFAULT_FEISHU_DOMAIN;
  return raw.replace(/\/+$/, "");
}

type FeishuAuthContext = Pick<ConnectorPluginContext,"endpoint"|"secrets">;

function getAppCredentials(ctx: FeishuAuthContext): { appId: string; appSecret: string; domain: string } {
  const appId = (ctx.secrets.appId || ctx.endpoint.externalAppId || "").trim();
  const appSecret = (ctx.secrets.appSecret || "").trim();
  const domain = normalizeDomain(ctx.endpoint.config.domain);
  if (!appId || !appSecret) {
    throw new Error("飞书连接缺少 App ID 或 App Secret。");
  }
  return { appId, appSecret, domain };
}

function invalidateTenantAccessToken(ctx: FeishuAuthContext): void {
  try {
    const { appId, domain } = getAppCredentials(ctx);
    tokenCache.delete(`${domain}::${appId}`);
  } catch {
    // Ignore missing credentials
  }
}

async function fetchTenantAccessToken(ctx: FeishuAuthContext, forceRefresh = false): Promise<string> {
  const { appId, appSecret, domain } = getAppCredentials(ctx);
  const cacheKey = `${domain}::${appId}`;
  if (!forceRefresh) {
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() + 120_000) {
      return cached.token;
    }
  }
  const response = await fetch(`${domain}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const data = await response.json() as { code?: number; msg?: string; tenant_access_token?: string; expire?: number };
  if (!response.ok || (data.code !== undefined && data.code !== 0) || !data.tenant_access_token) {
    throw new Error(`获取飞书 tenant_access_token 失败：${data.msg || response.statusText}`);
  }
  const expireSec = typeof data.expire === "number" && data.expire > 60 ? data.expire : 7200;
  tokenCache.set(cacheKey, {
    token: data.tenant_access_token,
    expiresAt: Date.now() + expireSec * 1000,
  });
  return data.tenant_access_token;
}

function isRetryableFeishuAuthCode(code: unknown): boolean {
  return code === 230027 || code === 99991672 || code === 99991663 || code === 99991661;
}

function extractFeishuText(messageType: string, rawContent: string, mentions: ExternalMention[]): string {
  let text = "";
  try {
    const parsed = JSON.parse(rawContent) as Record<string, unknown>;
    if (messageType === "text" && typeof parsed.text === "string") {
      text = parsed.text;
    } else if (messageType === "image") {
      text = "[图片]";
    } else if (messageType === "file") {
      const fileName = typeof parsed.file_name === "string" ? parsed.file_name.trim() : "";
      text = fileName ? `[文件: ${fileName}]` : "[文件]";
    } else if (messageType === "audio") {
      text = "[语音]";
    } else if (messageType === "post") {
      // Flatten rich-text post paragraphs into plain readable text
      const langBlock = (parsed.zh_cn ?? parsed.en_us ?? parsed) as {
        title?: string;
        content?: Array<Array<{ tag?: string; text?: string; user_name?: string; href?: string; image_key?: string }>>;
      };
      const lines: string[] = [];
      if (typeof langBlock?.title === "string" && langBlock.title.trim()) {
        lines.push(langBlock.title.trim());
      }
      if (Array.isArray(langBlock?.content)) {
        for (const para of langBlock.content) {
          if (!Array.isArray(para)) continue;
          const line = para.map((el) => {
            if (el.tag === "at") return `@${el.user_name || "用户"}`;
            if (el.tag === "a" && el.href) return `${el.text || el.href} (${el.href})`;
            if (el.tag === "img") return "[图片]";
            return el.text ?? "";
          }).join("");
          if (line.trim()) lines.push(line);
        }
      }
      text = lines.join("\n");
    } else if (typeof parsed.text === "string") {
      text = parsed.text;
    } else {
      text = `[${messageType}] ${rawContent.slice(0, 400)}`;
    }
  } catch {
    text = rawContent;
  }

  for (const mention of mentions) {
    if (mention.key && mention.name) {
      text = text.replaceAll(mention.key, `@${mention.name}`);
    }
  }
  return text.trim();
}

function extractFeishuAttachments(messageType: string, rawContent: string, messageId: string): InboundAttachment[] {
  const attachments: InboundAttachment[] = [];
  try {
    const parsed = JSON.parse(rawContent) as Record<string, unknown>;
    if (messageType === "image") {
      const imageKey = typeof parsed.image_key === "string" ? parsed.image_key.trim() : "";
      if (imageKey) {
        attachments.push({
          kind: "image",
          name: "image.png",
          mime: "image/png",
          externalMediaKey: imageKey,
          messageId,
          metadata: { resourceType: "image" },
        });
      }
    } else if (messageType === "file") {
      const fileKey = typeof parsed.file_key === "string" ? parsed.file_key.trim() : "";
      const fileName = typeof parsed.file_name === "string" ? parsed.file_name.trim() : "";
      if (fileKey) {
        attachments.push({
          kind: "file",
          ...(fileName ? { name: fileName } : { name: "feishu-file" }),
          externalMediaKey: fileKey,
          messageId,
          metadata: { resourceType: "file" },
        });
      }
    } else if (messageType === "audio") {
      const fileKey = typeof parsed.file_key === "string" ? parsed.file_key.trim() : "";
      if (fileKey) {
        attachments.push({
          kind: "audio",
          name: "audio.opus",
          mime: "audio/opus",
          externalMediaKey: fileKey,
          messageId,
          metadata: { resourceType: "file" },
        });
      }
    } else if (messageType === "post") {
      const langBlock = (parsed.zh_cn ?? parsed.en_us ?? parsed) as {
        content?: Array<Array<{ tag?: string; image_key?: string }>>;
      };
      if (Array.isArray(langBlock?.content)) {
        const seen = new Set<string>();
        for (const para of langBlock.content) {
          if (!Array.isArray(para)) continue;
          for (const el of para) {
            if (el?.tag !== "img") continue;
            const imageKey = typeof el.image_key === "string" ? el.image_key.trim() : "";
            if (!imageKey || seen.has(imageKey)) continue;
            seen.add(imageKey);
            attachments.push({
              kind: "image",
              name: "image.png",
              mime: "image/png",
              externalMediaKey: imageKey,
              messageId,
              metadata: { resourceType: "image" },
            });
          }
        }
      }
    }
  } catch {
    // Ignore unparseable content
  }
  return attachments;
}

function extractFeishuPostAtMentions(rawContent: string): Array<{ openId?: string; name?: string; isAll: boolean }> {
  try {
    const parsed = JSON.parse(rawContent) as Record<string, unknown>;
    const langBlock = (parsed.zh_cn ?? parsed.en_us ?? parsed) as {
      content?: Array<Array<{ tag?: string; user_id?: string; user_name?: string }>>;
    };
    if (!Array.isArray(langBlock?.content)) return [];
    const found: Array<{ openId?: string; name?: string; isAll: boolean }> = [];
    for (const para of langBlock.content) {
      if (!Array.isArray(para)) continue;
      for (const el of para) {
        if (!el || el.tag !== "at") continue;
        const rawId = typeof el.user_id === "string" && el.user_id.trim() ? el.user_id.trim() : undefined;
        const name = typeof el.user_name === "string" && el.user_name.trim() ? el.user_name.trim() : undefined;
        const isAll = rawId === "all";
        found.push({
          ...(rawId && !isAll ? { openId: rawId } : {}),
          ...(name ? { name } : {}),
          isAll,
        });
      }
    }
    return found;
  } catch {
    return [];
  }
}

export function parseFeishuReceiveEvent(
  endpointId: string,
  botOpenId: string | undefined,
  envelope: Record<string, unknown>,
  botName?: string,
): NormalizedInboundEvent | null {
  const header = (envelope.header ?? {}) as Record<string, unknown>;
  const eventType = String(header.event_type ?? "");
  if (eventType !== "im.message.receive_v1") return null;

  const event = (envelope.event ?? {}) as Record<string, unknown>;
  const sender = (event.sender ?? {}) as Record<string, unknown>;
  const senderIds = (sender.sender_id ?? {}) as Record<string, unknown>;
  const message = (event.message ?? {}) as Record<string, unknown>;
  const chatId = String(message.chat_id ?? "").trim();
  const messageId = String(message.message_id ?? "").trim();
  if (!chatId || !messageId) return null;

  const normalizedBotName = botName?.trim().toLowerCase();
  const matchesSelf = (openId?: string, name?: string) => Boolean(
    (botOpenId && openId && openId === botOpenId)
    || (!botOpenId && normalizedBotName && name && name.trim().toLowerCase() === normalizedBotName),
  );

  const chatType = String(message.chat_type ?? "group");
  const rawMentions = Array.isArray(message.mentions) ? message.mentions as Record<string, unknown>[] : [];
  const mentions: ExternalMention[] = rawMentions.map((m) => {
    const id = (m.id ?? {}) as Record<string, unknown>;
    const openId = typeof id.open_id === "string" ? id.open_id : undefined;
    const key = typeof m.key === "string" ? m.key : undefined;
    const name = typeof m.name === "string" ? m.name : undefined;
    const isAll = key === "@_all" || openId === "all";
    const isBotSelf = !isAll && matchesSelf(openId, name);
    return {
      ...(openId ? { openId } : {}),
      ...(typeof id.union_id === "string" ? { unionId: id.union_id } : {}),
      ...(typeof id.user_id === "string" ? { userId: id.user_id } : {}),
      ...(name ? { name } : {}),
      ...(key ? { key } : {}),
      isBotSelf,
      isAll,
    };
  });

  const rawContent = typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? {});
  const messageType = String(message.message_type ?? "text");

  // Feishu rich-text ("post") messages may put @mentions only inside content[].tag="at" without populating message.mentions
  if (messageType === "post") {
    const seenOpenIds = new Set(mentions.map((m) => m.openId).filter((v): v is string => Boolean(v)));
    for (const postAt of extractFeishuPostAtMentions(rawContent)) {
      if (postAt.openId && seenOpenIds.has(postAt.openId)) continue;
      if (postAt.openId) seenOpenIds.add(postAt.openId);
      const isBotSelf = !postAt.isAll && matchesSelf(postAt.openId, postAt.name);
      mentions.push({
        ...(postAt.openId ? { openId: postAt.openId } : {}),
        ...(postAt.name ? { name: postAt.name } : {}),
        isBotSelf,
        isAll: postAt.isAll,
      });
    }
  }

  const mentionsBotSelf = mentions.some((m) => m.isBotSelf)
    || (chatType === "p2p");
  const mentionsAll = mentions.some((m) => m.isAll);

  const text = extractFeishuText(messageType, rawContent, mentions);
  const attachments = extractFeishuAttachments(messageType, rawContent, messageId);

  const senderOpenId = typeof senderIds.open_id === "string" ? senderIds.open_id : undefined;
  const senderUnionId = typeof senderIds.union_id === "string" ? senderIds.union_id : undefined;
  const senderUserId = typeof senderIds.user_id === "string" ? senderIds.user_id : undefined;
  const senderType = sender.sender_type === "app" ? "bot" : "user";
  const feishuThreadId = typeof message.thread_id === "string" && message.thread_id.trim()
    ? message.thread_id.trim()
    : undefined;
  const rootMessageId = typeof message.root_id === "string" && message.root_id.trim()
    ? message.root_id.trim()
    : undefined;
  const parentMessageId = typeof message.parent_id === "string" && message.parent_id.trim()
    ? message.parent_id.trim()
    : undefined;
  const threadId = feishuThreadId ?? rootMessageId;

  const createTimeNum = Number(message.create_time ?? Date.now());
  const timestamp = Number.isFinite(createTimeNum) && createTimeNum > 0
    ? (createTimeNum < 1e12 ? createTimeNum * 1000 : createTimeNum)
    : Date.now();

  return {
    externalEventId: String(header.event_id ?? messageId),
    externalMessageId: messageId,
    platform: "feishu",
    endpointId,
    sourceKind: chatType === "p2p" ? "peer_dm" : "group",
    externalChatId: chatId,
    ...(threadId ? { externalThreadId: threadId } : {}),
    ...(rootMessageId ? { rootMessageId } : {}),
    ...(parentMessageId ? { parentMessageId } : {}),
    ...(senderOpenId ? { senderOpenId } : {}),
    ...(senderUnionId ? { senderCanonicalId: senderUnionId } : {}),
    ...(senderUserId ? { senderUserId } : {}),
    senderType,
    text,
    ...(attachments.length > 0 ? { attachments } : {}),
    rawContent: envelope,
    mentions,
    mentionsBotSelf,
    mentionsAll,
    replyContext: {
      chatId,
      messageId,
      chatType,
      ...(threadId ? { threadId } : {}),
      ...(rootMessageId ? { rootId: rootMessageId } : {}),
      ...(parentMessageId ? { parentId: parentMessageId } : {}),
      ...(feishuThreadId ? { feishuThreadId, inThread: true } : {}),
    },
    timestamp,
  };
}

/**
 * Parses a single message item returned by Feishu REST APIs
 * (`GET /open-apis/im/v1/messages/:message_id` or `GET /open-apis/im/v1/messages?container_id_type=thread`).
 */
export function parseFeishuRestMessageItem(item: Record<string, unknown>): FetchedExternalMessage | null {
  if (!item || item.deleted === true) return null;
  const messageId = typeof item.message_id === "string" ? item.message_id.trim() : "";
  if (!messageId) return null;

  const msgType = String(item.msg_type ?? item.message_type ?? "text");
  const body = (item.body && typeof item.body === "object" ? item.body : {}) as Record<string, unknown>;
  const rawContent = typeof body.content === "string"
    ? body.content
    : (typeof item.content === "string" ? item.content : JSON.stringify(body.content ?? item.content ?? {}));

  const rawMentions = Array.isArray(item.mentions) ? item.mentions as Record<string, unknown>[] : [];
  const mentions: ExternalMention[] = rawMentions.map((m) => {
    const idField = m.id;
    const idObj = idField && typeof idField === "object" ? idField as Record<string, unknown> : undefined;
    const openId = typeof idField === "string"
      ? idField
      : (typeof idObj?.open_id === "string" ? idObj.open_id : undefined);
    const key = typeof m.key === "string" ? m.key : undefined;
    const name = typeof m.name === "string" ? m.name : undefined;
    const isAll = key === "@_all" || openId === "all";
    return {
      ...(openId ? { openId } : {}),
      ...(name ? { name } : {}),
      ...(key ? { key } : {}),
      isBotSelf: false,
      isAll,
    };
  });

  const text = extractFeishuText(msgType, rawContent, mentions);
  const attachments = extractFeishuAttachments(msgType, rawContent, messageId);

  const sender = (item.sender && typeof item.sender === "object" ? item.sender : {}) as Record<string, unknown>;
  const senderType = sender.sender_type === "app" ? "bot" : "user";
  const senderIdRaw = typeof sender.id === "string" && sender.id.trim() ? sender.id.trim() : undefined;
  const senderIdType = typeof sender.id_type === "string" ? sender.id_type : "";
  const senderOpenId = senderIdRaw && (!senderIdType || senderIdType === "open_id") ? senderIdRaw : undefined;

  const externalChatId = typeof item.chat_id === "string" && item.chat_id.trim() ? item.chat_id.trim() : undefined;
  const feishuThreadId = typeof item.thread_id === "string" && item.thread_id.trim() ? item.thread_id.trim() : undefined;
  const rootMessageId = typeof item.root_id === "string" && item.root_id.trim() ? item.root_id.trim() : undefined;
  const parentMessageId = typeof item.parent_id === "string" && item.parent_id.trim() ? item.parent_id.trim() : undefined;
  const externalThreadId = feishuThreadId ?? rootMessageId;

  const createTimeNum = Number(item.create_time ?? Date.now());
  const timestamp = Number.isFinite(createTimeNum) && createTimeNum > 0
    ? (createTimeNum < 1e12 ? createTimeNum * 1000 : createTimeNum)
    : Date.now();

  return {
    externalMessageId: messageId,
    ...(externalChatId ? { externalChatId } : {}),
    ...(externalThreadId ? { externalThreadId } : {}),
    ...(rootMessageId ? { rootMessageId } : {}),
    ...(parentMessageId ? { parentMessageId } : {}),
    ...(senderOpenId ? { senderOpenId } : {}),
    senderType,
    text,
    ...(attachments.length > 0 ? { attachments } : {}),
    timestamp,
  };
}

function pickFeishuI18nName(name: unknown, i18nNames: unknown): string | undefined {
  if (typeof name === "string" && name.trim()) return name.trim();
  if (i18nNames && typeof i18nNames === "object") {
    const rec = i18nNames as Record<string, unknown>;
    for (const key of ["zh_cn", "en_us", "ja_jp"]) {
      if (typeof rec[key] === "string" && (rec[key] as string).trim()) {
        return (rec[key] as string).trim();
      }
    }
  }
  return undefined;
}

/**
 * Parses Feishu group membership / metadata lifecycle events so newly joined or renamed
 * groups register immediately in Keyline without waiting for the first message.
 */
export function parseFeishuChatMembershipEvent(
  envelope: Record<string, unknown>,
): DiscoveredExternalChat | null {
  const header = (envelope.header ?? {}) as Record<string, unknown>;
  const eventType = String(header.event_type ?? "");
  const event = (envelope.event ?? {}) as Record<string, unknown>;

  if (eventType === "im.chat.member.bot.added_v1") {
    const chatId = String(event.chat_id ?? "").trim();
    if (!chatId) return null;
    const title = pickFeishuI18nName(event.name, event.i18n_names);
    return {
      externalChatId: chatId,
      ...(title ? { title } : {}),
      sourceKind: "group",
      metadata: {
        chatId,
        chatType: "group",
        ...(typeof event.external === "boolean" ? { external: event.external } : {}),
      },
    };
  }

  if (eventType === "im.chat.updated_v1") {
    const chatId = String(event.chat_id ?? "").trim();
    if (!chatId) return null;
    const after = (event.after_change ?? {}) as Record<string, unknown>;
    const title = pickFeishuI18nName(after.name ?? event.name, after.i18n_names ?? event.i18n_names);
    if (!title) return null;
    return {
      externalChatId: chatId,
      title,
      sourceKind: "group",
      metadata: {
        chatId,
        chatType: "group",
      },
    };
  }

  return null;
}

const FEISHU_META_CACHE_TTL_MS = 10 * 60 * 1000;
const FEISHU_META_MISS_TTL_MS = 5 * 60 * 1000;
const feishuChatTitleCache = new Map<string, { value: string | null; expiresAt: number }>();
const feishuUserNameCache = new Map<string, { value: string | null; expiresAt: number }>();
const feishuMemberSyncCache = new Map<string, number>();

async function fetchFeishuJsonWithTimeout(url: string, token: string, timeoutMs = 2_000): Promise<Record<string, unknown> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json() as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFeishuJsonWithTokenRetry(
  ctx: ConnectorPluginContext,
  url: string,
  timeoutMs = 4_000,
): Promise<{ data: Record<string, unknown> | null; token: string }> {
  const callOnce = async (token: string): Promise<{ ok: boolean; data: Record<string, unknown> | null }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: { authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      const parsed = await res.json().catch(() => null) as Record<string, unknown> | null;
      return { ok: res.ok, data: parsed };
    } catch {
      return { ok: false, data: null };
    } finally {
      clearTimeout(timer);
    }
  };

  let token = await fetchTenantAccessToken(ctx);
  let attempt = await callOnce(token);
  if ((!attempt.ok || (attempt.data && attempt.data.code !== undefined && attempt.data.code !== 0))
    && isRetryableFeishuAuthCode(attempt.data?.code)) {
    invalidateTenantAccessToken(ctx);
    token = await fetchTenantAccessToken(ctx, true);
    attempt = await callOnce(token);
  }
  if (!attempt.ok && !(attempt.data && attempt.data.code === 0)) {
    return { data: null, token };
  }
  return { data: attempt.data, token };
}

async function resolveFeishuChatName(
  ctx: ConnectorPluginContext,
  domain: string,
  token: string,
  chatId: string,
): Promise<string | undefined> {
  const cacheKey = `${ctx.endpoint.id}:${chatId}`;
  const now = Date.now();
  const cached = feishuChatTitleCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value ?? undefined;
  }
  const data = await fetchFeishuJsonWithTimeout(
    `${domain}/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`,
    token,
  );
  const directOk = data && (data.code === undefined || data.code === 0);
  let name = directOk && typeof (data?.data as { name?: unknown } | undefined)?.name === "string"
    ? (data!.data as { name: string }).name.trim()
    : "";

  // Fallback: list chats the bot belongs to (succeeds with im:chat:readonly even if
  // direct single-chat lookup is rejected or omits name, and warms cache for sibling chats).
  if (!name) {
    const listData = await fetchFeishuJsonWithTimeout(
      `${domain}/open-apis/im/v1/chats?page_size=100`,
      token,
      3_000,
    );
    const items = (listData?.data as { items?: Array<{ chat_id?: string; name?: string }> } | undefined)?.items;
    if (Array.isArray(items)) {
      for (const item of items) {
        const cid = typeof item.chat_id === "string" ? item.chat_id.trim() : "";
        const cname = typeof item.name === "string" ? item.name.trim() : "";
        if (cid && cname) {
          feishuChatTitleCache.set(`${ctx.endpoint.id}:${cid}`, {
            value: cname,
            expiresAt: now + FEISHU_META_CACHE_TTL_MS,
          });
          if (cid === chatId) name = cname;
        }
      }
    }
  }

  feishuChatTitleCache.set(cacheKey, {
    value: name || null,
    expiresAt: now + (name ? FEISHU_META_CACHE_TTL_MS : FEISHU_META_MISS_TTL_MS),
  });
  return name || undefined;
}

async function resolveFeishuSenderName(
  ctx: ConnectorPluginContext,
  domain: string,
  token: string,
  chatId: string,
  sourceKind: NormalizedInboundEvent["sourceKind"],
  senderOpenId: string,
): Promise<string | undefined> {
  const userKey = `${ctx.endpoint.id}:${senderOpenId}`;
  const now = Date.now();
  const cached = feishuUserNameCache.get(userKey);
  if (cached && cached.expiresAt > now) {
    return cached.value ?? undefined;
  }

  // For group chats, prime the cache for all members in one call using im:chat:readonly.
  if (sourceKind === "group") {
    const syncKey = `${ctx.endpoint.id}:${chatId}`;
    const lastSync = feishuMemberSyncCache.get(syncKey) ?? 0;
    if (lastSync <= now) {
      feishuMemberSyncCache.set(syncKey, now + FEISHU_META_CACHE_TTL_MS);
      const data = await fetchFeishuJsonWithTimeout(
        `${domain}/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members?member_id_type=open_id&page_size=100`,
        token,
      );
      const items = (data?.data as { items?: Array<{ member_id?: string; name?: string }> } | undefined)?.items;
      if (Array.isArray(items)) {
        for (const item of items) {
          if (item.member_id && item.name?.trim()) {
            feishuUserNameCache.set(`${ctx.endpoint.id}:${item.member_id}`, {
              value: item.name.trim(),
              expiresAt: now + FEISHU_META_CACHE_TTL_MS,
            });
          }
        }
      }
      const populated = feishuUserNameCache.get(userKey);
      if (populated && populated.value) return populated.value;
    }
  }

  // Fallback to contact user lookup if permitted.
  const userData = await fetchFeishuJsonWithTimeout(
    `${domain}/open-apis/contact/v3/users/${encodeURIComponent(senderOpenId)}?user_id_type=open_id`,
    token,
  );
  const userObj = (userData?.data as { user?: { name?: string; en_name?: string } } | undefined)?.user;
  const resolved = (userObj?.name || userObj?.en_name || "").trim();
  feishuUserNameCache.set(userKey, {
    value: resolved || null,
    expiresAt: now + (resolved ? FEISHU_META_CACHE_TTL_MS : FEISHU_META_MISS_TTL_MS),
  });
  return resolved || undefined;
}

async function enrichFeishuInboundEvent(
  ctx: ConnectorPluginContext,
  event: NormalizedInboundEvent,
): Promise<NormalizedInboundEvent> {
  const needsChatTitle = event.sourceKind === "group" && !event.externalTitle;
  const needsSenderName = event.senderType === "user" && !event.senderName && Boolean(event.senderOpenId);
  if (!needsChatTitle && !needsSenderName) return event;
  try {
    const { domain } = getAppCredentials(ctx);
    const token = await fetchTenantAccessToken(ctx);
    const [chatName, senderName] = await Promise.all([
      needsChatTitle ? resolveFeishuChatName(ctx, domain, token, event.externalChatId) : Promise.resolve(undefined),
      needsSenderName && event.senderOpenId
        ? resolveFeishuSenderName(ctx, domain, token, event.externalChatId, event.sourceKind, event.senderOpenId)
        : Promise.resolve(undefined),
    ]);
    return {
      ...event,
      ...(chatName ? { externalTitle: chatName } : {}),
      ...(senderName ? { senderName } : {}),
    };
  } catch {
    return event;
  }
}

export function parseFeishuCardActionEvent(
  endpointId: string,
  envelope: Record<string, unknown>,
): ConnectorCardActionEvent | null {
  const header = (envelope.header && typeof envelope.header === "object"
    ? envelope.header
    : {}) as Record<string, unknown>;
  const eventType = typeof header.event_type === "string" ? header.event_type : "";
  const isV2Card = eventType === "card.action.trigger";
  const event = (envelope.event && typeof envelope.event === "object"
    ? envelope.event
    : null) as Record<string, unknown> | null;

  // Support standard v2 `card.action.trigger` as well as flat legacy card callbacks
  const actionObj = (event?.action && typeof event.action === "object"
    ? event.action
    : envelope.action && typeof envelope.action === "object"
      ? envelope.action
      : null) as Record<string, unknown> | null;
  if (!actionObj) return null;
  if (!isV2Card && typeof envelope.open_message_id !== "string" && !event) return null;

  const rawValue = actionObj.value;
  let actionValue: Record<string, unknown> | null = null;
  if (rawValue && typeof rawValue === "object" && !Array.isArray(rawValue)) {
    actionValue = rawValue as Record<string, unknown>;
  } else if (typeof rawValue === "string" && rawValue.trim()) {
    try {
      const parsed = JSON.parse(rawValue);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        actionValue = parsed as Record<string, unknown>;
      }
    } catch {
      actionValue = { value: rawValue.trim() };
    }
  }
  if (!actionValue) return null;

  const operator = (event?.operator && typeof event.operator === "object"
    ? event.operator
    : {}) as Record<string, unknown>;
  const context = (event?.context && typeof event.context === "object"
    ? event.context
    : {}) as Record<string, unknown>;

  const operatorOpenId = typeof operator.open_id === "string" && operator.open_id.trim()
    ? operator.open_id.trim()
    : typeof envelope.open_id === "string" && envelope.open_id.trim()
      ? envelope.open_id.trim()
      : undefined;
  const operatorUnionId = typeof operator.union_id === "string" && operator.union_id.trim()
    ? operator.union_id.trim()
    : undefined;
  const operatorUserId = typeof operator.user_id === "string" && operator.user_id.trim()
    ? operator.user_id.trim()
    : typeof envelope.user_id === "string" && envelope.user_id.trim()
      ? envelope.user_id.trim()
      : undefined;
  const externalChatId = typeof context.open_chat_id === "string" && context.open_chat_id.trim()
    ? context.open_chat_id.trim()
    : typeof envelope.open_chat_id === "string" && envelope.open_chat_id.trim()
      ? envelope.open_chat_id.trim()
      : undefined;
  const externalMessageId = typeof context.open_message_id === "string" && context.open_message_id.trim()
    ? context.open_message_id.trim()
    : typeof envelope.open_message_id === "string" && envelope.open_message_id.trim()
      ? envelope.open_message_id.trim()
      : undefined;
  const formValue = actionObj.form_value && typeof actionObj.form_value === "object" && !Array.isArray(actionObj.form_value)
    ? actionObj.form_value as Record<string, unknown>
    : undefined;
  const token = typeof event?.token === "string" && event.token.trim()
    ? event.token.trim()
    : typeof envelope.token === "string" && envelope.token.trim()
      ? envelope.token.trim()
      : undefined;
  const eventId = typeof header.event_id === "string" && header.event_id.trim()
    ? header.event_id.trim()
    : undefined;
  const actionTag = typeof actionObj.tag === "string" && actionObj.tag.trim()
    ? actionObj.tag.trim()
    : undefined;

  return {
    platform: "feishu",
    endpointId,
    ...(eventId ? { eventId } : {}),
    ...(actionTag ? { actionTag } : {}),
    actionValue,
    ...(formValue ? { formValue } : {}),
    ...(operatorOpenId ? { operatorOpenId } : {}),
    ...(operatorUnionId ? { operatorUnionId } : {}),
    ...(operatorUserId ? { operatorUserId } : {}),
    ...(externalChatId ? { externalChatId } : {}),
    ...(externalMessageId ? { externalMessageId } : {}),
    ...(token ? { token } : {}),
    timestamp: Date.now(),
  };
}

export async function downloadFeishuAttachment(
  ctx: FeishuAuthContext,
  attachment: InboundAttachment,
  byteLimit = MAX_CONNECTOR_MEDIA_BYTES,
): Promise<DownloadedAttachment | null> {
  const mediaKey = attachment.externalMediaKey?.trim();
  const messageId = attachment.messageId?.trim();
  if (!mediaKey || !messageId) return null;
  try {
    const { domain } = getAppCredentials(ctx);
    const resourceType = attachment.metadata?.resourceType === "image" || attachment.kind === "image"
      ? "image"
      : "file";
    const resourceUrl = `${domain}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(mediaKey)}?type=${encodeURIComponent(resourceType)}`;
    let token = await fetchTenantAccessToken(ctx);
    let res = await fetch(resourceUrl, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok && (res.status === 400 || res.status === 401 || res.status === 403)) {
      const errPayload = await res.clone().json().catch(() => null) as { code?: unknown } | null;
      if (isRetryableFeishuAuthCode(errPayload?.code) || res.status === 401) {
        invalidateTenantAccessToken(ctx);
        token = await fetchTenantAccessToken(ctx, true);
        res = await fetch(resourceUrl, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(20_000),
        });
      }
    }
    if (!res.ok) return null;
    const buf = await readBoundedResponseBuffer(res, byteLimit);
    if (buf.byteLength === 0) return null;
    const mime = detectMimeFromBuffer(buf, attachment.name, res.headers.get("content-type") ?? undefined, attachment.mime);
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
}

export const feishuPlugin: ConnectorPlugin = {
  remoteCards: {
    approval: buildFeishuApprovalCard,
    handoff: buildFeishuMatterHandoffCard,
    isMessageId: id => !id.startsWith("feishu-"),
  },
  platform: "feishu",
  label: "飞书 / Lark",
  capabilities: {
    ingestion: ["push_ws"],
    identities: ["bot", "user_oauth"],
    outbound: {
      canReply: true,
      canSendProactive: true,
      supportsThreads: true,
      supportsInteractiveCard: true,
      maxTextChars: 3_600,
    },
  },

  async verify(ctx: ConnectorPluginContext): Promise<ConnectorVerifyResult> {
    const { appId, domain } = getAppCredentials(ctx);
    const token = await fetchTenantAccessToken(ctx);
    const botRes = await fetch(`${domain}/open-apis/bot/v3/info`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const botData = await botRes.json() as {
      code?: number;
      msg?: string;
      bot?: { open_id?: string; app_name?: string; activate_status?: number };
    };
    if (!botRes.ok || (botData.code !== undefined && botData.code !== 0)) {
      return {
        ok: false,
        message: `飞书机器人校验失败：${botData.msg || botRes.statusText}（请确认已在飞书后台开启「机器人」能力并发布版本）`,
      };
    }
    const botOpenId = botData.bot?.open_id;
    const botName = botData.bot?.app_name;
    return {
      ok: true,
      message: botName ? `飞书机器人「${botName}」连接校验成功` : "飞书机器人连接校验成功",
      externalAppId: appId,
      ...(botOpenId ? { externalActorId: botOpenId } : {}),
      ...(botName ? { externalActorName: botName } : {}),
    };
  },

  async startStream(ctx, emit, signal) {
    const { appId, appSecret, domain } = getAppCredentials(ctx);
    ctx.onStatus?.("connecting");

    const wsConfigRes = await fetch(`${domain}/callback/ws/endpoint`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8", locale: "zh" },
      body: JSON.stringify({ AppID: appId, AppSecret: appSecret }),
      signal,
    });
    const wsConfig = await wsConfigRes.json() as {
      code?: number;
      msg?: string;
      data?: {
        URL?: string;
        ClientConfig?: { PingInterval?: number; ReconnectInterval?: number };
      };
    };
    if (!wsConfigRes.ok || (wsConfig.code !== undefined && wsConfig.code !== 0) || !wsConfig.data?.URL) {
      throw new Error(`获取飞书长连接地址失败：${wsConfig.msg || wsConfigRes.statusText}`);
    }

    const wsUrl = wsConfig.data.URL;
    let pingIntervalMs = Math.max(10_000, (wsConfig.data.ClientConfig?.PingInterval ?? 120) * 1000);
    const parsedUrl = new URL(wsUrl);
    const serviceId = Number(parsedUrl.searchParams.get("service_id") ?? "0") || 0;

    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        resolve();
        return;
      }

      const ws = new WebSocket(wsUrl);
      ws.binaryType = "arraybuffer";
      const assembler = new Pbbp2ChunkAssembler();
      let pingTimer: NodeJS.Timeout | undefined;
      let seqCounter = 1n;
      let settled = false;
      let lastActivityAt = Date.now();

      const cleanup = () => {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = undefined;
        }
        signal.removeEventListener("abort", onAbort);
      };

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve();
      };

      const onAbort = () => {
        try { ws.close(1000, "client shutdown"); } catch { /* ignore */ }
        finish();
      };
      signal.addEventListener("abort", onAbort, { once: true });

      const sendPing = () => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const staleLimitMs = Math.max(45_000, pingIntervalMs * 2.5);
        if (Date.now() - lastActivityAt > staleLimitMs) {
          try { ws.close(4000, "heartbeat timeout"); } catch { /* ignore */ }
          finish(new Error("飞书长连接心跳超时，正在重连。"));
          return;
        }
        const frame: Pbbp2Frame = {
          seqId: seqCounter++,
          logId: 0n,
          service: serviceId,
          method: PBBP2_METHOD_CONTROL,
          headers: [{ key: "type", value: "ping" }],
        };
        try {
          ws.send(encodePbbp2Frame(frame));
        } catch { /* socket close handler will trigger reconnect */ }
      };

      const resetPingLoop = () => {
        if (pingTimer) clearInterval(pingTimer);
        pingTimer = setInterval(sendPing, pingIntervalMs);
      };

      ws.addEventListener("open", () => {
        lastActivityAt = Date.now();
        ctx.onStatus?.("connected");
        sendPing();
        resetPingLoop();
      });

      ws.addEventListener("message", async (msgEvent) => {
        const receivedAt = Date.now();
        lastActivityAt = receivedAt;
        try {
          const bytes = msgEvent.data instanceof ArrayBuffer
            ? new Uint8Array(msgEvent.data)
            : typeof msgEvent.data === "string"
              ? Buffer.from(msgEvent.data, "utf8")
              : new Uint8Array(await (msgEvent.data as Blob).arrayBuffer());
          const frame = decodePbbp2Frame(bytes);
          const msgType = getPbbp2Header(frame, "type");

          if (frame.method === PBBP2_METHOD_CONTROL) {
            if (msgType === "pong" && frame.payload && frame.payload.length > 0) {
              try {
                const cfg = JSON.parse(Buffer.from(frame.payload).toString("utf8")) as { PingInterval?: number };
                if (typeof cfg.PingInterval === "number" && cfg.PingInterval >= 10) {
                  pingIntervalMs = cfg.PingInterval * 1000;
                  resetPingLoop();
                }
              } catch { /* ignore pong payload parse errors */ }
            }
            return;
          }

          if (frame.method === PBBP2_METHOD_DATA) {
            const messageId = getPbbp2Header(frame, "message_id") ?? "";
            const sum = Number(getPbbp2Header(frame, "sum") ?? "1") || 1;
            const seq = Number(getPbbp2Header(frame, "seq") ?? "0") || 0;
            const assembled = assembler.push(messageId, sum, seq, frame.payload ?? new Uint8Array(0));

            const sendAck = (responseObj: { code: number; headers?: Record<string, string>; data?: string }) => {
              const rt = Math.max(1, Date.now() - receivedAt);
              const ackFrame: Pbbp2Frame = {
                seqId: frame.seqId,
                logId: frame.logId,
                service: frame.service,
                method: frame.method,
                headers: [...frame.headers, { key: "biz_rt", value: String(rt) }],
                payload: Buffer.from(JSON.stringify(responseObj), "utf8"),
                ...(frame.logIdNew ? { logIdNew: frame.logIdNew } : {}),
              };
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(encodePbbp2Frame(ackFrame));
              }
            };

            if (!assembled) {
              // Intermediate chunk of a multi-part frame: acknowledge immediately
              sendAck({ code: 200 });
              return;
            }

            if (msgType === "card") {
              let cardResult: ConnectorCardActionResult | void = undefined;
              try {
                const envelope = JSON.parse(Buffer.from(assembled).toString("utf8")) as Record<string, unknown>;
                const cardAction = parseFeishuCardActionEvent(ctx.endpoint.id, envelope);
                if (cardAction && ctx.onCardAction) {
                  cardResult = await Promise.race([
                    Promise.resolve(ctx.onCardAction(cardAction)).catch((err) => {
                      console.error("[feishu-plugin] onCardAction failed:", err);
                      return { toast: { type: "error" as const, content: "处理失败，请在桌面端查看" } };
                    }),
                    new Promise<ConnectorCardActionResult>((resolveTimeout) => {
                      setTimeout(() => resolveTimeout({
                        toast: { type: "info", content: "已收到指令，正在处理中…" },
                      }), 2_400);
                    }),
                  ]);
                }
              } catch (err) {
                console.error("[feishu-plugin] card callback parse error:", err);
              }
              if (cardResult && cardResult.toast) {
                sendAck({
                  code: 200,
                  headers: { "content-type": "application/json; charset=utf-8" },
                  data: Buffer.from(JSON.stringify({ toast: cardResult.toast }), "utf8").toString("base64"),
                });
              } else {
                sendAck({ code: 200 });
              }
              return;
            }

            // Standard event frames: acknowledge immediately within Feishu's 3-second SLA
            sendAck({ code: 200 });

            if (msgType === "event") {
              const envelope = JSON.parse(Buffer.from(assembled).toString("utf8")) as Record<string, unknown>;
              const cardActionFallback = parseFeishuCardActionEvent(ctx.endpoint.id, envelope);
              if (cardActionFallback && ctx.onCardAction) {
                void Promise.resolve(ctx.onCardAction(cardActionFallback)).catch((err) => {
                  console.error("[feishu-plugin] fallback onCardAction failed:", err);
                });
                return;
              }
              const normalized = parseFeishuReceiveEvent(
                ctx.endpoint.id,
                ctx.endpoint.externalActorId,
                envelope,
                ctx.endpoint.externalActorName,
              );
              if (normalized) {
                void enrichFeishuInboundEvent(ctx, normalized)
                  .then((enriched) => emit(enriched))
                  .catch((err) => {
                    console.error("[feishu-plugin] handleInboundEvent failed:", err);
                  });
              } else {
                const discovered = parseFeishuChatMembershipEvent(envelope);
                if (discovered) {
                  void (async () => {
                    let chat = discovered;
                    const cacheKey = `${ctx.endpoint.id}:${chat.externalChatId}`;
                    if (chat.title) {
                      feishuChatTitleCache.set(cacheKey, {
                        value: chat.title,
                        expiresAt: Date.now() + FEISHU_META_CACHE_TTL_MS,
                      });
                    } else {
                      try {
                        const { domain } = getAppCredentials(ctx);
                        const token = await fetchTenantAccessToken(ctx);
                        const resolved = await resolveFeishuChatName(ctx, domain, token, chat.externalChatId);
                        if (resolved) chat = { ...chat, title: resolved };
                      } catch {
                        // Best-effort name lookup; register chat even without resolved title
                      }
                    }
                    await ctx.onChatDiscovered?.(chat);
                  })().catch((err) => {
                    console.error("[feishu-plugin] onChatDiscovered failed:", err);
                  });
                }
              }
            }
          }
        } catch (err) {
          console.error("[feishu-plugin] websocket frame error:", err);
        }
      });

      ws.addEventListener("error", () => {
        if (!signal.aborted) {
          finish(new Error("飞书 WebSocket 长连接异常断开。"));
        }
      });

      ws.addEventListener("close", (ev) => {
        if (signal.aborted) {
          finish();
        } else {
          finish(new Error(`飞书长连接关闭 (code=${ev.code}${ev.reason ? `, ${ev.reason}` : ""})`));
        }
      });
    });
  },

  async send(ctx, target: OutboundTarget, message: OutboundMessage) {
    const { domain } = getAppCredentials(ctx);
    const strict = target.strictReply;
    let verifiedThread: string | undefined;
    if (strict) {
      if (strict.platform !== "feishu" || !strict.requestId || !target.replyToMessageId ||
          target.replyMode !== "reply_in_thread" || message.format !== "text" ||
          !message.text.trim() || message.text.length > 3600 || message.attachments?.length ||
          message.mentions?.length || message.cardPayload) {
        throw new Error("请指定原话题，单次确认只发送一条不超过 3600 字的纯文本回复。");
      }
      const origin = await feishuPlugin.fetchMessage!(ctx, target.replyToMessageId);
      if (!origin || origin.externalMessageId !== target.replyToMessageId ||
          origin.externalChatId !== target.externalChatId ||
          (target.externalThreadId && origin.externalThreadId !== target.externalThreadId &&
            origin.rootMessageId !== target.externalThreadId)) {
        throw new Error("原话题已不可用或目标发生变化。未发送，回复草稿保留在本次请求中。");
      }
      verifiedThread = origin.externalThreadId;
    }
    const token = await fetchTenantAccessToken(ctx);
    const hasText = Boolean(message.text?.trim());
    const outboundAttachments = (message.attachments ?? []).slice(0, MAX_CONNECTOR_ATTACHMENTS_PER_MESSAGE);
    const payloads = strict ? [{ msg_type:"text", content:JSON.stringify({ text:message.text }) }]
      : hasText || outboundAttachments.length === 0 ? renderFeishuPayloads(message) : [];
    let lastMessageId = "";
    let chunksSent = 0;

    const resolvedMode: ConnectorReplyMode = target.replyMode
      ?? (target.replyToMessageId
        ? (isExternalMessageInThread(target) ? "reply_in_thread" : "reply_message")
        : "new_topic");
    let threadFallbackToFlat = false;

    const deliverPayload = async (
      payload: { msg_type: string; content: string; fallbackText?: string },
      index: number,
    ): Promise<string | undefined> => {
      const postPayload = async (
        mode: "chat" | "reply" | "thread",
        override?: { msg_type: string; content: string },
      ) => {
        const effective = override ?? payload;
        const asReply = mode === "reply" || mode === "thread";
        const url = asReply
          ? `${domain}/open-apis/im/v1/messages/${encodeURIComponent(target.replyToMessageId!)}/reply`
          : `${domain}/open-apis/im/v1/messages?receive_id_type=chat_id`;
        const body = asReply
          ? {
              msg_type: effective.msg_type,
              content: effective.content,
              ...(mode === "thread" ? { reply_in_thread: true } : {}),
              ...(strict ? { uuid: strict.requestId } : {}),
            }
          : { receive_id: target.externalChatId, msg_type: effective.msg_type, content: effective.content };
        strict?.beforeDispatch?.();
        const res = await fetch(url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json; charset=utf-8",
          },
          body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => ({})) as { code?: number; msg?: string; data?: { message_id?: string } };
        return { ok: res.ok && (data.code === undefined || data.code === 0), statusText: res.statusText, data };
      };

      const hasReplyTarget = Boolean(target.replyToMessageId);
      const primaryMode: "chat" | "reply" | "thread" = resolvedMode === "new_topic" || !hasReplyTarget
        ? "chat"
        : resolvedMode === "reply_in_thread" && !threadFallbackToFlat
          ? "thread"
          : (index === 0 ? "reply" : "chat");

      const isAuthOrPermissionError = (code?: number) => typeof code === "number"
        && (code >= 99991400 && code <= 99991700);

      const attemptWithFallbackModes = async (override?: { msg_type: string; content: string }) => {
        let sent = await postPayload(primaryMode, override);
        if (strict) return sent;
        // If replying in thread fails (e.g. chat/message doesn't support threads), fall back to flat quote-reply first
        if (!sent.ok && primaryMode === "thread" && !isAuthOrPermissionError(sent.data.code)) {
          threadFallbackToFlat = true;
          sent = await postPayload(index === 0 ? "reply" : "chat", override);
        }
        // If replying to a specific message fails (e.g. recalled/deleted while generating), fall back once to sending to the chat directly
        if (!sent.ok && primaryMode !== "chat" && target.externalChatId && !isAuthOrPermissionError(sent.data.code)) {
          sent = await postPayload("chat", override);
        }
        return sent;
      };

      const prevThreadFallback = threadFallbackToFlat;
      let sent = await attemptWithFallbackModes();
      // If Feishu rejects post/interactive formatting (e.g. strict syntax or size edge case), fall back to plain text so no reply is lost
      if (!strict && !sent.ok && payload.msg_type !== "text" && payload.fallbackText && !isAuthOrPermissionError(sent.data.code)) {
        threadFallbackToFlat = prevThreadFallback;
        sent = await attemptWithFallbackModes({
          msg_type: "text",
          content: JSON.stringify({ text: payload.fallbackText }),
        });
      }
      if (!sent.ok) {
        if (strict) throw new Error("原话题投递失败，未改发其他位置。请核对原消息，草稿已保留。");
        throw new Error(`飞书发送消息失败：${sent.data.msg || sent.statusText}`);
      }
      return sent.data.data?.message_id;
    };

    for (let i = 0; i < payloads.length; i += 1) {
      const msgId = await deliverPayload(payloads[i]!, i);
      if (msgId) lastMessageId = msgId;
      chunksSent += 1;
    }

    let lastAttachmentError: unknown;
    for (let i = 0; i < outboundAttachments.length; i += 1) {
      const att: OutboundAttachment = outboundAttachments[i]!;
      if (!att.base64) continue;
      try {
        const bytes = Buffer.from(att.base64, "base64");
        if (bytes.byteLength === 0 || bytes.byteLength > MAX_CONNECTOR_MEDIA_BYTES) continue;
        const isRasterImage = (att.kind === "image" || /^image\//i.test(att.mime)) && !/svg/i.test(att.mime);
        const fileName = att.name || (isRasterImage ? "image.png" : "attachment.bin");
        if (isRasterImage) {
          const form = new FormData();
          form.append("image_type", "message");
          form.append("image", new Blob([bytes], { type: att.mime || "image/png" }), fileName);
          const uploadRes = await fetch(`${domain}/open-apis/im/v1/images`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
            body: form,
            signal: AbortSignal.timeout(25_000),
          });
          const uploadData = await uploadRes.json().catch(() => ({})) as {
            code?: number;
            msg?: string;
            data?: { image_key?: string };
          };
          const imageKey = uploadData.data?.image_key?.trim();
          if (!uploadRes.ok || (uploadData.code !== undefined && uploadData.code !== 0) || !imageKey) {
            throw new Error(`飞书上传图片失败：${uploadData.msg || uploadRes.statusText}`);
          }
          const msgId = await deliverPayload(
            { msg_type: "image", content: JSON.stringify({ image_key: imageKey }) },
            payloads.length + i,
          );
          if (msgId) lastMessageId = msgId;
          chunksSent += 1;
        } else {
          const form = new FormData();
          form.append("file_type", "stream");
          form.append("file_name", fileName);
          form.append("file", new Blob([bytes], { type: att.mime || "application/octet-stream" }), fileName);
          const uploadRes = await fetch(`${domain}/open-apis/im/v1/files`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
            body: form,
            signal: AbortSignal.timeout(25_000),
          });
          const uploadData = await uploadRes.json().catch(() => ({})) as {
            code?: number;
            msg?: string;
            data?: { file_key?: string };
          };
          const fileKey = uploadData.data?.file_key?.trim();
          if (!uploadRes.ok || (uploadData.code !== undefined && uploadData.code !== 0) || !fileKey) {
            throw new Error(`飞书上传文件失败：${uploadData.msg || uploadRes.statusText}`);
          }
          const msgId = await deliverPayload(
            { msg_type: "file", content: JSON.stringify({ file_key: fileKey }) },
            payloads.length + i,
          );
          if (msgId) lastMessageId = msgId;
          chunksSent += 1;
        }
      } catch (err) {
        lastAttachmentError = err;
        console.warn("[feishu-plugin] outbound attachment delivery skipped:", err);
      }
    }

    if (chunksSent === 0 && lastAttachmentError) {
      throw lastAttachmentError;
    }

    if (strict) {
      if (!lastMessageId) throw new Error("飞书未返回消息编号，请先核对原话题，切勿重发。");
      const saved = await feishuPlugin.fetchMessage!(ctx, lastMessageId);
      const targetId = target.replyToMessageId!;
      // The legacy parser can fall back to root_id for quoted messages.
      // A plain quote in the group must not count as a verified topic reply.
      const sameTopic = saved?.externalThreadId?.startsWith("omt_") && (verifiedThread
        ? saved.externalThreadId === verifiedThread || saved.rootMessageId === verifiedThread
        : saved.parentMessageId === targetId || saved.rootMessageId === targetId);
      if (!saved || saved.externalMessageId !== lastMessageId || saved.externalChatId !== target.externalChatId ||
          !sameTopic || (saved.parentMessageId && saved.parentMessageId !== targetId) ||
          saved.text.trim() !== message.text.trim()) {
        throw new Error(`无法核实消息 ${lastMessageId} 已投递到原话题，请先核对，切勿重发。`);
      }
    }
    return { externalMessageId: lastMessageId || `feishu-${Date.now()}`, chunksSent };
  },

  async updateMessage(ctx: ConnectorPluginContext, externalMessageId: string, message: OutboundMessage) {
    const cleanId = externalMessageId.trim();
    if (!cleanId) return;
    const { domain } = getAppCredentials(ctx);
    const token = await fetchTenantAccessToken(ctx);
    const payloads = renderFeishuPayloads(message);
    const first = payloads[0];
    if (!first) return;
    const res = await fetch(`${domain}/open-apis/im/v1/messages/${encodeURIComponent(cleanId)}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({ content: first.content }),
      signal: AbortSignal.timeout(10_000),
    });
    const data = await res.json().catch(() => ({})) as { code?: number; msg?: string };
    if (!res.ok || (data.code !== undefined && data.code !== 0)) {
      throw new Error(`飞书更新交互卡片失败：${data.msg || res.statusText}`);
    }
  },

  downloadAttachment(ctx,attachment) {
    return downloadFeishuAttachment(ctx,attachment);
  },

  async fetchMessage(ctx, externalMessageId, options) {
    const cleanId = externalMessageId.trim();
    if (!cleanId) return null;
    try {
      const { domain } = getAppCredentials(ctx);
      const { data, token } = await fetchFeishuJsonWithTokenRetry(
        ctx,
        `${domain}/open-apis/im/v1/messages/${encodeURIComponent(cleanId)}`,
        4_000,
      );
      if (!data || (data.code !== undefined && data.code !== 0)) return null;
      const items = (data.data as { items?: Record<string, unknown>[] } | undefined)?.items;
      if (!Array.isArray(items) || items.length === 0) return null;
      const parsed = parseFeishuRestMessageItem(items[0]!);
      if (!parsed) return null;
      const chatId = parsed.externalChatId || options?.externalChatId || "";
      if (parsed.senderType === "user" && parsed.senderOpenId && chatId) {
        const senderName = await resolveFeishuSenderName(
          ctx,
          domain,
          token,
          chatId,
          options?.sourceKind ?? "group",
          parsed.senderOpenId,
        ).catch(() => undefined);
        if (senderName) parsed.senderName = senderName;
      }
      return parsed;
    } catch {
      return null;
    }
  },

  async fetchThreadMessages(ctx, externalThreadId, options) {
    const cleanThread = externalThreadId.trim();
    if (!cleanThread || !cleanThread.startsWith("omt_")) return [];
    const limit = Math.max(1, Math.min(30, options?.limit ?? 15));
    try {
      const { domain } = getAppCredentials(ctx);
      const qs = new URLSearchParams({
        container_id_type: "thread",
        container_id: cleanThread,
        sort_type: "ByCreateTimeAsc",
        page_size: String(limit),
      });
      const { data, token } = await fetchFeishuJsonWithTokenRetry(
        ctx,
        `${domain}/open-apis/im/v1/messages?${qs.toString()}`,
        4_000,
      );
      if (!data || (data.code !== undefined && data.code !== 0)) return [];
      const rawItems = (data.data as { items?: Record<string, unknown>[] } | undefined)?.items;
      if (!Array.isArray(rawItems) || rawItems.length === 0) return [];
      const parsedItems = rawItems
        .map((item) => parseFeishuRestMessageItem(item))
        .filter((m): m is FetchedExternalMessage => Boolean(m));
      const chatId = parsedItems[0]?.externalChatId || options?.externalChatId || "";
      if (chatId) {
        const distinctUsers = [...new Set(
          parsedItems
            .filter((m) => m.senderType === "user" && m.senderOpenId && !m.senderName)
            .map((m) => m.senderOpenId!),
        )].slice(0, 8);
        if (distinctUsers.length > 0) {
          const names = await Promise.all(
            distinctUsers.map((openId) =>
              resolveFeishuSenderName(ctx, domain, token, chatId, "group", openId).catch(() => undefined),
            ),
          );
          const nameMap = new Map<string, string>();
          distinctUsers.forEach((openId, idx) => {
            if (names[idx]) nameMap.set(openId, names[idx]!);
          });
          for (const msg of parsedItems) {
            if (msg.senderOpenId && !msg.senderName && nameMap.has(msg.senderOpenId)) {
              msg.senderName = nameMap.get(msg.senderOpenId);
            }
          }
        }
      }
      return parsedItems.sort((a, b) => a.timestamp - b.timestamp);
    } catch {
      return [];
    }
  },

  async listChats(ctx) {
    const { domain } = getAppCredentials(ctx);
    const token = await fetchTenantAccessToken(ctx);
    const discovered: DiscoveredExternalChat[] = [];
    const seen = new Set<string>();
    let pageToken = "";
    const MAX_PAGES = 5;

    for (let page = 0; page < MAX_PAGES; page += 1) {
      const qs = new URLSearchParams({ page_size: "100" });
      if (pageToken) qs.set("page_token", pageToken);
      const data = await fetchFeishuJsonWithTimeout(
        `${domain}/open-apis/im/v1/chats?${qs.toString()}`,
        token,
        5_000,
      );
      if (!data || (data.code !== undefined && data.code !== 0)) break;
      const body = data.data as {
        items?: Array<{
          chat_id?: string;
          name?: string;
          description?: string;
          external?: boolean;
          chat_status?: string;
        }>;
        has_more?: boolean;
        page_token?: string;
      } | undefined;
      const items = body?.items;
      if (!Array.isArray(items)) break;

      const now = Date.now();
      for (const item of items) {
        const chatId = typeof item.chat_id === "string" ? item.chat_id.trim() : "";
        if (!chatId || seen.has(chatId)) continue;
        if (item.chat_status === "dissolved") continue;
        seen.add(chatId);
        const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : undefined;
        if (name) {
          feishuChatTitleCache.set(`${ctx.endpoint.id}:${chatId}`, {
            value: name,
            expiresAt: now + FEISHU_META_CACHE_TTL_MS,
          });
        }
        const description = typeof item.description === "string" && item.description.trim()
          ? item.description.trim()
          : undefined;
        discovered.push({
          externalChatId: chatId,
          ...(name ? { title: name } : {}),
          sourceKind: "group",
          metadata: {
            chatId,
            chatType: "group",
            ...(typeof item.external === "boolean" ? { external: item.external } : {}),
            ...(description ? { description } : {}),
          },
        });
      }

      if (!body?.has_more || typeof body.page_token !== "string" || !body.page_token.trim()) {
        break;
      }
      pageToken = body.page_token.trim();
    }

    return discovered;
  },

  async getChatTitle(ctx, externalChatId: string) {
    try {
      const { domain } = getAppCredentials(ctx);
      const token = await fetchTenantAccessToken(ctx);
      return await resolveFeishuChatName(ctx, domain, token, externalChatId);
    } catch {
      return undefined;
    }
  },

  async syncChatMembers(ctx, externalChatId: string) {
    const { domain } = getAppCredentials(ctx);
    const token = await fetchTenantAccessToken(ctx);
    const res = await fetch(
      `${domain}/open-apis/im/v1/chats/${encodeURIComponent(externalChatId)}/members?member_id_type=open_id&page_size=100`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    const data = await res.json() as {
      code?: number;
      data?: {
        items?: Array<{ member_id?: string; name?: string; member_id_type?: string; tenant_key?: string }>;
      };
    };
    if (!res.ok || (data.code !== undefined && data.code !== 0)) return [];
    return (data.data?.items ?? [])
      .filter((item) => typeof item.member_id === "string" && item.member_id.trim())
      .map((item) => ({
        openId: item.member_id!.trim(),
        ...(item.name ? { name: item.name } : {}),
        memberType: item.member_id_type ?? "open_id",
      }));
  },

  async beginTypingIndicator(ctx, target) {
    if (!target.externalMessageId?.trim()) return null;
    try {
      const { domain } = getAppCredentials(ctx);
      const token = await fetchTenantAccessToken(ctx);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4_000);
      try {
        const res = await fetch(
          `${domain}/open-apis/im/v1/messages/${encodeURIComponent(target.externalMessageId)}/reactions`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json; charset=utf-8",
            },
            body: JSON.stringify({
              reaction_type: { emoji_type: "OnIt" },
            }),
            signal: controller.signal,
          },
        );
        const data = await res.json().catch(() => ({})) as {
          code?: number;
          data?: { reaction_id?: string };
        };
        if (!res.ok || (data.code !== undefined && data.code !== 0)) return null;
        const reactionId = typeof data.data?.reaction_id === "string" ? data.data.reaction_id.trim() : "";
        return reactionId || null;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return null;
    }
  },

  async endTypingIndicator(ctx, target) {
    if (!target.externalMessageId?.trim() || !target.handle?.trim()) return;
    try {
      const { domain } = getAppCredentials(ctx);
      const token = await fetchTenantAccessToken(ctx);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4_000);
      try {
        await fetch(
          `${domain}/open-apis/im/v1/messages/${encodeURIComponent(target.externalMessageId)}/reactions/${encodeURIComponent(target.handle)}`,
          {
            method: "DELETE",
            headers: {
              authorization: `Bearer ${token}`,
            },
            signal: controller.signal,
          },
        );
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Non-fatal: e.g. message was recalled or permission unavailable
    }
  },
};
