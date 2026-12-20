import "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";
import { KeylinePluginRegistry, validateKeylinePluginManifest } from "./plugins/plugin-registry.ts";
import { isExternalConnectorPlatform } from "./connectors/types.ts";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),"keyline-capability-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test("v1 upgrades retain the existing platform through a restart and downgrade", async t => {
  const dir = fixture(t);
  const source = join(dir,"source");
  mkdirSync(source);
  const connector = { role:"account_bridge",capabilities:{ingestion:["pull_poll"]} };
  const old = { schemaVersion:1,kind:"plugin",slug:"calendar-client",name:"Calendar",version:"1.0.0",
    author:"Fixture",category:"tools",tagline:"test",runtime:{mode:"daemon",transport:"stdio",
      entry:"index.mjs",permissions:["net:all"]},contributes:{connectors:[connector]} };
  const capability = { ...old,schemaVersion:2,version:"2.0.0",contributes:{
    connectors:[{...connector,id:"another"},connector],
    accounts:[{id:"calendar",title:"Calendar",connectorId:"default"}],
    actions:[{id:"list",title:"List",account:"calendar",risk:"read",handler:"connector.list",
      expose:["panel"],inputSchema:{type:"object",properties:{}}}],
  }};
  writeFileSync(join(source,"index.mjs"),"");
  const publish = async (registry,manifest) => {
    writeFileSync(join(source,"manifest.json"),JSON.stringify(manifest));
    return registry.importPlugin({directoryPath:source});
  };
  const registry = new KeylinePluginRegistry({dataDir:dir});
  const first = await publish(registry,old);
  assert.deepEqual(first.connectorPlatforms,["ext:calendar-client"]);
  const next = await publish(registry,capability);
  assert.deepEqual(next.connectorPlatforms,["ext:calendar-client:another","ext:calendar-client"]);
  assert.ok(next.connectorPlatforms.every(isExternalConnectorPlatform));
  assert.ok(!isExternalConnectorPlatform("ext:calendar-client:other:extra"));
  const reloaded = new KeylinePluginRegistry({dataDir:dir});
  reloaded.loadInstalledPlugins();
  assert.deepEqual(reloaded.getPlugin(old.slug).connectorPlatforms,next.connectorPlatforms);
  await assert.rejects(publish(reloaded,{...capability,author:"Other"}),/发布者/);
  assert.equal(reloaded.getPlugin(old.slug).manifest.version,"2.0.0");
  assert.deepEqual((await publish(reloaded,old)).connectorPlatforms,first.connectorPlatforms);
  const unsafe = structuredClone(capability);
  delete unsafe.contributes.actions[0].risk;
  assert.throws(() => validateKeylinePluginManifest(unsafe),/风险/);
  assert.equal(validateKeylinePluginManifest({...capability,schemaVersion:3}).schemaVersion,3);
  assert.throws(() => validateKeylinePluginManifest({...capability,schemaVersion:4}),/升级/);
  assert.equal(validateKeylinePluginManifest({...capability,schemaVersion:1}).contributes.actions,undefined);
});

