import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Script } from "node:vm";
import { feishuDocumentLinks } from "./connectors/plugins/feishu-im.ts";
import { AgentStore } from "./store.ts";
import { ConnectorManager } from "./connectors/connector-manager.ts";
import { CapabilityHost } from "./plugins/capability-host.ts";
import { feishuBinding, feishuSlug } from "./connectors/plugins/feishu-capabilities.ts";

function fixture(t, handler) {
  const dataDir = mkdtempSync(join(tmpdir(), "keyline-feishu-"));
  const store = new AgentStore(dataDir);
  const appId = randomUUID();
  const ep = store.connectors.upsertEndpoint({ platform: "feishu", label: "试验", externalAppId: appId });
  const agentId = store.workspace.listAgents()[0].id;
  const channelId = store.workspace.listChannels()[0].id;
  const selection = { slug: feishuSlug, endpointId: ep.id };
  const scope = { agentId, channelId };
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(url);
    if (target.pathname.endsWith("/internal")) return Response.json({ code:0, tenant_access_token:"temporary", expire:3600 });
    const call = { path: target.pathname, query:target.searchParams, method: init.method ?? "GET",
      bearer: init.headers?.authorization,
      body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const response = await handler(call);
    if (response instanceof Response) return response;
    return Response.json(response.code !== undefined ? response : { code:0, data: response });
  };
  t.mock.method(globalThis, "fetch", fetchImpl);
  const credentials = {appId,appSecret:"fake"};
  const connectors = new ConnectorManager({ store: store.connectors, fetchImpl,
    hostSecretGet: async () => JSON.stringify(credentials),
  });
  const host = new CapabilityHost({ store, connectors, registry: { capabilityManifests: () => [] },
    browser: { getStatus: () => ({ tabs: [] }), open:async opts=>opts }, mcp: { close() {} },
  });
  t.after(() => {
    host.close();
    connectors.close();
    store.close();
    rmSync(dataDir, { recursive:true, force:true });
  });
  const run = (actionId,input,source = "panel",requestId = randomUUID()) =>
    host.runtime.invoke({ ...selection, actionId },input,requestId,scope,source);
  const approve = receipt => host.runtime.decide(receipt.id,true);
  const allow = (actionId,resourceId) => host.runtime.grant({ ...selection, actionId, agentId, resourceId },true);
  return { calls, ep, store, host, connectors, agentId, scope, run, approve, allow, credentials };
}

function makeOrigin({store,ep,agentId}) {
  const channel = store.workspace.createChannel({kind:"team",title:"群话题"});
  const link = store.connectors.upsertChannelLink({
    channelId:channel.id,agentId,platform:"feishu",endpointId:ep.id,
    externalChatId:"group",externalThreadId:"omt_thread",sourceKind:"group",trustScope:"external",externalTitle:"需求群",
  });
  const add = (id, text, offset, extra={}) => store.connectors.recordEventIdempotent({
    endpointId:ep.id,externalEventId:"event-" + id,sourceKind:"group",channelLinkId:link.id,text,
    triageLevel:"P1",createdAt:Date.now()+offset,
    payload:{externalChatId:"group",externalMessageId:id,externalThreadId:"omt_thread",
      attachments:[{kind:"file",name:"需求.md",externalMediaKey:"not-shared",aesKey:"never-share"}],...extra},
  }).record;
  return {eventId:add("om_request","原始需求",0).id, add};
}

function message(message_id, patch = {}) {
  return { message_id, chat_id:"group", thread_id:"omt_thread", body:{content:JSON.stringify({text:"已更新"})}, ...patch };
}

