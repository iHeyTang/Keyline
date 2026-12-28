import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapabilityHost } from "./plugins/capability-host.ts";
import { CapabilityMcp } from "./plugins/capability-mcp.ts";
import { CodexMcpMissingUrl } from "./plugins/codex-mcp-client.ts";
import { parseCapabilities } from "./plugins/capability-manifest.ts";
import { McpPreflightError } from "./plugins/capability-mcp-plan.ts";

const account = {pluginSlug:"workbench",accountId:"editor",mcpUrl:"https://example.org/editor/mcp",mcpDiscovery:true};
const scope = {agentId:"author",channelId:"inbox"};
const registration = {provider:"codex",name:"local-work"};
const schema = {type:"object",properties:{}};

function fixture(t) {
  const vault = new Map();
  const state = {
    signedIn:true, user:"u-1", active:"a-1", calls:[], opened:0, closed:0,
    tools:[
      {name:"who_am_i",inputSchema:schema,annotations:{readOnlyHint:true}},
      {name:"read_document",inputSchema:schema,annotations:{readOnlyHint:true}},
      {name:"publish",inputSchema:schema,annotations:{readOnlyHint:false}},
    ],
  };
  const create = () => {
    const mcp = new CapabilityMcp({
      hostSecretGet:async k=>vault.get(k),hostSecretSet:async(k,v)=>vault.set(k,v),hostSecretDelete:async k=>vault.delete(k),
    });
    t.after(()=>mcp.close());
    mcp.detectCodex = async url=>({command:"/private/cli-path",sources:state.signedIn && url===account.mcpUrl ? [registration] : []});
    mcp.openCodex = async ({command,server,url})=>{
      assert.equal(command,"/private/cli-path");
      assert.equal(server,registration.name);
      assert.equal(url,account.mcpUrl);
      const session = ++state.opened;
      let closed = false;
      return {
        tools:structuredClone(state.tools),
        refresh:async()=> {
          assert.ok(!closed);
          if (!state.signedIn) throw Error("logged out");
          return structuredClone(state.tools);
        },
        call:async(name,input)=>{
          assert.ok(!closed);
          state.calls.push({name,input,session});
          if (state.pause) await state.pause();
          const data = name===state.tools[0].name
            ? {identity:{userId:state.user,nickname:"测试人"},activeAccountId:state.active}
            : {ok:true,session};
          return {content:[{type:"text",text:JSON.stringify(data)}],structuredContent:null};
        },
        close(){if (!closed) state.closed++; closed=true;},
      };
    };
    return mcp;
  };
  return {state,create,vault,mcp:create()};
}

test("reuse checks the exact current source, persists a reference only and leaves Codex intact after unlink",async t=>{
  const {mcp,create,state,vault}=fixture(t);
  assert.deepEqual(await mcp.localOptions(account),{sources:[registration]});
  assert.equal(state.opened,0);
  await assert.rejects(mcp.reuse(account,"other"));
  await assert.rejects(mcp.reuse({...account,mcpUrl:account.mcpUrl+"/other"},registration.name));
  await assert.rejects(mcp.reuse({...account,mcpDiscovery:false},registration.name));
  state.signedIn=false;
  await assert.rejects(mcp.reuse(account,registration.name));
  assert.equal(vault.size,0);
  state.signedIn=true;
  const {identity} = await mcp.reuse(account,registration.name);
  assert.deepEqual(Object.keys(JSON.parse([...vault.values()][0])).sort(),
    ["accountLabel","identity","probe","provider","server","subject"]);
  assert.equal(state.opened,state.closed);
  await assert.rejects(mcp.authorize(account),/已连接/);
  mcp.close();
  const next = create();
  const restored = await next.status(account);
  assert.equal(restored.identity,identity);
  assert.equal(restored.source,"codex");
  assert.equal(restored.accountLabel,"测试人");
  assert.equal((await next.testConnection(account)).toolCount,3);
  assert.equal((await next.status({...account,accountId:"other"})).connected,false);
  await next.disconnect(account);
  assert.equal(vault.size,0);
  assert.ok((await next.localOptions(account)).sources.length);
  assert.notEqual((await next.reuse(account,registration.name)).identity,identity);
  assert.equal(state.calls.every(c=>c.name==="who_am_i"),true);
});

