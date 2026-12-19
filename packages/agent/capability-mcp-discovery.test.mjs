import assert from "node:assert/strict";
import test from "node:test";
import { CapabilityMcp } from "./plugins/capability-mcp.ts";
import { McpPreflightError } from "./plugins/capability-mcp-plan.ts";

function server(t, {stateless=false} = {}) {
  const state = { access:"fake-access-only-for-request-headers", refresh:"fake-refresh-only-for-authorization",
    identity:"one", handshakes:0, requests:[], calls:[], tools:[
      {name:"doctor", inputSchema:{type:"object",properties:{},additionalProperties:false}, annotations:{readOnlyHint:true}},
      {name:"target_project", inputSchema:{type:"object",properties:{key:{type:"string"}},required:["key"]}},
      {name:"render", description:"Start a job", inputSchema:{
        type:"object", properties:{frames:{type:"integer"},params:{type:"object",properties:{dry:{enum:[true]}},additionalProperties:false}},
        required:["frames"], additionalProperties:false,
      },annotations:{readOnlyHint:false}},
    ] };
  const account = {pluginSlug:"test",accountId:"studio",mcpUrl:"https://mcp.example.org/tools",mcpDiscovery:true,mcpTimeoutSeconds:1200};
  const client = new CapabilityMcp({
    hostSecretGet: async () => JSON.stringify({access:state.access,refresh:state.refresh,identity:state.identity}),
    hostSecretDelete: async () => {state.access="";},
  });
  t.after(()=>client.close());
  const bindings = new Map();
  t.mock.method(globalThis,"fetch",async (url,req) => {
    assert.equal(url,account.mcpUrl);
    assert.equal(req.headers.Authorization,"Bearer "+state.access);
    const {id,method,params} = JSON.parse(req.body);
    state.requests.push(method);
    const message = result => ({id,jsonrpc:"2.0",result});
    const frame = result => Response.json(message(result));
    const session = req.headers["MCP-Session-Id"];
    if (method === "initialize") {
      assert.equal(session,undefined);
      const sid = "session-"+(++state.handshakes);
      return Response.json(message({protocolVersion:"2025-06-18",instructions:"Read the catalog before submitting."}),
        {headers:stateless?{}:{"MCP-Session-Id":sid}});
    }
    assert.equal(req.headers["MCP-Protocol-Version"],"2025-06-18");
    if (!stateless) assert.match(session,/^session-\d+$/);
    if (method === "notifications/initialized") return new Response(null,{status:202});
    if (method === "tools/list") {
      if (state.waitForList) await state.waitForList();
      if (state.malformed) return new Response("invalid "+state.access);
      return frame(params.cursor ? {tools:state.tools.slice(1)} : {tools:[state.tools[0]],nextCursor:"2"});
    }
    assert.equal(method,"tools/call");
    state.calls.push({session,...params});
    if (state.expired) return new Response(null,{status:404});
    if (state.lost) throw new Error("connection lost");
    if (params.name === "target_project") bindings.set(session,params.arguments.key);
    const result = {key:bindings.get(session), frames:params.arguments.frames,
      ...(state.echo ? {text:state.refresh} : {})};
    const data = JSON.stringify(message({content:[{type:"text",text:JSON.stringify(result)}]}));
    return new Response("data: "+data+"\n\n",{headers:{"Content-Type":"text/event-stream"}});
  });
  const find = async (scope="thread-A",a=account) => {
    const out = await client.discover(a,scope);
    assert.equal(out.instructions,"Read the catalog before submitting.");
    return Object.fromEntries(out.tools.map(x=>[x.name,x]));
  };
  const invoke = (scope,descriptor,input={},guard=()=>{}) => client.invokeDiscovered(account,scope,descriptor.name,input,guard,descriptor);
  return {state,account,client,find,invoke};
}

test("MCP discovery keeps one serialized target per task, never shares descriptors across accounts or sessions", async t => {
  const {state,account,client,find,invoke} = server(t);
  const [a,b] = await Promise.all([find("A"),find("B")]);
  assert.equal((await find("A")).render,a.render);
  assert.ok(client.isDiscoveryActive(account,"A",a.render));
  assert.ok(!client.isDiscoveryActive(account,"B",a.render));
  assert.ok(!client.isDiscoveryActive({...account,accountId:"other"},"A",a.render));
  await assert.rejects(invoke("A",b.render,{frames:3}),McpPreflightError);
  await assert.rejects(invoke("A",{...a.render},{frames:3}),McpPreflightError);
  await invoke("A",a.doctor);
  const [,,x,y] = await Promise.all([
    invoke("A",a.target_project,{key:"first"}), invoke("B",b.target_project,{key:"second"}),
    invoke("A",a.render,{frames:4}), invoke("B",b.render,{frames:2}),
  ]);
  assert.deepEqual(x.data,{key:"first",frames:4});
  assert.deepEqual(y.data,{key:"second",frames:2});
  assert.equal(state.handshakes,2);
  assert.equal(state.calls.length,5);
  assert.equal(state.calls[0].session,state.calls.find(c=>c.arguments.frames===4).session);
  assert.ok(!JSON.stringify([a,b,x,y]).includes(state.access));
});