test("desktop and MCP share Feishu identity, resource, approval, reread and original thread constraints",async t => {
  const dir = fixture(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store,async method => method === "connector.secret_get"
    ? {value:JSON.stringify({appId:"test-app",appSecret:"test-secret"})} : {},()=>{});
  t.after(() => {engine.close();store.close();});
  const agent = store.workspace.listAgents()[0];
  const channelId = store.workspace.listChannels()[0].id;
  const ep = store.connectors.upsertEndpoint({platform:"feishu",label:"test",externalAppId:"test-app"});
  const scope = {agentId:agent.id,channelId};
  const selection = {slug:"builtin-feishu",endpointId:ep.id};
  const call = (name,args = {}) => engine.handle("plugin_capability_"+name,{...scope,...args});
  const run = (actionId,input,requestId = randomUUID()) => call("invoke",{...selection,actionId,input,requestId});
  const approve = r => call("decide",{id:r.id,approve:true});
  let state = "draft", writes = 0, reads = 0, sent = 0;
  const urlOrToken = "https://team.feishu.cn/base/app_test?table=tbl_demo";
  engine.connectors.deps.fetchImpl = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/internal")) return Response.json({code:0,tenant_access_token:"temp",expire:7200});
    if (u.pathname.endsWith("/apps/app_test")) return Response.json({code:0,data:{app:{name:"Table"}}});
    if (u.pathname.endsWith("/tables")) return Response.json({code:0,data:{items:[{table_id:"tbl_demo",name:"Demo"}]}});
    if (u.pathname.endsWith("/records/rec_demo")) {
      if (init.method === "PUT") {writes++; state = JSON.parse(init.body).fields.State;}
      else reads++;
      return Response.json({code:0,data:{record:{record_id:"rec_demo",fields:{State:state}}}});
    }
    throw new Error("Unmocked "+u.pathname);
  };
  const input = {urlOrToken,tableId:"tbl_demo",recordId:"rec_demo",fields:{State:"done"}};
  assert.ok((await call("list")).plugins.some(p => p.slug === selection.slug));
  await assert.rejects(run("bot.update",{...input,endpointId:"other"}),/未声明/);
  const pending = await run("bot.update",input,"once");
  assert.equal(pending.status,"pending");
  assert.equal(pending.before.fields.State,"draft");
  assert.equal(writes,0);
  state = "changed";
  await assert.rejects(approve(pending),/变更/);
  await assert.rejects(run("bot.update",{...input,recordId:"other"},"once"),/请求编号/);
  assert.equal(writes,0);
  await call("decide",{id:pending.id,approve:false});
  assert.equal((await approve(pending)).status,"rejected");
  const second = await run("bot.update",input);
  await Promise.all([approve(second),approve(second)]);
  assert.equal(writes,1);
  assert.ok(reads >= 4);
  assert.equal((await approve(second)).result.data.fields.State,"done");

  const external = store.workspace.createChannel({kind:"team",title:"External thread"});
  const link = store.connectors.upsertChannelLink({
    channelId:external.id,agentId:agent.id,platform:"feishu",endpointId:ep.id,
    externalChatId:"group",externalThreadId:"thread",sourceKind:"group",trustScope:"external",externalTitle:"Group",
  });
  const {record} = store.connectors.recordEventIdempotent({
    endpointId:ep.id,externalEventId:"event",sourceKind:"group",channelLinkId:link.id,text:"update please",triageLevel:"P1",
    payload:{externalChatId:"group",externalMessageId:"om_origin",externalThreadId:"thread"},
  });
  const topics = await run("bot.topics",{});
  assert.equal(topics.result.data.items[0].input.eventId,record.id);
  const thread = await run("bot.thread",{eventId:record.id});
  await assert.rejects(call("reference",{id:thread.id}),/获准/);
  const access = {...selection,actionId:"bot.thread",resourceId:record.id};
  await call("grant",{...access,enabled:true});
  assert.match((await call("reference",{id:thread.id})).text,/update please/);
  const rpc = async (grant,method,params = {}) => {
    const response = await fetch(grant.url,{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+grant.token},
      body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})});
    return (await response.json()).result;
  };
  const issue = externalTrustScope => engine.mcp.issueToken({...scope,runId:randomUUID(),agent,externalTrustScope});
  const owner = await issue("owner");
  const discover = async grant => (await rpc(grant,"tools/list")).tools.find(t => t.name.startsWith("kl_bot_thread_"));
  const tool = await discover(owner);
  assert.ok(tool);
  assert.equal(await discover(await issue("external")),undefined);
  const viaMcp = await rpc(owner,"tools/call",{name:tool.name,arguments:{eventId:record.id}});
  assert.equal(JSON.parse(viaMcp.content[0].text).status,"success");
  await call("grant",{...access,enabled:false});
  assert.equal(await discover(owner),undefined);
  await assert.rejects(call("reference",{id:thread.id}));
  engine.connectors.sendViaEndpoint = async (eid,target,message) => {
    assert.equal(eid,ep.id); assert.equal(target.externalChatId,"group");
    assert.equal(target.externalThreadId,"thread"); assert.equal(target.replyMode,"reply_in_thread");
    assert.equal(target.replyToMessageId,"om_origin"); assert.equal(message.text,"updated");
    if (!sent++) throw Error("timeout");
    return {externalMessageId:"om_result",chunksSent:1};
  };
  const reply = await run("bot.reply",{eventId:record.id,text:"updated"});
  assert.equal((await approve(reply)).status,"unknown");
  assert.equal((await approve(reply)).status,"unknown");
  assert.equal(sent,1);
  const confirmed = await run("bot.reply",{eventId:record.id,text:"updated"});
  assert.equal((await approve(confirmed)).result.remoteId,"om_result");
  assert.equal(writes,1);
  assert.doesNotMatch(readFileSync(join(dir,"capability-journal.json"),"utf8"),/test-secret/);
});
