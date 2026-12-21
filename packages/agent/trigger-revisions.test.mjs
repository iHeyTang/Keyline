import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "kl-trigger-revisions-"));
  const folderPath = join(dir, "inbox");
  mkdirSync(folderPath);
  const store = new AgentStore(join(dir, "workspace"));
  const { workspace: ws, background: db } = store;
  const effects = [];
  const engine = new AgentEngine(store, async () => ({}), () => {});
  engine.tickBackground = () => {};
  engine.executeRegisteredTool = () => { effects.push("tool"); throw new Error("unexpected tool call"); };
  engine.deliveries.finished = () => { effects.push("delivery"); };
  engine.signalFlows.pollFlowNow = () => { effects.push("poll"); throw new Error("unexpected poll"); };
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(dir, {recursive:true, force:true});
    assert.deepEqual(effects, []);
  });
  const orgId = ws.upsertOrganization({name:"门店",activate:true}).id;
  const projectId = ws.upsertProject({orgId,name:"经营"}).id;
  const agent = ws.upsertAgent({orgId,name:"销售伙伴"});
  const other = ws.upsertAgent({orgId,name:"财务伙伴"});
  const channel = ws.ensureAgentDirectChannel(agent, Date.now());
  const rpc = (method, args) => engine.handle(method, {orgId, ...args});
  const createWatcher = (extra={}) => rpc("watcher_create", {
    title:"订单文件",folderPath,projectId,promptTemplate:"提取订单号",extensions:["pdf", "csv"],
    targetAgentId:agent.id,channelId:channel.id,...extra,
  });
  const createFlow = (extra={}) => rpc("signal_flow_upsert", {flow:{
    title:"订单跟进",projectId,source:{kind:"webhook",pathSlug:"order-updates"},
    target:{kind:"wake_or_create_matter",ownerAgentId:agent.id,promptTemplate:"汇总订单",
      wakeInstructionTemplate:"追加变化",projectId,skillIds:["skill:order"],autonomyLevel:"L1_readonly"},
    governor:{dedupMode:"on_change_new",dailyDispatchLimit:8,maxConcurrentActive:3,maxDispatchPerRun:4},
    filter:{excludePattern:"已取消"},effectPolicy:{defaultWriteMode:"stage_for_review"},...extra,
  }});
  const read = ref => rpc("trigger_revision",{action:"get",...ref});
  const review = (ref, base, patch, extra={}) => rpc("trigger_revision",{
    ...ref,action:"preview",revision:base.revision,scope:"rule",patch,...extra,
  });
  const apply = (ref, base, patch, extra={}) => rpc("trigger_revision",{
    ...ref,action:"apply",confirmed:true,revision:base.revision,scope:"rule",patch,...extra,
  });
  const restore = (ref, base, versionId=base.history[0].id) => rpc("trigger_revision",{
    ...ref,action:"restore",confirmed:true,revision:base.revision,scope:"rule",versionId,
  });
  const direct = (ref,text) => rpc("trigger_revision",{...ref,action:"direct",text});
  const tasks = () => store.listAutomationMatters({orgId,projectId}).map(m => m.task);
  const finish = task => db.updateMatterMeta(task.id, {
    status:"completed",matterPhase:"completed",disposition:"needs_action",finishedAt:Date.now(),bossSummary:"已完成",
  },Date.now());
  return {store,db,engine,orgId,projectId,other,folderPath,rpc,createWatcher,createFlow,read,review,apply,restore,direct,tasks,finish};
}