test("legacy Codex may switch to the matching managed registration before reading identity, never after a call",async t=>{
  const {mcp,state,vault}=fixture(t);
  const detect=mcp.detectCodex, open=mcp.openCodex;
  const managed={command:"/managed/codex",sources:[registration]};
  let candidate, attempts=0;
  mcp.detectCodex=async (url,signal,source)=>source==="managed" ? candidate : detect(url);
  mcp.openCodex=async opts=>{
    attempts++;
    if (opts.command===managed.command) return open({...opts,command:"/private/cli-path"});
    throw new CodexMcpMissingUrl();
  };
  for (candidate of [{sources:[]},{...managed,sources:[{...registration,name:"other"}]},
    {...managed,command:"/private/cli-path"}]) {
    await assert.rejects(mcp.reuse(account,registration.name),/完整服务地址/);
    assert.equal(vault.size,0);
  }
  assert.equal(attempts,3);
  candidate=managed;
  await mcp.reuse(account,registration.name);
  assert.equal(attempts,5);
  assert.equal(state.calls.length,1);
  assert.equal((await mcp.testConnection(account)).toolCount,3);
  state.user="different";
  await assert.rejects(mcp.testConnection(account),/账号已变化/);
  attempts=0;
  mcp.openCodex=async ()=>{ attempts++; throw new Error("service unavailable"); };
  await assert.rejects(mcp.testConnection(account),/service unavailable/);
  assert.equal(attempts,1);
  let calls=0;
  mcp.openCodex=async opts=>({...await open(opts),call:async()=>{calls++;throw new CodexMcpMissingUrl();}});
  await assert.rejects(mcp.testConnection(account),CodexMcpMissingUrl);
  assert.equal(calls,1);
});

test("diagnostics are generic, require a stable subject and never guess writable or ambiguous tools",async t=>{
  const {mcp,state,vault}=fixture(t);
  const probe=state.tools[0];
  probe.annotations.readOnlyHint=false;
  await assert.rejects(mcp.reuse(account,registration.name),/单独授权/);
  probe.annotations.readOnlyHint=true;
  probe.annotations.destructiveHint=true;
  await assert.rejects(mcp.reuse(account,registration.name),/单独授权/);
  delete probe.annotations.destructiveHint;
  probe.inputSchema={...schema,required:["target"]};
  await assert.rejects(mcp.reuse(account,registration.name),/单独授权/);
  probe.inputSchema=schema;
  state.tools.push({...probe,name:"get_me"});
  await assert.rejects(mcp.reuse(account,registration.name),/单独授权/);
  state.tools.pop();
  probe.name="check_connection";
  await assert.rejects(mcp.reuse(account,registration.name),/单独授权/);
  assert.equal(state.calls.length,0);
  probe.description="Check the current user and connection details";
  state.user=state.active=undefined;
  await assert.rejects(mcp.reuse(account,registration.name),/单独授权/);
  assert.equal(vault.size,0);
  state.active="a-1";
  await mcp.reuse(account,registration.name);
  assert.equal(state.opened,state.closed);
});

test("per-task Codex sessions preserve targets and block account or tool changes before a write",async t=>{
  const {mcp,state}=fixture(t);
  await mcp.reuse(account,registration.name);
  const [a,b] = await Promise.all(["one","two"].map(s=>mcp.discover(account,s)));
  let sent=0;
  const run = (key,tool)=>mcp.invokeDiscovered(account,key,tool.name,{},()=>sent++,tool);
  const x=await run("one",a.tools[1]);
  const y=await run("two",b.tools[1]);
  assert.notEqual(x.data.session,y.data.session);
  await assert.rejects(run("one",b.tools[2]),McpPreflightError);
  state.active="a-2";
  await assert.rejects(run("one",a.tools[2]),/账号已变化/);
  state.active="a-1";
  state.tools[2].description="Changed semantics";
  await assert.rejects(run("two",b.tools[2]),McpPreflightError);
  assert.equal(sent,2);
  assert.ok(state.calls.every(c=>c.name!=="publish"));
  await mcp.disconnect(account);
  assert.equal(state.opened,state.closed);
});

