import { providerExports } from "./connectors/provider-test-fixture.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";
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