test("the IM panel routes search and message links without reading on load", async () => {
  const { panelHtml } = feishuBinding({store:{listEndpoints:() => []}});
  assert.doesNotMatch(panelHtml, /\b(?:innerHTML|fetch|XMLHttpRequest|postMessage|__TAURI_INTERNALS__)\b/);
  const source = panelHtml.match(/<script>([\s\S]+)<\/script>/)[1];
  const calls = [];
  // Minimal document for the empty tab. The fake runtime stops before rendering a remote reply.
  const element = () => ({
    append() {}, replaceChildren() {}, setAttribute() {}, scrollIntoView() {},
  });
  const env = {
    window:{
      keyline:{account:"user",run(action,input) {
        calls.push([action,structuredClone(input)]);
        throw new Error("test");
      }},
      addEventListener() {}, scrollTo() {},
    },
    document:{querySelector:element,getElementById:element,createElement:element,createElementNS:element},
    URL,
  };
  new Script(source).runInNewContext(env);
  assert.deepEqual(calls,[]);
  await env.fetchInbox("迭代");
  const link = "https://applink.feishu.cn/client/message/link?message_id=om_request";
  await env.fetchInbox(link);
  assert.deepEqual(calls,[
    ["user.messages",{query:"迭代"}],["user.lookup",{messageId:link}],
  ]);
  assert.doesNotMatch(panelHtml,/openTable|\.schema|\.wiki|\.rows|编辑选中行/);
});

test("only approved document targets in message bodies produce browser links", () => {
  const doc = "https://team.feishu.cn/docx/abc";
  const sheet = "https://org.larksuite.com/base/test?table=tbl_A&view=vew_A";
  const wiki = "https://org.larkoffice.com/wiki/abc?table=tbl_B";
  const links = feishuDocumentLinks("设计稿 ("+doc+") "+sheet+"。另见 "+wiki+"，"+doc);
  assert.deepEqual(links.map(l=>l.title),["云文档","多维表格","多维表格"]);
  assert.deepEqual(links.map(l=>l.url),[doc,sheet,wiki]);
  assert.equal(links[0].id,feishuDocumentLinks(doc)[0].id);
  for (const url of ["http://x.feishu.cn/docx/a","https://feishu.cn.evil.com/docx/a",
    "https://me@feishu.cn/docs/a","https://x.feishu.cn:9000/docx/a",
    "https://x.feishu.cn/redirect?x="+doc,"https://x.feishu.cn/redirect/docx/a",
    "http://external.example/redirect?to="+doc,
    "https://x.feishu.cn/docx/%2e%2e/path","https://x.feishu.cn/drive/foo"]) {
    assert.deepEqual(feishuDocumentLinks(url),[],url);
  }
});

test("IM unread flags track only local human reads, and citations retain the exact selected message",async t=>{
  const f = fixture(t,()=>{throw Error("local only");});
  const {run,host,scope,allow} = f;
  const {eventId,add}=makeOrigin(f);
  const url="https://team.feishu.cn/docx/prototype";
  const extra = add("om_doc","查看原型 "+url,1,{mentionsBotSelf:true});
  const list=async()=>(await run("bot.topics",{query:""})).result.data.items;
  const initial = await list();
  assert.equal(initial[0].sourceKind,"group");
  assert.equal(initial[0].unread,true);
  assert.equal(initial[0].mentioned,true);
  assert.equal(initial[1].mentioned,false);
  await allow("bot.thread",eventId);
  await run("bot.thread",{eventId},"agent");
  assert.equal((await list())[0].unread,true,"agent must not mark local messages read");
  const receipt=await run("bot.thread",{eventId});
  assert.equal(receipt.status,"success",receipt.error);
  assert.equal((await list())[0].unread,false);
  const {links,messages}=receipt.result.data;
  assert.equal(links.length,1);
  assert.equal(links[0].url,url);
  assert.deepEqual(messages.find(m=>m.id===extra.id).linkIds,[links[0].id]);
  const open = linkId=>host.handle("plugin_capability_open",{...scope,id:receipt.id,linkId});
  const tab = await open(links[0].id);
  assert.equal(tab.url,url);
  assert.equal(tab.context.actor,"human");
  assert.equal(tab.context.channelId,scope.channelId);
  await assert.rejects(open("invented"));
  await assert.rejects(open(url));
  const cite=partId=>host.handle("plugin_capability_reference",{...scope,id:receipt.id,partId});
  assert.match((await cite(extra.id)).text,/查看原型/);
  assert.doesNotMatch((await cite(extra.id)).text,/原始需求/);
  await assert.rejects(cite("invented"),/不可用/);
});

