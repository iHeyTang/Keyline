import test from "node:test";
import assert from "node:assert/strict";
import { checkedSaveFiles, workFilePayload, previousToolInput } from "./work-save.ts";
import { incomingDraftAttachments, rememberToolHandoff } from "./tool-return.ts";
import { draftWorkRelations } from "../panels/agent-draft.ts";

const encode = bytes => Buffer.from(bytes).toString("base64");
const originals = [
  {name:"a.csv",mime:"text/csv",text:"门店,销售额"},
  {name:"b.xlsx",mime:"application/octet-stream",base64:"AAEC"},
];
const drops = new Map([["drop",new File([new Uint8Array([3,4,5])],"c.xlsx")]]);
const resolve = materials => checkedSaveFiles({title:"对比",summary:"本次",materials},originals,drops);

test("保存时按真实来源取名和读取字节，插件不能绑定任务材料或更换版本",async()=>{
  const files=resolve([
    {name:"alias",index:1,artifactId:"forged",previousId:"wrong"},
    {name:"alias",dropId:"drop",previousId:"wrong"},
    {name:"alias",index:0,batch:"12月"},
    {name:"说明.txt",text:"备注",artifactId:"wrong"},
  ]);
  const bound=await workFilePayload(files,{materials:[{previousId:"old"},{artifactId:"retained"}]},encode);
  assert.deepEqual(bound.map(f=>f.name),["b.xlsx","c.xlsx","a.csv","说明.txt"]);
  assert.deepEqual(bound.map(f=>f.artifactId),["retained",undefined,undefined,undefined]);
  assert.deepEqual(bound.map(f=>f.previousId),[undefined,undefined,"old",undefined]);
  assert.deepEqual(bound.map(f=>f.base64),[undefined,"AwQF",encode("门店,销售额"),encode("备注")]);
  assert.equal(bound[2].batch,"12月");
  const copy=await workFilePayload(files,undefined,encode);
  assert.equal(copy[0].base64,"AAEC");
  assert(!copy.some(f=>f.artifactId || f.previousId));
});

test("拒绝模糊来源、过期文件、重复索引、畸形数据和过大的文本",()=>{
  for (const bad of [
    {index:-1},{index:2},{index:1,text:"replace"},{dropId:"drop",index:1},
    {dropId:"unknown"},{text:"a",base64:"YQ=="},{text:"ok",keys:[{}]},
    {text:"ok",batch:{}},{text:"ok",base64:4},{text:"超".repeat(4194305)},
  ]) assert.throws(()=>resolve([{name:"a",...bad}]));
  for(const ref of [{index:0},{dropId:"drop"}]) {
    assert.throws(()=>resolve([{name:"a",...ref},{name:"b",...ref}]));
  }
});

test("上次结果仅交给同一工具，保留比较所需数据，去除任务与附件标识",()=>{
  const previous={toolId:"tool:test",id:"private",taskId:"p",materials:[{id:"original"}],
    summary:"库存",savedAt:3,toolVersion:"1",data:{rows:[[1,2]]}};
  assert.deepEqual(previousToolInput(previous,"tool:other"),{});
  assert.deepEqual(previousToolInput(undefined,"tool:test"),{});
  assert.deepEqual(previousToolInput(previous,"tool:test"),{keylinePrevious:{
    summary:"库存",savedAt:3,toolVersion:"1",data:{rows:[[1,2]]},
  }});
});

test("只在原任务明确发送后带上修订和批次，按最终附件顺序定位",async()=>{
  const files=incomingDraftAttachments([
    {id:"1",name:"original",artifactId:"orig",size:10},
    {id:"2",name:"revision",base64:"AAEC",workRelation:{taskId:"x",previousId:"before",batch:"Q4"}},
  ]);
  assert.equal(files[0].artifactId,"orig");
  assert.equal(encode(await files[1].file.arrayBuffer()),"AAEC");
  assert.deepEqual(draftWorkRelations("y",files),{});
  assert.deepEqual(draftWorkRelations("x",files),{workRelations:[{index:1,previousId:"before",batch:"Q4"}]});
  assert.equal(draftWorkRelations("x",files.slice(1)).workRelations[0].index,0);
  const seen=[];
  assert(rememberToolHandoff(seen,"req"));
  assert(!rememberToolHandoff(seen,"req"));
});