test("a real folder run opens the original rule, previews without dispatch, and restores without replay", t => {
  const {db,folderPath,rpc,createWatcher,read,review,apply,restore,direct,tasks,finish} = fixture(t);
  writeFileSync(join(folderPath,"old.csv"),"seed");
  const rule = createWatcher();
  const scan = () => rpc("watcher_scan_now",{watcherId:rule.id}).triggered;
  writeFileSync(join(folderPath,"new.pdf"),"file contents");
  assert.equal(scan(),1);
  const [task] = tasks(), ref = {taskId:task.id};
  assert.equal(direct(ref,"以后只处理 PDF"),null);
  finish(task);
  const base = read(ref);
  assert.equal(base.id,rule.id);
  assert.equal(base.kind,"watcher");
  assert.equal(base.object.ignored,false);
  assert.equal(base.outcome,"dispatched");
  assert.equal(direct(ref,"这次只处理 PDF"),null);
  const plan = direct(ref,"以后只处理 PDF");
  assert.deepEqual(direct(ref,"以后只处理 PDF 就行，其他的不用管了"),plan);
  assert.equal(plan.revision,base.revision);
  assert.deepEqual(plan.intent,{scope:"rule",patch:{extensions:[".pdf"]}});
  const preview = review(ref,base,plan.intent.patch);
  assert.equal(preview.newBaseline,true);
  const sample = rpc("trigger_revision",{...ref,action:"files",revision:base.revision,...plan.intent});
  assert.deepEqual(sample.examples,["new.pdf"]);
  assert.deepEqual(read(ref),base);
  assert.equal(db.watcher(rule.id).triggerCount,1);
  assert.throws(()=>apply(ref,base,plan.intent.patch,{confirmed:false}),/确认/);
  const changed = apply(ref,base,plan.intent.patch);
  assert.equal(changed.changedSinceRun,true);
  assert.deepEqual(changed.fields.extensions,[".pdf"]);
  writeFileSync(join(folderPath,"excluded.csv"),"before restore");
  assert.equal(scan(),0);
  const paused = apply(ref,changed,{enabled:false});
  assert.equal(paused.history.length,1);
  const restored = restore(ref,paused);
  assert.deepEqual(restored.fields,{...base.fields,enabled:false});
  apply(ref,restored,{enabled:true});
  assert.equal(scan(),0);
  assert.deepEqual(tasks().map(t=>t.id),[task.id]);
});

test("ignoring one file changes neither the rule nor other files; unignore never replays edits", t => {
  const {folderPath,rpc,createWatcher,read,review,apply,direct,tasks,finish} = fixture(t);
  const rule = createWatcher();
  const scan = () => rpc("watcher_scan_now",{watcherId:rule.id}).triggered;
  writeFileSync(join(folderPath,"first.pdf"),"one");
  assert.equal(scan(),1);
  const [task] = tasks(), ref = {taskId:task.id};
  finish(task);
  const base = read(ref);
  const {intent} = direct(ref,"以后不再处理这个文件");
  assert.deepEqual(intent,{scope:"object",ignored:true});
  assert.equal(review(ref,base,undefined,intent).ignored,true);
  const ignored = apply(ref,base,undefined,intent);
  assert.deepEqual(ignored.fields,base.fields);
  assert.equal(ignored.object.ignored,true);
  assert.equal(ignored.object.label,"first.pdf");
  assert.deepEqual(ignored.ignored.map(item=>item.taskId),[task.id]);
  writeFileSync(join(folderPath,"first.pdf"),"updated");
  writeFileSync(join(folderPath,"second.pdf"),"new");
  assert.equal(scan(),1);
  const restored = apply(ref,read(ref),undefined,{scope:"object",ignored:false});
  assert.equal(restored.object.ignored,false);
  assert.equal(restored.history.length,0);
  assert.equal(scan(),0);
  writeFileSync(join(folderPath,"first.pdf"),"newest revision");
  assert.equal(scan(),1);
  assert.equal(tasks().length,3);
});

test("webhook receipts support per-record ignore and restoration without losing linked identity or advanced settings", async t => {
  const {store,engine,createFlow,read,review,apply,restore,direct,tasks,finish} = fixture(t);
  const flow = createFlow();
  const payload = {id:"A12",title:"订单 A12",金额:15000};
  const result = await engine.signalFlows.ingestWebhook(flow.id,payload);
  assert.equal(result.dispatched,1);
  const [task] = tasks(), ref = {taskId:task.id};
  finish(task);
  const initial = read(ref);
  assert.equal(initial.id,flow.id);
  assert.equal(initial.source,"webhook");
  const batch = direct(ref,"以后把合并时间改成五分钟");
  assert.deepEqual(batch.intent,{scope:"rule",patch:{batchWindowSec:300}});
  assert.equal(batch.revision,initial.revision);
  assert.equal(direct(ref,"以后每五分钟汇总一次"),null);
  assert.deepEqual(read(ref),initial);
  assert.equal(initial.object.ignored,false);
  const entity = () => store.signalFlows.getEntityState(flow.id,payload.id);
  const before = entity();
  const {intent} = direct(ref,"以后不再处理这条记录");
  const ignored = apply(ref,initial,undefined,intent);
  assert.equal(entity().status,"ignored");
  const resumed = apply(ref,ignored,undefined,{scope:"object",ignored:false});
  assert.equal(entity().status,before.status);
  assert.equal(entity().lastFingerprint,before.lastFingerprint);
  assert.equal(entity().linkedTargetId,task.id);
  const plan = direct(ref,"以后只处理金额超过一万的订单");
  assert.deepEqual(plan.intent.patch,{fieldPredicates:[{field:"金额",op:"gt",value:10000}]});
  const preview = review(ref,resumed,plan.intent.patch);
  assert.equal(preview.newBaseline,false);
  assert.ok(preview.warning);
  assert.equal(read(ref).history.length,0);
  const changed = apply(ref,resumed,plan.intent.patch);
  const current = store.signalFlows.getFlow(flow.id);
  assert.deepEqual(current.target,flow.target);
  assert.deepEqual(current.governor,flow.governor);
  assert.equal(current.filter.excludePattern,"已取消");
  assert.deepEqual(current.effectPolicy,flow.effectPolicy);
  const paused = apply(ref,changed,{enabled:false});
  const recovered = restore(ref,paused);
  assert.deepEqual(recovered.fields,{...initial.fields,enabled:false});
  assert.equal(entity().lastFingerprint,before.lastFingerprint);
  assert.equal(entity().linkedTargetId,task.id);
  assert.deepEqual(tasks().map(t=>t.id),[task.id]);
});