test("bundled provider declares its own UI, searches past 200 messages and limits attachment metadata", async t => {
  const fixtureData = fixture(t, ({path}) => {
    if (path.endsWith("/om_request")) return {items:[message("om_request")]};
    if (path.endsWith("/messages")) return {items:[message("om_ok"),message("om_unrelated",{chat_id:"other",body:{content:'{"text":"secret"}'}})]};
    throw Error(path);
  });
  const {host,scope,run} = fixtureData;
  const {eventId,add} = makeOrigin(fixtureData);
  for (let i=0;i<205;i++) add("om_later"+i,"新消息",i+1);
  const plugin = host.runtime.list(scope).plugins.find(p => p.slug === feishuSlug);
  for (const account of ["bot","user"]) {
    assert.deepEqual(plugin.resources.filter(r=>r.account===account && r.view).map(r=>r.view.section),["话题"]);
    assert.ok(plugin.actions.some(a=>a.id===account+".rows" && a.expose.includes("agent")));
    const app = plugin.webApps.find(app=>app.account===account);
    assert.equal(app.homeUrl,"https://feishu.cn/drive/home/");
    assert.ok(app.hosts.every(host=>app.origins.includes("https://"+host)));
  }
  assert.equal(plugin.identities.find(identity => identity.account === "user").authorization.kind,"qr");
  const hits = await run("bot.topics",{query:"原始需求"});
  assert.equal(hits.result.data.items[0].input.eventId,eventId);
  assert.equal(hits.result.data.items[0].chat,"需求群");
  const local = await run("bot.thread",{eventId});
  assert.ok(local.result.data.messages.every(msg => typeof msg.text === "string" && msg.time > 0));
  assert.match(local.result.data.text,/需求.md/);
  assert.doesNotMatch(JSON.stringify(local),/not-shared|never-share/);
  const remote = await run("bot.lookup",{messageId:"https://applink.feishu.cn/client/message/link?message_id=om_request&chat_id=group"});
  assert.equal(remote.result.remoteId,"om_request");
  assert.equal(remote.result.data.items[0].input.eventId,eventId);
  assert.doesNotMatch(remote.result.data.text,/secret/);
  await assert.rejects(run("bot.lookup",{messageId:"https://fauxfeishu.cn/x?message_id=om_request"}), /链接/);
  await assert.rejects(run("bot.lookup",{messageId:"https://applink.feishu.cn/x?message_id=om_one&message_id=om_two"}), /唯一/);
});

for (const outcome of ["origin missing","reply rejected","wrong thread","wrong text","success"]) {
  test("reviewed reply never broadens its target and reads back the actual ID: " + outcome, async t => {
    const fixtureData = fixture(t, ({path,method}) => {
      if (path.endsWith("/om_request")) return {items:outcome === "origin missing" ? [] : [message("om_request")]};
      if (method === "POST") return outcome === "reply rejected" ? {code:230001,msg:"unavailable"} : {message_id:"om_sent"};
      if (path.endsWith("/om_sent")) return {items:[message("om_sent",{
        parent_id:"om_request",thread_id:outcome === "wrong thread" ? "omt_other" : "omt_thread",
        ...(outcome === "wrong text" ? {body:{content:'{"text":"其他消息"}'}} : {}),
      })]};
      throw Error(path);
    });
    const {eventId} = makeOrigin(fixtureData);
    const {run,approve,calls} = fixtureData;
    const receipt = await run("bot.reply",{eventId,text:"已更新"});
    assert.equal(receipt.status,"pending");
    assert.equal(calls.length,0);
    const result = await approve(receipt);
    assert.equal(result.status,outcome === "success" ? "success" : "unknown");
    if (result.status === "success") assert.equal(result.result.remoteId,"om_sent");
    else assert.equal(result.input.text,"已更新");
    await approve(receipt);
    const posts = calls.filter(call => call.method === "POST");
    assert.equal(posts.length, outcome === "origin missing" ? 0 : 1);
    for (const post of posts) {
      assert.equal(post.path,"/open-apis/im/v1/messages/om_request/reply");
      assert.equal(post.body.reply_in_thread,true);
      assert.equal(post.body.uuid,receipt.id);
    }
  });
}

