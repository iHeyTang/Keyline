import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentStore } from "../../packages/agent/store.ts";
import { AgentEngine } from "../../packages/agent/engine.ts";
import { runLocal, localToolKind, localToolSpec } from "../../packages/agent/proactive-tool-templates.ts";
import { runMicroToolSandbox } from "../../packages/agent/micro-tool-runner.ts";

const initial = {price:199,cost:120,shipping:10,rate:5};
const revised = {...initial,price:179,cost:110};
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),"keyline-tool-trial-"));
  const store = new AgentStore(root);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(root,{recursive:true,force:true});
  });
  const orgId = store.workspace.upsertOrganization({name:"测试空间",activate:true}).id;
  const rpc = args => engine.handle("proactive_tool",{orgId,...args});
  return {store,engine,orgId,rpc};
}

test("trial recalculates on each turn, rounds fees in cents and never interprets ad costs as percentages", () => {
  assert.equal(localToolKind("calculator"),"profit");
  assert.deepEqual(runLocal("profit",initial,false),{预计利润:"59.05",利润率:"29.67%"});
  assert.equal(runLocal("profit",{...initial,price:179},false).预计利润,"40.05");
  assert.deepEqual(runLocal("profit",revised,false),{预计利润:"50.05",利润率:"27.96%"});
  assert.deepEqual(runLocal("profit",{...revised,refund:2,ads:8},true),{"Estimated profit":"40.05",Margin:"22.37%"});
  assert.equal(runLocal("profit",{price:5,cost:0,rate:0.1},false).预计利润,"4.99");
  for (const bad of [{price:0},{cost:-1},{cost:0.005},{rate:101},{ads:"no"}]) {
    assert.throws(() => runLocal("profit",{...initial,...bad},false));
  }
});

test("only named local templates run locally, using the provided sample", () => {
  assert.equal(localToolKind("tool","unknown"), undefined);
  assert.equal(localToolKind("schedule","pretty-json"), undefined);
  assert.deepEqual(runLocal("discount-price",{price:25,discount:80,quantity:3},false),{折后单价:"20.00",合计:"60.00"});
  assert.throws(() => runLocal("discount-price",{price:99,discount:80,quantity:1.1},false));
  assert.equal(runLocal("dedupe-lines",{text:"A\r\nA\r\n B\nB"},false),"A\n B\nB");
  assert.equal(runLocal("pretty-json",{text:'{"id":2}'},false),'{\n  "id": 2\n}');
  assert.equal(runLocal("pretty-json",{text:'{"id":12345678901234567890,"text":"[],{}", "list":[{}]}'},false),
    '{\n  "id": 12345678901234567890,\n  "text": "[],{}",\n  "list": [\n    {}\n  ]\n}');
  assert.throws(() => runLocal("pretty-json",{text:'[not valid]'},false));
});

test("calculator trial and final tool agree. Confirmation, scope, actual preview and collisions are checked", async t => {
  const {rpc,store}=fixture(t);
  const request={action:"save",title:"电商利润",kind:"calculator",input:revised,preview:runLocal("profit",revised,false),confirmed:true};
  await assert.rejects(rpc({...request,confirmed:false}),/确认/);
  await assert.rejects(rpc({...request,orgId:"other"}),/工作区/);
  await assert.rejects(rpc({...request,preview:{}}),/不符/);
  assert(!store.workspace.listTools().some(x=>x.title===request.title));
  // Native IPC can reorder keys when carrying preview data between JS processes.
  const saved=await rpc({...request, preview:{利润率:"27.96%",预计利润:"50.05"}, slug:"supplied-id", code:"bad",permissions:["fs:write"]});
  assert.notEqual(saved.slug,"supplied-id");
  assert.deepEqual(saved.permissions,[]);
  const script=readFileSync(join(saved.packageDir,"command.mjs"),"utf8");
  assert(!script.includes("179"));
  assert.deepEqual((await runMicroToolSandbox(saved,initial,{})).output,runLocal("profit",initial,false));
  const existing=await rpc({...request,title:"  电商利润   "});
  assert.equal(existing.existingId,saved.id);
  assert.equal(store.workspace.listTools().filter(x=>x.title===request.title).length,1);
  for (const [slug,input] of [["discount-price",{price:10,discount:90}],["dedupe-lines",{text:"a\na"}],["pretty-json",{text:'[1]'}]]) {
    const preview=runLocal(slug,input,true);
    const result=await rpc({action:"save",title:localToolSpec(slug,true).title,kind:"tool",slug,input,preview,confirmed:true,locale:"en-US"});
    assert.deepEqual((await runMicroToolSandbox(result,input,{})).output,preview);
  }
});

test("custom tool creation rejects generic fallback and permissions, needs a sandbox receipt, never accepts caller code", async t => {
  const {store,orgId,engine,rpc}=fixture(t);
  const spec={title:"倍增",slug:"double",description:"乘二",permissions:[],
    inputSchema:{type:"object",properties:{n:{type:"number",title:"输入"}}},
    code:"export default function run(input) { return { output: input.n * 2 }; }"};
  let prompt = "";
  const make = (args, patch = {}) => {
    engine.completeQuickExternalText = async (_system, user) => {
      prompt = user;
      return patch === null ? "" : JSON.stringify({ ...spec, ...patch });
    };
    return rpc({title:"倍增",...args});
  };
  const gen={action:"draft",brief:"数字乘以二",sourceContext:"不发送的会话文本"};
  await assert.rejects(make(gen,null),/本地工具/);
  await assert.rejects(make(gen,{permissions:["fs:read"]}),/本地工具/);
  await assert.rejects(make(gen,{code:spec.code + "\nexport function render() {} export function onAction() {}"}),/本地工具/);
  await assert.rejects(make(gen,{inputSchema:{properties:{n:{type:"object"}}}}),/本地工具/);
  const draft=await make(gen);
  assert(prompt.includes(gen.brief) && !prompt.includes(gen.sourceContext));
  assert(!("code" in draft));
  const save={action:"save",confirmed:true,draftId:draft.draftId};
  await assert.rejects(make(save),/试运行/);
  const run={action:"test",draftId:draft.draftId,input:{n:2}};
  const other=store.workspace.upsertOrganization({name:"另一空间",activate:true}).id;
  await assert.rejects(make({...run,orgId:other}),/过期/);
  store.workspace.upsertOrganization({id:orgId,name:"测试空间",activate:true});
  const {output,receipt}=await make(run);
  assert.equal(output,4);
  assert(!store.workspace.listTools().some(t=>t.title==="倍增"));
  const second=await make({...run,input:{n:3}});
  assert.equal(second.output,6);
  await assert.rejects(make({...save,receipt}),/试运行/);
  const saved=await make({...save,receipt:second.receipt,code:"bad"});
  assert.equal((await runMicroToolSandbox(saved,{n:7},{})).output,14);
  await assert.rejects(make({...save,receipt:second.receipt,title:"副本"}),/过期/);
});
