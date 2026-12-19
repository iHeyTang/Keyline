import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { AgentStore } from "./store.ts";
import { ControlledBrowserManager } from "./browser/browser-manager.ts";
import { ConnectorManager } from "./connectors/connector-manager.ts";
import { CapabilityHost } from "./plugins/capability-host.ts";
import { KeylinePluginRegistry, packKeylinePluginDir } from "./plugins/plugin-registry.ts";

// Standalone host checkouts do not require the separately published plugins.
// Both a feature checkout and the shared dev checkout resolve the sibling repo.
const sibling = fileURLToPath(new URL("../../../", import.meta.url));
const official = process.env.KEYLINE_OFFICIAL_PLUGINS_DIR ?? [
  join(sibling, "Keyline-Official-Plugins"),
  resolve(sibling, "../../Keyline-Official-Plugins"),
].find(dir => existsSync(join(dir, "capabilities")));
const options = { skip: !official && "Set KEYLINE_OFFICIAL_PLUGINS_DIR to a v2 checkout" };
const notion = "keyline-connector-notion", libtv = "keyline-libtv";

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
  if (fresh) {
    for (const name of ["notion","libtv"]) {
      const { archive } = packKeylinePluginDir(join(official,"capabilities",name));
      await registry.importPlugin({ archiveBuffer:archive });
    }
  } else registry.loadInstalledPlugins();
  host = new CapabilityHost({store,connectors,registry,browser,mcp});
  const agentId = store.workspace.listAgents()[0].id;
  const channelId = store.workspace.listChannels()[0].id;
  const scope = {agentId, channelId};
  const rpc = (method,args={}) => host.handle("plugin_capability_"+method,args);
  const list = async slug => (await rpc("list",scope)).plugins.find(p => p.slug === slug);
  const run = (target,input,requestId=randomUUID()) => rpc("invoke",{...scope,...target,input,requestId});
  return {host,scope,connectors,list,rpc,run,dataDir,browser,close,store,registry};
}

test("Notion official bridge: account selection, owner grant and task reference survive only the verified identity", options, async t => {
  const id = "a".repeat(32), other = "b".repeat(32);
  let reads = 0, workspace = "workspace-a";
  const server = createServer((req,res) => {
    assert.equal(req.headers.authorization,"Bearer fake-notion");
    res.setHeader("Content-Type","application/json");
    if (req.url === "/users/me") return res.end(JSON.stringify({id:"bot-a",bot:{workspace_id:workspace}}));
    if (req.url === "/pages/"+id) {
      reads++;
      return res.end(JSON.stringify({id,object:"page",url:"https://www.notion.so/"+id,last_edited_time:"2026-10-20T00:00:00Z"}));
    }
    if (req.url.startsWith("/blocks/"+id+"/children?")) return res.end(JSON.stringify({
      results:[{id:"block",type:"paragraph",paragraph:{rich_text:[{plain_text:"Authorized body"}]}}],
    }));
    res.writeHead(404).end("{}");
  });
  await new Promise((ok,fail) => server.once("error",fail).listen(0,"127.0.0.1",ok));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const {store,host,connectors,list,rpc,run,scope,dataDir} = await launch(t,{
    status: async () => ({connected:false}), close() {},
  });
  t.after(() => rmSync(dataDir,{recursive:true,force:true}));
  const platform = "ext:"+notion;
  // Use the real connector credential path. Keep scheduling off while configuring
  // the local endpoint, and exercise verification through the normal worker.
  const ep = await connectors.upsertEndpoint({
    platform,label:"Notion",enabled:false,identityKind:"user_oauth",
    config:{notionApiBase:"http://127.0.0.1:"+server.address().port},
    secrets:{notionToken:"fake-notion"},
  });
  const verified = await connectors.testConnector({endpointId:ep.id});
  assert.equal(verified.externalAppId,workspace);
  assert.equal(store.connectors.getEndpoint(ep.id).externalActorId,"bot-a");
  store.connectors.setEndpointEnabled(ep.id,true);
  const plugin = await list(notion);
  assert.equal(plugin.identities[0].endpointId,ep.id);
  const target = {slug:notion,endpointId:ep.id,actionId:"page.read"};
  const receipt = await run(target,{pageId:id});
  assert.equal(receipt.status,"success",receipt.error);
  assert.equal(receipt.result.data.text,"Authorized body");
  const reference = () => rpc("reference",{...scope,id:receipt.id});
  await assert.rejects(reference(),/获准/);
  const grant = {...target,agentId:scope.agentId,resourceId:id};
  await rpc("grant",{...grant,enabled:true});
  assert.equal((await reference()).text,"Authorized body");
  const tool = host.listTools(scope).find(x => x.target.actionId === "page.read");
  assert.ok(tool);
  await assert.rejects(host.callTool(notion,tool.tool.name,{pageId:other},scope),/获准/);
  assert.equal(reads,2,"reference rechecks current resource access");
  const viaTool = await host.callTool(notion,tool.tool.name,{pageId:id},scope);
  assert.equal(viaTool.status,"success",viaTool.error);
  assert.equal(reads,3);
  const local = store.workspace.createChannel({kind:"direct",primaryAgentId:scope.agentId,title:"Local"});
  const binding = {...target,agentId:scope.agentId,channelId:local.id};
  const rule = {...binding,enabled:true,paramsTemplate:{pageId:"{{payload.externalMessageId}}"}};
  assert.equal((await rpc("flow_upsert",rule)).enabled,true);
  assert.equal((await rpc("flow_status",binding)).enabled,true);
  const automate = pageId => host.automate(binding,{pageId},randomUUID(),ep.id,ep.platform);
  await assert.rejects(automate(other),/获准/);
  assert.equal((await automate(id)).source,"automation");
  assert.equal((await rpc("flow_upsert",{...rule,enabled:false})).enabled,false);
  const cli = {...binding,input:{pageId:id},requestId:randomUUID()};
  assert.equal((await host.invokeCli(cli)).status,"success");
  assert.equal(reads,5);
  assert.doesNotMatch(JSON.stringify(await rpc("list",scope)),/fake-notion/);
  workspace = "workspace-b";
  const refused = await run(target,{pageId:id});
  assert.equal(refused.status,"failed");
  assert.match(refused.error,/身份/);
  assert.equal(reads,5);
  await assert.rejects(reference(),/身份/);
  await connectors.testConnector({endpointId:ep.id});
  assert.equal(host.listTools(scope).filter(x=>x.pluginSlug===notion).length,0);
  await assert.rejects(reference());
  store.connectors.setEndpointEnabled(ep.id,false);
  await assert.rejects(run(target,{pageId:id}),/停用/);
});

