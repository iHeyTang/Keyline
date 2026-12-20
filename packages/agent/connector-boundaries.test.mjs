import { providerExports } from "./connectors/provider-test-fixture.mjs";
import { providerUI } from "./connectors/provider-runtime.ts";
import { setProviderUis } from "../../src/plugins/provider-ui.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentStore } from "./store.ts";
import { ConnectorManager } from "./connectors/connector-manager.ts";
import { LocalMcpBridge } from "./mcp-bridge.ts";
import { handleConnectorsMcpTool } from "./mcp/handlers-connectors.ts";
import { parseAgentSnippetBlock } from "../../src/panels/agent-snippets.ts";

setProviderUis(providerUI());

const { githubWatchTask } = providerExports("github");

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),"keyline-connector-policy-"));
  const store = new AgentStore(dir);
  const agent = store.workspace.listAgents()[0];
  const manager = new ConnectorManager({
    store:store.connectors, getAgentName:()=>agent.name, getAgentOrgId:()=>agent.orgId,
    ensureChannelRecord:args=>store.workspace.listChannels().find(ch=>ch.id===args.id) ?? store.workspace.createChannel({...args,kind:"direct"}), onTriggerPartnerTurn:async()=>{},
    getRemoteApprovalSettings:()=>({mode:"off"}), onRequestExternalSendApproval:()=>{},
  });
  const grant = {agent:{...agent,executionSafetyMode:"workspace_write",mcpPolicy:{partnerAdmin:true}},
    agentId:agent.id,channelId:"channel:general",role:"leader",runId:"fixture",unlockedToolsets:new Set(["connectors"])};
  const calls = [], approvals = [];
  const callbacks = {
    connectorCatalog:()=>manager.listPlatformCatalog({includeSidecarProbe:false}),
    onConnectorTest: async args=>{calls.push(args);return {ok:true};},
    requestApproval: async args=>{approvals.push(args);return "rejected";},
    onConnectorUpsert:async args=>{calls.push(args);return store.connectors.upsertPartnerConnector(args);},
    onConnectorQrBegin:async args=>({...args,sessionId:"mock",verificationUri:"https://qr.example.org"}),
  };
  const bridge = new LocalMcpBridge(store,callbacks);
  const rpc = async (name,args)=>JSON.parse((await bridge.handleRpc(grant,"tools/call",{name,arguments:args})).content[0].text);
  t.after(async()=>{await bridge.close();manager.close();store.close();rmSync(dir,{recursive:true,force:true});});
  return {store,agent,manager,callbacks,calls,approvals,grant,bridge,rpc};
}

test("connection tests that send a message require approval and cannot use read-only routes",async t=>{
  const {grant,rpc,bridge,calls,callbacks,approvals}=fixture(t);
  const input={platform:"webhook",secrets:{webhookUrl:"https://example.invalid/private"}};
  grant.agent.executionSafetyMode="readonly";
  assert.ok(!(await bridge.handleRpc(grant,"tools/list",{})).tools.some(item=>item.name==="connector_test"));
  await assert.rejects(rpc("connector_test",input));
  await assert.rejects(rpc("keyline_toolset_read",{tool:"connector_test",input}));
  grant.agent.executionSafetyMode="workspace_write";
  await assert.rejects(rpc("keyline_toolset_read",{tool:"connector_test",input}));
  await assert.rejects(rpc("connector_test",input),/取消/);
  assert.equal(calls.length,0);
  assert.equal(approvals.length,1);
  assert.ok(!JSON.stringify(approvals).includes("/private"));
  callbacks.requestApproval=async()=>"approved";
  await rpc("connector_test",input);
  assert.equal(calls.length,1);
});

