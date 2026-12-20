import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

const bytes = (text) => Buffer.from(text).toString("base64");
const file = (name,text) => ({name,mimeType:"text/plain",base64:bytes(text)});
const hash = (text) => createHash("sha256").update(text).digest("hex");

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),"keyline-work-history-"));
  const store = new AgentStore(root);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(root,{recursive:true,force:true});
  });
  const org = store.workspace.upsertOrganization({name:"测试空间",activate:true});
  const orgId = org.id;
  const agent = store.workspace.upsertAgent({orgId,name:"采购伙伴"});
  const tool = store.workspace.upsertTool({slug:"quote-tool",sourceKind:"community_package",title:"比价",version:"1.3.0"});
  const project = store.workspace.upsertProject({orgId,name:"采购"});
  const fileArgs = {
    orgId, agentId:agent.id, projectId:project.id, title:"办公家具采购", question:"比较供应商",
    summary:"甲 最低", toolId:tool.id, requestId:randomUUID(),
    data:{rows:[30,40,50]}, materials:[
      file("甲.txt","30"),file("乙.txt","40"),{...file("丙.txt","50"),keys:["丙公司","办公桌"]},
    ],
  };
  const call = (method,args={}) => engine.handle("work_history_"+method,{orgId,...args});
  return {store,engine,orgId,agent,tool,project,fileArgs,call};
}

test("Save an inert task, reuse two originals, revise one and retain both results across retries", t => {
  const {store,engine,orgId,call,fileArgs} = fixture(t);
  assert.deepEqual(call("scope"),{orgId});
  const first = call("save",fileArgs);
  assert.equal(first.status,"closed");
  assert.equal(first.toolVersion,"1.3.0");
  assert.equal(first.owner,"采购伙伴");
  assert.equal(first.project,"采购");
  assert.equal(first.materials.length,3);
  assert.equal(first.materials[2].hash,hash("50"));
  assert.equal(first.snapshots.length,1);
  assert.deepEqual(first.snapshots[0].data,fileArgs.data);
  assert.equal(store.background.task(first.id).status,"completed");
  assert.equal(store.background.task(first.id).disposition,"closed");
  assert.equal(engine.orchestrator.selectRunnableTasks().length,0);
  assert.equal(store.workspace.listMail({rootTaskId:first.id}).length,0);
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM runs").get().n,0);

  const taskId=first.id;
  assert.deepEqual(call("save",fileArgs),first);
  assert.throws(()=>call("save",{...fileArgs,title:"different"}),/变化/);
  const secondInput = {...fileArgs,taskId,requestId:randomUUID(),summary:"丙 最低",expectedUpdatedAt:first.updatedAt,
    data:{rows:[30,40,28]},materials:[
      ...first.materials.slice(0,2).map(m=>({artifactId:m.id,name:m.name,mimeType:m.mimeType})),
      {...file("丙-修订版.txt","28"),previousId:first.materials[2].id,keys:["丙公司","办公桌"],batch:"12月"},
    ]};
  const second=call("save",secondInput);
  assert.deepEqual(second.snapshots.map(s=>s.summary),["丙 最低","甲 最低"]);
  assert.deepEqual(second.materials.map(m=>m.hash),["30","40","28"].map(hash));
  assert.equal(second.materials[2].batch,"12月");
  assert.equal(second.materials[2].previousId,first.materials[2].id);
  assert.equal(call("read",{taskId,id:first.materials[2].id,length:1,offset:1}).base64,bytes("0"));
  assert.equal(call("document",{taskId,id:first.documents[0].id}).content,first.summary);
  assert.equal(store.getMatterXray(taskId).inputArtifacts.length,4);
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM artifacts").get().n,4);
  assert.equal(call("save",secondInput).snapshots.length,2);
  assert.throws(()=>call("save",{...secondInput,requestId:randomUUID()}),/更新/);
  assert.equal(engine.orchestrator.selectRunnableTasks().length,0);
  engine.handle("matter_delete",{taskId});
  assert.equal(call("search",{manual:true}).length,0);
  assert.throws(()=>call("read",{taskId,id:first.materials[0].id}));
  assert.equal(store.db.prepare("SELECT count(*) n FROM work_history_snapshots").get().n,0);
});

