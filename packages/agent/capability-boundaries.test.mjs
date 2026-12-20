import test from "node:test";
import assert from "node:assert/strict";
import {join} from "node:path";
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {KeylinePluginRegistry} from "./plugins/plugin-registry.ts";
import {CapabilityRuntime} from "./plugins/capability-runtime.ts";
import {CapabilityHost} from "./plugins/capability-host.ts";
import {parseCapabilities} from "./plugins/capability-manifest.ts";

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(),"kl-boundary-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  return dir;
}

const connector = {role:"account_bridge",capabilities:{ingestion:["pull_poll"]}};
const schema = {type:"object",properties:{ticket:{type:"string"}},required:["ticket"]};
const read = {account:"a",resource:"ticket",resourceKey:"ticket",title:"Read",id:"inspect",handler:"connector.inspect",
  inputSchema:schema,risk:"read",expose:["agent","panel","automation"]};
const write = {...read,id:"resolve",title:"Resolve",handler:"connector.resolve",risk:"write",previewAction:"preview",
  inputSchema:{...schema,properties:{...schema.properties,text:{type:"string"}}}};
const sample = {
  accounts:[{id:"a",title:"Service",connectorId:"default"}],
  resources:[{id:"ticket",title:"Ticket",account:"a",view:{id:"board",title:"Tickets",section:"Queue",actions:["inspect","resolve"]}}],
  actions:[read,write,{...read,id:"preview",handler:"connector.preview",expose:[]}],
  eventSources:[{id:"queue.move",title:"Moved",resource:"ticket",delivery:["webhook"],actionId:"inspect",
    paramsTemplate:{ticket:"{{payload.externalMessageId}}"},filters:[{key:"owner",title:"Owner"}]}],
};
const scope={agentId:"agent",channelId:"chat"};
const target={slug:"test-tickets",endpointId:"one", actionId:"resolve"};

test("v1 platform cannot be reassigned by reordering connectors and upgrade permission consent is scoped",async t=>{
  const dir=temp(t), source=join(dir,"source");
  mkdirSync(source);
  const registry=new KeylinePluginRegistry({dataDir:dir});
  t.after(()=>registry.stopAll());
  let manifest={schemaVersion:1,kind:"plugin",name:"Test",slug:target.slug,version:"1.0.0",author:"test",category:"tools",
    tagline:"test",runtime:{mode:"daemon",transport:"stdio",entry:"index.mjs",permissions:["net:all"]},contributes:{connectors:[connector]}};
  const src={directoryPath:source,enable:false};
  writeFileSync(join(source,"index.mjs"),"");
  const save=()=>writeFileSync(join(source,"manifest.json"),JSON.stringify(manifest));
  save();
  const old=await registry.importPlugin(src);
  manifest.contributes.connectors=["new-first","original"].map(id=>({...connector,id}));
  save();
  await assert.rejects(registry.importPlugin(src),/default/);
  assert.deepEqual(registry.getPlugin(target.slug).connectorPlatforms,old.connectorPlatforms);
  manifest={...manifest,schemaVersion:2,version:"2.0.0",contributes:{...sample,connectors:[{...connector,id:"new-first"},connector]}};
  manifest.runtime.permissions.push("fs:data");
  save();
  await assert.rejects(registry.importPlugin(src),/增加了权限/);
  const review=registry.inspectImport(src);
  assert.deepEqual(review.addedPermissions,["fs:data"]);
  const saved=await registry.importPlugin({...src,approvedChange:review.changeKey});
  assert.equal(saved.connectorPlatforms[1],old.connectorPlatforms[0]);
  manifest.contributes.connectors.reverse();
  save();
  const next=await registry.importPlugin(src);
  assert.equal(next.connectorPlatforms[0],old.connectorPlatforms[0]);
});

