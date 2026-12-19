import { createHash } from "node:crypto";
import { downloadFeishuAttachment } from "./feishu-plugin.ts";
import { isDeepStrictEqual } from "node:util";
import type { ConnectorManager } from "../connector-manager.ts";
import { isLarkDomain, parseFeishuResourceRef, readFeishuRecordById, simplifyBitableFieldValue } from "./feishu-workspace.ts";
import { personalMessageScopes, readPersonalMessages } from "./feishu-personal-messages.ts";
import { feishuSkills } from "./feishu-skills.ts";
import { feishuPanel } from "./feishu-panel.ts";
import { feishuSites, threadContent } from "./feishu-im.ts";
import type { CapabilityBinding } from "../../plugins/capability-runtime.ts";
import type { CapabilityAction, CapabilityField, CapabilityInput } from "../../plugins/capability-types.ts";
import { isRecord, requireCapability as check } from "../../plugins/capability-manifest.ts";

export const feishuSlug = "builtin-feishu";

const field = (title:string):CapabilityField => ({type:"string",title});
const ref = field("文档链接或标识");
const table = { urlOrToken:field("多维表格链接或标识"),tableId:field("数据表 ID") };
const auth = ["bot","user"] as const;
const actions: CapabilityAction[] = [];
const hosts = feishuSites;
function add(account:string,id:string,title:string,resource:string,properties:Record<string,CapabilityField>,
             required:string[], resourceKey?:string, risk:CapabilityAction["risk"]="read") {
  actions.push({ id:account+"."+id,title,account,handler:id,risk,resource:account+"."+resource,resourceKey,
    expose:["panel","agent"],inputSchema:{type:"object",properties,required,additionalProperties:false} });
}

add("bot","topics","本机已接收的话题","message",{query:field("群名、关键词或发言人"),pageToken:field("下一页标识")},[]);
add("bot","lookup","从飞书读取消息和话题","message",{messageId:field("飞书消息链接或消息 ID")},["messageId"],"messageId");
add("bot","attachment","读取原消息文本附件（最多 64 KiB）","message",
  {messageId:field("飞书原消息链接或消息 ID"),attachmentId:field("原消息中的附件标识")},["messageId","attachmentId"],"messageId");
add("bot","thread","查看原话题","message",{eventId:field("本地消息 ID"),pageToken:field("更早消息的分页标识")},["eventId"],"eventId");
add("bot","reply","仅回复原话题","message",{eventId:field("本地消息 ID"),text:{...field("回复正文"),maxLength:3600}},["eventId","text"],"eventId","send");
add("user","messages","搜索飞书消息","message",{query:{...field("搜索关键词"),maxLength:200},chatId:field("限制在指定会话 ID"),pageToken:field("下一页标识")},["query"],"chatId");
add("user","lookup","从飞书读取消息和话题","message",{messageId:field("飞书消息链接或消息 ID"),pageToken:field("下一页标识")},["messageId"],"messageId");
add("user","search","平台文档搜索","document",{query:field("搜索关键词")},["query"]);
for (const id of auth) {
  add(id,"read","读取文档","document",{urlOrToken:ref},["urlOrToken"],"urlOrToken");
  add(id,"wiki","浏览知识库","document",{spaceId:field("知识空间 ID"),parentNodeToken:field("上级节点 ID")},[],"spaceId");
  add(id,"drive","浏览云盘","document",{folderToken:field("文件夹标识")},[],"folderToken");
  add(id,"schema","查看表格与字段","table",table,["urlOrToken"],"urlOrToken");
  add(id,"rows","选择表格行","table",{...table, viewId:field("视图 ID"),pageToken:field("下一页标识")},["urlOrToken","tableId"],"urlOrToken");
  add(id,"update","更新表格行","table",{...table, recordId:field("记录 ID"),fields:{type:"object",editor:"fields",title:"修改字段及新值"}},
    ["urlOrToken","tableId","recordId","fields"],"urlOrToken","write");
}

function assertOk<T extends {ok:true}|{ok:false;guidance:{message:string}}>(r:T): asserts r is T & {ok:true} {
  if (!r.ok) throw new Error(r.guidance.message);
}