test("the pre-existing connector can still fall back for non-strict delivery",async t => {
  const {connectors,ep,calls} = fixture(t, ({path}) => path.endsWith("/reply") ?
    {code:230001,msg:"unavailable"} : {message_id:"om_chat"});
  const sent = await connectors.sendViaEndpoint(ep.id,{
    externalChatId:"group",replyToMessageId:"om_original",replyMode:"reply_in_thread",
  },{text:"legacy",format:"text"});
  assert.equal(sent.externalMessageId,"om_chat");
  assert.deepEqual(calls.map(call => call.body.reply_in_thread),[true,undefined,undefined]);
});

const tableId = "tbl_A", viewId = "vew_A", recordId = "rec_A";
const ref = "https://team.feishu.cn/base/app_test?table=" + tableId + "&view=" + viewId;
function tableFixture(t, options={}) {
  let state = "private value";
  return fixture(t, ({path,method,body}) => {
    if (path.endsWith("/apps/app_test")) return {app:{name:"Base"}};
    if (path.endsWith("/tables")) return {items:[{table_id:tableId,name:"A"},{table_id:"tbl_B",name:"B"}]};
    if (path.endsWith("/views")) return {items:[{view_id:viewId,view_name:"A"},{view_id:"vew_B",view_name:"B"}]};
    if (path.endsWith("/fields")) return {items:[{field_id:"fld_A",field_name:"State"}]};
    const row = {record_id:recordId, fields:{State:state,other:"not requested"}};
    if (path.endsWith("/records/search")) {
      return {items:options.emptyView ? [] : options.second ? [row,options.second] : [row]};
    }
    if (path.endsWith("/records/" + recordId)) {
      if (method === "PUT" && !options.ignoreWrite) state = options.replaceState ?? body.fields.State;
      return {record:row};
    }
    if (path.endsWith("/om_request")) return {items:[message("om_request")]};
    if (path.endsWith("/om_request/reply")) return options.failReply
      ? {code:230001,msg:"origin no longer available"} : {message_id:"om_confirmed"};
    if (path.endsWith("/om_confirmed")) return {items:[message("om_confirmed",{parent_id:"om_request"})]};
    throw Error(path);
  });
}

for (const failReply of [false,true]) {
  test("select thread and view, verify one table write, then reply strictly to origin; failure=" + failReply, async t => {
    const options = {failReply};
    const f = tableFixture(t,options);
    const {eventId} = makeOrigin(f);
    const {run,approve,host,calls,scope} = f;
    const list = await run("bot.topics",{query:"原始需求"});
    assert.equal(list.result.data.items[0].input.eventId,eventId);
    const source = await run("bot.thread",list.result.data.items[0].input);
    assert.match(source.result.data.text,/原始需求/);
    const schema = await run("bot.schema",{urlOrToken:ref});
    const view = schema.result.data.items.find(item=>item.id===viewId);
    const rows = await run("bot.rows",view.input);
    const row = rows.result.data.items.find(item=>item.id===recordId);
    const pending = await run("bot.update",{...row.input,fields:{State:"done"}},"panel","update-once");
    assert.equal(pending.status,"pending");
    assert.equal(calls.filter(c=>c.method==="PUT").length,0);
    const updated = await approve(pending);
    assert.equal(updated.status,"success");
    assert.equal(updated.result.data.fields.State,"done");
    const msg = {eventId,text:"已更新"};
    const pendingReply = await run("bot.reply",msg,"panel","reply-original");
    const sent = await approve(pendingReply);
    assert.equal(sent.status,failReply?"unknown":"success");
    if (failReply) {
      assert.equal(sent.input.text,msg.text);
      assert.equal(host.runtime.list(scope).receipts.find(r=>r.id===pending.id).status,"success");
      await approve(pendingReply);
      assert.equal(calls.filter(c=>c.path.endsWith("/reply")).length,1);
      options.failReply = false;
      const manual = await approve(await run("bot.reply",msg,"panel","new-after-manual-verification"));
      assert.equal(manual.status,"success");
    }
    await approve(pending);
    assert.equal(calls.filter(c=>c.method==="PUT").length,1);
    const posts = calls.filter(c=>c.method==="POST"&&c.path.includes("/im/"));
    assert.equal(posts.length,failReply?2:1);
    assert.ok(posts.every(c=>c.path.endsWith("om_request/reply")&&c.body.reply_in_thread));
    assert.equal(calls.filter(c=>c.path.endsWith("/om_confirmed")).length,1);
  });
}