test("generic hidden preview strips extra parameters and keeps review data off agent and CLI responses",async t=>{
  const dataDir=temp(t), calls=[];
  let state="private original";
  const registry = {capabilityManifests:()=>[{manifest:{slug:target.slug,version:"1",contributes:parseCapabilities(sample,["default"])},
    generation:1,platforms:new Map([["default","ext:"+target.slug]])}]};
  const connectors = {store:{
    listEndpoints:p=>p==="ext:"+target.slug?[{id:target.endpointId,label:"One",enabled:true}]:[],
    listChannelLinksByChannelIds:()=>[],
  },invokeCapability:async (_ep,_p,op)=>{
    calls.push(op);
    return {data:{state}};
  }};
  const store={dataDir,workspace:{getAgent:()=>({id:scope.agentId}),getChannel:()=>({primaryAgentId:scope.agentId})}};
  const host=new CapabilityHost({registry,connectors,store,mcp:{close(){}},browser:{getStatus:()=>({tabs:[]})}});
  t.after(()=>host.close());
  const input={ticket:"A",text:"new"};
  host.runtime.grant({...target,agentId:scope.agentId,resourceId:"A"},true);
  await assert.rejects(host.runtime.invoke(target,{...input,ticket:"B"},"outside",scope,"agent"),/获准/);
  assert.equal(calls.length,0);
  const r=await host.runtime.invoke(target,input,"one",scope,"agent");
  assert.equal(r.status,"pending");
  assert.deepEqual(calls[0].input,{ticket:"A"});
  assert.equal(JSON.stringify(r).includes("private original"),false);
  assert.equal(host.runtime.list(scope).receipts[0].before.state,state);
  const cli=await host.invokeCli({...target,...scope,input,requestId:"cli"});
  assert.equal(cli.source,"cli");
  assert.equal(cli.before,undefined);
  state="changed";
  await assert.rejects(host.runtime.decide(r.id,true),/目标数据已变更/);
  assert.ok(calls.every(op=>op.actionId==="preview"));
  const malformed=structuredClone(sample);
  malformed.actions[1].risk="paid";
  assert.throws(()=>parseCapabilities(malformed,["default"]),/付费/);
  malformed.actions[1].risk="write";
  malformed.eventSources[0].actionId="resolve";
  assert.throws(()=>parseCapabilities(malformed,["default"]),/事件模板/);
});

test("selected part is verified under the same grant after restart without persisting document text", async t=>{
  const dataDir=temp(t);
  let visible=true;
  const deps={dataDir,resolveProject:()=>undefined,bindings:()=>[{
    plugin:{...sample,slug:target.slug,version:"1",webApps:[],identities:[{endpointId:"one",connected:true,account:"a"}]},
    principal:()=>"tenant:A",run:async()=>({remoteId:"A",data:{text:"whole private body",version:"v3",
      blocks:visible?[{id:"section-1",version:"v2",text:"selected private text"}]:[]}}),
  }]};
  const rt=new CapabilityRuntime(deps);
  const loc={...target,actionId:"inspect"};
  rt.grant({...loc,agentId:scope.agentId,resourceId:"A"},true);
  const r=await rt.invoke(loc,{ticket:"A"},"request",scope,"panel");
  const part=await rt.reference(r.id,scope,"section-1");
  assert.equal(part.data.text,"selected private text");
  assert.equal(part.version,"v2");
  rt.close();
  const json=readFileSync(join(dataDir,"capability-journal.json"),"utf8");
  assert.doesNotMatch(json,/private/);
  const restored=new CapabilityRuntime(deps);
  t.after(()=>restored.close());
  assert.deepEqual(restored.list(scope).receipts[0].reference,{partId:"section-1",version:"v2",resourceId:"A"});
  visible=false;
  await assert.rejects(restored.reference(r.id,scope,"section-1"),/不可用/);
  await assert.rejects(restored.reference(r.id,{...scope,channelId:"other"}),/原任务/);
  restored.grant({...loc,agentId:scope.agentId,resourceId:"A"},false);
  await assert.rejects(restored.reference(r.id,scope,"section-1"));
});