test("installed platform supplies QR, configuration, scopes, policies and mode defaults to MCP",async t=>{
  const {grant,agent,rpc,manager,bridge,calls}=fixture(t);
  const platform="ext:example-service:team";
  manager.registerPlugin({platform,capabilities:{outbound:{}}},{
    platform,name:"Sample",shortName:"Sample",identities:["user_oauth"],isBuiltin:false,role:"account_bridge",
    supportsQrOnboarding:true,configFields:[{key:"project",type:"text",label:"Project"}],
    secretFields:[{key:"access",label:"Access"}],defaultPolicies:{allowDm:false,outboundPolicy:"read_only",modes:["observe_and_digest"]},
  });
  const tools=(await bridge.handleRpc(grant,"tools/list",{})).tools;
  for (const name of ["connector_test","connector_upsert","connector_list","connector_list_chats","connector_qr"]) {
    assert.ok(tools.find(item=>item.name===name).inputSchema.properties.platform.enum.includes(platform));
  }
  const card=await rpc("connector_qr",{action:"begin",platform,agentId:agent.id});
  assert.equal(parseAgentSnippetBlock(JSON.stringify(card.keylineCard))[0].platform,platform);
  const params={platform,agentId:agent.id,config:{project:"team"},secrets:{access:"fixture"}};
  await assert.rejects(rpc("connector_upsert",{...params,config:{access:"wrong-channel"}}));
  const result=await rpc("connector_upsert",params);
  assert.equal(calls[0].identityKind,"user_oauth");
  assert.equal(calls[0].scope.allowDm,false);
  assert.equal(result.outboundPolicy,"read_only");
  assert.deepEqual(result.modes,["observe_and_digest"]);
  await rpc("connector_upsert",{bindingId:result.bindingId,label:"updated"});
  assert.equal(calls[1].endpointId,result.endpointId);
  assert.equal(calls[1].identityKind,"user_oauth");
  assert.equal(calls[1].config.project,"team");
  await manager.unregisterPlugin(platform);
  assert.ok(!(await bridge.handleRpc(grant,"tools/list",{})).tools.find(t=>t.name==="connector_qr").inputSchema.properties.platform.enum.includes(platform));
});

test("manual replies return to the original external group thread and never switch binding",async t=>{
  const {manager,store,agent}=fixture(t);
  const sent=[];
  const platform="ext:thread-fixture";
  manager.registerPlugin({platform, label:"fixture",capabilities:{role:"im_chat",outbound:{supportsThreads:true,canReply:true}},
    send:async(_ctx,target)=>{sent.push(target);return {externalMessageId:"m",chunksSent:1};}},
    {platform,name:"Threads",shortName:"Threads",role:"im_chat",isBuiltin:false,supportsGroups:true});
  const record=store.connectors.upsertPartnerConnector({platform,agentId:agent.id,label:"Threads",enabled:true,
    scope:{groupPolicy:"mention_only"},modes:["observe_and_digest"],outboundPolicy:"require_approval"});
  const endpointId=record.endpoint.id;
  for (const id of ["one","two"]) {
    await manager.handleInboundEvent({platform,endpointId,sourceKind:"group",externalChatId:"group",
      externalThreadId:id,externalEventId:id,externalMessageId:id,senderOpenId:"test",senderType:"user",
      text:"hello",timestamp:Date.now(),mentions:[],mentionsBotSelf:false,mentionsAll:false});
  }
  const links=store.connectors.listChannelLinksForEndpoint(endpointId);
  assert.equal(links.length,2);
  for(const link of links) {
    await manager.sendManualMessageToChannel({channelId:link.channelId,text:"Hi"});
    assert.equal(sent.at(-1).externalThreadId,link.externalThreadId);
  }
  store.connectors.setEndpointEnabled(endpointId,false);
  await assert.rejects(manager.sendManualMessageToChannel({channelId:links[0].channelId,text:"Hi"}),/停用/);
  assert.equal(sent.length,2);
});

test("a first DM does not bind an unclaimed bot to the sender",async t=>{
  const {manager,store}=fixture(t);
  const ep=store.connectors.upsertEndpoint({platform:"dingtalk",label:"Shared",enabled:true});
  await manager.handleInboundEvent({platform:ep.platform,endpointId:ep.id,sourceKind:"owner_dm",externalChatId:"room",
    externalEventId:"one",externalMessageId:"one",senderOpenId:"alice",senderType:"user",
    text:"hello",timestamp:Date.now(),mentions:[],mentionsBotSelf:false,mentionsAll:false});
  assert.equal(store.connectors.getEndpoint(ep.id).config.ownerDmChatId,undefined);
});