test("Active workspace, task ownership, tool version, and selected previous version are rechecked atomically", t => {
  const {store,call,fileArgs,orgId}=fixture(t);
  const before = call("save",fileArgs);
  const other = call("save",{...fileArgs,requestId:randomUUID(),materials:[file("other.txt","other")]});
  const taskId=before.id;
  assert.throws(()=>call("read",{taskId,id:other.materials[0].id}));
  assert.throws(()=>call("document",{taskId,id:other.documents[0].id}));
  const count = () => store.db.prepare("SELECT COUNT(*) n FROM artifacts").get().n;
  const total=count();
  const invalid={...fileArgs,taskId,requestId:randomUUID(),materials:[
    file("rollback.txt","rollback"),{...file("fake.txt","fake"),previousId:other.materials[0].id},
  ]};
  assert.throws(()=>call("save",invalid),/上一版/);
  assert.equal(count(),total);
  assert.throws(()=>call("save",{...invalid,toolVersion:"1.2.0"}),/工具/);
  const foreign=store.workspace.upsertOrganization({name:"另一空间",activate:true});
  for (const method of ["search","save","get","read","document"]) {
    assert.throws(()=>call(method,{...invalid,orgId,taskId}),/工作区/);
  }
  assert.deepEqual(call("search",{orgId:foreign.id,manual:true}),[]);
  assert.throws(()=>call("get",{orgId:foreign.id,taskId}),/不可用/);
  assert.throws(()=>call("save",{...fileArgs,orgId:foreign.id,requestId:randomUUID(),projectId:undefined,
    materials:[{artifactId:before.materials[0].id,name:"abc",mimeType:"text/plain"}]}),/原件/);
  assert.equal(count(),total);
});

test("History is not limited by the latest 120 tasks and does not suggest weak or excluded matches", t => {
  const {store,orgId,call,agent,tool,project,fileArgs}=fixture(t);
  const saved=call("save",fileArgs);
  const channelId=store.workspace.ensureAgentDirectChannel(agent).id;
  for (let i=0;i<125;i++) store.background.createTask({
    title:"噪声"+i,orgId,channelId,requestId:"older:"+i,text:"无关",ownerAgentId:agent.id,
  },Date.now()+i);
  const match={question:"重新计算",materials:[{name:"丙-修订版.txt"}]};
  assert.equal(call("search",match)[0].id,saved.id);
  assert.equal(call("search",{manual:true,query:"办公家具"})[0].id,saved.id);
  assert.equal(call("search",{manual:true,query:"丙.txt"})[0].id,saved.id);
  assert.equal(call("search",{question:"继续办公家具采购"})[0].id,saved.id);
  assert.equal(call("search",{materials:[{name:"丙.txt"}]}).length,0);
  assert.equal(call("search",{materials:[{name:"重命名.txt",hash:hash("50")} ]})[0].id,saved.id);
  assert.equal(call("search",{materials:[{name:"a.txt",keys:["丙公司"]}],toolId:tool.id})[0].id,saved.id);
  assert.equal(call("search",{materials:[{name:"a.txt",keys:["丙公司"]}],toolId:"other"}).length,0);
  assert.equal(call("search",{...match,projectId:project.id})[0].id,saved.id);
  assert.equal(call("search",{...match,projectId:"other"}).length,0);
  assert.equal(call("search",{...match,excludeTaskId:saved.id}).length,0);
  assert.equal(call("search",{...match,question:"@采购伙伴 继续办公家具采购"}).length,0);
  assert.equal(call("search",{...match,question:"作为新任务"}).length,0);
  assert.equal(call("search",{question:"上次"}).length,0);
  store.workspace.setProjectArchived(project.id,true);
  assert.throws(()=>call("get",{taskId:saved.id}),/不可用/);
});