test("optional resource panels validate entry, install digest and file confinement; legacy schema still works",async t=>{
  const dataDir=temp(t),source=join(dataDir,"source");
  mkdirSync(source);
  const registry=new KeylinePluginRegistry({dataDir});
  t.after(()=>registry.stopAll());
  const contributes={...structuredClone(sample),connectors:[connector]};
  const view=contributes.resources[0].view;
  const save=()=>writeFileSync(join(source,"manifest.json"),JSON.stringify({
    schemaVersion:2,kind:"plugin",name:"Test",slug:target.slug,version:"2.0.0",author:"test",category:"tools",
    tagline:"test",runtime:{mode:"daemon",transport:"stdio",entry:"index.mjs",permissions:["net:all"]},contributes,
  }));
  writeFileSync(join(source,"index.mjs"),"");
  const src={directoryPath:source,enable:true};
  save();
  await registry.importPlugin(src);
  assert.equal(registry.capabilityPanel(target.slug,"board"),undefined);
  for (const name of ["../x.html","/bad.html","a.js","a/b.html","https://x.test/x.html",42]) {
    view.panelEntry=name;
    assert.throws(()=>parseCapabilities(contributes,["default"]),/包内 HTML/);
  }
  view.panelEntry="panel.html"; save();
  await assert.rejects(registry.importPlugin(src),/512 KiB/);
  writeFileSync(join(source,view.panelEntry),"x".repeat(512*1024+1));
  await assert.rejects(registry.importPlugin(src),/512 KiB/);
  const document="<p>Inbox</p>";
  writeFileSync(join(source,view.panelEntry),document);
  await registry.importPlugin(src);
  assert.equal(registry.capabilityPanel(target.slug,"board"),document);
  assert.equal(registry.capabilityPanel(target.slug,"other"),undefined);
  const installed=join(dataDir,"plugins",target.slug,view.panelEntry);
  writeFileSync(installed,"changed");
  assert.equal(registry.capabilityPanel(target.slug,"board"),undefined);
});

test("desktop view binds to the calling conversation, identity, install and action list; approval stays in host",async t=>{
  const dataDir=temp(t),calls=[];
  let generation=1;
  const manifest={slug:target.slug,version:"2",contributes:parseCapabilities(sample,["default"])};
  const registry={capabilityManifests:()=>[{manifest,generation,platforms:new Map([["default","ext:"+target.slug]])}],
    capabilityPanel:()=>"<h1>Tickets</h1>"};
  const connectors={store:{
    listEndpoints:p=>p==="ext:"+target.slug?["one","two"].map(id=>({id,label:"Service",enabled:true})):[],
    listChannelLinksByChannelIds:()=>[],
  },invokeCapability:async (_ep,_p,op)=>{calls.push(op.actionId);return {data:{state:"open"}};}};
  const store={dataDir,workspace:{getAgent:()=>({id:scope.agentId}),getChannel:()=>({primaryAgentId:scope.agentId})}};
  const host=new CapabilityHost({registry,connectors,store,mcp:{close(){}},browser:{getStatus:()=>({tabs:[]})}});
  t.after(()=>host.close());
  const view={slug:target.slug,id:"board"};
  assert.equal((await host.handle("plugin_capability_list",scope)).panel,undefined);
  assert.equal((await host.handle("plugin_capability_list",{panel:view})).panel,undefined);
  const {panel}=await host.handle("plugin_capability_list",{...scope,panel:view});
  assert.equal(panel.html,"<h1>Tickets</h1>");
  const request={...target,...scope,panel:{id:view.id,revision:panel.revisions.one},input:{ticket:"A"},requestId:"submit"};
  for(const other of [{endpointId:"two"},{channelId:"other"},{actionId:"preview"},{agentId:"other"}]){
    await assert.rejects(host.handle("plugin_capability_invoke",{...request,...other}),/面板/);
  }
  const saved=await host.handle("plugin_capability_invoke",request);
  assert.equal(saved.status,"pending");
  assert.deepEqual(calls,["preview"]);
  generation++;
  await assert.rejects(host.handle("plugin_capability_invoke",request),/面板/);
  const old=await host.handle("plugin_capability_invoke",{...target,...scope,actionId:"inspect",input:{ticket:"A"},requestId:"old"});
  assert.equal(old.status,"success");
});

