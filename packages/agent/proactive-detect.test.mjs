import { test } from "node:test";
import assert from "node:assert/strict";
import { detectProactive } from "./proactive-detect.ts";
import { runLocal } from "./proactive-tool-templates.ts";

const at = (date, hour = 9, minute = 0) => new Date(2026, 0, date, hour, minute).getTime();
function detect(activities, options = {}) {
  const samples = activities.map((item, i) => ({
    id: "s" + i, taskId: "t" + i, projectId: "project",
    at: at(8,9,i), conversationId: "conversation", agentId: "helper",
    ...(typeof item === "string" ? {text:item} : item),
  }));
  const current = samples.pop();
  return detectProactive({current, history:samples, resources:[], ...options});
}

const contractWork = [
  "帮我看看这份合同有没有问题",
  "这份合作协议的付款条款对我们是不是不太有利？",
  "对方修改了合同，再帮我看看有什么风险",
  "帮我起草一份供应商保密协议",
];
test("specialist reflects recurring responsibilities across tasks and keeps only general priorities", () => {
  assert.equal(detect(contractWork.slice(0,3)), undefined);
  const result = detect(contractWork);
  assert.equal(result.kind,"partner");
  assert.equal(result.title,"合同事务顾问");
  assert.match(result.brief,/付款.*保密/);
  assert.deepEqual(result.evidence,["s3","s2","s1","s0"]);
  assert.equal(detect(contractWork.map(text => ({text,taskId:"same"}))), undefined);
  assert.equal(detect(Array(4).fill(contractWork[0])), undefined);
  assert.equal(detect(contractWork,{resources:[{kind:"partner",id:"c",title:"小法",description:"审阅合同，处理法律事务"}]}), undefined);
});

test("an explicit ongoing responsibility is enough with a concrete task, no request for a partner needed", () => {
  const text="我负责公司的合同管理，每周都有十几份供应商合同要检查。先帮我看看这份合同";
  assert.equal(detect([text]).kind,"partner");
  assert.equal(detect(["我负责公司的合同管理，今天看一下这份合同"]),undefined);
  assert.equal(detect(["我是生物老师，长期负责课程安排，先帮我拟定明天的教案"]).title,"教学伙伴");
  assert.equal(detect(["I review dozens of contracts every week. Check the terms in this agreement."],{locale:"en-US"}).title,"Contract advisor");
});

const price = "售价199，采购成本120，运费10，平台扣点5%，净利润是多少";
const lower = "那售价变成179呢？";
test("calculator starts on the first named change and carries over only recent inputs in this conversation", () => {
  assert.equal(detect([price]), undefined);
  const result = detect([price,lower]);
  assert.equal(result.kind,"calculator");
  assert.deepEqual(result.variables,{price:179,cost:120,shipping:10,rate:5,refund:0,ads:0});
  assert.deepEqual(runLocal(result.slug,result.variables,false),{"预计利润":"40.05","利润率":"22.37%"});
  assert.deepEqual(detect([price,lower,"如果运费改为5元，退款损耗2，广告费3呢？"]).variables,
    {price:179,cost:120,shipping:5,rate:5,refund:2,ads:3});
  assert.equal(detect(["售价100、成本60，利润多少","加上运费10呢？"]).variables.shipping,10);
  const en=detect(["Price $30, cost $10, commission 5%. Calculate profit.","What if price is 20?"],{locale:"en"});
  assert.equal(en.variables.price,20);
  assert.equal(en.variables.rate,5);
  assert.equal(en.title,"Product profit calculator");
});

test("discount math uses percent paid and the installed tool's quantity limits", () => {
  const initial="原价100，打8折，数量3，算一下";
  const result=detect([initial,"现在打7.5折呢"]);
  assert.equal(result.kind,"tool");
  assert.equal(result.slug,"discount-price");
  assert.deepEqual(result.variables,{price:100,discount:75,quantity:3});
  assert.equal(detect([initial,"数量改成10001"]),undefined);
  assert.equal(detect([initial,"7折呢？"]).variables.discount,70);
  assert.equal(detect(["Price 45, discount 10%, quantity 2","discount 20%"]).variables.discount,80);
});