function platformUrl(raw: string) {
  check(URL.canParse(raw), "请提供有效的飞书链接或标识");
  const url = new URL(raw);
  check(url.protocol === "https:" && !url.username && !url.password && !url.port &&
    hosts.some(host => url.hostname === host || url.hostname.endsWith("." + host)), "链接必须来自飞书或 Lark");
  return url;
}

function messageTarget(raw: string) {
  const url = raw.startsWith("https://") ? platformUrl(raw) : undefined;
  if (url) check(["message_id","chat_id"].every(key => url.searchParams.getAll(key).length <= 1),
    "请提供唯一的消息和会话标识");
  const id = url ? url.searchParams.get("message_id") ?? url.pathname.split("/").at(-1) : raw;
  check(id && /^om_[a-zA-Z0-9_-]{1,150}$/.test(id), "请使用含 message_id 的飞书原消息链接，或填写 om_ 开头的消息 ID");
  return { id, url: url?.href, chatId: url?.searchParams.get("chat_id") };
}

function linkedTarget(raw: string) {
  if (!raw) return {};
  const parsed = parseFeishuResourceRef(raw);
  check(parsed && (parsed.url || !/[?#]/.test(raw)), "请提供飞书链接或完整资源标识");
  if (!parsed.url) return {};
  const params = platformUrl(parsed.url).searchParams;
  for (const key of ["table","view","record"]) {
    check(!params.has(key) || (params.getAll(key).length === 1 &&
      /^[A-Za-z0-9_-]{1,150}$/.test(params.get(key)!)), "链接中的表、视图或记录标识有误");
  }
  const recordId = params.get("record") ?? undefined;
  check(parsed.tableId || (!parsed.viewId && !recordId), "视图或记录链接需包含所属数据表");
  return { tableId: parsed.tableId, viewId: parsed.viewId, recordId };
}

/** Compare explicit parameters with the granted link BEFORE resolving a token or querying a view. */
function validateTarget(action: CapabilityAction, input: CapabilityInput) {
  if (action.handler === "lookup" || action.handler === "attachment") messageTarget(String(input.messageId));
  if (typeof input.urlOrToken !== "string") return;
  const linked = linkedTarget(input.urlOrToken);
  for (const id of ["tableId","viewId","recordId"] as const) {
    const value = input[id];
    if (value === undefined) continue;
    check(typeof value === "string" && /^[a-zA-Z0-9_-]{1,150}$/.test(value), "请填写有效的表、视图或记录标识");
    check(!linked[id] || linked[id] === value, "指定的表、视图或记录与原链接冲突，请重新选择");
  }
  if (linked.recordId) check(["update","rows"].includes(action.handler), "请使用表格行操作读取指定记录，不能扩展至整表");
}

// No media key, direct download URL or user-provided filename is accepted as a locator.
function textFiles(messageId:string, attachments?:unknown) {
  if (!Array.isArray(attachments)) return [];
  return attachments.filter(isRecord).flatMap(raw => {
    const {name,externalMediaKey} = raw;
    if (raw.messageId !== messageId || raw.kind !== "file" ||
        typeof externalMediaKey !== "string" || !externalMediaKey.trim() ||
        typeof name !== "string" || !/\.(?:txt|md|csv|tsv|json|log)$/i.test(name)) return [];
    const id = createHash("sha256").update(JSON.stringify([messageId,externalMediaKey,name])).digest("hex");
    return [{file:{kind:"file" as const,name,externalMediaKey,messageId},id}];
  });
}

function attachmentNames(attachments: unknown) {
  if (!Array.isArray(attachments)) return "";
  return attachments.filter(isRecord).slice(0,10).map(a =>
    "〔附件 " + String(a.name || a.kind || "文件").slice(0,150) +
      (typeof a.sizeBytes === "number" ? " · " + a.sizeBytes + " B" : "") + "〕").join(" ");
}

function summarize(sender: string | undefined, text: string, attachments: unknown) {
  return [sender, text, attachmentNames(attachments)].filter(Boolean).join("  ");
}

// Keep locators and typed values separate from text pasted into a conversation.
function cellText(value: unknown, depth = 0): string {
  if (depth >= 4) return "…";
  if (Array.isArray(value)) return value.map(v => cellText(v, depth + 1)).join("、");
  if (isRecord(value)) return Object.entries(value).map(([key,v]) => key+"："+cellText(v, depth + 1)).join("，");
  if (typeof value === "boolean") return value ? "是" : "否";
  return String(value ?? "—");
}

function describeRow(fields: Record<string, unknown>, tableName?: string) {
  const cells = Object.entries(fields).map(([name,v]) => [name,cellText(v)] as const);
  const label = cells.find(([name]) => /^(标题|名称|需求|任务|title|name)$/i.test(name)) ?? cells[0];
  return {
    title: [tableName, label?.[1].slice(0,80) || "空记录"].filter(Boolean).join(" · "),
    description: cells.map(([name,v]) => name+"："+v).join("  ·  ") || "空记录",
    canReference: true,
  };
}

// Responses can enrich a selected user with a display name or an attachment
// with a download URL. Compare the submitted keys, including stable IDs.
function fieldMatches(expected: unknown, actual: unknown): boolean {
  if (Array.isArray(expected) && expected.length) {
    return Array.isArray(actual) && actual.length === expected.length &&
      expected.every((value,index) => fieldMatches(value,actual[index]));
  }
  if (isRecord(expected)) {
    return isRecord(actual) && Object.keys(expected).length > 0 &&
      Object.entries(expected).every(([key,value]) => Object.hasOwn(actual,key) && fieldMatches(value,actual[key]));
  }
  return isDeepStrictEqual(simplifyBitableFieldValue(actual),simplifyBitableFieldValue(expected));
}

/** Preserve the chosen view in the next action and the browser link. */
function tableLink(raw:string, tableId:string, viewId?:string, recordId?:string) {
  const url = raw.startsWith("https://") ? platformUrl(raw) :
    new URL("https://www.feishu.cn/base/" + encodeURIComponent(raw));
  url.searchParams.set("table",tableId);
  if (viewId) url.searchParams.set("view",viewId);
  if (recordId) url.searchParams.set("record",recordId);
  return url.href;
}

/** Shipped as a first-party binding so existing Feishu endpoints, scopes, CLI profiles and MCP
 * configuration remain owned by the original connector. No credentials are copied into a package. */
export function feishuBinding(manager:ConnectorManager):CapabilityBinding {
  const endpoints = manager.store.listEndpoints("feishu");
  const bindings = endpoints.flatMap(endpoint => auth.map(kind => ({
    endpoint, kind, id:kind === "bot" ? endpoint.id : "user:" + endpoint.id,
  })));
  function resolve(id:string) {
    const b = bindings.find(b => b.id === id);
    check(b && b.endpoint.enabled,"飞书账号已停用");
    return b;
  }
  function target(id:string,input:CapabilityInput) {
    const b = resolve(id);
    return { endpointId:b.endpoint.id,authMode:b.kind,urlOrToken:String(input.urlOrToken ?? ""),
      tableId:input.tableId as string|undefined, recordId:String(input.recordId ?? ""),
      fields:isRecord(input.fields) ? input.fields : {} };
  }
  function message(endpointId:string,input:CapabilityInput) {
    const e = manager.store.findEventById(endpointId,String(input.eventId));
    check(e?.channelLinkId && typeof e.payload.externalMessageId === "string" && e.payload.externalMessageId,
      "原话题已不可用，请重新选择");
    const link = manager.store.listChannelLinksForEndpoint(endpointId).find(x => x.id === e.channelLinkId);
    check(link && link.platform === "feishu" && link.externalChatId === e.payload.externalChatId &&
      (!link.externalThreadId || link.externalThreadId === e.payload.externalThreadId), "原会话已解除关联或切换话题");
    return {e,link,messageId:String(e.payload.externalMessageId),threadId:e.payload.externalThreadId as string|undefined};
  }
  async function readSelectedRecord(t: ReturnType<typeof target>) {
    // The single-record API ignores view filters. Verify membership before using it.
    const { viewId } = linkedTarget(t.urlOrToken);
    if (viewId) {
      let pageToken: string | undefined;
      const seen = new Set<string>();
      for (;;) {
        const page = await manager.listFeishuBitableRecords({
          ...t, viewId, pageToken, maxRecords:500, pageSize:500,
        });
        assertOk(page);
        check(page.tableId === t.tableId && page.viewId === viewId, "返回的视图与授权目标不符");
        const record = page.records.find(r => r.recordId === t.recordId);
        if (record) return { ...record, tableId:page.tableId, viewId, appToken:page.appToken };
        pageToken = page.nextPageToken;
        check(pageToken && !seen.has(pageToken) && seen.size < 19,
          "未能在指定视图内确认该记录。请先定位对应的表格行。");
        seen.add(pageToken);
      }
    }
    const row = await manager.runBundledConnector(t.endpointId,"feishu",ctx => readFeishuRecordById(ctx,t));
    assertOk(row);
    return row;
  }
  const sections = { message:"话题", document:"文档", table:"多维表格" };
  // The last locally viewed event IDs only. Never infer upstream read status from a bot reply,
  // an Agent using its own grant, the digester, or a background citation revalidation.
  const cursor = "feishu.im.panel.opened";
  function opened(id:string) {
    try {
      const value:unknown = JSON.parse(manager.store.getCursor(id,cursor) || "[]");
      return new Set<string>(Array.isArray(value) ? value.filter(v=>typeof v === "string") : []);
    } catch { return new Set<string>(); }
  }
  return {
    skills: feishuSkills,
    paginatedReads: ["bot.thread"],
    panelHtml: feishuPanel,
    validateTarget,
    legacyAction(name,args) {
      if (name !== "feishu_bitable_update_record") return;
      const urlOrToken = String(args.urlOrToken ?? "").trim();
      const endpointId = typeof args.endpointId === "string" ? args.endpointId.trim() : undefined;
      const tableId = (typeof args.tableId === "string" ? args.tableId.trim() : "") ||
        parseFeishuResourceRef(urlOrToken)?.tableId;
      return {
        actionIds: args.authMode === "user" ? ["user.update"] :
          args.authMode === "bot" ? ["bot.update"] : ["bot.update","user.update"],
        endpointId: endpointId || undefined,
        input: { urlOrToken, tableId, recordId:String(args.recordId ?? "").trim(), fields:args.fields },
      };
    },
    plugin:{
      slug:feishuSlug,name:"飞书",version:"1.1.0",
      accounts:auth.map(id => ({id,title:id === "bot" ? "机器人" : "个人",connectorId:"feishu"})),
      identities:bindings.map(({id,endpoint,kind}) => ({
        account:kind,endpointId:id,parentEndpointId:endpoint.id,
        ...(isLarkDomain(endpoint.config.domain) ? {homeUrl:"https://www.larksuite.com/drive/home/"} : {}),
        title:[endpoint.label,kind === "bot" ? endpoint.externalActorName || "机器人" : "个人",
          endpoints.some(other => other.id !== endpoint.id && other.label === endpoint.label) && endpoint.externalAppId].filter(Boolean).join(" · "),
        connected:endpoint.enabled && Boolean(endpoint.externalAppId || endpoint.externalActorId) &&
          (kind === "bot" || Boolean(endpoint.config.userOAuthAuthorizedAt)),
        ...(kind === "user" && endpoint.enabled ? {authorization:{
          kind:"qr" as const, platform:"feishu", flow:"feishu_user_oauth", method:"feishu_oauth_begin", endpointId:endpoint.id,
          additionalScopes:personalMessageScopes,additionalLabel:"另授权搜索和读取群聊、私聊",
        }} : {}),
      })),
      resources: auth.flatMap(account => Object.entries(sections).flatMap(([type,title]) => {
        const id = account + "." + type;
        const sectionActions = actions.filter(a => a.resource === id).map(a => a.id);
        return sectionActions.length ? [{account,id,title,hosts,
          ...(type === "message" ? {view:{id:"feishu",title:"飞书",section:title,actions:sectionActions}} : {}),
        }] : [];
      })),
      actions,eventSources:[],
      webApps:auth.map(account=>({
        id:account+".drive",account,title:"飞书云文档",origins:hosts.map(domain=>"https://"+domain),
        referenceResources:[account+".message"],
        hosts,homeUrl:"https://feishu.cn/drive/home/",
      })),
    },
    principal(id) {
      const {endpoint:e,kind} = resolve(id);
      return JSON.stringify([e.id,kind,e.createdAt,e.externalAppId,e.externalActorId,e.config.domain,
        ...(kind === "user" ? [e.config.userOAuthGrantId,e.config.userOAuthScopes] : [])]);
    },
    async preview(action,id,input) {
      const t = target(id,input);
      if (action.handler === "reply") {
        const {e,link,messageId,threadId} = message(t.endpointId,input);
        return {chat:link.externalTitle,chatId:link.externalChatId,messageId,threadId,sender:e.senderName,text:e.text};
      }
      if (action.handler === "update") {
        check(Object.keys(t.fields).length,"请填写要更新的字段");
        const row = await readSelectedRecord(t);
        return { appToken:row.appToken,tableId:row.tableId,viewId:linkedTarget(t.urlOrToken).viewId,recordId:row.recordId,
          fields:Object.fromEntries(Object.keys(t.fields).map(k => [k,row.fields[k] ?? null])) };
      }
    },
    async run(action,id,input,requestId,beforeDispatch,approvedPreview,scope) {
      const t = target(id,input);
      const {endpointId,authMode} = t;
      if (authMode === "user" && (action.handler === "messages" || action.handler === "lookup")) {
        const origin = action.handler === "lookup" ? messageTarget(String(input.messageId)) : undefined;
        return manager.runBundledConnector(endpointId,"feishu",ctx =>
          readPersonalMessages(ctx,input,origin,() => manager.store.getEndpoint(endpointId),beforeDispatch));
      }
      const panel = scope && "source" in scope && scope.source === "panel";
      switch(action.handler) {
        case "topics": {
          const result = manager.store.searchLinkedMessages(endpointId,String(input.query ?? ""),input.pageToken as string|undefined);
          const links = new Map(manager.store.listChannelLinksForEndpoint(endpointId).map(link => [link.id,link.externalTitle]));
          const read = panel ? opened(endpointId) : undefined;
          const items = result.items.map(e => ({
            sourceKind:e.sourceKind, mentioned:e.sourceKind === "group" && e.payload.mentionsBotSelf === true,
            ...(read ? {unread:!read.has(e.id)} : {}),
            id:e.id, title:e.senderName || "飞书用户", chat:e.channelLinkId && links.get(e.channelLinkId), time:e.createdAt,
            description:summarize(undefined,e.text.slice(0,180),e.payload.attachments), input:{eventId:e.id},
          }));
          return {title:"本机已接收的消息",data:{items,nextPageToken:result.nextPageToken}};
        }
        case "attachment": {
          const target = messageTarget(String(input.messageId));
          const {message} = await manager.readMessageViaEndpoint(endpointId,"feishu",target.id);
          check(!target.chatId || message.externalChatId === target.chatId,"原消息与链接会话不一致");
          const files = textFiles(target.id,message.attachments).filter(f=>f.id === input.attachmentId);
          check(files.length === 1,"未能在原消息中确认所选文本附件，请重新读取");
          const {file,id} = files[0]!;
          beforeDispatch?.();
          const data = await manager.runBundledConnector(endpointId,"feishu",
            ctx => downloadFeishuAttachment(ctx,file,64 * 1024));
          check(data,"未能读取附件，请确认权限和大小（最多 64 KiB）");
          let text:string;
          try { text = new TextDecoder("utf-8",{fatal:true}).decode(Buffer.from(data.base64,"base64")); }
          catch { throw new Error("只支持 UTF-8 文本附件"); }
          check(!/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(text),"只支持纯文本附件");
          return {title:file.name,url:target.url,remoteId:id,data:{text,messageId:target.id}};
        }
        case "lookup": {
          const target = messageTarget(String(input.messageId));
          const {message:origin,thread} = await manager.readMessageViaEndpoint(endpointId,"feishu",target.id,true);
          check(!target.chatId || origin.externalChatId === target.chatId,"原消息与链接会话不一致");
          const local = manager.store.findEventByExternalMessageId(endpointId,target.id);
          const rows = thread.some(row => row.externalMessageId === target.id) ? thread : [origin,...thread];
          return {title:"飞书原消息",url:target.url || local?.sourceUrl,remoteId:target.id,data:{
            messageId:target.id,threadId:origin.externalThreadId,version:origin.timestamp,
            ...threadContent(rows.map(row=>({id:row.externalMessageId,sender:row.senderName,time:row.timestamp,
              text:summarize(undefined,row.text,row.attachments),body:row.text}))),
            items:[
              ...(local?.channelLinkId && local.payload.externalChatId === origin.externalChatId
                ? [{id:local.id,title:"定位本机话题",input:{eventId:local.id}}] : []),
              ...textFiles(target.id,origin.attachments).map(({id,file}) => ({
                id,title:"读取文本附件 · " + file.name,input:{messageId:input.messageId,attachmentId:id},
              })),
            ],
          }};
        }
        case "thread": {
          const {e,link,messageId,threadId} = message(endpointId,input);
          const before = input.pageToken ? manager.store.findEventById(endpointId,String(input.pageToken)) : undefined;
          check(!input.pageToken || (before && before.channelLinkId === link.id),"话题分页已失效，请刷新后重试");
          // One extra row distinguishes the last page without a separate count.
          const rows = manager.store.listEventsForThread(link.id,{
            threadId,rootMessageId:String(e.payload.rootMessageId ?? e.payload.parentMessageId ?? messageId),
            limit:40,before,
          });
          const visible = rows.slice(-39);
          const nextPageToken = rows.length > visible.length ? visible[0]?.id : undefined;
          if (!before && !nextPageToken && !visible.some(row=>row.id===e.id)) visible.unshift(e);
          check(visible.length,"该页已过期，请刷新原话题");
          const content = threadContent(visible.map(row=>({
            id:row.id,sender:row.senderName,time:row.createdAt,body:row.text,
            text:summarize(undefined,row.text,row.payload.attachments),
          })));
          if (panel) {
            const read = opened(endpointId);
            for (const row of visible) { read.delete(row.id); read.add(row.id); }
            manager.store.setCursor(endpointId,cursor,JSON.stringify([...read].slice(-2000)));
          }
          return {title:link.externalTitle,url:e.sourceUrl,remoteId:messageId,data:{
            ...content,sourceKind:e.sourceKind,
            ...(nextPageToken ? {nextPageToken} : {}),
            ...(before || nextPageToken ? {partial:true} : {}),
            messageId,threadId,version:rows.at(-1)?.createdAt ?? e.createdAt,
            items:[{id:e.id,title:"原消息",description:e.text,input:{eventId:e.id}},
              {id:messageId,title:"从飞书重新读取",input:{messageId}},
              ...textFiles(messageId,e.payload.attachments).map(({id,file}) => ({
                id,title:"读取文本附件 · " + file.name,input:{messageId,attachmentId:id},
              }))],
          }};
        }
        case "reply": {
          const {e,link,messageId,threadId} = message(endpointId,input);
          const sent = await manager.sendViaEndpoint(endpointId,{externalChatId:link.externalChatId,replyToMessageId:messageId,
            externalThreadId:threadId,sourceKind:e.sourceKind,replyMode:"reply_in_thread",
            strictReply:{requestId,platform:"feishu",beforeDispatch}},{text:String(input.text),format:"text"});
          check(sent.externalMessageId,"未获得飞书消息编号，请核对原话题");
          return {title:link.externalTitle,url:e.sourceUrl,remoteId:sent.externalMessageId,data:sent};
        }
        case "search": {
          const result = await manager.searchFeishuDocs({endpointId,query:String(input.query)});
          assertOk(result);
          return {data:{...result,items:result.items.map(row => ({...row,id:row.token,input:{urlOrToken:row.url || row.token}}))}};
        }
        case "read": {
          const r = await manager.readFeishuDocument({endpointId,authMode,urlOrToken:t.urlOrToken,maxChars:60000});
          assertOk(r);
          return {title:r.title,url:r.url,remoteId:r.token,data:{text:r.content,identity:r.identityUsed,truncated:r.truncated}};
        }
        case "wiki": {
          const r = await manager.listFeishuWiki({endpointId,authMode,spaceId:input.spaceId as string|undefined,
            parentNodeToken:input.parentNodeToken as string|undefined});
          assertOk(r);
          return {data:{items:r.items.map(i => ({...i,id:i.nodeToken || i.spaceId,
            input:i.nodeToken ? {urlOrToken:"https://www.feishu.cn/wiki/"+i.nodeToken,spaceId:r.spaceId,parentNodeToken:i.nodeToken} : {spaceId:i.spaceId}}))}};
        }
        case "drive": {
          const r = await manager.listFeishuDrive({endpointId,authMode,folderToken:input.folderToken as string|undefined});
          assertOk(r);
          return {data:{items:r.items.map(i => ({id:i.token,title:i.name,url:i.url,type:i.type,
            input:i.type === "folder" ? {folderToken:i.token} : {urlOrToken:i.url || i.token}}))}};
        }
        case "schema": {
          const r = await manager.inspectFeishuBitableSchema({endpointId,authMode,urlOrToken:t.urlOrToken,tableId:t.tableId,sampleCount:0});
          assertOk(r);
          const scope = linkedTarget(t.urlOrToken);
          const tables = r.tables.filter(table => !scope.tableId || table.tableId === scope.tableId);
          const views = r.views.filter(view => !scope.viewId || view.viewId === scope.viewId);
          return {title:r.title,url:r.url,remoteId:r.activeTableId,data:{
            fields:r.fields,views,version:tables.find(i => i.tableId === r.activeTableId)?.revision,
            text:r.fields.map(f => f.fieldName + (f.options ? " · " + f.options.join(" / ") : "")).join("\n"),
            items:[...tables.map(i => ({id:i.tableId,title:i.name,input:{urlOrToken:t.urlOrToken,tableId:i.tableId}})),
              ...views.map(i => ({id:i.viewId,title:i.viewName,description:"视图 · " + (r.activeTableName || r.activeTableId),
                input:{urlOrToken:t.urlOrToken,tableId:r.activeTableId,viewId:i.viewId}}))],
          }};
        }
        case "rows": {
          const scope = linkedTarget(t.urlOrToken);
          if (scope.recordId) {
            const row = await readSelectedRecord({...t,recordId:scope.recordId});
            const summary = describeRow(row.fields);
            const url = tableLink(t.urlOrToken,row.tableId,scope.viewId,row.recordId);
            return {title:summary.title,url,remoteId:row.recordId,data:{
              text:summary.description,items:[{id:row.recordId,...summary,url,values:row.fields,
                input:{urlOrToken:t.urlOrToken,tableId:row.tableId,recordId:row.recordId}}],
            }};
          }
          const r = await manager.listFeishuBitableRecords({endpointId,authMode,urlOrToken:t.urlOrToken,tableId:t.tableId,
            viewId:input.viewId as string|undefined,pageToken:input.pageToken as string|undefined,maxRecords:50});
          assertOk(r);
          check(r.tableId === t.tableId && r.viewId === (input.viewId || scope.viewId),"返回的表或视图与选择不一致");
          const url = tableLink(t.urlOrToken,r.tableId,r.viewId);
          return {title:r.tableName || r.title,url,remoteId:r.viewId || r.tableId,
            data:{nextPageToken:r.nextPageToken,items:r.records.map(i => ({
            id:i.recordId,...describeRow(i.fields,r.tableName || r.title),values:i.fields,version:i.lastModifiedTime,
            url:tableLink(url,r.tableId,r.viewId,i.recordId),
            input:{urlOrToken:url,tableId:r.tableId,recordId:i.recordId},
          }))}};
        }
        case "update": {
          const write = await manager.updateFeishuBitableRecord({
            ...t,
            beforeDispatch(app,table,record) {
              beforeDispatch?.();
              check(isRecord(approvedPreview) && approvedPreview.appToken === app &&
                approvedPreview.tableId === table && approvedPreview.recordId === record,
              "飞书当前数据表与审批目标不符，已停止更新");
            },
          });
          assertOk(write);
          check(write.recordId === t.recordId && write.tableId === t.tableId,"写入结果与原记录不匹配");
          // The change can move a row out of the original view. Only verify the
          // approved fields by the exact record ID, without returning other rows.
          const mismatch = "飞书已接收更新，但回读与审批内容不符。请先核对原记录，切勿重发。";
          let verified = false;
          const row = await manager.runBundledConnector(t.endpointId,"feishu",ctx => readFeishuRecordById(ctx,{
            ...t, verifyReadback(fields) {
              check(Object.entries(t.fields).every(([key,expected]) => fieldMatches(expected,fields[key])),mismatch);
              verified = true;
            },
          }));
          assertOk(row);
          check(verified && row.appToken === write.appToken && row.tableId === write.tableId &&
            row.recordId === write.recordId, mismatch);
          return {title:"已核实表格记录",url:row.recordUrl,remoteId:row.recordId,data:{
            appToken:row.appToken,tableId:row.tableId,recordId:row.recordId,
            fields:Object.fromEntries(Object.keys(t.fields).map(k => [k,row.fields[k] ?? null])),
          }};
        }
        default:throw new Error("未知飞书动作");
      }
    },
  };
}