test("manual resource links stay within an owned local matter and only persist an authorized locator",async t=>{
  const dataDir=temp(t);
  const local={...scope,taskId:"matter:one"};
  const task={id:local.taskId,taskKind:"matter",channelId:local.channelId,ownerAgentId:local.agentId};
  const registry={capabilityManifests:()=>[{manifest:{slug:target.slug,version:"1",contributes:parseCapabilities(sample,["default"])},
    generation:1,platforms:new Map([["default","ext:"+target.slug]])}]};
  let remoteId="A",version=1,external=false;
  const connectors={store:{
    listEndpoints:p=>p==="ext:"+target.slug?[{id:target.endpointId,label:"One",enabled:true}]:[],
    listChannelLinksByChannelIds:()=>external?[{trustScope:"guest"}]:[],
  },invokeCapability:async()=>({remoteId,data:{version,text:"private document"}})};
  const store={dataDir,background:{findTask:id=>id===task.id?task:undefined},
    workspace:{getAgent:()=>({id:scope.agentId}),getChannel:()=>({primaryAgentId:scope.agentId})}};
  const start=()=>new CapabilityHost({registry,connectors,store,mcp:{close(){}},browser:{getStatus:()=>({tabs:[]})}});
  let host=start();
  t.after(()=>host.close());
  const grant={...target,actionId:"inspect",agentId:local.agentId,resourceId:"A"};
  const read=request=>host.runtime.invoke(grant,{ticket:"A"},request,local,"panel");
  const receipt=await read("manual");
  const rpc=(operation,patch={})=>host.handle("plugin_capability_reference",{...local,id:receipt.id,operation,...patch});
  await assert.rejects(rpc("link"),/获准/);
  host.runtime.grant(grant,true);
  assert.ok(host.runtime.list(local).receipts[0].canLink);
  await assert.rejects(rpc("link",{channelId:"other"}),/原伙伴/);
  await assert.rejects(rpc("link",{agentId:"other"}),/原伙伴/);
  await assert.rejects(rpc("link",{taskId:"other"}),/原伙伴/);
  external=true;
  await assert.rejects(rpc("link"),/外部/);
  external=false;
  await rpc("link");
  version++;
  await read("again");
  const rows=host.runtime.list(local).receipts;
  assert.equal(rows.length,1);
  assert.equal(rows[0].id,receipt.id);
  assert.deepEqual(rows[0].reference,{resourceId:"A",version:"2",linked:"manual"});
  task.ownerAgentId="other";
  assert.ok(host.runtime.list(local).receipts.every(r=>!r.reference));
  await assert.rejects(rpc("refresh"),/原伙伴/);
  task.ownerAgentId=local.agentId;
  external=true;
  assert.ok(host.runtime.list(local).receipts.every(r=>!r.reference));
  external=false;
  host.close();
  assert.doesNotMatch(readFileSync(join(dataDir,"capability-journal.json"),"utf8"),/private document/);
  host=start();
  assert.equal(host.runtime.list(local).receipts[0].result,undefined);
  remoteId="B";
  await assert.rejects(rpc("refresh"),/目标/);
  remoteId="A"; version++;
  await rpc("refresh");
  assert.equal(host.runtime.list(local).receipts[0].reference.version,"3");
  await rpc("unlink");
  await assert.rejects(rpc("refresh"),/原事项/);
  await rpc("link");
  host.runtime.grant(grant,false);
  assert.ok(host.runtime.list(local).receipts.every(r=>!r.reference&&!r.result));
});

test("exposed preview tools require an independent grant for the same account and scope", async t => {
  const setup = structuredClone(sample);
  setup.actions.find(a => a.id === "preview").expose = ["agent"];
  const registry = {capabilityManifests:()=>[{manifest:{slug:target.slug,version:"1",contributes:parseCapabilities(setup,["default"])},
    generation:1,platforms:new Map([["default","ext:"+target.slug]])}]};
  const store={dataDir:temp(t),workspace:{getAgent:()=>({id:scope.agentId}),getChannel:()=>({primaryAgentId:scope.agentId})}};
  const connectors = {store:{listEndpoints:p=>p==="ext:"+target.slug?[{id:target.endpointId,label:"One",enabled:true}]:[]}};
  const host=new CapabilityHost({registry,connectors,store,mcp:{close(){}},browser:{getStatus:()=>({tabs:[]})}});
  t.after(()=>host.close());
  const granted={...target,agentId:scope.agentId,resourceId:"A"};
  const visible=()=>host.runtime.tools(scope).some(t=>t.target.actionId===target.actionId);
  host.runtime.grant(granted,true);
  assert.equal(visible(),false);
  await assert.rejects(host.runtime.invoke(target,{ticket:"A",text:"new"},"one",scope,"agent"),/授权预览/);
  host.runtime.grant({...granted,actionId:"preview",resourceId:"B"},true);
  assert.equal(visible(),false);
  host.runtime.grant({...granted,actionId:"preview"},true);
  assert.equal(visible(),true);
  host.runtime.grant({...granted,actionId:"preview"},false);
  assert.equal(visible(),false);
});