test("watcher auto-reply is pinned to the triggering account, repository and issue; legacy tasks prompt",async()=>{
  const watcher={id:"ghwatch:fixture",enabled:true,endpointId:"A",repo:"team/repo",replyMode:"auto_reply",promptTemplate:""};
  const endpoints=["A","B"].map(id=>({id,label:id,enabled:true,platform:"github",config:{}}));
  let requestId=githubWatchTask({watcher,signature:"comment:1",repo:watcher.repo,issueNumber:7,
    labels:[],eventType:"issue_comments",title:"t"},endpoints[0],100).requestId;
  let approvals=0,calls=0;
  const ctx={store:{workspace:{},connectors:{getEndpoint:id=>endpoints.find(e=>e.id===id),listEndpoints:()=>endpoints},
    background:{taskRequestId:()=>requestId,githubWatcher:()=>watcher}},
    callbacks:{requestApproval:async()=>{approvals++;return "rejected";},onGitHubIssueComment:async()=>{calls++;}}};
  const reply=(endpointId,issueNumber,repo=watcher.repo)=>handleConnectorsMcpTool(ctx,{taskId:"fixture"},"github_issue_comment",{endpointId,repo,issueNumber,body:"hello"});
  await reply("A",7);
  await assert.rejects(reply("B",7),/取消/);
  await assert.rejects(reply("A",8),/取消/);
  await assert.rejects(reply("A",7,"other/repo"),/取消/);
  await assert.rejects(reply(undefined,7),/明确选择/);
  requestId=requestId.split(":target:")[0];
  await assert.rejects(reply("A",7),/取消/);
  endpoints[0].enabled=false;
  await assert.rejects(reply("A",7),/明确选择/);
  assert.equal(approvals,4);
  assert.equal(calls,1);
});

test("QR-only plugins keep pixels out of the model, bind the card to its agent, and respect cancellation", async t=>{
  const {agent,manager,callbacks,rpc}=fixture(t);
  const {QrOnboardingService}=await import("./connectors/qr-onboarding.ts");
  const platform="ext:qr-device";
  const pixel="data:image/png;base64,ZmFrZQ==";
  let resolvePoll;
  const plugin={platform,capabilities:{outbound:{}},
    beginQrOnboarding:async()=>({sessionId:"private",qrImageDataUrl:pixel}),
    pollQrOnboarding:()=>new Promise(resolve=>{resolvePoll=resolve;})};
  manager.registerPlugin(plugin,{platform,name:"Device",shortName:"Device",isBuiltin:false,
    role:"im_chat",identities:["user_oauth"],supportsQrOnboarding:true});
  const service=new QrOnboardingService(fetch,()=>({plugin}));
  callbacks.onConnectorQrBegin=args=>service.begin(args);
  const result=await rpc("connector_qr",{action:"begin",platform,agentId:agent.id});
  assert.ok(!JSON.stringify(result).includes("base64"));
  const [card]=parseAgentSnippetBlock(JSON.stringify(result.keylineCard));
  assert.equal(card.sessionImage,true);
  assert.equal(service.image(card.sessionId,platform,"other"),undefined);
  assert.equal(service.image(card.sessionId,platform,agent.id),pixel);
  assert.equal((await service.poll({sessionId:card.sessionId,agentId:"other"},assert.fail)).status,"failed");
  const pending=service.poll({sessionId:card.sessionId,agentId:agent.id},assert.fail);
  await service.cancel(card.sessionId);
  resolvePoll({status:"success",credentials:{}});
  assert.equal((await pending).status,"expired");
  assert.equal(service.image(card.sessionId,platform,agent.id),undefined);
});

test("platform fields preserve public identity, keep URLs out of saved config and reject untrusted admins",async t=>{
  const {rpc,calls,agent,grant}=fixture(t);
  await rpc("connector_upsert",{agentId:agent.id,platform:"dingtalk",
    config:{clientId:"d",approvalCardTemplateId:"tpl"},secrets:{clientSecret:"example"}});
  assert.equal(calls[0].externalAppId,"d");
  assert.equal(calls[0].config.approvalCardTemplateId,"tpl");
  assert.equal(calls[0].secrets.clientId,"d");
  await rpc("connector_upsert",{agentId:agent.id,platform:"webhook",
    config:{webhookFormat:"generic"},secrets:{webhookUrl:"https://example.invalid/private"}});
  assert.equal(calls[1].config.webhookUrl,undefined);
  assert.ok(calls[1].secrets.webhookUrl);
  grant.externalTrustScope="trusted_external";
  await assert.rejects(rpc("connector_list",{includePlatforms:true}));
});