test("ambiguous changes, switched topics, failed calculations and cross-conversation values stay silent", () => {
  for (const change of ["售价还是199", "再算一遍", "换成120呢", "售价179，税率6%", "售价179，运费增加2元",
    "售价179，退款率5%", "售价179，佣金8元", "售价179.123", "售价199，运费10", "售价179，运费10%",
    "售价179，不要再建议工具", "售价179，别保存", "售价179，这次报错了"]) {
    assert.equal(detect([price,change]),undefined,change);
  }
  for (const props of [{projectId:"other"},{conversationId:"elsewhere"},{agentId:"other"},{at:at(7)},{result:"任务失败"}]) {
    assert.equal(detect([{text:price,...props},lower]),undefined);
  }
  assert.equal(detect([price,"给我起草一封请求邮件",lower]),undefined);
  assert.equal(detect([price,lower],{resources:[{id:"calc",kind:"tool",title:"利润计算器"}]}),undefined);
});

const inventory = "看看今天有没有库存不足的商品";
const checks = days => days.map(date => ({text:inventory,at:at(date)}));
test("infer a cadence only with separate dates, separate tasks and consistent local wall time", () => {
  const result=detect(checks([6,5,7]));
  assert.equal(result.kind,"schedule");
  assert.equal(result.time,"09:00");
  assert.equal(result.cadence,"daily");
  assert.deepEqual(result.evidence,["s2","s0","s1"]);
  assert.equal(detect(checks([6,7])),undefined);
  assert.equal(detect(checks([6,6,7,7])),undefined);
  assert.equal(detect(checks([5,6,7]).map(w=>({...w,taskId:"same"}))),undefined);
  assert.equal(detect(checks([5,6,7]).map((w,i)=>({...w,at:at(5+i,7+i*3)}))),undefined);
  assert.equal(detect(checks([4,6,9])),undefined);
  assert.equal(detect(checks([5,6,7]).map((w,i)=>({...w,projectId:"p"+i}))),undefined);
  assert.equal(detect(checks([1,8,15])).cadence,"weekly");
  assert.equal(detect(checks([1,8,15])).weekday,4);
  assert.equal(detect(checks([1,2,5,6])).cadence,"weekdays");
});

test("preserve explicit day, time and notification conditions without enabling a schedule", () => {
  const daily=detect(["每天早上九点检查库存，连续三天不足才提醒，恢复也提醒"]);
  assert.equal(daily.cadence,"daily");
  assert.equal(daily.time,"09:00");
  assert.match(daily.brief,/连续三天.*恢复/);
  for (const [text,cadence,time,weekday] of [
    ["每周五 16:30 汇总项目进度","weekly","16:30",5],
    ["每周日上午十点检查库存","weekly","10:00",0],
    ["每个工作日 9:45 检查库存","weekdays","09:45"],
    ["Check inventory every Friday at 5 pm","weekly","17:00",5],
  ]) {
    const r=detect([text]);
    assert.deepEqual([r.cadence,r.time,r.weekday],[cadence,time,weekday],text);
  }
  for (const text of ["每月1号检查库存","每周二和周四检查库存","每天上午、下午各检查一次库存",
    "明天早上9点检查库存","帮我检查这份每日销售数据","Summarize this daily report"]) {
    assert.equal(detect([text]),undefined,text);
  }
});

test("bind only one compatible, enabled data source, never guess a saved source or recreate a paused monitor", () => {
  const text="每天检查库存";
  const store={kind:"tool",title:"经营洞察",id:"tool:store-insights"};
  assert.equal(detect([text],{resources:[store]}).toolId,store.id);
  assert.equal(detect([text],{resources:[store]}).source,undefined);
  for (const tool of [{...store,id:"unrelated",title:"库存管理"},{...store,enabled:false},{...store,projectId:"other"}]) {
    assert.equal(detect([text],{resources:[tool]}).toolId,undefined);
  }
  assert.equal(detect([text],{resources:[{kind:"schedule",id:"paused",title:"早间库存检查",enabled:false}]}),undefined);
  const purchase={kind:"tool",title:"采购比价",id:"pkg",slug:"purchase-comparison"};
  assert.equal(detect(["每周二比较供应商报价"],{resources:[store,purchase]}).toolId,"pkg");
});

