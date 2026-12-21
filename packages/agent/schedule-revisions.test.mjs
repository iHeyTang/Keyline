import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { handleScheduleRevision, recordManualScheduleRevision, scheduleConfigKey } from "./schedule-revisions.ts";

function fixture(t, input = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kl-schedule-revisions-"));
  let store = new AgentStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const ws = store.workspace;
  const { id: orgId } = ws.upsertOrganization({ name: "南方", activate: true });
  const { id: projectId } = ws.upsertProject({ orgId, name: "门店" });
  const first = ws.upsertAgent({ orgId, name: "运营" });
  const other = ws.upsertAgent({ orgId, name: "财务" });
  const { id } = store.createSchedule({
    requestId: randomUUID(), orgId, projectId, title: "日报", text: "汇总{{店名}}",
    targetAgentId: first.id, workflowMode: "team_pipeline", useSavedPrompt: true, variableValues: { 店名: "南门" },
    cadence: "daily", startsAt: Date.parse("2038-02-05T09:00:00+08:00"), timeZone: "Asia/Shanghai", ...input,
  });
  const manager = {
    tryGetPlugin: () => ({ capabilities: {outbound: {canSendProactive:true}}, send() { assert.fail("must never send"); } }),
    resolveOwnerDmForEndpoint: () => undefined,
  };
  const call = (args = {}, account = "local") =>
    handleScheduleRevision(store, { orgId, id, action: "get", ...args }, account, manager);
  const apply = (before, patch) => call({ action: "apply", revision: before.revision, patch, confirmed: true });
  const preview = (before, patch) => call({ action: "preview", revision: before.revision, patch });
  const restore = (before, index = 0) => call({
    action: "restore", revision: before.revision, versionId: before.history[index].id, confirmed: true,
  });
  const manual = patch => store.runAtomic(() => {
    const before = store.background.schedule(id);
    const after = store.background.updateSchedule(id, { ...before, ...patch }, Date.now());
    recordManualScheduleRevision(store, before, after, "local", manager);
    return after;
  });
  return { store, ws, orgId, projectId, id, first, other, call, apply, preview, restore, manual,
    restart() { store.close(); store = new AgentStore(dir); return store; } };
}

test("compare and change the exact schedule in its own timezone, retain its live history and restore across restarts", t => {
  const {store, id, projectId, first, other, call, apply, preview, restore, restart} = fixture(t);
  const before = call();
  const patch = { cadence:"weekdays", time:"08:30", targetAgentId:other.id, text:"只列{{店名}}异常", onlyNotifyOnChange:true };
  const trial = preview(before, patch);
  assert.equal(trial.candidate.nextAt, Date.parse("2038-02-05T08:30:00+08:00"));
  assert.equal(trial.resetsBaseline,true);
  assert.deepEqual(call(), before);
  assert.equal(store.scheduleHistory(id).length,0);
  assert.throws(()=>call({action:"apply", patch, revision:before.revision}), /确认/);
  const changed = apply(before, patch);
  assert.deepEqual(changed.current, {...trial.candidate,updatedAt:changed.current.updatedAt});
  assert.equal(changed.current.id,id);
  assert.equal(changed.current.projectId,projectId);
  assert.equal(changed.current.workflowMode,"team_pipeline");
  assert.deepEqual(changed.current.variableValues,{店名:"南门"});
  assert.equal(changed.history.length,1);
  assert.equal(changed.history[0].action,"apply");
  assert.equal(changed.history[0].config.targetAgentId,first.id);
  assert.throws(()=>apply(before,patch),/刷新/);
  const task = store.runScheduleNow(id);
  const reopened = restart();
  const fresh = call();
  assert.equal(fresh.revision,changed.revision);
  assert.deepEqual(call({},"another").history,[]);
  assert.throws(()=>call({action:"restore",revision:fresh.revision,versionId:fresh.history[0].id,confirmed:true},"another"),/刷新/);
  const old = call({action:"preview",revision:fresh.revision,versionId:fresh.history[0].id});
  assert.equal(old.candidate.nextAt,before.current.nextAt);
  const reverted = restore(fresh);
  assert.deepEqual(reverted.current,{...before.current,updatedAt:reverted.current.updatedAt});
  assert.equal(reverted.history[0].action,"restore");
  assert.deepEqual(reopened.scheduleHistory(id).map(row => row.id),[task.id]);
  assert.equal(reopened.listTaskSchedules(undefined,before.current.orgId).length,1);
  assert.equal(restore(reverted).current.targetAgentId,other.id);
});