test("neither chat discovery nor a plugin's DM label proves ownership, even with an active binding",async t=>{
  const {manager,store,agent}=fixture(t);
  const {endpoint}=store.connectors.upsertPartnerConnector({platform:"dingtalk",agentId:agent.id,label:"Shared",
    enabled:true,modes:["observe_and_digest"],scope:{allowDm:true,dmPolicy:"open"}});
  await manager.registerDiscoveredChat(endpoint.id,{externalChatId:"dm",sourceKind:"owner_dm",title:"DM"});
  await manager.handleInboundEvent({platform:endpoint.platform,endpointId:endpoint.id,sourceKind:"owner_dm",externalChatId:"dm",
    externalEventId:"dm-one",externalMessageId:"dm-one",senderOpenId:"guest",senderType:"user",
    text:"hello",timestamp:Date.now(),mentions:[],mentionsBotSelf:false,mentionsAll:false});
  const links=store.connectors.listChannelLinksForEndpoint(endpoint.id);
  assert.equal(links.length,1);
  assert.equal(links[0].sourceKind,"peer_dm");
  assert.notEqual(links[0].trustScope,"owner");
  assert.equal(store.connectors.getEndpoint(endpoint.id).config.ownerDmChatId,undefined);
});

test("a partial poll reports missing sources while keeping the successful cursor",async t=>{
  const {manager,store}=fixture(t);
  const platform="ext:partial";
  manager.registerPlugin({platform,capabilities:{outbound:{}},poll:async ctx=>{
    ctx.setCursor("good","2");
    ctx.onPollWarning("source B unavailable");
    return [];
  }},{platform,name:"Partial",shortName:"Partial",isBuiltin:false,role:"feed"});
  const ep=store.connectors.upsertEndpoint({platform,label:"partial",enabled:true});
  await assert.rejects(manager.pollEndpointOnce(ep.id),/source B/);
  assert.equal(store.connectors.getCursor(ep.id,"good"),"2");
});

test("legacy personal IM verifies the pinned account before sending, and invalid receipts never report success", async t=>{
  const {manager,store}=fixture(t);
  const {ExternalConnectorPluginAdapter}=await import("./connectors/external-connector-adapter.ts");
  const platform="ext:personal";
  const plugin=new ExternalConnectorPluginAdapter({platform,manifest:{slug:"personal",name:"Personal",schemaVersion:1,contributes:{}},
    connector:{role:"im_chat",capabilities:{identities:["user_oauth"],ingestion:["push_ws"],outbound:{canReply:true}}}});
  manager.registerPlugin(plugin,{platform,name:"Personal",isBuiltin:false,role:"im_chat",identities:["user_oauth"]});
  const ep=store.connectors.upsertEndpoint({platform,label:"A",enabled:true,externalAppId:"A",identityKind:"user_oauth"});
  let selected="B",sends=0,receipt;
  plugin.callOnEndpoint=async(_ctx,method)=>{
    if (method==="verify") return {ok:true,externalAppId:selected};
    sends++;
    return receipt;
  };
  const send=()=>manager.sendViaEndpoint(ep.id,{externalChatId:"room"},{text:"Hello"});
  await assert.rejects(send(),/账号身份/);
  assert.equal(sends,0);
  const unverified=store.connectors.upsertEndpoint({platform,label:"A",enabled:true,config:{accountId:"A"},identityKind:"user_oauth"});
  await assert.rejects(manager.sendViaEndpoint(unverified.id,{externalChatId:"room"},{text:"hello"}),/个人账号/);
  assert.equal(sends,0);
  selected="A";
  for (receipt of [{ok:false},{},{chunksSent:0,externalMessageId:"bad"}]) await assert.rejects(send(),/核对/);
  receipt={externalMessageId:"sent",chunksSent:1};
  assert.equal((await send()).externalMessageId,"sent");
});