test("a file arrival differs from a one-time import or a clock trigger", () => {
  const event="新发票放进文件夹后自动整理";
  assert.equal(detect([event]).kind,"watcher");
  assert.equal(detect(["Whenever new invoices arrive in a folder, organize them."],{locale:"en"}).kind,"watcher");
  assert.equal(detect(["请帮我整理文件夹里的所有发票"]),undefined);
  assert.equal(detect([event],{resources:[{kind:"watcher",id:"watch",title:"发票整理"}]}),undefined);
});

const notes="整理会议记录，分为重要结论、待办事项、负责人、截止时间";
test("a repeated format keeps structure, without retaining filenames, attendees or transcript", () => {
  assert.equal(detect([notes]),undefined);
  assert.equal(detect([{text:notes,taskId:"x"},{text:notes,taskId:"x"}]),undefined);
  const result=detect([notes,notes+"\n/Users/test/team.md\n王某 14321 元，发给老板"]);
  // Sending verb in pasted material can veto a draft. A plain transcript is safe.
  assert.equal(result,undefined);
  const cleaned=detect([notes,notes+"\n/Users/test/team.md\n王某 14321 元"]);
  assert.equal(cleaned.kind,"shortcut");
  assert.match(cleaned.brief,/重要结论、待办事项、负责人、截止时间/);
  assert.doesNotMatch(JSON.stringify(cleaned),/Users|王某|14321/);
  assert.equal(detect([notes,notes],{resources:[{kind:"shortcut",id:"notes",title:"整理会议记录"}]}),undefined);
});

test("selected skill lines retain actual standards without incidental private values", () => {
  const standards=["品牌主色是深蓝色","封面不要用渐变","产品图必须保留真实比例"];
  assert.equal(detect(standards.slice(0,2)),undefined);
  const result=detect([standards[0]+"。客户名称必须是样张公司。必须读取 /temp/test.png",...standards.slice(1)]);
  assert.equal(result.kind,"skill");
  assert.deepEqual(result.brief.split("\n"),standards);
  assert.equal(detect(Array(4).fill(standards[0])),undefined);
  assert.equal(detect(standards,{resources:[{kind:"skill",id:"style",title:"品牌视觉规范"}]}),undefined);
});

test("simple repeated transformations get exact templates, combined operations do not", () => {
  for (const [text,slug] of [["将下面的文本按行去重","dedupe-lines"],["格式化 JSON","pretty-json"],
    ["Remove duplicate lines","dedupe-lines"],["Pretty-print JSON","pretty-json"]]) {
    assert.equal(detect([text]),undefined);
    assert.equal(detect([text,text]).slug,slug);
  }
  for (const text of ["每次把文本按行去重再排序","每次把文本按行去重，忽略大小写","每次格式化 JSON，再提取金额"]) {
    assert.equal(detect([text])?.slug,undefined,text);
  }
});

test("discussion, failed results, debugging, opt-outs and one-off questions block even a matching model hint", () => {
  const hint={kind:"schedule",title:"库存检查",brief:"检查是否低于安全库存"};
  for (const item of ["为什么每天检查库存", "怎么用定时功能每天检查库存", "每天检查库存举个例子", "每天检查库存的任务报错了",
    "每天检查库存，但不要主动建议", "每天检查库存，这次只做一次", "每天检查库存并发给同事", "每天检查库存，密码为 1234",
    "设置每天检查库存的定时任务", "Please explain how to check inventory daily", "Check inventory daily, don't schedule anything",
    "库存是什么？", "给软件设计一个功能，每天检查库存", "每天检查库存的流程合适吗？",
    "每天检查库存的任务没执行", "画一个每天检查库存的界面", "把这段话翻译成英文：每天定时检查库存",
    "给我写一个每天检查库存的脚本", "那你从用户的角度完整走一遍看看每天检查库存这个功能", "请帮我撰写合同，每周归档",
    "每天检查库存" + "。".repeat(1700) + "不用再建议", {text:"每天检查库存",result:"任务失败，无法连接"}]) {
    assert.equal(detect([item],{hint}),undefined,JSON.stringify(item));
  }
});

