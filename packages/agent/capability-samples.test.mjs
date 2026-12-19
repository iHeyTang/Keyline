import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
        data:{projectId},url:a.mcpPlan.projectUrl.replace("{id}",projectId),
      };
      if (op.handler === "mcp.generation_submit") return {
        status:"running",remoteId:"order",data:{},nextInput:{projectId,task_id:"order"},
      };
      if (op.handler === "mcp.task_status") return {
        status:"success",remoteId:op.input.task_id,data:{media:"result.mp4"},
      };
      throw new Error("Unexpected handler "+op.handler);
    },
  };
  const first = await launch(t,mcp);
  const {rpc,run,list,browser,scope,store} = first;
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
  const project = await run(read,{projectId});
  assert.equal(project.status,"success",project.error);
  const opened = await rpc("open",{...scope,id:project.id});
  const tab = () => browser.getStatus().tabs.find(x=>x.tabId===opened.tabId);
  assert.equal(tab().url,"https://www.liblib.tv/canvas?projectId=chosen");
  assert.equal(tab().owner.taskId,task.id);
  assert.equal(tab().controlState,"human");
  const submit = {...target,actionId:"generation.submit"};
  const pending = await run(submit,{projectId,request:{model:"test",prompt:"test"}});
  const approve = () => rpc("decide",{id:pending.id,approve:true});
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
  const wrong = await run(submit,{projectId:"other",request:{model:"example"}});
  await assert.rejects(rpc("decide",{id:wrong.id,approve:true}),/项目/);
  assert.equal((await approve()).status,"running");
  assert.equal((await approve()).status,"running");
  assert.equal(calls.filter(op=>op.risk==="paid").length,1);
  await first.close();

  const next = await launch(t,mcp,first.dataDir);
  t.after(() => rmSync(first.dataDir,{recursive:true,force:true}));
  Object.assign(next.scope,scope);
  const saved = await next.rpc("list",scope);
  const order = saved.receipts.find(r=>r.id===pending.id);
  assert.equal(order?.result.remoteId,"order");
  const done = await next.rpc("refresh",{id:pending.id});
  assert.equal(done.status,"success",done.error);
  assert.equal(done.result.remoteId,"order");
  assert.equal(done.result.data.media,"result.mp4");
  assert.equal(calls.at(-1).handler,"mcp.task_status");
  assert.equal(calls.at(-1).input.task_id,"order");
  assert.equal(calls.filter(op=>op.risk==="paid").length,1);
  await next.rpc("grant",{...read,agentId:scope.agentId,enabled:true});
  assert.equal(next.host.listTools(scope).filter(x=>x.pluginSlug===libtv).length,1);
  await next.rpc("auth",{...account,disconnect:true});
  await next.rpc("auth",account);
  const other = (await next.list(libtv)).identities[0];
  assert.notEqual(other.endpointId,endpointId);
  assert.equal(next.host.listTools(scope).filter(x=>x.pluginSlug===libtv).length,0);
  await assert.rejects(next.run(read,{projectId}));
  await assert.rejects(next.rpc("decide",{id:wrong.id,approve:true}));
  assert.equal(calls.filter(op=>op.risk==="paid").length,1);
});
