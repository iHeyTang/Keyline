import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";
import { parseCapabilities } from "./plugins/capability-manifest.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

const slug = "review-example";
const origin = "https://work.example";
const page = "a".repeat(32), otherPage = "b".repeat(32);
const action = (id,resource,risk,resourceKey) => ({
  id,title:id,account:"work",handler:"connector."+id,resource,risk,expose:["agent"],resourceKey,
  inputSchema:{type:"object",properties:resourceKey ? {[resourceKey]:{type:"string"}} : {}},
});
const manifest = {
  schemaVersion:2,kind:"plugin",slug,name:"Review",version:"1.0.0",tagline:"Review fixture",
  runtime:{mode:"daemon",transport:"stdio",entry:"index.mjs",permissions:["net:all"]},
  contributes:{
    accounts:[{id:"work",title:"Work",connectorId:"default"},
      {id:"remote",title:"Remote",mcpUrl:origin+"/mcp",mcpDiscovery:true}],
    connectors:[{role:"account_bridge",capabilities:{ingestion:["pull_poll"]}}],
    resources:["source","page","message"].map(id=>({id,account:"work",title:id,...(id==="page"?{idFormat:"uuid"}:{})})),
    actions:[action("search","source","read"),action("comment","page","write","id"),
      action("lookup","message","read","id"),action("reply","message","send","id")],
    webApps:[
      {id:"board",account:"remote",title:"Board",origins:[origin],homeUrl:origin,urlKeys:["boardUrl"],
        sessionTarget:{query:"board",keys:["boardId","board_id"],selectors:["select_board"]}},
      {id:"library",account:"work",title:"Library",origins:[origin],homeUrl:origin,referenceResources:["message"]},
    ],
  },
};

async function fixture(t) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "kl-receipt-");
  const store = new AgentStore(dir);
  const pages = new Map();
  const engine = new AgentEngine(store,async (method,args)=>{
    if (method==="browser_tab_create") { pages.set(args.tabId,args.url); return {title:"Test",url:args.url}; }
    if (method==="browser_tab_eval") return {result:JSON.stringify({title:"Test",url:pages.get(args.tabId),elements:[]})};
    return {};
  },()=>{});
  onCleanup(async()=>{await engine.close();store.close();});
  const cap = engine.capabilities;
  const source = {directoryPath:mkdtempSync(join(dir,"plugin-"))};
  writeFileSync(join(source.directoryPath,"manifest.json"),JSON.stringify(manifest));
  writeFileSync(join(source.directoryPath,"index.mjs"),"");
  const scope = {agentId:store.workspace.listAgents()[0].id,channelId:store.workspace.listChannels()[0].id};
  const other = {...scope,channelId:"elsewhere"};
  const methods = ["select_board","edit_board"].map((name,i)=>({name,annotations:{readOnlyHint:i===0},
    inputSchema:{type:"object",properties:{boardId:{type:"string"}}}}));
  const writes = [];
  Object.assign(cap.deps.mcp,{
    status:async()=>({connected:true,identity:"fixture"}),discover:async()=>({tools:methods}),isDiscoveryActive:()=>true,
    invokeDiscovered:async (_a,_k,name,input,before)=>{
      before();
      if (name==="edit_board") writes.push(name);
      return {data:{boardUrl:origin+"/?board="+input.boardId}};
    },
  });
  t.mock.method(engine.connectors,"invokeCapability",async (_e,_p,{actionId,input})=>{
    if (actionId==="search") return {data:{items:[{id:page,resource:"page",url:origin+"/"+page}]}};
    if (actionId==="lookup") return {data:{},url:origin+"/"+input.id};
    writes.push(actionId);
    return {data:{}};
  });
  await engine.handle("plugin_import",{...source,enable:true});
  store.connectors.upsertEndpoint({platform:"ext:"+slug,label:"Test",externalAppId:"test"});
  const rpc = (name,args) => engine.handle("plugin_capability_"+name,args);
  const plugin = (await rpc("list",scope)).plugins.find(p=>p.slug===slug);
  const targets = {};
  for (const op of plugin.actions) {
    const endpointId = plugin.identities.find(i=>i.account===op.account).endpointId;
    targets[op.title] = {slug,endpointId,actionId:op.id,agentId:scope.agentId};
    await rpc("grant",{...targets[op.title],enabled:true});
  }
  for (const s of [scope,other]) await cap.prepareAgent(s);
  const call = (name,input,s=scope)=>cap.runtime.invoke(targets[name],input,randomUUID(),s,"agent");
  const open = r=>cap.openForAgent(scope,r.id,r.result.links?.[0].id,r.result.url ?? r.result.links[0].url);
  const resume = tab=>engine.handle("browser_takeover_resume",{tabId:tab.tabId});
  const approve = (r,browserSubject)=>rpc("decide",{id:r.id,approve:true,browserSubject});
  return {other,scope,engine,source,rpc,call,open,resume,approve,writes,targets};
}

