import type { ConnectorManager } from "../connectors/connector-manager.ts";
import type { CapabilityBinding } from "./capability-runtime.ts";
import type { CapabilityAction, CapabilityField, CapabilityInput } from "./capability-types.ts";
import { isRecord, requireCapability as check } from "./capability-manifest.ts";

const field = (title:string):CapabilityField => ({type:"string",title});
const ref = field("文档链接或标识");
const table = { urlOrToken:field("多维表格链接或标识"),tableId:field("数据表 ID") };
const auth = ["bot","user"] as const;
const actions: CapabilityAction[] = [];
const hosts = ["feishu.cn","larksuite.com"];
function add(account:string,id:string,title:string,resource:string,properties:Record<string,CapabilityField>,
             required:string[], resourceKey?:string, risk:CapabilityAction["risk"]="read") {
  actions.push({ id:account+"."+id,title,account,handler:id,risk,resource:account+"."+resource,resourceKey,
    expose:["panel","agent"],inputSchema:{type:"object",properties,required,additionalProperties:false} });
}

add("bot","topics","本机已接收的话题","message",{query:field("关键词或发言人")},[]);
add("bot","thread","查看原话题","message",{eventId:field("本地消息 ID")},["eventId"],"eventId");
add("bot","reply","回复原话题","message",{eventId:field("本地消息 ID"),text:field("回复正文")},["eventId","text"],"eventId","send");
add("user","search","平台文档搜索","document",{query:field("搜索关键词")},["query"]);
for (const id of auth) {
  add(id,"read","读取文档","document",{urlOrToken:ref},["urlOrToken"],"urlOrToken");
  add(id,"wiki","浏览知识库","document",{spaceId:field("知识空间 ID"),parentNodeToken:field("上级节点 ID")},[],"spaceId");
  add(id,"drive","浏览云盘","document",{folderToken:field("文件夹标识")},[],"folderToken");
  add(id,"schema","查看表格与字段","table",table,["urlOrToken"],"urlOrToken");
  add(id,"rows","选择表格行","table",{...table, viewId:field("视图 ID"),pageToken:field("下一页标识")},["urlOrToken","tableId"],"urlOrToken");
  add(id,"update","更新表格行","table",{...table, recordId:field("记录 ID"),fields:{type:"object",title:"修改字段及新值"}},
    ["urlOrToken","tableId","recordId","fields"],"urlOrToken","write");
}