test("scoped grant refuses conflicting table/view/record before any lookup and pins selections", async t => {
  const {allow,run,calls} = tableFixture(t);
  await allow("bot.rows",ref);
  await assert.rejects(run("bot.rows",{urlOrToken:ref,tableId:"tbl_B",viewId},"agent"),/冲突/);
  await assert.rejects(run("bot.rows",{urlOrToken:ref,tableId,viewId:"vew_B"},"agent"),/冲突/);
  await assert.rejects(run("bot.update",{urlOrToken:ref+"&record=rec_B",tableId,recordId,fields:{State:"done"}}),/冲突/);
  await assert.rejects(run("bot.schema",{urlOrToken:ref+"&view=vew_B",tableId}),/标识/);
  assert.equal(calls.length,0);
  const schema = await run("bot.schema",{urlOrToken:ref});
  assert.deepEqual(schema.result.data.items.map(i=>i.id),[tableId,viewId]);
  const rows = await run("bot.rows",{urlOrToken:ref,tableId},"agent");
  assert.equal(calls.at(-1).body.view_id,viewId);
  assert.equal(rows.result.data.items[0].input.urlOrToken,ref);
});

test("write-only approval hides prior values from caller, rechecks view and compares persisted fields",async t => {
  const {run,allow,approve,host,scope,calls} = tableFixture(t);
  const update = {urlOrToken:ref,tableId,recordId,fields:{State:"done"}};
  await allow("bot.update",ref);
  const receipt = await run("bot.update",update,"agent","one");
  assert.equal(receipt.before,undefined);
  assert.equal(host.runtime.list(scope).receipts[0].before.fields.State,"private value");
  const confirmed = await approve(receipt);
  assert.equal(confirmed.status,"success");
  assert.deepEqual(confirmed.result.data.fields,{State:"done"});
  const duplicate = await run("bot.update",update,"agent","one");
  assert.equal(duplicate.before,undefined);
  assert.equal(duplicate.result.data,null);
  assert.equal(calls.filter(c=>c.method==="PUT").length,1);
});

test("record outside authorized view cannot be previewed or written",async t => {
  const {run,calls} = tableFixture(t,{emptyView:true});
  await assert.rejects(run("bot.update",{urlOrToken:ref,tableId,recordId,fields:{State:"done"}}),/视图内/);
  assert.equal(calls.filter(c=>c.method==="PUT").length,0);
});

test("success response without actual field change requires reconciliation",async t => {
  const {run,approve,calls} = tableFixture(t,{ignoreWrite:true});
  const receipt = await run("bot.update",{urlOrToken:ref,tableId,recordId,fields:{State:"done"}});
  const result = await approve(receipt);
  assert.equal(result.status,"unknown");
  assert.match(result.error,/回读/);
  await approve(receipt);
  assert.equal(calls.filter(c=>c.method==="PUT").length,1);
});

test("people with the same display name cannot satisfy readback for a different user",async t => {
  const {run,approve} = tableFixture(t,{replaceState:[{id:"ou_other",name:"Alex"}]});
  const receipt = await run("bot.update",{urlOrToken:ref,tableId,recordId,fields:{State:[{id:"ou_A",name:"Alex"}]}});
  assert.equal((await approve(receipt)).status,"unknown");
});