test("ordinary runs are not edits; old results never enter version records or overwrite the newest baseline", t => {
  const {store, id, call, apply, restore} = fixture(t);
  const first = call();
  store.background.recordScheduleToolOutputHash(id,"sensitive-tool-result",false, Date.now());
  store.background.recordScheduleResultFingerprint(id,"sensitive-report",false, Date.now()+1);
  store.background.recordScheduleResultFingerprint(id,"sensitive-report",true, Date.now()+2);
  const refreshed = call();
  assert.equal(first.revision, refreshed.revision);
  assert.equal(scheduleConfigKey(first.current),scheduleConfigKey(refreshed.current));
  assert.notEqual(scheduleConfigKey(first.current),scheduleConfigKey({...first.current,createdAt:first.current.createdAt+1}));
  const after = apply(first, {time:"10:45"});
  assert.doesNotMatch(JSON.stringify(after.history),/nextAt|lastResult|lastTool|lastSkipped|sensitive/);
  assert.equal(after.current.lastResultHash,"sensitive-report");
  store.background.recordScheduleResultFingerprint(id,"another-report",false,Date.now()+3);
  const original = restore(after);
  assert.equal(original.current.lastResultHash,"another-report");
  assert.equal(original.current.lastToolOutputHash,"sensitive-tool-result");
  const textChange = apply(original,{text:"只报异常"});
  assert.equal(textChange.current.lastToolOutputHash,undefined);
  assert.equal(textChange.current.lastResultHash,undefined);
  assert.equal(restore(textChange).current.lastResultHash,undefined);
});

test("a paused rule stays paused across edits and restores; a past one-shot cannot be reactivated", t => {
  const {store, id, call, apply, preview, restore} = fixture(t,{startPaused:true});
  const changed = apply(call(), {shiftMinutes:-30});
  assert.equal(changed.current.startsAt,Date.parse("2038-02-05T08:30:00+08:00"));
  assert.equal(changed.current.nextAt,undefined);
  const restored = restore(changed);
  assert.equal(restored.current.enabled,false);
  const activated = apply(restored,{enabled:true});
  assert.equal(activated.current.nextAt,activated.current.startsAt);
  assert.equal(activated.history.length,restored.history.length);
  const paused = apply(activated,{enabled:false});
  assert.equal(paused.current.enabled,false);
  assert.equal(paused.current.nextAt,undefined);
  assert.throws(()=>preview(activated,{time:"11:15"}), /刷新/);
  assert.equal(store.scheduleHistory(id).length,0);
  const past = fixture(t,{startsAt:Date.now()-60000,cadence:"once",startPaused:true});
  assert.throws(()=>past.apply(past.call(),{enabled:true}),/时间已过/);
  assert.equal(past.call().current.nextAt,undefined);
});

test("re-anchor weekly in local time and never replay past occurrences", t => {
  const {call,apply,preview,restore,store} = fixture(t,{timeZone:"America/New_York",startsAt:Date.parse("2038-03-12T09:00:00-05:00")});
  const candidate = preview(call(),{cadence:"weekly",weekday:1,time:"08:00"}).candidate;
  assert.equal(candidate.nextAt, Date.parse("2038-03-15T08:00:00-04:00"));
  const saved = apply(call(),{cadence:"weekly",weekday:1,time:"08:00"});
  assert.equal(saved.current.nextAt,candidate.nextAt);
  assert.equal(restore(saved).current.timeZone,"America/New_York");
  assert.throws(()=>preview(call(),{shiftMinutes:35,time:"11:00"}));
  assert.throws(()=>preview(call(),{cadence:"weekly",weekday:7}));
  assert.throws(()=>preview(call(),{time:"25:08"}));
  assert.throws(()=>preview(call(),{cadence:"monthly"}));
  assert.equal(store.materializeSchedules(Date.now()),false);
  const old = fixture(t,{startsAt:Date.parse("2020-03-08T09:00:00-04:00"),timeZone:"America/New_York"});
  assert.ok(old.apply(old.call(),{time:"08:10"}).current.nextAt > Date.now());
  assert.ok(old.restore(old.call()).current.nextAt > Date.now());
  assert.equal(old.store.scheduleHistory(old.id).length,0);
});

