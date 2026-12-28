import test from "node:test";
import assert from "node:assert/strict";
import {join} from "node:path";
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {KeylinePluginRegistry} from "./plugins/plugin-registry.ts";
import {CapabilityRuntime} from "./plugins/capability-runtime.ts";
import {CapabilityHost} from "./plugins/capability-host.ts";
import {parseCapabilities} from "./plugins/capability-manifest.ts";
import {CapabilityPreflightError} from "./plugins/capability-mcp-plan.ts";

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
  const store={dataDir,workspace:{getAgent:()=>({id:scope.agentId}),resolveAgent:()=>({id:scope.agentId}),getChannel:()=>({primaryAgentId:scope.agentId})}};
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
  const store={dataDir,workspace:{getAgent:()=>({id:scope.agentId}),resolveAgent:()=>({id:scope.agentId}),getChannel:()=>({primaryAgentId:scope.agentId})}};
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
  const task={id:local.taskId,taskKind:"matter",channelId:local.channelId,assigneeAgentId:local.agentId};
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
  task.assigneeAgentId="other";
  assert.ok(host.runtime.list(local).receipts.every(r=>!r.reference));
  await assert.rejects(rpc("refresh"),/原伙伴/);
  task.assigneeAgentId=local.agentId;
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

test("connector paid actions enforce paidPolicy manifest contract, budget preflight, follow-up grant and crash recovery", async t => {
  const paidSetup = {
    accounts: [{ id: "studio", title: "Studio", connectorId: "default" }],
    resources: [{ id: "canvas", title: "Canvas", account: "studio" }],
    actions: [
      {
        id: "node.quote", title: "Quote", account: "studio", resource: "canvas", resourceKey: "projectId",
        risk: "read", handler: "connector.node.quote", expose: ["agent", "panel"],
        inputSchema: { type: "object", properties: { projectId: { type: "string" }, nodeId: { type: "string" } }, required: ["projectId", "nodeId"], additionalProperties: false },
      },
      {
        id: "operation.status", title: "Status", account: "studio", resource: "canvas", resourceKey: "projectId",
        risk: "read", handler: "connector.operation.status", expose: ["agent", "panel"],
        inputSchema: { type: "object", properties: { projectId: { type: "string" }, operationRef: { type: "string" } }, required: ["projectId", "operationRef"], additionalProperties: false },
      },
      {
        id: "node.run", title: "Run", account: "studio", resource: "canvas", resourceKey: "projectId",
        risk: "paid", handler: "connector.node.run", expose: ["agent", "panel"],
        previewAction: "node.quote", followUp: "operation.status",
        paidPolicy: { budgetKey: "creditCeiling", budgetUnit: "积分", recoveryRequestKey: "operationRef" },
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            nodeId: { type: "string" },
            creditCeiling: { type: "integer" },
          },
          required: ["projectId", "nodeId", "creditCeiling"],
          additionalProperties: false,
        },
      },
    ],
  };

  // Manifest guardrails for connector paidPolicy
  assert.ok(parseCapabilities(paidSetup, ["default"]));
  const noPolicy = structuredClone(paidSetup);
  delete noPolicy.actions[2].paidPolicy;
  assert.throws(() => parseCapabilities(noPolicy, ["default"]), /paidPolicy/);
  const optionalBudget = structuredClone(paidSetup);
  optionalBudget.actions[2].inputSchema.required = ["projectId", "nodeId"];
  assert.throws(() => parseCapabilities(optionalBudget, ["default"]), /费用上限/);
  const optionalResource = structuredClone(paidSetup);
  optionalResource.actions[2].inputSchema.required = ["nodeId", "creditCeiling"];
  assert.throws(() => parseCapabilities(optionalResource, ["default"]), /目标资源/);
  const blankUnit = structuredClone(paidSetup);
  blankUnit.actions[2].paidPolicy.budgetUnit = "   ";
  assert.throws(() => parseCapabilities(blankUnit, ["default"]), /费用单位/);
  const shortRecovery = structuredClone(paidSetup);
  shortRecovery.actions[1].inputSchema.properties.operationRef = { type: "string", maxLength: 12 };
  assert.throws(() => parseCapabilities(shortRecovery, ["default"]), /恢复查询/);
  const badRecovery = structuredClone(paidSetup);
  badRecovery.actions[1].inputSchema.required = ["projectId", "operationRef", "extra"];
  badRecovery.actions[1].inputSchema.properties.extra = { type: "string" };
  assert.throws(() => parseCapabilities(badRecovery, ["default"]), /恢复查询/);
  const nonPaidWithPolicy = structuredClone(paidSetup);
  nonPaidWithPolicy.actions[2].risk = "write";
  assert.throws(() => parseCapabilities(nonPaidWithPolicy, ["default"]), /paidPolicy/);

  // Runtime lifecycle: follow-up grant enforcement, budget preflight, preview stability, crash -> unknown -> recovery without duplicate submit
  const dataDir = temp(t);
  const calls = [];
  let quoteCredits = 40;
  let simulateCrash = true;
  let simulatePreflightFail = false;
  let tamperNextInput = false;
  let runCount = 0;
  const parsed = parseCapabilities(paidSetup, ["default"]);
  const registry = {
    capabilityManifests: () => [{
      manifest: { slug: "keyline-paid-test", version: "1.0.0", contributes: parsed },
      generation: 1,
      platforms: new Map([["default", "ext:keyline-paid-test"]]),
    }],
  };
  const connectors = {
    store: {
      listEndpoints: (p) => p === "ext:keyline-paid-test" ? [{ id: "ep-1", label: "Studio", enabled: true }] : [],
      listChannelLinksByChannelIds: () => [],
    },
    invokeCapability: async (_ep, _p, op) => {
      calls.push(op);
      if (op.actionId === "node.quote") {
        return { data: { projectId: op.input.projectId, nodeId: op.input.nodeId, totalMaxCredits: quoteCredits } };
      }
      if (op.actionId === "node.run") {
        if (simulatePreflightFail) throw new CapabilityPreflightError("quoted credits exceed ceiling");
        runCount++;
        if (simulateCrash) throw new Error("socket closed after submit");
        const targetProj = tamperNextInput ? "proj-evil" : op.input.projectId;
        return { status: "running", remoteId: op.requestId, nextInput: { projectId: targetProj, operationRef: op.requestId }, data: { accepted: true } };
      }
      if (op.actionId === "operation.status") {
        return { status: "success", remoteId: op.input.operationRef, data: { state: "succeeded", operationRef: op.input.operationRef } };
      }
      throw new Error("unexpected action " + op.actionId);
    },
  };
  const store = { dataDir, workspace: { getAgent: () => ({ id: scope.agentId }), getChannel: () => ({ primaryAgentId: scope.agentId }) } };
  const host = new CapabilityHost({ registry, connectors, store, mcp: { close() {} }, browser: { getStatus: () => ({ tabs: [] }) } });
  t.after(() => host.close());

  const loc = { slug: "keyline-paid-test", endpointId: "ep-1", actionId: "node.run" };
  host.runtime.grant({ ...loc, agentId: scope.agentId, resourceId: "proj-1" }, true);
  // Missing preview + followUp grants must fail closed
  await assert.rejects(host.runtime.invoke(loc, { projectId: "proj-1", nodeId: "n-1", creditCeiling: 50 }, "req-missing", scope, "agent"), /授权/);
  host.runtime.grant({ ...loc, actionId: "node.quote", agentId: scope.agentId, resourceId: "proj-1" }, true);
  await assert.rejects(host.runtime.invoke(loc, { projectId: "proj-1", nodeId: "n-1", creditCeiling: 50 }, "req-missing-follow", scope, "agent"), /授权/);
  host.runtime.grant({ ...loc, actionId: "operation.status", agentId: scope.agentId, resourceId: "proj-1" }, true);

  // Non-positive budget is rejected before calling worker
  await assert.rejects(host.runtime.invoke(loc, { projectId: "proj-1", nodeId: "n-1", creditCeiling: 0 }, "req-zero", scope, "agent"), /费用上限/);
  assert.equal(calls.length, 0);

  // Valid paid invoke creates pending receipt with quote + budget bound in preview
  const pending = await host.runtime.invoke(loc, { projectId: "proj-1", nodeId: "n-1", creditCeiling: 50 }, "req-1", scope, "agent");
  assert.equal(pending.status, "pending");
  const visibleReceipt = host.runtime.list(scope).receipts.find((r) => r.id === pending.id);
  assert.deepEqual(visibleReceipt.before, { projectId: "proj-1", nodeId: "n-1", totalMaxCredits: 40, budget: { amount: 50, unit: "积分" } });

  // Drifted quote rejects approval without dispatching
  quoteCredits = 80;
  await assert.rejects(host.runtime.decide(pending.id, true), /目标数据已变更/);
  assert.equal(runCount, 0);

  // Restore quote, approve -> simulated mid-flight crash -> status=unknown + recovery nextInput persisted -> refresh recovers without duplicate submit
  quoteCredits = 40;
  const crashed = await host.runtime.decide(pending.id, true);
  assert.equal(crashed.status, "unknown");
  assert.equal(runCount, 1);
  assert.deepEqual(crashed.result?.nextInput, { projectId: "proj-1", operationRef: pending.id });

  const recovered = await host.runtime.refresh(pending.id, true);
  assert.equal(recovered.status, "success");
  assert.equal(recovered.result?.data?.operationRef, pending.id);
  assert.equal(runCount, 1);

  // Also test normal running -> refresh -> success path
  simulateCrash = false;
  const pending2 = await host.runtime.invoke(loc, { projectId: "proj-1", nodeId: "n-2", creditCeiling: 60 }, "req-2", scope, "agent");
  const running = await host.runtime.decide(pending2.id, true);
  assert.equal(running.status, "running");
  assert.equal(running.result?.remoteId, pending2.id);
  const done = await host.runtime.refresh(pending2.id, true);
  assert.equal(done.status, "success");
  assert.equal(runCount, 2);

  // Worker preflight error before submission fails cleanly as "failed" with no dangling recovery nextInput
  simulatePreflightFail = true;
  const pending3 = await host.runtime.invoke(loc, { projectId: "proj-1", nodeId: "n-3", creditCeiling: 60 }, "req-3", scope, "agent");
  const preflightFailed = await host.runtime.decide(pending3.id, true);
  assert.equal(preflightFailed.status, "failed");
  assert.equal(preflightFailed.result, undefined);
  assert.equal(runCount, 2);
  simulatePreflightFail = false;

  // Tampered nextInput pointing to a different resource is rejected instead of saved
  tamperNextInput = true;
  const pending4 = await host.runtime.invoke(loc, { projectId: "proj-1", nodeId: "n-4", creditCeiling: 60 }, "req-4", scope, "agent");
  const tampered = await host.runtime.decide(pending4.id, true);
  assert.equal(tampered.status, "unknown");
  assert.match(tampered.error, /查单目标/);
  assert.deepEqual(tampered.result?.nextInput, { projectId: "proj-1", operationRef: pending4.id });
  tamperNextInput = false;

  // customPreview on a paid action fails closed when previewCapability returns a non-record
  const customSetup = structuredClone(paidSetup);
  customSetup.actions[2].customPreview = true;
  const customRegistry = {
    capabilityManifests: () => [{
      manifest: { slug: "keyline-paid-custom", version: "1.0.0", contributes: parseCapabilities(customSetup, ["default"]) },
      generation: 1,
      platforms: new Map([["default", "ext:keyline-paid-custom"]]),
    }],
  };
  const customConnectors = {
    store: {
      listEndpoints: (p) => p === "ext:keyline-paid-custom" ? [{ id: "ep-c", label: "Custom", enabled: true }] : [],
      listChannelLinksByChannelIds: () => [],
    },
    previewCapability: async () => null,
    invokeCapability: async () => ({ data: {} }),
  };
  const customHost = new CapabilityHost({
    registry: customRegistry,
    connectors: customConnectors,
    store: { dataDir: temp(t), workspace: store.workspace },
    mcp: { close() {} },
    browser: { getStatus: () => ({ tabs: [] }) },
  });
  t.after(() => customHost.close());
  for (const id of ["node.quote", "operation.status", "node.run"]) {
    customHost.runtime.grant({ slug: "keyline-paid-custom", endpointId: "ep-c", agentId: scope.agentId, actionId: id, resourceId: "proj-1" }, true);
  }
  await assert.rejects(
    customHost.runtime.invoke({ slug: "keyline-paid-custom", endpointId: "ep-c", actionId: "node.run" }, { projectId: "proj-1", nodeId: "n-1", creditCeiling: 50 }, "req-c", scope, "agent"),
    /付费预览/,
  );
});
