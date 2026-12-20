import { providerExports } from "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";
import { KeylinePluginRegistry, packKeylinePluginDir } from "./plugins/plugin-registry.ts";
import { classifyAcpPermissionRequest } from "./runtime-adapter.ts";
import { collectWorkspaceBackupV2Entries, restoreWorkspaceBackupV2FromFileMap } from "./workspace-backup-v2.ts";
import { matchComposerSkill } from "./skill-names.ts";

const { feishuSlug: slug } = providerExports("feishu");

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),"kl-plugin-hardening-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}

function setup(t,root) {
  const store = new AgentStore(root);
  const engine = new AgentEngine(store,async()=>null,()=>{});
  t.after(async()=>{await engine.close();store.close();});
  const agentId = store.workspace.listAgents()[0].id;
  const channelId = store.workspace.listChannels()[0].id;
  const ep = store.connectors.upsertEndpoint({platform:"feishu",label:"test",externalAppId:"fixture-app"});
  const grant = (actionId,enabled=true)=>engine.handle("plugin_capability_grant",{
    slug,agentId,endpointId:ep.id,actionId,enabled,
  });
  return {engine,store,agentId,channelId,ep,grant};
}

test("composer resolves only visible, unambiguous plugin shortcuts and preserves the personal catalog",async t=>{
  const {engine,agentId,channelId,grant} = setup(t,fixture(t));
  const list = executionSafetyMode=>engine.handle("skills_list",{forComposer:true,agentId,channelId,executionSafetyMode});
  const id = "plugin:"+slug+":lark-base";
  await grant("bot.rows");
  await grant("bot.reply");
  assert.equal((await engine.handle("skills_list",{})).some(s=>s.id===id),false);
  const all = await list("workspace_write");
  assert.equal(matchComposerSkill(all,"lark-base")?.id,id);
  assert.equal(all.find(s=>s.id===id).content,undefined);
  assert.deepEqual(engine.extractExplicitlyInvokedSkillIds(all,"$lark-base，查一下"),[id]);
  const im = "plugin:"+slug+":lark-im";
  assert.ok(all.some(s=>s.id===im));
  assert.ok(!(await list("readonly")).some(s=>s.id===im));
  const clash = [...all,{id:"plugin:other:lark-base",name:"other"}];
  assert.deepEqual(engine.extractExplicitlyInvokedSkillIds(clash,"$lark-base"),[]);
  assert.deepEqual(engine.extractExplicitlyInvokedSkillIds(clash,"$"+id),[id]);
  const personal = [...all,{id:"lark-base",name:"my tables"}];
  assert.deepEqual(engine.extractExplicitlyInvokedSkillIds(personal,"$lark-base"),["lark-base"]);
  await grant("bot.rows",false);
  assert.equal((await list("readonly")).some(s=>s.id===id),false);
});

test("Gemini ACP checks server, exact live tool name and run safety mode",()=>{
  const name = "kl_example_a0123456789bcdef";
  const check = (server_name,tool_name,risk,title="Query",mode="readonly") =>
    classifyAcpPermissionRequest(title,{toolCall:{kind:"other",_meta:{
      "gemini-cli":{mcp:{server_name,tool_name}},
    }}},mode,undefined,id=>id===name?risk:undefined).decision;
  assert.equal(check("keyline",name,"read"),"allow");
  assert.equal(check("keyline",name,"write"),"reject");
  assert.equal(check("keyline",name,"write","Query","workspace_write"),"allow");
  assert.equal(check("keyline",name,undefined),"reject");
  assert.equal(check("keyline",name.slice(0,-1)+"2","read"),"reject");
  assert.equal(check("foreign",name,"read","mcp__keyline__"+name),"reject");
  assert.notEqual(check("foreign",name,"read"),"allow");
  assert.notEqual(check("keyline",name+" extra","read"),"allow");
  assert.notEqual(classifyAcpPermissionRequest("Unrelated action",{
    toolCall:{kind:"other",rawInput:{server:"keyline",tool:name}},
  },"readonly",undefined,()=>"read").decision,"allow");
});