test("reject invalid patches, cross-org partners, moved projects, missing variables and untrusted credentials", t => {
  const {store, ws, call, apply, preview, manual} = fixture(t);
  const foreign = ws.upsertOrganization({name:"北方",activate:false});
  const outside = ws.upsertAgent({name:"财务",orgId:foreign.id});
  const current = call();
  assert.throws(()=>call({orgId:foreign.id}), /工作区/);
  assert.throws(()=>call({projectId:"another"}), /项目/);
  for (const patch of [
    {targetAgentId:outside.id}, {text:"检查{{地区}}"}, {enabled:"true"}, {toolGateMode:"on_change"},
    {notifyExternalChatId:"new"}, {requireApprovalOnWrite:false}, {timeZone:"UTC"}, {cadence:"weekly",weekday:"1"},
    {text:"请登录，密码是123456"}, {text:"密钥：foo"}, {text:"https://example.invalid?access_token=secret-value"},
  ]) {
    assert.throws(()=>preview(current,patch));
    assert.throws(()=>apply(current,patch));
  }
  assert.deepEqual(call(),current);
  manual({toolInputJson:'{"password":"pw123456"}'});
  assert.throws(()=>call(),/凭据/);
  manual({toolInputJson:""});
  assert.doesNotMatch(JSON.stringify(call().history),/pw123456/);
  const moved = ws.upsertProject({orgId:current.current.orgId,name:"新项目"});
  manual({projectId:moved.id});
  assert.throws(()=>apply(current,{time:"07:00"}),/刷新/);
  assert.deepEqual(call().history,[]);
  assert.equal(store.scheduleHistory(current.current.id).length,0);
});

test("restoration removes newly attached inputs and variables, respects current approvals and handles tool gates", t => {
  const {ws,call,apply,restore,manual} = fixture(t, {text:"核对",variableValues:undefined,useSavedPrompt:false});
  const tool = ws.upsertTool({title:"库存",slug:"stock-test",sourceKind:"community_package",version:"1.0.0"});
  manual({toolId:tool.id,toolInputJson:'{"source":"门店"}',toolGateMode:"always",useSavedPrompt:true,variableValues:{a:"b"}});
  const latest = call();
  assert.equal(latest.history[0].action,"manual");
  assert.equal(latest.toolName,"库存");
  const gated = apply(latest,{toolGateMode:"on_change"});
  assert.equal(gated.current.toolGateMode,"on_change");
  assert.equal(gated.current.toolInputJson,'{"source":"门店"}');
  const old = restore(gated,1);
  for (const key of ["toolId","toolInputJson","toolGateMode","variableValues"]) assert.equal(old.current[key],undefined,key);
  assert.equal(old.current.useSavedPrompt,false);
  manual({requireApprovalOnWrite:false,text:"编辑一"});
  manual({requireApprovalOnWrite:true,text:"编辑二"});
  assert.equal(restore(call()).current.requireApprovalOnWrite,true);
});