test("A user instruction binds replacement and batch to the uploaded originals, keeping earlier versions visible", t => {
  const {store,engine,orgId,agent,call}=fixture(t);
  engine.tickBackground = () => {};
  const taskId = engine.handle("matter_create",{orgId,title:"设计验证",text:"初稿",ownerAgentId:agent.id,
    attachments:[file("产品-v1.txt","v1"),file("11月营业报表.txt","11月"),file("注意事项.txt","注意")] }).task.id;
  const initial=call("get",{taskId});
  assert.equal(initial.materials.length,3);
  assert.equal(call("search",{materials:[{name:"产品-v2.txt"}]})[0].id,taskId);
  assert.equal(call("search",{materials:[{name:"12月营业报表.txt"}]})[0].id,taskId);
  assert.equal(call("search",{materials:[{name:"重命名.txt",hash:hash("v1"),size:2}]})[0].id,taskId);
  const [a,b,c]=initial.materials;
  const follow = {
    taskId,instruction:"继续看本次材料",attachments:[file("补充.txt","补充"),file("产品-v2.txt","v2"),file("12月营业报表.txt","12月")],
    workRelations:[{index:1,previousId:a.id},{index:2,previousId:b.id,batch:"12月"}],
  };
  assert.throws(()=>engine.handle("matter_instruct",{...follow,workRelations:[{index:3,batch:"11月"}]}));
  assert.throws(()=>engine.handle("matter_instruct",{...follow,workRelations:[{index:1,previousId:"wrong"}]}));
  assert.equal(store.workspace.listMail({rootTaskId:taskId}).filter(m=>m.kind==="boss_instruction").length,0);
  engine.handle("matter_instruct",follow);
  const after=call("get",{taskId});
  assert.deepEqual(after.materials.map(m=>m.name).sort(),["注意事项.txt","补充.txt","产品-v2.txt","12月营业报表.txt"].sort());
  assert.equal(after.materials.find(m=>m.name==="产品-v2.txt").previousId,a.id);
  assert.equal(after.materials.find(m=>m.name==="12月营业报表.txt").batch,"12月");
  assert.equal(after.materials.find(m=>m.name==="12月营业报表.txt").previousId,b.id);
  assert.equal(after.materials.find(m=>m.name==="注意事项.txt").id,c.id);
  assert.equal(after.snapshots.length,2);
  assert.ok(after.snapshots[1].materials.some(m=>m.id===a.id));
  assert.equal(store.getMatterXray(taskId).inputArtifacts.length,6);
  assert.equal(call("read",{taskId,id:b.id}).base64,bytes("11月"));
});

test("A standalone tool can archive in an empty workspace without assigning a partner from another workspace", t => {
  const {store,call,fileArgs,engine}=fixture(t);
  const orgId=store.workspace.upsertOrganization({name:"无伙伴",activate:true}).id;
  assert.equal(store.workspace.listAgents(false,orgId).length,0);
  const task=call("save",{...fileArgs,orgId,projectId:undefined,agentId:undefined});
  const saved=store.background.task(task.id);
  assert.equal(task.agentId,undefined);
  assert.equal(saved.ownerAgentId,undefined);
  assert.equal(saved.channelId,undefined);
  assert.equal(saved.orgId,orgId);
  assert.equal(store.getMatterXray(task.id).matter.ownerAgentId,"");
  assert.throws(()=>engine.handle("matter_instruct",{taskId:task.id,instruction:"继续"}),/可用伙伴/);
  assert.equal(engine.orchestrator.selectRunnableTasks().length,0);
});

test("Period, project, and identifying words work without opening a tool. Missing originals do not mask replacements", t => {
  const {call,store,fileArgs}=fixture(t);
  const first=call("save",fileArgs);
  assert.equal(call("search",{question:"继续之前采购项目"})[0].id,first.id);
  assert.match(call("search",{question:"重新报价", materials:[{name:"丙公司新报价.xlsx"}]})[0].reason,/业务信息相关/);
  const item=first.materials[0];
  rmSync(store.resolveArtifactBlobPath(item.id).path);
  assert.equal(call("get",{taskId:first.id}).materials[0].missing,true);
  assert.deepEqual(call("search",{materials:[{name:"改名文件", hash:item.hash}]}),[]);
  assert.throws(()=>call("save",{...fileArgs,requestId:randomUUID(),taskId:first.id,
    materials:[{name:item.name,mimeType:item.mimeType,artifactId:item.id}]}),/附件/);
  const next=call("save",{...fileArgs,requestId:randomUUID(),taskId:first.id});
  assert.notEqual(next.materials[0].id,item.id);
  assert.equal(next.snapshots[1].materials[0].missing,true);
});

test("An automatic file check inside a task can only match that task", t => {
  const {call,fileArgs}=fixture(t);
  const first=call("save",fileArgs);
  const second=call("save",{...fileArgs,title:"另一个采购",requestId:randomUUID()});
  const args={materials:[{name:"甲.txt",hash:hash("30"),size:2}]};
  assert.deepEqual(call("search",{...args,onlyTaskId:first.id}).map(t=>t.id),[first.id]);
  assert.deepEqual(call("search",{...args,onlyTaskId:second.id}).map(t=>t.id),[second.id]);
  assert.deepEqual(call("search",{...args,onlyTaskId:randomUUID()}),[]);
});
