import { providerExports } from "./connectors/provider-test-fixture.mjs";
import {strict as assert} from "node:assert";
import test from "node:test";
import {existsSync, mkdtempSync, readFileSync, statSync, rmSync} from "node:fs";
import {join, dirname} from "node:path";
import {tmpdir} from "node:os";
import {AgentEngine} from "./engine.ts";
import {AgentStore} from "./store.ts";

const { feishuSlug } = providerExports("feishu");

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),"kl-skill-grant-"));
  const store = new AgentStore(dir);
  const agent = store.workspace.listAgents()[0];
  const scope = {agentId:agent.id,channelId:store.workspace.listChannels()[0].id};
  const ep = store.connectors.upsertEndpoint({platform:"feishu",label:"Test",externalAppId:"test-only"});
  const engine = new AgentEngine(store,async()=>({}),()=>{});
  t.after(async()=>{
    await engine.close();
    store.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const grant = (actionId,enabled=true,filter={})=>engine.handle("plugin_capability_grant",{
    slug:feishuSlug,agentId:agent.id,endpointId:ep.id,actionId,enabled,...filter,
  });
  const toggle = (skillId,enabled) => engine.handle("plugin_capability_skill",{
    agentId:agent.id,slug:feishuSlug,skillId,enabled,
  });
  return {dir,store,agent,scope,grant,toggle,engine,host:engine.capabilities};
}

test("partner grants scope bundled skills to the right tools, project and safety mode",async t=>{
  const {dir,store,scope,grant,toggle,host,engine} = fixture(t);
  const ids = (s=scope,readonly=false)=>host.listSkills(s,readonly).map(e=>e.id).sort();
  assert.deepEqual(ids(),[]);
  const before = await engine.handle("plugin_capability_list",scope);
  assert.equal(before.plugins.find(p=>p.slug===feishuSlug).skillChoices.length,6);
  assert.ok(!JSON.stringify(before).includes("SKILL.md"));
  await grant("bot.reply");
  assert.deepEqual(ids(),["lark-im","lark-shared"]);
  assert.deepEqual(ids(scope,true),[]);
  assert.deepEqual(ids({...scope,agentId:"other"}),[]);
  await grant("bot.rows",true,{projectId:"other-project"});
  assert.deepEqual(ids(),["lark-im","lark-shared"]);
  const guidance = (await host.prepareAgent(scope)).join("\n");
  assert.match(guidance,/bot.reply → kl_bot_reply/);
  assert.match(guidance,/已授权的 Keyline 内置浏览器/);
  assert.doesNotMatch(guidance,/bot.rows/);
  const mounted = host.mounts.mount("run",join(dir,"mounted"),scope,false,host.listSkills(scope));
  const im = mounted.find(s=>s.id==="plugin:builtin-feishu:lark-im");
  assert.ok(im && im.supportingFiles.length);
  assert.equal(statSync(im.path).mode & 0o222,0);
  assert.ok(existsSync(join(dirname(im.path),"../lark-shared/SKILL.md")));
  assert.equal(store.skills.list().some(s=>s.id==="lark-im"),false);
  await toggle("lark-im",false);
  assert.equal(existsSync(im.path),false);
  assert.deepEqual(ids(),["lark-shared"]);
  assert.equal(host.listTools(scope).length,1);
  assert.equal(JSON.parse(readFileSync(join(dir,"capability-journal.json"))).disabledSkills[0].id,"lark-im");
  await assert.rejects(toggle("absent",true));
  await toggle("lark-im",true);
  assert.deepEqual(ids(),["lark-im","lark-shared"]);
  await grant("bot.reply",false);
  assert.deepEqual(ids(),[]);
  assert.equal(host.mounts.active.size,0);
});

test("the MCP skills API reads only authorized plugin files and rechecks every request",async t=>{
  const {dir,agent,scope,grant,toggle,engine} = fixture(t);
  await grant("bot.rows");
  const context = {...scope,agent,runId:"run",taskDir:dir,cwd:dir,role:"partner",externalTrustScope:"owner"};
  const run = (args,g=context)=>engine.mcp.executeHandlerTool(g,args.id?"skill_read":"skill_list",args);
  const id = "plugin:builtin-feishu:lark-base";
  const list = await run({});
  const skill = list.skills.find(s=>s.id===id);
  assert.ok(skill?.boundToSelf);
  assert.equal(list.skills.some(s=>s.id==="feishu-liaison"),false);
  await assert.rejects(run({id:"feishu-liaison"}));
  assert.ok(engine.capabilities.legacyContext(scope).hidden.has("feishu-liaison"));
  assert.equal(skill.source,"plugin");
  assert.equal(skill.instructions,undefined);
  assert.equal(skill.packageDir,undefined);
  assert.match((await run({id})).content,/name: lark-base/);
  const filePath = skill.files.find(p=>p.startsWith("references/"));
  assert.ok((await run({id,filePath})).content);
  await assert.rejects(run({id,filePath:"../lark-im/SKILL.md"}));
  const external = {...context,externalTrustScope:"external"};
  assert.ok(!(await run({},external)).skills.some(s=>s.id===id));
  await assert.rejects(run({id},external));
  assert.ok((await run({},external)).skills.some(s=>s.id==="feishu-liaison"));
  await toggle("lark-base",false);
  await toggle("lark-shared",false);
  await assert.rejects(run({id:"feishu-liaison"}));
  await assert.rejects(run({id}));
  await toggle("lark-base",true);
  await grant("bot.rows",false);
  await assert.rejects(run({id,filePath}));
  await assert.rejects(run({id:"feishu-liaison"}));
});

test("legacy connector guidance is scoped to sessions without the new plugin grants", async t => {
  const {agent, store, engine, host, scope, grant} = fixture(t);
  store.connectors.upsertPartnerConnector({
    agentId: agent.id, platform: "feishu", label: "Test Robot", enabled: true,
    config: {domain: "https://open.feishu.cn"}, modes: ["owner_dm"],
  });
  const prompt = () => engine.buildBoundCapabilitiesPrompt(
    agent, [], [], undefined, "owner", host.legacyContext(scope),
  ).join("\n");
  assert.match(prompt(), /飞书原生联动与文档能力/);
  await grant("bot.rows");
  assert.doesNotMatch(prompt(), /飞书原生联动|lark-cli auth/);
  assert.match(engine.buildBoundCapabilitiesPrompt(agent, [], [], undefined, "external").join("\n"), /当前为外部会话/);
  await grant("bot.rows", false);
  assert.doesNotMatch(prompt(), /飞书原生联动与文档能力/);
});

test("read-only adoption retires every broad owner tool across revokes and restarts, preserving external bot reads", async t => {
  const {dir,store,scope,agent,engine,grant,host} = fixture(t);
  store.connectors.upsertPartnerConnector({
    agentId: agent.id, platform: "feishu", label: "Test Robot", enabled: true,
    config: {domain: "https://open.feishu.cn"}, modes: ["owner_dm","group"],
  });
  const context = {...scope,agent,runId:"run",taskDir:dir,cwd:dir,role:"partner",
    externalTrustScope:"owner",hotContext:{feishu:true}};
  const legacy = (g=context) => [...engine.mcp.catalogForGrant(g).authorizedTools.keys()].filter(n=>n.startsWith("feishu_"));
  const visible = () => engine.mcp.toolsForGrant(context).map(tool=>tool.name);
  assert.equal(legacy().length,11);
  assert.ok(visible().includes("feishu_doc_read"));
  await grant("bot.rows");
  assert.deepEqual(legacy(),[]);
  assert.ok(visible().some(n=>n.startsWith("kl_bot_rows_")));
  assert.deepEqual(legacy({...context,externalTrustScope:"external"}),["feishu_doc_read"]);
  assert.equal(host.managesProvider(feishuSlug,"unrelated"),false);
  for (const name of ["feishu_doc_read","feishu_bitable_update_record","feishu_bitable_create_record","feishu_doc_comment"]) {
    await assert.rejects(engine.mcp.handleRpc(context,"tools/call",{name,arguments:{}}),/无权|授权/);
    await assert.rejects(engine.mcp.executeHandlerTool(context,name,{}),/授权/);
  }
  for (const actionType of ["feishu_bitable_update","feishu_bitable_create","feishu_doc_comment"]) {
    await assert.rejects(engine.mcp.executeHandlerTool(context,"action_stage",{actionType}),/授权/);
  }
  assert.throws(()=>engine.handle("feishu_doc_comment",scope),/授权/);
  await grant("bot.rows",false);
  assert.deepEqual(legacy(),[]);
  assert.ok(!visible().some(n=>n.startsWith("kl_bot_rows_")));
  const {CapabilityRuntime} = await import("./plugins/capability-runtime.ts");
  const runtime = new CapabilityRuntime({dataDir:dir,bindings:()=>[],resolveProject:()=>undefined});
  assert.equal(runtime.managesLegacy(feishuSlug,agent.id),true);
});