test("uninstall or disconnect while verifying cannot finish a stale binding or overlap native login",async t=>{
  const {mcp,state,vault}=fixture(t);
  const entered=Promise.withResolvers(), resume=Promise.withResolvers();
  state.pause=()=>{entered.resolve();return resume.promise;};
  const linking=mcp.reuse(account,registration.name);
  await entered.promise;
  await assert.rejects(mcp.authorize(account),/正在授权/);
  await assert.rejects(mcp.reuse(account,registration.name),/正在授权/);
  await mcp.disconnect(account);
  resume.resolve();
  await assert.rejects(linking);
  assert.equal(vault.size,0);
  assert.equal(state.opened,state.closed);
});

test("desktop reuses the verified catalog, keeps agent grants separate, and invalidates stale sessions on failed verification",async t=>{
  const {mcp,state}=fixture(t);
  const dataDir=mkdtempSync(join(tmpdir(),"keyline-mcp-connection-"));
  const {pluginSlug:slug,accountId:id,...declaration}=account;
  const manifest={slug,name:"Workbench",version:"1.0",contributes:parseCapabilities({accounts:[{...declaration,id,title:"Workbench OAuth"}]},[])};
  const registry={capabilityManifests:()=>[{manifest,generation:1,platforms:new Map()}]};
  const host=new CapabilityHost({registry,connectors:{store:{listEndpoints:()=>[],listChannelLinksByChannelIds:()=>[]}},
    store:{dataDir,workspace:{getAgent:()=>({id:scope.agentId}),resolveAgent:()=>({id:scope.agentId})}},mcp,browser:{getStatus:()=>({tabs:[]})}});
  t.after(()=>{host.close();rmSync(dataDir,{recursive:true,force:true});});
  const auth=args=>host.handle("plugin_capability_auth",{slug,account:id,...args});
  const plugin=async()=> (await host.handle("plugin_capability_list",{})).plugins.find(p=>p.slug===slug);
  assert.equal((await plugin()).identities[0].connected,false);
  await assert.rejects(auth({operation:"detect",slug:"unknown"}));
  await assert.rejects(auth({operation:"unknown"}));
  assert.deepEqual(await auth({operation:"detect"}),{sources:[registration]});
  assert.deepEqual(await auth({operation:"reuse",server:registration.name}),{});
  const connected = await plugin();
  assert.equal(state.opened,1);
  const identity=connected.identities[0];
  assert.equal(identity.accountLabel,"测试人");
  assert.equal(identity.sourceName,registration.name);
  assert.equal(host.listTools(scope).length,0);
  assert.equal(connected.actions.length,3);
  const grant = {slug,endpointId:identity.endpointId,agentId:scope.agentId,actionId:connected.actions[1].id,enabled:true};
  await host.handle("plugin_capability_grant",grant);
  await host.prepareAgent(scope);
  assert.ok(host.listTools(scope).some(t=>t.target.actionId===grant.actionId));
  state.user="different";
  await assert.rejects(auth({operation:"test"}),/账号已变化/);
  assert.equal(state.opened,state.closed);
  const invalid=await plugin();
  assert.equal(invalid.identities[0].reauthorize,true);
  assert.equal(invalid.actions.length,0);
  state.user="u-1";
  assert.deepEqual(await auth({operation:"test"}),{toolCount:3,accountLabel:"测试人"});
  assert.equal((await plugin()).identities[0].connected,true);
  await auth({disconnect:true});
  assert.equal((await plugin()).identities[0].connected,false);
  await auth({operation:"reuse",server:registration.name});
  assert.notEqual((await plugin()).identities[0].endpointId,grant.endpointId);
  assert.equal(host.listTools(scope).length,0);
});
