import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AgentStore } from "./store.ts";
import { ControlledBrowserManager } from "./browser/browser-manager.ts";
import { ConnectorManager } from "./connectors/connector-manager.ts";
import { CapabilityHost } from "./plugins/capability-host.ts";
import { KeylinePluginRegistry, packKeylinePluginDir } from "./plugins/plugin-registry.ts";

const legacy = "example-renderer";

// Legacy mcpPlan contracts remain installable without any official plugin checkout.
// Only the read / paid submission / lookup trio is needed to exercise this protocol.
function legacyPlanArchive(dataDir) {
  const origin = "https://renderer.example.org";
  const text = {type:"string"};
  const action = (id, name, properties, required = []) => ({
    id, title:id, account:"studio", handler:"mcp."+name, risk:"read", expose:["agent"], resourceKey:"projectId",
    inputSchema:{type:"object",properties:{projectId:text,...properties},required:["projectId",...required]},
  });
  const mcpPlan = {
    version:1, identity:{tool:"whoami",subjects:["user"]},
    context:{tool:"select",key:"projectId",parameters:["projectId"],ids:["projectId"],resultIds:["projectId"],
      titles:["title"],versions:["revision"],snapshot:["content"],url:origin+"/canvas?projectId={id}"},
    job:{submit:"start_render",status:"task_status",taskKey:"task_id",requestKey:"request_id",
      taskIds:["task_id"],requestIds:["request_id"],states:["state"],success:["done"],failure:["failed"],
      budget:{key:"maxCost",parameters:["limit"],unit:"credits"},
      artifact:{tool:"inspect",parameter:"id",ids:["id"],returned:["id"],urls:["url"],mediaTypes:["type"],origins:[origin]}},
  };
  const manifest = {
    schemaVersion:2, kind:"plugin", slug:legacy, name:"Renderer", version:"1.0.0", tagline:"Legacy test",
    runtime:{mode:"sandbox-fn",transport:"stdio",entry:"manifest.json",permissions:["net:all"]},
    contributes:{
      accounts:[{id:"studio",title:"Studio",mcpUrl:origin+"/mcp",mcpPlan}],
      webApps:[{id:"canvas",title:"Canvas",account:"studio",origins:[origin]}],
      actions:[
        action("project.read","read_project",{}),
        action("task.status","task_status",{task_id:text,request_id:text}),
        {...action("render.start","start_render",{maxCost:{type:"number"},request:{type:"object"}},["maxCost","request"]),
          risk:"paid",previewAction:"project.read",followUp:"task.status"},
      ],
    },
  };
  const source = mkdtempSync(join(dataDir,"fixture-"));
  writeFileSync(join(source,"manifest.json"),JSON.stringify(manifest));
  return packKeylinePluginDir(source).archive;
}

async function launch(t, mcp, dataDir) {
  const fresh = !dataDir;
  if (fresh) dataDir = mkdtempSync(join(tmpdir(), "keyline-sample-"));
  const store = new AgentStore(dataDir);
  const connectors = new ConnectorManager({ store:store.connectors, plugins:[] });
  const registry = new KeylinePluginRegistry({
    dataDir, connectorManager:connectors, nodePath:process.execPath, disableSandbox:true,
    onCapabilityRetired:(...args)=>host.retire(...args),
  });
  const browser = new ControlledBrowserManager({
    hostCall:async () => ({}),
    driver:{
      createTab:async (_id,url) => ({url,title:"Canvas"}),
      revealTab:async () => {},
      navigate:async (_id,_kind,url) => ({url}),
    },
  });
  let host;
  const close = async () => {
    if (!host) return;
    host.close();
    host = undefined;
    await registry.stopAll();
    connectors.close();
    store.close();
  };
  t.after(close);
  let archive;
  if (fresh) {
    archive = legacyPlanArchive(dataDir);
    await registry.importPlugin({archiveBuffer:archive});
  } else registry.loadInstalledPlugins();
  host = new CapabilityHost({store,connectors,registry,browser,mcp});
  const agent = store.workspace.listAgents()[0];
  const agentId = agent.id;
  const channelId = store.workspace.ensureAgentDirectChannel(agent).id;
  const scope = {agentId, channelId};
  const rpc = (method,args={}) => host.handle("plugin_capability_"+method,args);
  const list = async slug => (await rpc("list",scope)).plugins.find(p => p.slug === slug);
  const run = (target,input,requestId=randomUUID()) => rpc("invoke",{...scope,...target,input,requestId});
  return {host,scope,connectors,list,rpc,run,dataDir,browser,close,store,registry,archive};
}