test("personal IM requires extra consent, validates the selected application and pins the same remote subject",async t => {
  let actor = "ou_demo";
  let chat = "oc_local";
  const {host,ep,store,calls,scope,credentials} = fixture(t,({path}) => {
    if (path.endsWith("/user_info")) return {tenant_key:"t1",open_id:actor};
    if (path.endsWith("/messages/search")) return {items:["om_request"],has_more:true,page_token:"next"};
    if (path.endsWith("/messages/mget")) return {items:[message("om_request",{chat_id:chat,
      body:{content:JSON.stringify({text:"原型 https://team.feishu.cn/docx/design"})},
    })]};
    if (path.endsWith("/messages")) return {items:[message("om_reply",{chat_id:chat})]};
    throw Error(path);
  });
  const identity = host.runtime.list(scope).plugins.find(p=>p.slug===feishuSlug).identities.find(i=>i.account==="user");
  assert.equal(identity.parentEndpointId,ep.id);
  const im = identity.authorization.additionalScopes;
  assert.ok(im.includes("search:message"));
  const invoke = (actionId,input) => host.runtime.invoke({
    slug:feishuSlug,endpointId:identity.endpointId,actionId,
  },input,randomUUID(),scope,"panel");
  const search = () => invoke("user.messages",{query:"测试",chatId:"oc_local"});
  credentials.userAccessToken = "test-user-token";
  credentials.userOAuthScopes = "docx:document:readonly";
  store.connectors.patchEndpointConfig(ep.id,{userOAuthAuthorizedAt:Date.now(),userOAuthGrantId:"g1"});
  await host.handle("plugin_capability_list",scope);
  assert.match((await search()).error,/单独授权/);
  assert.equal(calls.length,0);
  credentials.userOAuthScopes = im.join(" ");
  credentials.appId = "other";
  assert.match((await search()).error,/应用与账号/);
  assert.equal(calls.length,0);
  credentials.appId = ep.externalAppId;
  const receipt = await search();
  assert.equal(receipt.status,"success",receipt.error);
  assert.equal(receipt.result.data.nextPageToken,"next");
  assert.deepEqual(calls[1].body.filter,{chat_ids:["oc_local"]});
  assert.equal(calls[2].query.get("message_ids"),"om_request");
  const thread = await invoke("user.lookup",receipt.result.data.items[0].input);
  assert.equal(thread.result.remoteId,"om_request");
  assert.match(thread.result.data.text,/已更新/);
  const link = thread.result.links[0];
  assert.equal(link.url,"https://team.feishu.cn/docx/design");
  const tab = await host.handle("plugin_capability_open",{...scope,id:thread.id,linkId:link.id});
  assert.equal(tab.url,link.url);
  await assert.rejects(invoke("bot.thread",{eventId:"not-issued"}));
  assert.ok(calls.every(c=>c.bearer==="Bearer test-user-token"));
  assert.doesNotMatch(JSON.stringify(receipt),/test-user-token|ou_demo/);
  chat = "oc_other";
  assert.match((await search()).error,/不属于/);
  const count = calls.length;
  actor = "ou_changed";
  assert.match((await search()).error,/工作区或用户不符/);
  assert.equal(calls.length,count + 1,"account mismatch blocks before search");
});

test("legacy table write keeps the old contract until managed, then requires one approved identity even after revocation",async t => {
  const {calls,ep,scope,allow,host,approve} = tableFixture(t);
  const args = {urlOrToken:ref,recordId,fields:{State:"新值"},endpointId:ep.id};
  const legacy = (input={}) => host.legacyAction("feishu_bitable_update_record",{...args,...input},{...scope,runId:"run"});
  assert.equal(legacy(),undefined);
  await allow("bot.update",ref);
  assert.throws(()=>legacy({authMode:"user"}),/账号/);
  assert.throws(()=>legacy({endpointId:"another"}),/账号/);
  const pending = await legacy();
  assert.equal(pending.actionId,"bot.update");
  assert.equal(pending.input.tableId,tableId);
  assert.equal(pending.status,"pending");
  assert.equal(pending.before,undefined);
  assert.equal(calls.filter(c=>c.method==="PUT").length,0);
  assert.equal((await approve(pending)).status,"success");
  assert.equal((await legacy()).id,pending.id);
  assert.equal(calls.filter(c=>c.method==="PUT").length,1);
  host.runtime.grant({slug:feishuSlug,agentId:scope.agentId,endpointId:ep.id,actionId:"bot.update",resourceId:ref},false);
  assert.throws(()=>legacy(),/账号/);
});