test("LibTV official plan: task-bound browser handoff, identity switch and single-order restart", options, async t => {
  let identity;
  const calls = [];
  let revision = 1;
  const mcp = {
    status:async () => ({connected:!!identity,identity}),
    authorize:async a => {
      assert.equal(a.mcpUrl,"https://mcp.liblib.tv/mcp");
      identity = randomUUID();
      return {url:"https://mcp.liblib.tv/authorize"};
    },
    disconnect:async () => { identity=undefined; },
    close() {},
    async invoke(a,op) {
      assert.equal(a.pluginSlug,libtv);
      assert.equal(a.accountId,"studio");
      calls.push(op);
      const projectId = op.input.projectId;
      if (op.handler === "mcp.read_project") return {
        subject:"mock-verified-user",data:{projectId,revision},url:a.mcpPlan.context.url.replace("{id}",projectId),
      };
      if (op.handler === "mcp.generation_submit") return {
        status:"running",remoteId:"order",data:{},nextInput:{projectId,task_id:"order"},
      };
      if (op.handler === "mcp.task_status") return {
        status:"success",remoteId:op.input.task_id,data:{artifact:{id:"asset",type:"video/mp4",url:"https://www.liblib.tv/result.mp4"}},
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
  const account = {slug:libtv,account:"studio"};
  assert.equal((await list(libtv)).identities[0].connected,false);
  await rpc("auth",account);
  const endpointId = (await list(libtv)).identities[0].endpointId;
  const target = {slug:libtv,endpointId};
  const projectId = "chosen";
  const read = {...target,actionId:"project.read"};
  const grant = (actionId) => rpc("grant",{...target,agentId:scope.agentId,actionId,enabled:true});
  await grant("project.read");
  const run = (actionId,input,runId=randomUUID()) => {
    const op = host.listTools(scope).find(t=>t.target.slug===libtv && t.target.actionId===actionId);
    assert.ok(op,"Missing tool "+actionId);
    return host.callTool(libtv,op.tool.name,input,{...scope,runId});
  };
  assert.equal((await list(libtv)).actions.some(a => a.expose.includes("panel")),false);
  await assert.rejects(first.run(read,{projectId}),/入口/);
  const project = await run("project.read",{projectId});
  assert.equal(project.status,"success",project.error);
  const opened = await rpc("open",{...scope,id:project.id});
  const tab = () => browser.getStatus().tabs.find(x=>x.tabId===opened.tabId);
  assert.equal(tab().url,"https://www.liblib.tv/canvas?projectId=chosen");
  assert.equal(tab().owner.taskId,task.id);
  assert.equal(tab().controlState,"human");
  const submit = "generation.submit";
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
  await browser.handleNativeEvent({type:"meta",tabId:opened.tabId,url:"https://www.liblib.tv/canvas?projectId=other"});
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
  assert.equal(preview.url,"https://www.liblib.tv/result.mp4");
  assert.equal(next.browser.getStatus().tabs.find(t=>t.tabId===preview.tabId).owner.kind,"user");
  assert.equal(calls.at(-1).handler,"mcp.task_status");
  assert.equal(calls.at(-1).input.task_id,"order");
  assert.equal(calls.filter(op=>op.risk==="paid").length,1);
  await next.rpc("grant",{...read,agentId:scope.agentId,enabled:true});
  assert.equal(next.host.listTools(scope).filter(x=>x.pluginSlug===libtv).length,3);
  await next.rpc("auth",{...account,disconnect:true});
  await next.rpc("auth",account);
  const other = (await next.list(libtv)).identities[0];
  assert.notEqual(other.endpointId,endpointId);
  assert.equal(next.host.listTools(scope).filter(x=>x.pluginSlug===libtv).length,0);
  await assert.rejects(next.run(read,{projectId}));
  await assert.rejects(next.rpc("decide",{id:wrong.id,approve:true}));
  assert.equal(calls.filter(op=>op.risk==="paid").length,1);
});

test("LibTV order is resumable only by the original owner after disable or reinstall, purge removes body", options, async t => {
  const calls = [];
  let identity = "account-A";
  const mcp = {
    status:async () => ({connected:true,identity}),
    suspend(){},disconnect:async()=>{},close(){},
    async invoke(_account,op) {
      calls.push(op.handler);
      if (op.handler==="mcp.read_project") return {subject:"owner",data:{revision:1,projectId:op.input.projectId}};
      if (op.handler==="mcp.generation_submit") return {
        status:"running",remoteId:"order-1",nextInput:{projectId:op.input.projectId,task_id:"order-1"},data:{},
      };
      assert.equal(op.handler,"mcp.task_status");
      assert.equal(op.input.task_id,"order-1");
      return {status:"success",remoteId:"order-1",data:{done:true}};
    },
  };
  const {host,rpc,list,scope,dataDir,registry,close} = await launch(t,mcp);
  t.after(async()=>{await close();rmSync(dataDir,{recursive:true,force:true});});
  const endpointId = (await list(libtv)).identities[0].endpointId;
  const target = {slug:libtv,endpointId,agentId:scope.agentId};
  for (const actionId of ["project.read","task.status","generation.submit"]) {
    await rpc("grant",{...target,actionId,enabled:true});
  }
  const job = host.listTools(scope).find(t=>t.target.actionId==="generation.submit");
  const input = {projectId:"a",maxCost:5,request:{model:"test",prompt:"private draft"}};
  const {id} = await host.callTool(libtv,job.tool.name,input,{...scope,runId:"once"});
  assert.equal((await rpc("decide",{id,approve:true})).status,"running");
  await rpc("grant",{...target,actionId:"task.status",enabled:false});
  assert.equal((await rpc("list",scope)).receipts.find(r=>r.id===id)?.suspended,true);
  await assert.rejects(host.runtime.refresh(id),/手动/);
  await registry.togglePlugin(libtv,false);
  assert.equal(await list(libtv),undefined);
  await registry.togglePlugin(libtv,true);
  const receipts = async () => (await rpc("list",scope)).receipts.filter(r=>r.id===id);
  const suspended = (await receipts())[0];
  assert.equal(suspended.suspended,true);
  assert.equal(suspended.result.remoteId,"order-1");
  assert.deepEqual(suspended.input,{});
  assert.equal(host.listTools(scope).length,0);
  await assert.rejects(host.runtime.refresh(id),/手动/);
  const {archive}=packKeylinePluginDir(join(official,"capabilities","libtv"));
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
  assert.equal(calls.filter(handler=>handler==="mcp.generation_submit").length,1);
  assert.equal(calls.filter(handler=>handler==="mcp.task_status").length,1);
  await registry.uninstallPlugin(libtv,{purgeData:true});
  const json = readFileSync(join(dataDir,"capability-journal.json"),"utf8");
  assert.doesNotMatch(json,/order-1|private draft|keyline-libtv/);
});
