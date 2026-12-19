import { createHash } from "node:crypto";
import { callFeishuOpenApi, getFeishuAppCredentials, parseStoredUserOAuthState } from "../feishu-workspace.ts";
import type { BundledConnectorContext, PlatformEndpoint } from "../types.ts";
import type { CapabilityInput } from "../../plugins/capability-types.ts";
import { isRecord, requireCapability as check } from "../../plugins/capability-manifest.ts";
import { parseFeishuRestMessageItem } from "./feishu-plugin.ts";

// These are requested only by the separate, explicit IM consent button.
const groupScope = "im:message.group_msg:get_as_user";
const directScope = "im:message.p2p_msg:get_as_user";
export const personalMessageScopes = ["search:message", groupScope, directScope];

interface Origin {
  id: string;
  url?: string;
  chatId?: string | null;
}

/** Use the same search -> mget steps as Lark CLI, with the selected endpoint's
 * OAuth token throughout. A CLI login is not proof of this user's identity. */
export async function readPersonalMessages(
  ctx: BundledConnectorContext,
  input: CapabilityInput,
  origin: Origin | undefined,
  current: () => PlatformEndpoint | undefined,
  beforeDispatch?: () => void,
) {
  const { endpoint } = ctx;
  const { appId } = getFeishuAppCredentials(ctx);
  const grant = endpoint.config.userOAuthGrantId;
  const { authorized, scopes } = parseStoredUserOAuthState(endpoint, ctx.secrets);
  const chatId = origin?.chatId ?? input.chatId;
  if (chatId) check(typeof chatId === "string" && /^oc_[a-zA-Z0-9_-]{1,150}$/.test(chatId), "请指定有效的会话 ID");
  check(appId === endpoint.externalAppId && endpoint.enabled && endpoint.platform === "feishu", "飞书应用与账号不匹配");
  check(authorized && grant && (scopes.includes(groupScope) || scopes.includes(directScope)) &&
    (origin || scopes.includes("search:message")), "请先为本账号单独授权飞书个人消息读取和搜索");
  let verifiedToken: string | undefined;
  const guard = () => {
    beforeDispatch?.();
    const live = current();
    check(live?.enabled && live.platform === "feishu" && live.id === endpoint.id &&
      live.externalAppId === appId && live.config.userOAuthGrantId === grant &&
      live.config.domain === endpoint.config.domain &&
      (!verifiedToken || ctx.secrets.userAccessToken === verifiedToken), "个人身份已变更，请重新核对");
    return live;
  };
  async function read(path: string, body?: Record<string,unknown>) {
    const res = await callFeishuOpenApi(ctx, {
      path, body, method: body ? "POST" : "GET", authMode:"user", beforeDispatch:guard,
      requiredScopes:personalMessageScopes, actionLabel:"读取飞书个人消息",
    });
    if (!res.ok) throw new Error(res.guidance.message);
    check(res.identity === "user" && isRecord(res.data.data), "飞书未返回可核对的个人数据");
    guard();
    return res.data.data;
  }

  // Pin the remote subject to the interactive grant, not to mutable profile
  // labels. This also handles a different account being silently substituted.
  const profile = await read("/open-apis/authen/v1/user_info");
  check(typeof profile.open_id === "string" && profile.open_id &&
    typeof profile.tenant_key === "string" && profile.tenant_key, "无法确认飞书个人身份与租户");
  verifiedToken = ctx.secrets.userAccessToken;
  check(verifiedToken,"飞书个人令牌已失效");
  const subject = createHash("sha256").update(JSON.stringify([appId,profile.tenant_key,profile.open_id])).digest("hex");
  const prior = guard().config.imReadPrincipal;
  if (isRecord(prior) && prior.grant === grant) {
    check(prior.subject === subject, "飞书个人授权与当前工作区或用户不符，请重新授权");
  } else {
    ctx.patchEndpointConfig({ imReadPrincipal:{grant,subject} });
  }

  const page = new URLSearchParams({page_size:"20"});
  if (input.pageToken) page.set("page_token",String(input.pageToken));
  const next = (data: Record<string,unknown>) => data.has_more && typeof data.page_token === "string" ? data.page_token : undefined;
  const search = origin ? undefined : await read("/open-apis/im/v1/messages/search?" + page, {
    query: input.query, ...(chatId ? {filter:{chat_ids:[chatId]}} : {}),
  });
  const hits = search?.items ?? search?.message_ids;
  check(origin || Array.isArray(hits), "飞书搜索结果格式无效");
  const ids = origin ? [origin.id] : (hits as unknown[]).map(hit => {
    const id = isRecord(hit) ? hit.message_id : hit;
    check(typeof id === "string" && /^om_[a-zA-Z0-9_-]{1,150}$/.test(id), "飞书搜索返回无效消息标识");
    return id;
  });
  check(ids.length <= 50,"飞书搜索结果超出单页上限");
  const params = new URLSearchParams();
  for (const id of ids) params.append("message_ids",id);
  const details = ids.length ? await read("/open-apis/im/v1/messages/mget?" + params) : {items:[]};
  check(Array.isArray(details.items), "飞书未返回对应消息");
  const rows = details.items.filter(isRecord).flatMap(item => {
    const msg = parseFeishuRestMessageItem(item);
    if (!msg) return [];
    check(ids.includes(msg.externalMessageId) && msg.externalChatId && (!chatId || msg.externalChatId === chatId),
      "返回消息不属于指定会话或搜索结果");
    return [msg];
  });
  if (!origin) {
    return { title:"飞书消息搜索", data:{
      nextPageToken:search && next(search),
      items:rows.map(msg => ({
        id:msg.externalMessageId,title:msg.senderName || "消息",time:msg.timestamp,
        description:msg.text.slice(0,180),input:{messageId:msg.externalMessageId},
      })),
    }};
  }
  const first = rows[0];
  check(first && rows.length === 1,"原消息已撤回或当前用户无权访问");
  let nextPageToken: string | undefined;
  if (first.externalThreadId?.startsWith("omt_")) {
    page.set("container_id_type","thread");
    page.set("container_id",first.externalThreadId);
    page.set("sort_type","ByCreateTimeAsc");
    const thread = await read("/open-apis/im/v1/messages?" + page);
    check(Array.isArray(thread.items), "话题暂不可用");
    nextPageToken = next(thread);
    for (const item of thread.items.filter(isRecord)) {
      const msg = parseFeishuRestMessageItem(item);
      if (!msg || msg.externalMessageId === first.externalMessageId) continue;
      check(first.externalChatId === msg.externalChatId && first.externalThreadId === msg.externalThreadId,
        "话题会话已变更，请重新选择");
      rows.push(msg);
    }
  }
  return { title:"飞书原消息",url:origin.url,remoteId:origin.id,data:{
    messageId:origin.id,threadId:first.externalThreadId,version:first.timestamp,nextPageToken,
    messages:rows.map(msg => ({
      sender:msg.senderName,time:msg.timestamp,
      text:[msg.text,...(msg.attachments ?? []).map(item => item.name || item.kind)].filter(Boolean).join("  "),
    })),
    text:rows.map(msg => [msg.senderName,msg.text,...(msg.attachments ?? []).map(item => item.name || item.kind)]
      .filter(Boolean).join("  ")).join("\n"),
  }};
}