test("a row reference rechecks its authorized view and never includes adjacent rows", async t => {
  const options = {second:{record_id:"rec_B",fields:{State:"unselected-canary"}}};
  const {allow,run,host,scope,calls} = tableFixture(t,options);
  await allow("bot.rows",ref);
  const rows = await run("bot.rows",{urlOrToken:ref,tableId},"agent");
  const [first,second] = rows.result.data.items;
  assert.equal(first.canReference,true);
  assert.match(second.description,/unselected-canary/);
  const cite = partId => host.handle("plugin_capability_reference",{...scope,id:rows.id,partId});
  const result = await cite(recordId);
  assert.equal(calls.at(-1).body.view_id,viewId);
  assert.equal(result.partId,recordId);
  assert.equal(result.resourceId,recordId);
  assert.equal(new URL(result.url).searchParams.get("record"),recordId);
  assert.match(result.text,/private value/);
  assert.match(result.text,/State：private value/);
  assert.doesNotMatch(result.text,/[{}]/);
  assert.notEqual(result.title,recordId);
  assert.doesNotMatch(JSON.stringify(result),/unselected-canary/);
  await assert.rejects(cite("forged"),/不可用/);
  options.emptyView = true;
  await assert.rejects(cite(recordId),/不可用/);
});

test("a direct record link keeps view membership and structured values on citation", async t => {
  const second = {record_id:"rec_B",fields:{任务:"准备演示",成员:[{name:"林晓"},{name:"周宁"}],完成:false,天数:0}};
  const {run,host,scope,allow} = tableFixture(t,{second});
  const urlOrToken = ref + "&record=rec_B";
  const r = await run("bot.rows",{urlOrToken,tableId,viewId});
  const [item] = r.result.data.items;
  assert.equal(item.id,second.record_id);
  assert.equal(item.title,second.fields.任务);
  assert.deepEqual(item.values.成员,["林晓","周宁"]);
  assert.equal(item.input.urlOrToken,urlOrToken);
  assert.equal(item.url,urlOrToken);
  const cite = () => host.handle("plugin_capability_reference",{...scope,id:r.id,partId:item.id});
  await assert.rejects(cite(),/尚未获准/);
  await allow("bot.rows",urlOrToken);
  const cited = await cite();
  assert.equal(cited.url,urlOrToken);
  assert.match(cited.text,/成员：林晓、周宁.*完成：否.*天数：0/);
  assert.doesNotMatch(cited.text,/private value/);
});

test("text attachments need a separate grant and a fresh exact match in the original bot message", async t => {
  let key = "media-token-not-for-panel";
  let bytes = "原始需求正文";
  const f = fixture(t, ({path}) => {
    if (path.endsWith("/om_file")) return {items:[message("om_file",{
      msg_type:"file",body:{content:JSON.stringify({file_key:key,file_name:"需求.md"})},
    })]};
    if (path.endsWith("/messages")) return {items:[]};
    if (path.endsWith("/resources/" + key)) return new Response(bytes);
    throw Error(path);
  });
  const {run,allow,calls} = f;
  const id = "om_file";
  const event = makeOrigin(f).add(id,"附件",1,{
    attachments:[{messageId:id,kind:"file",name:"需求.md",externalMediaKey:key}],
  });
  const local = await run("bot.thread",{eventId:event.id});
  assert.doesNotMatch(JSON.stringify(local),/media-token-not-for-panel/);
  await allow("bot.lookup",id);
  const origin = await run("bot.lookup",{messageId:id},"agent");
  const choice = receipt=>receipt.result.data.items.find(item=>item.input.attachmentId).input;
  const chosen = choice(origin);
  assert.deepEqual(choice(local),chosen);
  assert.doesNotMatch(JSON.stringify(origin),/media-token-not-for-panel/);
  await assert.rejects(run("bot.attachment",chosen,"agent"));
  await allow("bot.attachment",id);
  await assert.rejects(run("bot.attachment",{...chosen,messageId:"om_other"},"agent"));
  assert.equal(calls.filter(c=>c.path.includes("/resources/")).length,0);
  const text = await run("bot.attachment",chosen,"agent");
  assert.equal(text.result.data.text,"原始需求正文");
  assert.doesNotMatch(JSON.stringify(text),/media-token-not-for-panel/);
  bytes = "a".repeat(65537);
  assert.notEqual((await run("bot.attachment",chosen,"agent")).status,"success");
  bytes = new Uint8Array([0,1,2,3]);
  assert.notEqual((await run("bot.attachment",chosen,"agent")).status,"success");
  key = "swapped-key";
  assert.notEqual((await run("bot.attachment",chosen,"agent")).status,"success");
  assert.equal(calls.some(c=>c.path.includes("swapped-key")),false);
});