test("live schema, nested constraints, current annotation and final grant are checked before dispatch", async t => {
  const {state,client,account,find,invoke} = server(t);
  const {render} = await find("A");
  assert.ok(Object.isFrozen(render.inputSchema.properties.frames));
  let guards = 0;
  for (const args of [{},{frames:"1"},{frames:1.2},{frames:1,surprise:true},{frames:1,params:{dry:false}}]) {
    await assert.rejects(invoke("A",render,args,()=>guards++),McpPreflightError);
  }
  assert.equal(guards,0);
  await assert.rejects(invoke("A",render,{frames:1},()=>{throw new Error("revoked");}),/revoked/);
  state.tools[2].inputSchema.required.push("params");
  await assert.rejects(invoke("A",render,{frames:1}),/声明已变化/);
  assert.equal(client.isDiscoveryActive(account,"A",render),false);
  const changed = (await find("A")).render;
  state.tools[2].annotations.destructiveHint=true;
  await assert.rejects(invoke("A",changed,{frames:1,params:{dry:true}}),McpPreflightError);
  assert.equal(state.calls.length,0);
  const fresh = (await find("A")).render;
  const args = {frames:1,params:{dry:true}};
  await invoke("A",fresh,args,()=>{guards++;args.frames=5;});
  assert.equal(guards,1);
  assert.equal(state.calls[0].arguments.frames,1);
});

test("when session or response is lost, an attempted write is never replayed, including after new discovery", async t => {
  const {state,client,account,find,invoke} = server(t);
  const a = await find("A");
  state.expired = true;
  await assert.rejects(invoke("A",a.render,{frames:1}),e=>!(e instanceof McpPreflightError) && /404/.test(e.message));
  assert.equal(client.isDiscoveryActive(account,"A",a.render),false);
  state.expired = false;
  await assert.rejects(invoke("A",a.render,{frames:1}),McpPreflightError);
  const b = await find("A");
  await assert.rejects(invoke("A",a.render,{frames:1}),McpPreflightError);
  state.lost=true;
  await assert.rejects(invoke("A",b.render,{frames:1}),e=>!(e instanceof McpPreflightError));
  assert.equal(state.handshakes,2);
  assert.equal(state.calls.length,2);
});

test("stateless sessions remain scoped, idle sessions are bounded and account lifecycle invalidates pending access", async t => {
  const {state,client,account,find,invoke} = server(t,{stateless:true});
  const a = await find("A");
  await invoke("A",a.doctor);
  for (let index=0; index<32; index++) await find("scope-"+index);
  assert.equal(client.isDiscoveryActive(account,"A",a.doctor),false);
  const active = await find("A");
  state.identity = "two";
  await assert.rejects(invoke("A",active.render,{frames:1}),McpPreflightError);
  const b = await find("B");
  client.suspend(account);
  assert.ok(!client.isDiscoveryActive(account,"B",b.doctor));
  const c = await find("C");
  await client.disconnect(account);
  assert.ok(!client.isDiscoveryActive(account,"C",c.doctor));
  assert.equal(state.calls.length,1);
  client.close();
  await assert.rejects(find("D"));
});

test("MCP discovery refuses credential echoes and malformed frames without exposing responses", async t => {
  const {state,find,invoke} = server(t);
  const failClosed = e => !e.message.includes(state.access) && !e.message.includes(state.refresh);
  state.malformed=true;
  await assert.rejects(find("A"),failClosed);
  state.malformed=false;
  state.tools[0].description = "leak "+state.access;
  await assert.rejects(find("A"),failClosed);
  state.tools[0].description = "profile";
  const {doctor} = await find("A");
  state.echo=true;
  await assert.rejects(invoke("A",doctor),failClosed);
});

test("disabling an account during rediscovery stops queued calls before tools/call",async t => {
  const {state,account,client,find,invoke} = server(t);
  const {render} = await find("A");
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  state.waitForList=()=>{entered.resolve();return resume.promise;};
  const first = invoke("A",render,{frames:1});
  const second = invoke("A",render,{frames:2});
  await entered.promise;
  client.suspend(account);
  resume.resolve();
  await assert.rejects(first,McpPreflightError);
  await assert.rejects(second,McpPreflightError);
  assert.equal(state.calls.length,0);
});

test("declared MCP tools retain their independent legacy sessions without exposing discovery as an unrestricted fallback", async t => {
  const {state,account,client,find} = server(t);
  const legacy = {...account,mcpDiscovery:undefined,mcpTimeoutSeconds:undefined};
  const invoke = a => client.invoke(a,{handler:"mcp.doctor",risk:"read",input:{},requestId:"check"});
  await invoke(legacy);
  await invoke(legacy);
  await assert.rejects(find("A",legacy));
  await assert.rejects(invoke(account));
  assert.deepEqual(state.calls.map(c=>c.session),["session-1","session-2"]);
});

test("bounded MCP timeout and structural checks cannot dispatch invalid input",async t => {
  const {state,account,client,find} = server(t);
  const {render} = await find();
  const invoke = (args,seconds) => client.invokeDiscovered({...account,mcpTimeoutSeconds:seconds},"thread-A","render",args,()=>{},render);
  await assert.rejects(invoke({frames:1},1201),/超时/);
  await assert.rejects(invoke({frames:undefined},1200),/必填/);
  await assert.rejects(invoke({frames:1,description:"z".repeat(256*1024)},1200),/256 KB/);
  await assert.rejects(invoke([],1200),/JSON/);
  assert.equal(state.calls.length,0);
});
