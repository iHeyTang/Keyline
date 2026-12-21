import test from "node:test";
import assert from "node:assert/strict";
import { triggerBrief } from "./trigger-brief.ts";

const source = {kind:"signal_flow",ruleId:"flow:123"};
const prefix = "核对金额，整理待办。\n\n";
const generated = "【触发来源 · 订单跟进】\n标题：订单 A012\n原链接：https://example.test/\n来源标识：`A012`\n\n触发数据：\n```json\n";
const suffix = "\n```\n\n【写操作收尾说明】申请确认。";
const body = generated + JSON.stringify({id:"A012",title:"订单 A012",金额:12500,token:"omit",metadata:{}}) + suffix;

test("only a single machine-generated block on an actual trigger task is collapsed", () => {
  assert.equal(triggerBrief(source,prefix+body),"订单 A012\n金额 12500\n核对金额，整理待办。");
  for (const input of [body+body,prefix,"请分析"+body,body.replace("触发数据","用户数据")]) {
    assert.equal(triggerBrief(source,input),undefined);
  }
  assert.equal(triggerBrief(undefined,body),undefined);
  assert.equal(triggerBrief({kind:"schedule",ruleId:"s"},body),undefined);
});

test("nested fields and truncated payloads give a bounded text summary", () => {
  const fields = {状态:"待确认",密码:"不应显示",进度:0,附件:["文件"],地区:"杭州",说明:"第四项"};
  assert.equal(triggerBrief(source,generated+JSON.stringify({fields})+suffix),"订单 A012\n状态 待确认 · 进度 0 · 地区 杭州");
  assert.equal(triggerBrief(source,generated+'{"金额":'+suffix),"订单 A012");
});

test("folder brief keeps subfolders and instructions without repeating tool output", () => {
  const input = "【文件夹自动监听 · 审阅】\n监测到新文件落地：江南/设计稿.pdf\n文件路径：/temporary/江南/设计稿.pdf\n\n提炼重点。\n\n【本地小工具预处理结果（解析器）】\n文本";
  assert.equal(triggerBrief({kind:"watcher",ruleId:"w"},input),"江南/设计稿.pdf\n提炼重点。");
  assert.equal(triggerBrief(source,input),undefined);
});