test("local IM thread includes all 21 messages; longer conversations paginate without overlap or omissions", async t=>{
  const state=fixture(t,()=>{throw Error("unexpected network")});
  const {eventId,add}=makeOrigin(state);
  const ids=new Set([eventId]);
  for(let n=2;n<=21;n++) ids.add(add("om_"+n,"消息 "+n,n).id);
  const read=async pageToken=>{
    const receipt=await state.run("bot.thread",{eventId,...(pageToken?{pageToken}:{})});
    assert.equal(receipt.status,"success",receipt.error);
    return receipt.result.data;
  };
  const first=await read();
  assert.deepEqual(new Set(first.messages.map(m=>m.id)),ids);
  assert.equal(first.nextPageToken,undefined);
  for(let n=22;n<=100;n++) ids.add(add("om_"+n,"消息 "+n,50).id);
  let page=await read();
  const all=[];
  while(true){
    assert.ok(page.partial);
    all.push(...page.messages.map(m=>m.id));
    assert.ok(all.length<=100);
    if(!page.nextPageToken) break;
    page=await read(page.nextPageToken);
  }
  assert.equal(all.length,ids.size);
  assert.deepEqual(new Set(all),ids);
});

test("Lark site entry follows the endpoint region without changing domestic workspaces",async t=>{
  const {host,ep,store,scope}=fixture(t,()=>{throw Error("unexpected network")});
  const sites=()=>host.handle("plugin_capability_list",{...scope,sitesOnly:true});
  assert.ok((await sites()).some(s=>s.homeUrl==="https://feishu.cn/drive/home/"));
  store.connectors.upsertEndpoint({platform:"feishu",label:"Lark",externalAppId:ep.externalAppId+"2",config:{domain:"https://open.larksuite.com"}});
  const urls=(await sites()).map(s=>s.homeUrl);
  assert.ok(urls.includes("https://feishu.cn/drive/home/"));
  assert.ok(urls.includes("https://www.larksuite.com/drive/home/"));
});

test("optional paging keeps prior bot.thread read grants only for the original event", async t=>{
  const state=fixture(t,()=>{throw Error("unexpected network")});
  const {host,ep,allow,run,connectors}=state;
  const {eventId,add}=makeOrigin(state);
  const other=add("om_other","other",1);
  const {plugin,principal}=feishuBinding(connectors);
  const legacy=structuredClone(plugin.actions.find(a=>a.id==="bot.thread"));
  delete legacy.inputSchema.properties.pageToken;
  const {createHash}=await import("node:crypto");
  const revision=createHash("sha256").update(JSON.stringify([plugin.version,principal(ep.id),legacy])).digest("hex");
  await allow("bot.thread",eventId);
  assert.equal(host.runtime.journal.grants.find(g=>g.actionId==="bot.thread").revision,revision);
  assert.equal((await run("bot.thread",{eventId},"agent")).status,"success");
  await assert.rejects(run("bot.thread",{eventId:other.id},"agent"),/获准|授权/);
});