test("Legacy mcpPlan: task-bound browser handoff, identity switch and single-order restart", async t => {
  let identity;
  const calls = [];
  let revision = 1;
  const mcp = {
    status:async () => ({connected:!!identity,identity}),
    authorize:async a => {
      assert.equal(a.mcpUrl,"https://renderer.example.org/mcp");
      identity = randomUUID();
      return {url:"https://renderer.example.org/authorize"};
    },
    disconnect:async () => { identity=undefined; },
    close() {},
    async invoke(a,op) {
      assert.equal(a.pluginSlug,legacy);
      assert.equal(a.accountId,"studio");
      calls.push(op);
      const projectId = op.input.projectId;
      if (op.handler === "mcp.read_project") return {
        subject:"mock-verified-user",data:{projectId,revision},url:a.mcpPlan.context.url.replace("{id}",projectId),
      };
      if (op.handler === "mcp.start_render") return {
        status:"running",remoteId:"order",data:{},nextInput:{projectId,task_id:"order"},
      };
      if (op.handler === "mcp.task_status") return {
        status:"success",remoteId:op.input.task_id,data:{artifact:{id:"asset",type:"video/mp4",url:"https://renderer.example.org/result.mp4"}},
      };
      throw new Error("Unexpected handler "+op.handler);
    },
  };
  const first = await launch(t,mcp);
  const {rpc,list,browser,scope,store,host} = first;
  const task = store.background.createTask({
    requestId:randomUUID(),title:"Canvas",text:"Prepare canvas",channelId:scope.channelId,assigneeAgentId:scope.agentId,
  },Date.now());
  scope.taskId = task.id;
  const account = {slug:legacy,account:"studio"};
  assert.equal((await list(legacy)).identities[0].connected,false);
  await rpc("auth",account);
  const endpointId = (await list(legacy)).identities[0].endpointId;
  const target = {slug:legacy,endpointId};
  const projectId = "chosen";
  const read = {...target,actionId:"project.read"};
  const grant = (actionId) => rpc("grant",{...target,agentId:scope.agentId,actionId,enabled:true});
  await grant("project.read");
  const run = (actionId,input,runId=randomUUID()) => {
    const op = host.listTools(scope).find(t=>t.target.slug===legacy && t.target.actionId===actionId);
    assert.ok(op,"Missing tool "+actionId);
    return host.callTool(legacy,op.tool.name,input,{...scope,runId});
  };
  assert.equal((await list(legacy)).actions.some(a => a.expose.includes("panel")),false);
  await assert.rejects(first.run(read,{projectId}),/入口/);
  const project = await run("project.read",{projectId});
  assert.equal(project.status,"success",project.error);
  const opened = await rpc("open",{...scope,id:project.id});
  const tab = () => browser.getStatus().tabs.find(x=>x.tabId===opened.tabId);
  assert.equal(tab().url,"https://renderer.example.org/canvas?projectId=chosen");
  assert.equal(tab().owner.taskId,task.id);
  assert.equal(tab().controlState,"human");
  const submit = "render.start";
  const input = {projectId,request:{model:"test",prompt:"test"},maxCost:10};
  await grant(submit);
  const beforeGrant = calls.length;
  await assert.rejects(run(submit,input),/授权/);
  assert.equal(calls.length,beforeGrant);
  await grant("task.status");
  const pending = await run(submit,input,"first");
  assert.equal(pending.before,undefined);
  const approve = (browserSubject="mock-verified-user") => rpc("decide",{id:pending.id,approve:true,browserSubject});
  assert.equal(pending.status,"pending");
  await assert.rejects(approve(),/交还/);
  assert.equal(calls.filter(op=>op.risk==="paid").length,0);
  await browser.resumeFromHuman(opened.tabId);
  assert.equal(tab().controlState,"agent");
  const original = tab().url;
  await browser.handleNativeEvent({type:"meta",tabId:opened.tabId,url:"https://renderer.example.org/canvas?projectId=other"});
  await assert.rejects(approve(),/项目|切换/);
  assert.equal(calls.filter(op=>op.risk==="paid").length,0);
  await browser.handleNativeEvent({type:"meta",tabId:opened.tabId,url:original});
  await assert.rejects(approve("other"),/身份|账号/);
  await assert.rejects(rpc("decide",{id:pending.id,approve:true}),/身份|账号/);
  revision++;
  await assert.rejects(approve(),/变更/);
  assert.equal(calls.some(op=>op.risk==="paid"),false);
  await rpc("decide",{id:pending.id,approve:false});
  const changed = await run(submit,input,"after-edit");
  const continueJob = () => rpc("decide",{id:changed.id,approve:true,browserSubject:"mock-verified-user"});
  const wrong = await run(submit,{...input,projectId:"other"});
  await assert.rejects(rpc("decide",{id:wrong.id,approve:true}),/项目/);
  assert.equal((await continueJob()).status,"running");
  assert.equal((await continueJob()).status,"running");
  assert.equal(calls.filter(op=>op.risk==="paid").length,1);
  await first.close();

  const next = await launch(t,mcp,first.dataDir);
  t.after(() => rmSync(first.dataDir,{recursive:true,force:true}));
  Object.assign(next.scope,scope);
  const saved = await next.rpc("list",scope);
  const order = saved.receipts.find(r=>r.id===changed.id);
  assert.equal(order?.result.remoteId,"order");
  const done = await next.rpc("refresh",{id:changed.id});
  assert.equal(done.status,"success",done.error);
  assert.equal(done.result.remoteId,"order");
  assert.equal(done.result.data.artifact.id,"asset");
  const preview = await next.rpc("open",{...scope,id:done.id,artifact:true});
  assert.equal(preview.url,"https://renderer.example.org/result.mp4");
  assert.equal(next.browser.getStatus().tabs.find(t=>t.tabId===preview.tabId).owner.kind,"user");
  assert.equal(calls.at(-1).handler,"mcp.task_status");
  assert.equal(calls.at(-1).input.task_id,"order");
  assert.equal(calls.filter(op=>op.risk==="paid").length,1);
  await next.rpc("grant",{...read,agentId:scope.agentId,enabled:true});
  assert.equal(next.host.listTools(scope).filter(x=>x.pluginSlug===legacy).length,3);
  await next.rpc("auth",{...account,disconnect:true});
  await next.rpc("auth",account);
  const other = (await next.list(legacy)).identities[0];
  assert.notEqual(other.endpointId,endpointId);
  assert.equal(next.host.listTools(scope).filter(x=>x.pluginSlug===legacy).length,0);
  await assert.rejects(next.run(read,{projectId}));
  await assert.rejects(next.rpc("decide",{id:wrong.id,approve:true}));
  assert.equal(calls.filter(op=>op.risk==="paid").length,1);
});