test("manual watcher edits preserve omitted settings and reject a stale editor or revision after a concurrent change", t => {
  const {db,rpc,createWatcher,read,review,apply,restore} = fixture(t);
  const rule = createWatcher({globPattern:"*确认*"});
  const ref = {kind:"watcher",id:rule.id};
  const original = read(ref);
  const save = title => rpc("watcher_update",{watcherId:rule.id,editingBase:rule,title});
  db.markWatcherFileProcessed(rule.id,"receipt","inv.pdf",true,Date.now()+1);
  assert.equal(read(ref).revision,original.revision);
  const renamed = save("新订单");
  assert.equal(renamed.promptTemplate,rule.promptTemplate);
  assert.deepEqual(renamed.extensions,rule.extensions);
  assert.equal(renamed.globPattern,rule.globPattern);
  assert.throws(()=>save("过期窗口"),/变化/);
  assert.throws(()=>review(ref,original,{enabled:false}),/变化/);
  assert.throws(()=>apply(ref,original,{enabled:false}),/变化/);
  const changed = read(ref);
  assert.equal(changed.fields.title,"新订单");
  assert.equal(changed.history.length,1);
  assert.deepEqual(restore(ref,changed).fields,original.fields);
  assert.equal(db.watcher(rule.id).triggerCount,1);
});

test("manual event revisions keep the latest poll cursor; an older editor cannot undo another change", t => {
  const {store,rpc,createFlow,read,review,apply,restore} = fixture(t);
  const flow = createFlow({source:{kind:"web_url",url:"https://example.invalid/product",seedExisting:true}});
  const ref = {kind:"signal_flow",id:flow.id};
  const original = read(ref);
  const save = title => rpc("signal_flow_upsert",{editingBase:flow,flow:{...flow,title}});
  const poll = (cursor,at) => store.signalFlows.recordPollState(flow.id,{polledAt:at,cursor,seeded:true,incrementTrigger:1});
  poll("first cursor",Date.now());
  save("高价值订单");
  assert.throws(()=>save("无效旧窗口"),/变化/);
  const changed = read(ref);
  assert.equal(changed.history.length,1);
  assert.throws(()=>apply(ref,original,{enabled:false}),/变化/);
  const patch = {dedupMode:"on_change_update_linked",batchWindowSec:60};
  assert.equal(review(ref,changed,patch).newBaseline,false);
  const adjusted = apply(ref,changed,patch);
  assert.equal(adjusted.history.length,2);
  poll("last cursor",Date.now()+20);
  const recovered = restore(ref,adjusted,adjusted.history[1].id);
  assert.deepEqual(recovered.fields,original.fields);
  const current = store.signalFlows.getFlow(flow.id);
  assert.equal(current.cursor,"last cursor");
  assert.equal(current.triggerCount,2);
  assert.equal(current.seeded,true);
});

test("foreign workspaces, mismatched origins and unknown partners cannot change existing rules", t => {
  const {store,orgId,folderPath,db,rpc,createFlow,createWatcher,finish,tasks,read,apply,direct} = fixture(t);
  const flow = createFlow(), rule = createWatcher();
  writeFileSync(join(folderPath,"source.pdf"),"file");
  rpc("watcher_scan_now",{watcherId:rule.id});
  const [task]=tasks();
  finish(task);
  const ref = {taskId:task.id};
  const base = read(ref);
  assert.throws(()=>read({...ref,kind:"signal_flow",id:flow.id}));
  assert.equal(direct({...ref,id:flow.id},"暂停整个监听"),null);
  const ws=store.workspace;
  const otherOrg = ws.upsertOrganization({name:"另一个空间",activate:true}).id;
  const otherAgent = ws.upsertAgent({name:"同名伙伴",orgId:otherOrg});
  assert.throws(()=>read({...ref,orgId:otherOrg}));
  assert.throws(()=>read({kind:"signal_flow",id:flow.id,orgId:otherOrg}));
  assert.equal(direct(ref,"以后只处理 PDF"),null);
  assert.throws(()=>apply(ref,base,{enabled:false}));
  ws.setActiveOrganizationId(orgId);
  assert.throws(()=>apply(ref,read(ref),{targetAgentId:otherAgent.id}),/伙伴/);
  assert.equal(db.watcher(rule.id).enabled,true);
  assert.equal(read(ref).history.length,0);
  assert.equal(store.signalFlows.getFlow(flow.id).orgId,orgId);
});

