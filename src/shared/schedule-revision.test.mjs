import test from "node:test";
import assert from "node:assert/strict";
import {nextRun, ruleClock, scheduleChanges, timing} from "./schedule-revision.ts";

const current = {
  title:"库存", text:"汇总", timeZone:"Asia/Shanghai", cadence:"weekly",
  startsAt:Date.parse("2038-01-03T16:30:00Z"), enabled:true,
};
const changes = patch => scheduleChanges({current,agents:[]},{candidate:{...current,...patch}},false);

test("clock and weekday use the rule timezone even if the computer is elsewhere",()=>{
  assert.deepEqual(ruleClock(current),{weekday:1,time:"00:30"});
  assert.equal(timing(current,false),"每周一 00:30");
  assert.equal(timing({...current,timeZone:"America/New_York"},true),"Every Sun 11:30");
  assert.equal(timing({...current,cadence:"hourly"},false),"每小时 30 分");
});

test("paused, overdue, and finished runs never display an invented next date",()=>{
  assert.equal(nextRun({...current,enabled:false,nextAt:current.startsAt},false),"已暂停");
  assert.equal(nextRun({...current,nextAt:1},false),"已到执行时间");
  assert.equal(nextRun(current,false),"暂无下次执行");
});

test("diff only shows changed fields and avoids repeating a long instruction",()=>{
  assert.deepEqual(changes({title:"库存变化",toolGateMode:"always"}),[
    {label:"名称",before:"库存",after:"库存变化"}
  ]);
  assert.deepEqual(changes({text:"汇总\n只列出异常数据。"}),[
    {label:"新增要求",before:"无",after:"只列出异常数据。"}
  ]);
  assert.deepEqual(changes({enabled:false,onlyNotifyOnChange:true}).map(d=>d.label),["状态","通知方式"]);
});
