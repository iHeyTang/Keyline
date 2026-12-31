import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveActiveWorkingRoutinesForContext } from './working-routines.ts';

// Aggregate shapes only. No user text, task IDs or provider credentials.
const counts = [1,1,1,1,1,3,...Array(9).fill(4)];
const warning = '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 96h19m12s.';
const samples = counts.map(n => [...Array.from({length:n-1},(_,i)=>'confirmed '+i), warning]);
test('baseline: completion and project membership alone admit noise', () => {
  assert.equal(samples.filter(x=>x.at(-1)===warning).length,15);
  assert.equal(samples.filter(x=>x.length===1).length,5);
  const routine={title:'Install editor',status:'active',projectId:'demo',steps:[{}]};
  assert.deepEqual(resolveActiveWorkingRoutinesForContext({allOrgRoutines:[routine],projectId:'demo'}),[routine]);
});

import {progressText, classifyAgyPseudoSuccessReply, isAgyPseudoSuccessPrefix} from './run-progress.ts';
test('all 15 shapes exclude pure errors and preserve confirmed work',()=>{
 for(const rows of samples) assert.deepEqual(rows.filter(progressText),rows.slice(0,-1));
 for(let i=1;i<=warning.length;i++) assert.ok(isAgyPseudoSuccessPrefix(warning.slice(0,i)));
 for(const text of [warning,warning.replace('⚠ ','') ,"Your AI credits balance is too low to continue."])
   assert.equal(classifyAgyPseudoSuccessReply(text)?.kind,'credits');
 for(const text of ['> '+warning,'部署待查\n'+warning,'`'+warning+'`','Individual quota reached in fixture','已推送'])
   assert.equal(progressText(text),text);
});

import { resolveTurnRequest, isAutomaticTurn } from './turn-context.ts';
import { buildTurnRelevantMemoryHint } from './unified-memory.ts';
test('match scope and action before confidence, including historical default tags',()=>{
 const routines=['安装编辑器','审核外部 MR','统计分流日报'].map((title,i)=>({id:String(i),title,triggerSummary:title,projectId:'demo',status:'active',steps:[{}],confidence:1-i/4,intentKinds:['bugfix','feature_dev']}));
 const select=text=>resolveActiveWorkingRoutinesForContext({allOrgRoutines:routines,projectId:'demo',request:resolveTurnRequest({text,followup:false})}).map(r=>r.title);
 assert.deepEqual(select('请统计分流日报'),['统计分流日报']);
 assert.deepEqual(select('请安装编辑器'),['安装编辑器']);
 assert.deepEqual(select('审核外部 MR，先不改代码'),[]);
 assert.deepEqual(select('设计交接架构'),[]);
});
test('automatic events and short followups cannot use host text as a search query',()=>{
 const args={text:'安装编辑器\n旧摘要',instruction:'继续',followup:true,objective:'统计分流日报'};
 assert.equal(resolveTurnRequest(args).query,args.objective);
 const event=resolveTurnRequest({...args,instruction:'发布通知',event:isAutomaticTurn('async_command_completed')});
 assert.equal(event.instruction,'');assert.equal(event.query,args.objective);
 const opts={agent:{id:'a',memoryMode:'shared_global'},channelId:'c',trustScope:'owner',taskScoped:true,query:event.query,
 memories:['安装编辑器','统计分流日报'].map((value,i)=>({scope:'global',key:'pref'+i,value,updatedAt:i}))};
 const result=buildTurnRelevantMemoryHint(opts);
 assert.match(result,/pref1/);assert.doesNotMatch(result,/pref0/);
 assert.equal(buildTurnRelevantMemoryHint({...opts,trustScope:'trusted_external'}),undefined);
});

import { composeTaskView, progressWindow } from './turn-context.ts';
test('required boundaries survive optional budget, no repeated blocks',()=>{
 const {text,metrics}=composeTaskView({required:['先不改代码','先不改代码'],ledger:'保留决策',memory:'无关',pulse:'动态'},12);
 assert.equal(text,'先不改代码\n\n保留决策');
 assert.equal(metrics.bytes,Buffer.byteLength(text));
 assert.deepEqual(metrics.omitted,['memory','pulse']);
});
test('history preserves evidence, deduplicates, retains end of long report',()=>{
 const row={providerLabel:'local',title:'Review',id:'t1',answer:'证据\n\n'+'中'.repeat(3000)+'\n\n部署待核实'};
 const lines=progressWindow([row,row],'');
 assert.equal(lines.length,1);assert.match(lines[0],/证据.*部署待核实/s);
 assert.deepEqual(progressWindow([row],row.answer),[]);
 assert.ok(Buffer.byteLength(lines[0])<=4096);
});

import {checkDelivery} from './delivery-check.ts';
test('local evidence check is bounded and distinguishes UI suggestions from permission denials',()=>{
 const input={answer:'keyline://artifact/example keyline://artifact/example\n```a2ui\n{"prompt":"继续"}\n```',documents:[],approvals:[],toolCount:0,failedTools:0};
 let checks=0;
 const verify=()=>{checks++;return new Set(['example'])};
 const result=checkDelivery(input,verify);
 assert.equal(result.suggestion,true);assert.equal(result.denied,false);assert.equal(checks,1);
 for(const status of ['pending','rejected']){
   const gated=checkDelivery({...input,approvals:[{status,actionKind:'external_send'}]},verify);
   assert.equal(gated.reason,status==='pending'?'waiting':'denied');
 }
 assert.equal(checks,1);
 assert.equal(checkDelivery({...input,answer:warning}).reason,'no_progress');
 assert.equal(checkDelivery({...input,answer:'ok',plan:{steps:[{status:'pending'}]}}).reason,'unfinished_plan');
 assert.equal(checkDelivery({...input,answer:'keyline://doc/missing'}).reason,'unverified_reference');
 assert.doesNotMatch(JSON.stringify(result),/example/);
});

import {matchesRoutine} from './turn-context.ts';
import {buildFailoverHandoffPrompt} from './runtime-failover.ts';
test('resume only the active routine, never revive closed work or override read-only',()=>{
 const ledger={items:[{id:'item',status:'in_progress',title:'检查输出'}],activeFocusItemId:'item',
   executionTrack:{routineId:'build',steps:[{status:'active'}]}};
 const routine={id:'build',title:'构建客户端',triggerSummary:'构建客户端'};
 for(const event of [true,false]) {
   const req=resolveTurnRequest({text:'metadata',followup:true,instruction:'继续',ledger,event});
   assert.equal(matchesRoutine(routine,req),true);
   assert.equal(matchesRoutine({...routine,id:'other'},req),false);
 }
 ledger.executionTrack.steps[0].status='done';
 assert.equal(matchesRoutine(routine,resolveTurnRequest({text:'',followup:true,event:true,ledger})),false);
 assert.equal(matchesRoutine(routine,resolveTurnRequest({text:'构建客户端，先不改代码',followup:false})),false);
 assert.equal(matchesRoutine(routine,resolveTurnRequest({text:'请构建客户端',followup:false})),true);
});
test('failover keeps user quotation separate from assistant quota error',()=>{
 const base={originalPrompt:'解释 '+warning,reason:'quota',fromProviderName:'mock'};
 const result=buildFailoverHandoffPrompt({...base,partialText:warning});
 assert.equal(result.split(warning).length,2);
 assert.ok(!result.includes('部分进展'));
 assert.ok(buildFailoverHandoffPrompt({...base,partialText:'built, not deployed'}).includes('built, not deployed'));
});