test("both preview and apply reject invalid conditions, unsafe overrides and mixed scopes atomically", t => {
  const {createWatcher,createFlow,read,review,apply,restore,tasks} = fixture(t);
  const watcher = createWatcher();
  const flow = createFlow({effectPolicy:{defaultWriteMode:"stage_for_review",stagedActionTemplates:[
    {actionType:"feishu_bitable_update",title:"更新状态",paramsTemplate:{fields:{状态:"已核对"}}},
  ]}});
  const cases = [
    [{kind:"watcher",id:watcher.id},[
      {extensions:["*"]},{recursive:"false"},{globPattern:"t".repeat(241)},
      {folderPath:"/tmp/not-allowed"},{notifyExternalChatId:"new"},{promptTemplate:"密码：测试内容"},
    ]],
    [{kind:"signal_flow",id:flow.id},[
      {fieldPredicates:[{field:"金额",op:"gt",value:"not a number"}]},
      {fieldPredicates:[{field:"内容",op:"regex",value:"["}]},
      {fieldPredicates:[{field:"",op:"eq",value:"x"}]},
      {excludePattern:"["},{dedupMode:"unknown"},{batchWindowSec:300},{batchWindowSec:-2},
      {source:{kind:"folder"}},{effectPolicy:{defaultWriteMode:"auto"}},
    ]],
  ];
  for (const [ref,patches] of cases) {
    const base=read(ref);
    for (const patch of patches) {
      assert.throws(()=>review(ref,base,patch),JSON.stringify(patch));
      assert.throws(()=>apply(ref,base,patch),JSON.stringify(patch));
    }
    assert.throws(()=>apply(ref,base,{enabled:false},{scope:"object",ignored:true}));
    assert.throws(()=>apply(ref,base,{enabled:false},{versionId:"absent"}));
    assert.throws(()=>restore(ref,base,"absent"));
    assert.deepEqual(read(ref),base);
  }
  assert.equal(tasks().length,0);
});

test("history stays bounded, omits raw webhook credentials and rejects restoring under a different authority", t => {
  const {store,createFlow,rpc,read,apply,restore,tasks} = fixture(t);
  const token="example-test-only-token";
  const flow=createFlow({enabled:false,source:{kind:"webhook",pathSlug:"test",secretToken:token}});
  const ref={kind:"signal_flow",id:flow.id};
  let current=read(ref);
  for (let n=1;n<=12;n++) current=apply(ref,current,{promptTemplate:"跟进订单 "+n});
  assert.equal(current.history.length,10);
  assert.equal(current.fields.enabled,false);
  const entries=store.db.prepare("SELECT value_json FROM agent_workspace_settings WHERE key LIKE 'local_trigger_revisions.%'").all();
  assert.equal(entries.length,1);
  assert.ok(!JSON.stringify([entries,current]).includes(token));
  const latest=store.signalFlows.getFlow(flow.id);
  rpc("signal_flow_upsert",{flow:{...latest,source:{...latest.source,pathSlug:"different"}},editingBase:latest});
  const next=read(ref);
  assert.throws(()=>restore(ref,next,current.history[0].id),/来源|授权|变化/);
  assert.equal(read(ref).fields.promptTemplate,"跟进订单 12");
  assert.equal(tasks().length,0);
});

test("failure to record an undo version rolls back both kinds of rule and leaves delivery idle", t => {
  const {store,db,read,apply,createFlow,createWatcher,tasks} = fixture(t);
  const watcher = createWatcher(), flow = createFlow();
  const ws = store.workspace;
  const save = ws.setWorkspaceSettingJson;
  ws.setWorkspaceSettingJson = function(key,...args) {
    if (key.startsWith("local_trigger_revisions.")) throw new Error("disk full");
    return save.call(this,key,...args);
  };
  try {
    for (const ref of [{kind:"watcher",id:watcher.id},{kind:"signal_flow",id:flow.id}]) {
      const current = read(ref);
      assert.throws(()=>apply(ref,current,{promptTemplate:"新要求",enabled:false}),/disk full/);
      assert.deepEqual(read(ref),current);
    }
  } finally { ws.setWorkspaceSettingJson=save; }
  assert.deepEqual(db.watcher(watcher.id),watcher);
  assert.deepEqual(store.signalFlows.getFlow(flow.id),flow);
  assert.equal(tasks().length,0);
});

