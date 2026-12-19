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