test("unfamiliar work is grounded in the user's continuing need, independent of the model's suggested time or resource", () => {
  const text="每天早上八点检查鱼塘水质";
  const hint={kind:"schedule",title:"鱼塘水质检查",brief:"检查鱼塘水质，汇总异常指标。",time:"21:00",cadence:"weekly",slug:"remote"};
  const result=detect([text],{hint});
  assert.equal(result.title,hint.title);
  assert.equal(result.time,"08:00");
  assert.equal(result.cadence,"daily");
  assert.equal(result.toolId,undefined);
  assert.equal(result.slug,undefined);
  assert.equal(detect(["检查鱼塘水质"],{hint}),undefined);
  for (const patch of [{title:"赛事检查"},{brief:"读取 /Users/owner/records.xlsx"},
    {brief:"把鱼塘水质发给收件人"},{brief:"使用密码 xxx"}, {brief:"每周一检查鱼塘水质"}]) {
    assert.equal(detect([text],{hint:{...hint,...patch}}),undefined);
  }
  const role={kind:"partner",title:"果园管理伙伴",brief:"协助制定果园规划，整理采收数据。"};
  assert.equal(detect(["我长期负责果园管理，帮我整理果园各区的采收数据"],{hint:role}).kind,"partner");
  assert.equal(detect(["帮我整理果园各区的采收数据"],{hint:role}),undefined);
});

test("a shared operation can survive rewording but a different transformation cannot count as evidence", () => {
  assert.equal(detect(["对这条记录按行去重","请把文件逐行去重"]).slug,"dedupe-lines");
  assert.equal(detect(["对这条记录按行去重并排序","请把文件逐行去重"]),undefined);
  const result=detect(["每次我都要把 Excel 转成 CSV"]);
  assert.equal(result.title,"EXCEL 转 CSV");
  assert.equal(result.kind,"tool");
  assert.equal(result.slug,undefined);
  assert.equal(detect(["把 Excel 转成 CSV","把 CSV 转成 Excel"]),undefined);
  const hint={kind:"tool",title:"表格字段提取",brief:"从{{表格}}中提取列名并检查是否重复。"};
  assert.equal(detect(["我每次需要提取表格字段"],{hint}).brief,hint.brief);
});

test("a quantitative alert keeps its threshold, and unsupported tooling cannot replace it", () => {
  const r=detect(["每天检查库存，低于5件再提醒"],{resources:[{kind:"tool",title:"经营洞察",id:"tool:store-insights"}]});
  assert.match(r.brief,/低于5件/);
  assert.equal(r.toolId,undefined);
  for (const text of ["每周都要检查很多合同，帮我分析一下这份","新建文件夹后整理所有发票","批量格式化 JSON"]) {
    assert.equal(detect([text]),undefined,text);
  }
});

test("repeated questions and conflicting preferences are not stable workflows", () => {
  assert.equal(detect(["看看今天的会议时间","看看下次会议时间"]),undefined);
  assert.equal(detect(["整理所有会议材料"]),undefined);
  assert.equal(detect(["整理会议纪要，分为结论、待办事项","整理会议纪要，分为问题、负责人"]),undefined);
  const colors=["品牌主色是深蓝色","品牌主色是浅绿色","封面不要用渐变"];
  assert.equal(detect(colors),undefined);
  const newest=detect([...colors,"产品图必须保持真实比例"]);
  assert.match(newest.brief,/浅绿色/);
  assert.doesNotMatch(newest.brief,/深蓝色/);
});