test("a pending kit cannot be activated from a revision; invalid notification routes can only be paused", t => {
  const {read,apply,createFlow,createWatcher,tasks} = fixture(t);
  const imported = createFlow({source:{kind:"folder",folderPath:""},enabled:false,
    filter:{packBinding:{pending:true,lineage:"orders",needsInput:true}}});
  const flowRef = {kind:"signal_flow",id:imported.id};
  const pending = read(flowRef);
  assert.equal(pending.pending,true);
  assert.throws(()=>apply(flowRef,pending,{enabled:true}),/配置/);
  assert.deepEqual(read(flowRef),pending);
  const watcher = createWatcher({notifyConnectorBindingId:"missing-binding",notifyExternalChatId:"former-chat"});
  const ref = {kind:"watcher",id:watcher.id};
  const before = read(ref);
  assert.throws(()=>apply(ref,before,{promptTemplate:"检查金额"}),/通知/);
  const paused = apply(ref,before,{enabled:false});
  assert.equal(paused.fields.enabled,false);
  assert.throws(()=>apply(ref,paused,{enabled:true}),/通知/);
  assert.equal(tasks().length,0);
});

test("an in-flight file tool cannot create a new task or failure task after changing folders", async t => {
  const {store,db,engine,createWatcher,tasks,folderPath} = fixture(t);
  const rule = createWatcher();
  const next = join(folderPath, "next");
  mkdirSync(next);
  store.workspace.getTool = () => ({title:"归档检查"});
  for (const fail of [false,true]) {
    const watcher = db.updateWatcher(rule.id,{...rule,toolId:"test-tool"},Date.now());
    let finish;
    engine.executeRegisteredTool = () => new Promise((resolve,reject) => {
      finish = () => fail ? reject(new Error("obsolete")) : resolve({output:"旧目录"});
    });
    const pending = engine.handleWatcherNewFile({
      watcher, fileName:"file.pdf", relativePath:"file.pdf", signature:"old", size:123,
      filePath:join(folderPath,"file.pdf"),
    });
    db.updateWatcher(rule.id,{...watcher,folderPath:next},Date.now());
    finish();
    await pending;
    assert.equal(tasks().length,0);
  }
});

test("locally authorized delivery rules can pause but cannot bypass their dedicated editor or resume via history", t => {
  const {engine,store,createFlow,read,apply,review,restore,rpc} = fixture(t);
  const flow = createFlow();
  const ref = {kind:"signal_flow",id:flow.id};
  const old = apply(ref,read(ref),{textPattern:"待跟进"});
  const version = old.history[0].id;
  store.signalFlows.saveDeliveryEntry("rule",flow.id,{id:"local-grant"});
  const current = read(ref);
  assert.equal(current.delivery,true);
  assert.deepEqual(current.history,[]);
  assert.throws(()=>review(ref,current,{textPattern:"新条件"}),/交付授权/);
  assert.throws(()=>restore(ref,current,version),/交付授权/);
  assert.throws(()=>rpc("signal_flow_delivery_save",{flow,editingBase:flow}),/规则已变化/);
  const stopped = [];
  engine.repositoryDelivery.stopFlow = id => stopped.push(id);
  const paused = apply(ref,current,{enabled:false});
  assert.deepEqual(stopped,[flow.id]);
  assert.equal(paused.fields.enabled,false);
  assert.throws(()=>apply(ref,paused,{enabled:true}),/交付授权/);
  store.signalFlows.upsertEntityState({sourceId:flow.id,entityKey:"queued",flowId:flow.id,
    sourceKind:"webhook",status:"queued",fingerprint:"one",at:Date.now()});
  const latest = store.signalFlows.getFlow(flow.id);
  assert.throws(()=>rpc("signal_flow_delivery_save",{flow:{...latest,title:"改名"},policy:null}),/排队/);
  rpc("signal_flow_delivery_save",{flow:latest,editingBase:latest,policy:null});
  assert.equal(store.signalFlows.deliveryEntry("rule",flow.id),undefined);
  assert.equal(store.signalFlows.getEntityState(flow.id,"queued").status,"queued");
});
