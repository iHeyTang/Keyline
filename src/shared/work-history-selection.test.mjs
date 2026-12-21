import assert from "node:assert/strict";
import test from "node:test";
import {
  autoHistoryRequested, eligibleWorkTasks, initialWorkSelection,
  previewChanges, selectedWorkItems, suggestRelation,
} from "./work-history-selection.ts";

const original = (name, extra = {}) => ({id:name, name, mimeType:"text/plain", size:20, createdAt:1, ...extra});
const file = (name, extra = {}) => ({id:"new:"+name, name, ...extra});

test("History suggestions respect direct instructions and never leak another workspace or project", () => {
  for (const q of ["新建任务 参考上次", "@采购 重新报价", "不要沿用之前", "/translate", "new task please",
    "先别按上次的来，看看报价", "不要拿历史报价来比较", "别用上次的报价，重新比价",
    "只看这次的材料", "不要推荐工具，直接比较报价", "别再给我推荐了", "报价是啥意思",
    "Ignore previous files", "＠采购 继续跟进"]) {
    assert.equal(autoHistoryRequested(q, 1), false, q);
  }
  assert.equal(autoHistoryRequested("帮我找一下上次活动的方案", 0), true);
  assert.equal(autoHistoryRequested("hello", 0), false);
  assert.equal(autoHistoryRequested("", 1), true);
  const candidates = [
    {id:"first", orgId:"o", projectId:"p"}, {id:"otherProject", orgId:"o", projectId:"other"},
    {id:"otherOrg", orgId:"other", projectId:"p"}, {id:"current", orgId:"o", projectId:"p"},
  ];
  assert.deepEqual(eligibleWorkTasks(candidates,"o","p","current"),[candidates[0]]);
});

test("A revised quote updates one selected file, keeping the original sources and optional corrections", () => {
  const materials = [original("甲公司报价.xlsx"),original("乙公司报价.xlsx"),original("丙公司报价.xlsx")];
  const input = [file("丙公司报价-修订版.xlsx")];
  const plan = initialWorkSelection(input, new Map(), materials, "这家重新报价了", true);
  const choose = () => selectedWorkItems(input,materials,plan);
  assert.equal(plan.relations[0].kind,"revision");
  assert.deepEqual(choose().map(m => m.name),["甲公司报价.xlsx","乙公司报价.xlsx","丙公司报价-修订版.xlsx"]);
  assert.equal(choose().at(-1).previousId,materials[2].id);
  assert.equal(input[0].previousId,undefined);
  plan.incoming.clear();
  assert.deepEqual(choose().map(m => m.artifactId),materials.map(m => m.id));
  plan.incoming.add(input[0].id);
  plan.relations[0].kind = "supplement";
  assert.equal(choose().length,4);
  assert.equal(choose().at(-1).previousId,undefined);
  plan.reused.delete(materials[1].id);
  assert(!choose().some(m => m.name === materials[1].name));
});

test("Monthly datasets are independent periods with traceable previous batches", () => {
  const hist=[original("福田店12月库存.xlsx")], inc=[file("福田店1月库存.xlsx")];
  const plan=initialWorkSelection(inc,new Map(),hist,"看看库存变化",true);
  assert.equal(plan.relations[0].kind,"batch");
  const picked=selectedWorkItems(inc,hist,plan);
  assert.equal(picked.length,1);
  assert.equal(picked[0].batch,"1月");
  assert.equal(picked[0].previousId,hist[0].id);
});

test("Revision, exact duplicate, ambiguous file name and unrelated attachments remain separate", () => {
  const a=original("客户一合同.docx",{hash:"abc"});
  assert.equal(suggestRelation(file("客户一合同-修订版.docx"),null,[a],"").kind,"revision");
  assert.equal(suggestRelation(file("客户二合同.docx"),null,[a],"新版").kind,"supplement");
  assert.equal(suggestRelation(file("合同.pdf"),null,[original("合同.pdf")],"").kind,"both");
  assert.equal(suggestRelation(file("另存的合同.docx"),"abc",[a],"").kind,"duplicate");
  assert.equal(suggestRelation(file("蓝牙异常.log"),null,[original("蓝牙异常.log")],"补充日志").kind,"both");
  assert.equal(suggestRelation(file("首页设计V3.png"),null,[original("首页设计V2.png")],"").kind,"revision");
  const selected=initialWorkSelection([file("客户一合同-修订版.docx"), file("客户一合同-V3.docx")],new Map(),[a],"新版",true);
  assert.deepEqual(selected.relations.map(r=>r.kind),["both","both"]);
});

test("A manual reference starts unselected, and missing or duplicated IDs cannot be attached", () => {
  const docs=[original("讲义.txt"),original("附录.txt",{missing:true})];
  const plan=initialWorkSelection([],new Map(),docs,"",false);
  assert.deepEqual(selectedWorkItems([],docs,plan),[]);
  plan.reused=new Set(docs.map(d=>d.id));
  const selected=selectedWorkItems([],[...docs,...docs],plan);
  assert.equal(selected.length,1);
  assert.equal(selected[0].id,"history:讲义.txt");
  assert.equal(selected[0].artifactId,docs[0].id);
});

test("Text comparisons preserve ordering, repeated lines and mixed line endings, bounded for very large inputs", () => {
  const diff=previewChanges("Header\r\n30\r\nFooter\r\nFooter","Header\n60\nFooter\nFooter");
  assert.deepEqual(diff.map(r=>r.side+r.text),[" Header","-30","+60"," Footer"," Footer"]);
  assert.equal(previewChanges("a\n".repeat(8000),"b\n".repeat(8000)).length,800);
});

test("A lower version number never silently displaces a newer design", () => {
  assert.equal(suggestRelation(file("首页设计V1.png"),null,[original("首页设计V3.png")],"看看新版").kind,"both");
});