function assertOk<T extends {ok:true}|{ok:false;guidance:{message:string}}>(r:T): asserts r is T & {ok:true} {
  if (!r.ok) throw new Error(r.guidance.message);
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
  function events(endpointId:string) {
    return manager.store.listEvents({endpointId,limit:200}).filter(e =>
      e.channelLinkId && typeof e.payload.externalChatId === "string" && typeof e.payload.externalMessageId === "string");
  }
  function message(endpointId:string,input:CapabilityInput) {
    const e = events(endpointId).find(e => e.id === input.eventId);
    check(e && e.channelLinkId,"原话题已不在本机最近记录中，请重新选择");
    const link = manager.store.listChannelLinksForEndpoint(endpointId).find(x => x.id === e.channelLinkId);
    check(link && link.externalChatId === e.payload.externalChatId,"原会话已解除关联");
    return {e,link,messageId:String(e.payload.externalMessageId),threadId:e.payload.externalThreadId as string|undefined};
  }
  return {
    plugin:{
      slug:"builtin-feishu",name:"飞书",version:"1.0.0",
      accounts:auth.map(id => ({id,title:id === "bot" ? "机器人" : "个人",connectorId:"feishu"})),
      identities:bindings.map(({id,endpoint,kind}) => ({
        account:kind,endpointId:id,title:endpoint.label + (kind === "bot" ? " · 机器人" : " · 个人"),
        connected:endpoint.enabled && (kind === "bot" || Boolean(endpoint.config.userOAuthAuthorizedAt)),
        ...(kind === "user" && endpoint.enabled ? {feishuOAuthEndpointId:endpoint.id} : {}),
      })),
      resources:auth.flatMap(account => ["message","document","table"].map(type => ({
        account,id:account+"."+type,title:({message:"会话",document:"文档",table:"多维表格"} as Record<string,string>)[type],hosts,
      }))),
      actions,eventSources:[],webApps:[],
    },
    principal(id) {
      const {endpoint:e,kind} = resolve(id);
      return JSON.stringify([e.id,kind,e.createdAt,e.externalAppId,e.externalActorId,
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
        const row = await manager.readFeishuRecordById(t);
        assertOk(row);
        return { tableId:row.tableId,recordId:row.recordId,
          fields:Object.fromEntries(Object.keys(t.fields).map(k => [k,row.fields[k] ?? null])) };
      }
    },
    async run(action,id,input) {
      const t = target(id,input);
      const {endpointId,authMode} = t;
      switch(action.handler) {
        case "topics": {
          const query = String(input.query ?? "").toLowerCase();
          const items = events(endpointId).filter(e => (e.senderName + " " + e.text).toLowerCase().includes(query))
            .map(e => ({id:e.id,title:e.senderName || String(e.payload.externalChatId),description:e.text.slice(0,180),input:{eventId:e.id}}));
          return {title:"本机最近接收的消息",data:{items}};
        }
        case "thread": {
          const {e,link,messageId,threadId} = message(endpointId,input);
          const rows = manager.store.listEventsForThread(link.id,{threadId,rootMessageId:String(e.payload.rootMessageId ?? messageId)});
          return {title:link.externalTitle,url:e.sourceUrl,data:{
            text:(rows.length ? rows : [e]).map(row => (row.senderName || "") + "  " + row.text).join("\n"),
            messageId,threadId,items:[{id:e.id,title:"原消息",description:e.text,input:{eventId:e.id}}],
          }};
        }
        case "reply": {
          const {e,link,messageId,threadId} = message(endpointId,input);
          const sent = await manager.sendViaEndpoint(endpointId,{externalChatId:link.externalChatId,replyToMessageId:messageId,
            externalThreadId:threadId,sourceKind:e.sourceKind,replyMode:"reply_in_thread"},{text:String(input.text),format:"text"});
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
          return {data:{items:r.items.map(i => ({id:i.token,title:i.name,url:i.url,
            input:i.type === "folder" ? {folderToken:i.token} : {urlOrToken:i.url || i.token}}))}};
        }
        case "schema": {
          const r = await manager.inspectFeishuBitableSchema({endpointId,authMode,urlOrToken:t.urlOrToken,tableId:t.tableId});
          assertOk(r);
          return {title:r.title,url:r.url,data:{fields:r.fields,views:r.views,
            items:r.tables.map(i => ({id:i.tableId,title:i.name,input:{urlOrToken:t.urlOrToken,tableId:i.tableId}}))}};
        }
        case "rows": {
          const r = await manager.listFeishuBitableRecords({endpointId,authMode,urlOrToken:t.urlOrToken,tableId:t.tableId,
            viewId:input.viewId as string|undefined,pageToken:input.pageToken as string|undefined,maxRecords:50});
          assertOk(r);
          return {title:r.title,url:r.url,data:{nextPageToken:r.nextPageToken,items:r.records.map(i => ({
            id:i.recordId,title:i.recordId,description:JSON.stringify(i.fields),values:i.fields,url:i.recordUrl,
            input:{urlOrToken:t.urlOrToken,tableId:r.tableId,recordId:i.recordId},
          }))}};
        }
        case "update": {
          const write = await manager.updateFeishuBitableRecord(t);
          assertOk(write);
          check(write.recordId === t.recordId && write.tableId === t.tableId,"写入结果与原记录不匹配");
          const row = await manager.readFeishuRecordById(t);
          assertOk(row);
          return {title:"已回读表格记录",url:row.recordUrl,remoteId:row.recordId,data:row};
        }
        default:throw new Error("未知飞书动作");
      }
    },
  };
}