test("Legacy mcpPlan order is resumable only by the original owner after disable or reinstall, purge removes body", async t => {
  const calls = [];
  let identity = "account-A";
  const mcp = {
    status:async () => ({connected:true,identity}),
    suspend(){},disconnect:async()=>{},close(){},
    async invoke(_account,op) {
      calls.push(op.handler);
      if (op.handler==="mcp.read_project") return {subject:"owner",data:{revision:1,projectId:op.input.projectId}};
      if (op.handler==="mcp.start_render") return {
        status:"running",remoteId:"order-1",nextInput:{projectId:op.input.projectId,task_id:"order-1"},data:{},
      };
      assert.equal(op.handler,"mcp.task_status");
      assert.equal(op.input.task_id,"order-1");
      return {status:"success",remoteId:"order-1",data:{done:true}};
    },
  };
  const {host,rpc,list,scope,dataDir,registry,close,archive} = await launch(t,mcp);
  t.after(async()=>{await close();rmSync(dataDir,{recursive:true,force:true});});
  const endpointId = (await list(legacy)).identities[0].endpointId;
  const target = {slug:legacy,endpointId,agentId:scope.agentId};
  for (const actionId of ["project.read","task.status","render.start"]) {
    await rpc("grant",{...target,actionId,enabled:true});
  }
  const job = host.listTools(scope).find(t=>t.target.actionId==="render.start");
  const input = {projectId:"a",maxCost:5,request:{model:"test",prompt:"private draft"}};
  const {id} = await host.callTool(legacy,job.tool.name,input,{...scope,runId:"once"});
  assert.equal((await rpc("decide",{id,approve:true})).status,"running");
  await rpc("grant",{...target,actionId:"task.status",enabled:false});
  assert.equal((await rpc("list",scope)).receipts.find(r=>r.id===id)?.suspended,true);
  await assert.rejects(host.runtime.refresh(id),/手动/);
  await registry.togglePlugin(legacy,false);
  assert.equal(await list(legacy),undefined);
  await registry.togglePlugin(legacy,true);
  const receipts = async () => (await rpc("list",scope)).receipts.filter(r=>r.id===id);
  const suspended = (await receipts())[0];
  assert.equal(suspended.suspended,true);
  assert.equal(suspended.result.remoteId,"order-1");
  assert.deepEqual(suspended.input,{});
  assert.equal(host.listTools(scope).length,0);
  await assert.rejects(host.runtime.refresh(id),/手动/);
  await registry.importPlugin({archiveBuffer:archive});
  identity="account-B";
  assert.equal((await receipts()).length,0);
  await assert.rejects(rpc("refresh",{id}));
  assert.equal(calls.includes("mcp.task_status"),false);
  identity="account-A";
  assert.equal((await receipts())[0].suspended,true);
  const done = await rpc("refresh",{id});
  assert.equal(done.status,"success",done.error);
  assert.equal(done.result.remoteId,"order-1");
  assert.equal(host.listTools(scope).length,0);
  assert.equal(calls.filter(handler=>handler==="mcp.start_render").length,1);
  assert.equal(calls.filter(handler=>handler==="mcp.task_status").length,1);
  await registry.uninstallPlugin(legacy,{purgeData:true});
  const json = readFileSync(join(dataDir,"capability-journal.json"),"utf8");
  assert.doesNotMatch(json,/order-1|private draft|example-renderer/);
});