test("bound and deduplicate the history; rollback a save if the local version write fails", t => {
  const {ws, call, apply, manual} = fixture(t);
  for (let n=0;n<15;n++) manual({text:"修订"+n});
  const latest = call();
  assert.equal(latest.history.length,10);
  manual({text:"修订8"});
  const other = call();
  assert.equal(other.history[0].config.text,"修订14");
  assert.equal(other.history.length,10);
  assert.equal(other.history.some(v=>v.config.text==="修订8"),false);
  assert.throws(()=>apply(latest,{time:"10:08"}),/刷新/);
  const save = ws.setWorkspaceSettingJson;
  ws.setWorkspaceSettingJson = () => { throw new Error("disk full"); };
  try { assert.throws(()=>apply(other,{time:"10:08"}),/disk full/); }
  finally { ws.setWorkspaceSettingJson = save; }
  assert.deepEqual(call(),other);
});

test("restore a verified destination but never restore a disabled or reassigned recipient, no delivery on preview", t => {
  const {store, first, call, apply, preview, restore, manual} = fixture(t);
  const platform = "ext:kl-schedule-simulation";
  const {endpoint,binding} = store.connectors.upsertPartnerConnector({
    agentId:first.id,platform,enabled:true,label:"我的通知",scope:{allowDm:true,dmPolicy:"open"},
    config:{ownerOpenIds:["owner-a"]},externalAppId:"A",modes:["interactive"],outboundPolicy:"auto_in_allowlist",
  });
  manual({notifyConnectorBindingId:binding.id});
  const before = call();
  assert.equal(before.destination,"我的通知");
  const trial = preview(before,{disableExternal:true});
  assert.equal(trial.destination,undefined);
  assert.equal(trial.resetsBaseline,true);
  const after = apply(before,{disableExternal:true});
  assert.equal(after.current.notifyConnectorBindingId,undefined);
  const back = restore(after);
  assert.equal(back.current.notifyConnectorBindingId,binding.id);
  const disabled = apply(back,{disableExternal:true});
  store.connectors.setEndpointEnabled(endpoint.id,false);
  assert.throws(()=>restore(disabled), /外部通知/);
  store.connectors.upsertEndpoint({endpointId:endpoint.id,enabled:true,platform,label:endpoint.label,config:{ownerOpenIds:["owner-b"]}});
  assert.throws(()=>restore(disabled), /外部通知/);
  assert.equal(call().current.notifyConnectorBindingId,undefined);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM automation_deliveries").get().n,0);
});

test("an imported rule cannot be resumed over a second copy with identical inputs, including on preview", t => {
  const {store,id,orgId,projectId,call,apply,preview} = fixture(t,{startPaused:true,packRuleId:"kit:stock"});
  const candidate = call();
  const twin = store.createSchedule({...candidate.current,requestId:randomUUID(),startPaused:true,orgId,projectId});
  store.setScheduleEnabled(twin.id,true);
  assert.throws(()=>preview(candidate,{enabled:true}),/套装/);
  assert.throws(()=>apply(candidate,{enabled:true}),/套装/);
  assert.equal(store.background.schedule(id).enabled,false);
  assert.equal(store.scheduleHistory(id).length,0);
});

test("the ordinary editor detects a real concurrent edit, not a changed execution timestamp, and feeds restore", async t => {
  const {AgentEngine} = await import("./engine.ts");
  const {store,id,orgId,call} = fixture(t);
  const engine = new AgentEngine(store,async()=>({}),()=>{});
  engine.tickBackground = ()=>{};
  try {
    const base = call().current;
    const save = text => engine.handle("schedule_update",{...base,text,scheduleId:id,editingBase:base});
    const read = () => engine.handle("schedule_revision",{orgId,id,action:"get"});
    store.background.recordScheduleResultFingerprint(id,"only-a-run",false, Date.now()+1);
    save("更新后的内容");
    assert.throws(()=>save("过期窗口"),/其他窗口/);
    const saved = read();
    assert.equal(saved.history[0].action,"manual");
    assert.equal(saved.current.text,"更新后的内容");
    const restored = engine.handle("schedule_revision",{orgId,id,action:"restore",confirmed:true,
      revision:saved.revision,versionId:saved.history[0].id});
    assert.equal(restored.current.text,base.text);
    assert.equal(store.scheduleHistory(id).length,0);
  } finally { await engine.close(); }
});