test("item links pin the declared resource within one conversation, message references do not lock replies",async t=>{
  const {other,call,open,resume,approve,writes} = await fixture(t);
  const tab = await open(await call("search",{}));
  await approve(await call("comment",{id:otherPage},other));
  const current = await call("comment",{id:page});
  await assert.rejects(approve(current),/交还/);
  await resume(tab);
  await assert.rejects(approve(await call("comment",{id:otherPage})),/不一致/);
  await approve(current);
  await open(await call("lookup",{id:"message-a"}));
  await approve(await call("reply",{id:"message-b"}));
  assert.deepEqual(writes,["comment","comment","reply"]);
});

test("dynamic approvals check both explicit and session targets without prompting for an unverifiable browser identity",async t=>{
  const {scope,other,call,open,resume,approve,rpc,writes} = await fixture(t);
  const selected = await call("select_board",{boardId:"A"});
  const pending = await call("edit_board",{});
  const tab = await open(selected);
  const preview = (await rpc("list",scope)).receipts.find(r=>r.id===pending.id);
  assert.equal(preview.requiresBrowserIdentity,undefined);
  assert.equal(preview.before.target,"A");
  await approve(await call("edit_board",{boardId:"B"},other));
  await resume(tab);
  await assert.rejects(approve(pending,"unverified"),/身份/);
  await approve(pending);
  await assert.rejects(approve(await call("edit_board",{boardId:"B"})),/项目/);
  await call("select_board",{boardId:"B"});
  await assert.rejects(approve(await call("edit_board",{})),/项目/);
  await assert.rejects(approve(await call("edit_board",{boardId:"A"})),/项目/);
  assert.deepEqual(writes,["edit_board","edit_board"]);
});

test("reinstall preview counts affected grants, original scopes remain review-only until individually regranted",async t=>{
  const {scope,source,engine,rpc,targets,call} = await fixture(t);
  const grant = {...targets.comment,resourceId:page,projectId:"project-only"};
  await rpc("grant",{...grant,enabled:true});
  await call("reply",{id:"pending"});
  const preview = await engine.handle("plugin_inspect",source);
  assert.deepEqual(preview.upgradeImpact,{grants:7,partners:1,pending:1});
  assert.equal(preview.addedPermissions,undefined);
  await engine.handle("plugin_import",{...source,enable:true});
  const status = ()=>rpc("list",{agentId:scope.agentId,includeLocalChannels:true});
  const before = await status();
  assert.equal(before.grants.length,0);
  const pending = before.plugins.find(p=>p.slug===slug).pendingGrants;
  assert.equal(pending.length,7);
  assert.deepEqual(pending.find(g=>g.projectId),grant);
  await rpc("grant",{...grant,enabled:true});
  const after = await status();
  assert.deepEqual(after.grants,[grant]);
  assert.equal(after.plugins.find(p=>p.slug===slug).pendingGrants.length,6);
  assert.ok(!JSON.stringify(engine.capabilities.runtime.preferences([scope.agentId])).includes("project-only"));
  await rpc("dismiss_reminders",{slug,agentId:scope.agentId});
  assert.equal((await status()).plugins.find(p=>p.slug===slug).pendingActions,undefined);
});

test("target rules cannot refer to an unrelated account or a credential field",()=>{
  const declarations = structuredClone(manifest.contributes);
  declarations.webApps[0].sessionTarget.keys=["apiKey"];
  assert.throws(()=>parseCapabilities(declarations,["default"]),/动态网页目标/);
  delete declarations.webApps[0].sessionTarget;
  declarations.webApps[0].referenceResources=["message"];
  assert.throws(()=>parseCapabilities(declarations,["default"]),/参考资源/);
});