test("workspace backup restores skill preferences and migration state without granting same-label accounts",async t=>{
  const base = fixture(t);
  const {engine,agentId,store,grant,ep} = setup(t,join(base,"from"));
  await grant("bot.rows");
  const other = store.connectors.upsertEndpoint({platform:"feishu",label:"test",externalAppId:"fixture-second"});
  await engine.handle("plugin_capability_grant",{agentId,slug,endpointId:other.id,actionId:"bot.rows",enabled:true});
  await engine.handle("plugin_capability_skill",{slug,agentId,skillId:"lark-base",enabled:false});
  const {workspace,entries} = await collectWorkspaceBackupV2Entries(store);
  const prefs = workspace.pluginPreferences;
  assert.equal(prefs.access.length,2);
  assert.equal(new Set(prefs.access.map(row=>row.accountKey)).size,2);
  assert.equal(JSON.stringify(prefs).includes(other.id),false);
  assert.ok(prefs.disabled.some(s=>s.id==="lark-base"));
  assert.equal(JSON.stringify(prefs).includes(ep.id),false);
  assert.equal(JSON.stringify(prefs).includes("fixture-app"),false);
  const dest = setup(t,join(base,"to"));
  await restoreWorkspaceBackupV2FromFileMap(dest.store,{
    fileMap:new Map(entries.map(e=>[e.name,e.data])),
  });
  const runtime = dest.engine.capabilities.runtime;
  const restored = dest.store.workspace.listAgents().find(a=>runtime.pendingActions(slug,a.id).includes("bot.rows"));
  assert.ok(restored);
  assert.equal(runtime.managesLegacy(slug,restored.id),true);
  assert.equal(runtime.preferences([restored.id]).disabled.some(s=>s.agentId===restored.id && s.id==="lark-base"),true);
  assert.deepEqual(runtime.list({agentId:restored.id,channelId:dest.channelId}).grants,[]);
  await dest.engine.handle("plugin_capability_dismiss_reminders",{slug,agentId:restored.id});
  assert.deepEqual(runtime.pendingActions(slug,restored.id),[]);
  assert.equal(runtime.managesLegacy(slug,restored.id),true);
  await dest.engine.handle("plugin_capability_grant",{
    agentId:restored.id, slug, endpointId:dest.ep.id, actionId:"bot.rows", enabled:true,
  });
  const grants = runtime.list({agentId:restored.id,channelId:dest.channelId}).grants;
  assert.deepEqual(grants.map(g=>g.endpointId),[dest.ep.id]);
});

test("signed packages pin their publisher across restart and reject tampering, changed keys and unsigned replacement",async t=>{
  const root = fixture(t), source = join(root,"source");
  mkdirSync(source);
  const manifest = {schemaVersion:1,kind:"plugin",slug:"signed-demo",name:"Demo",version:"1.0.0",
    author:"Publisher",category:"tools",tagline:"test",runtime:{mode:"daemon",transport:"stdio",
      entry:"index.mjs",permissions:["net:all"]},contributes:{
        connectors:[{role:"account_bridge",capabilities:{ingestion:["pull_poll"]}}],
      }};
  writeFileSync(join(source,"manifest.json"),JSON.stringify(manifest));
  writeFileSync(join(source,"index.mjs"),"");
  const {privateKey} = generateKeyPairSync("ed25519");
  const registry = new KeylinePluginRegistry({dataDir:root});
  const pack = signingKey=>({archiveBuffer:packKeylinePluginDir(source,{signingKey}).archive,enable:false});
  const signed = pack(privateKey);
  const first = await registry.importPlugin(signed);
  assert.match(first.publisherFingerprint,/^[a-f0-9]{64}$/);
  const again = new KeylinePluginRegistry({dataDir:root});
  assert.throws(()=>again.inspectImport(pack()),/未签名/);
  await assert.rejects(again.importPlugin(pack(generateKeyPairSync("ed25519").privateKey)),/公钥指纹/);
  assert.equal((await again.importPlugin(pack(privateKey))).publisherFingerprint,first.publisherFingerprint);
  writeFileSync(join(again.packageDirFor(manifest.slug),"index.mjs"),"unexpected");
  const restarted = new KeylinePluginRegistry({dataDir:root});
  assert.ok(!restarted.loadInstalledPlugins().some(p=>p.slug===manifest.slug));
});
