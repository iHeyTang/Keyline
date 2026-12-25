import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { issueAccount, issueDraft, issuePolicy, issueSite, jobPrUrl, prepareIssueFlow, prepareIssueMaintenanceSource } from "./issue-delivery.ts";

const account = { label:"Work", config:{githubLogin:"alice"} };
const flow = {
  title:"Triage", projectId:"local", source:{kind:"github_repo", repo:"team/code", endpointId:"ep",
    events:["issue_comments","pr_opened"], pollIntervalSec:600, seedExisting:false},
  target:{kind:"wake_or_create_matter", ownerAgentId:"alice", projectId:"local",
    titleTemplate:"Issue", wakeInstructionTemplate:"Continue", promptTemplate:"Only bugs",
    projectRouteRules:[{}], playbookId:"legacy", skillIds:["write"], safetyMode:"full_auto"},
  filter:{textPattern:"ui",filterToolId:"old"},
  governor:{batchWindowSec:180,dedupMode:"on_change_update_linked",dailyDispatchLimit:10},
  effectPolicy:{defaultWriteMode:"auto",autoApproveActions:["push"],stagedActionTemplates:[{}]},
};
const policy = {
  allowedLabels:["type: bug","area/ui","needs triage"], repairLabels:["type: bug"], autoPr:true, followUp:true,
  baseBranch:"release/v2",testCommand:"npm run test:unit",maxRevisions:3,
};
const maintenanceScope = {
  repository:"ExampleTeam/Handbook", baseBranch:"stable/docs", branchPrefix:"repair-doc-", revision:"scope-rev",
  actions:["deliver", "maintenance_comment"],
  approvalSummary:"修正文档中的无效链接。", approvalSummaryEn:"Fix broken links in the handbook.",
};
const maintenancePolicy = {
  ...policy, baseBranch:maintenanceScope.baseBranch, followUp:false, maxRevisions:2,
  maintenance:{repositoryPath:"/Users/you/Code Repo/Handbook",minimumIssueNumber:42},
};
const job = {id:"j",number:7,repo:"team/code",status:"blocked",message:"test failed",taskId:"task",
  branch:"fix-7",prUrl:"https://github.com/team/code/pull/42",updatedAt:1700000000000};

test("local issue handling starts without PR privileges, and drops hidden actions when disabled", () => {
  const defaults = issueDraft();
  assert.equal(defaults.autoPr,false);
  assert.equal(defaults.followUp,false);
  assert.equal(defaults.maxRevisions,2);
  assert.deepEqual(issuePolicy(issueDraft(policy)),policy);
  assert.deepEqual(issuePolicy({...issueDraft(policy),allowedLabels:"foo/bar，type: bug, needs triage",autoPr:false}),
    {...defaults,allowedLabels:["foo/bar","type: bug","needs triage"]});
});

test("explicit repair scope, existing label syntax, local command and revision limits are required", () => {
  for (const allowedLabels of ["", "-first","bogus\u0000label","x".repeat(51),"bug,Bug",Array.from({length:33},(_,n)=>n).join(",")]) {
    assert.throws(()=>issuePolicy({...issueDraft(),allowedLabels}));
  }
  for (const changes of [{repairLabels:[]},{repairLabels:["other"]},{baseBranch:""},{baseBranch:"../bad"},
    {testCommand:" "},{testCommand:"npm test\nwhoami"},{testCommand:"x".repeat(501)},
    {maxRevisions:0},{maxRevisions:1.5},{maxRevisions:6}]) {
    assert.throws(()=>issuePolicy({...issueDraft(policy),...changes}));
  }
});

test("repository maintenance uses the active policy and requires an explicit local checkout and issue boundary", () => {
  const draft=issueDraft(maintenancePolicy);
  assert.deepEqual(issuePolicy(draft,maintenanceScope),maintenancePolicy);
  assert.deepEqual(issuePolicy({...draft,baseBranch:"release/v2",followUp:true,maxRevisions:5},maintenanceScope),maintenancePolicy);
  assert.throws(()=>issuePolicy(draft));
  const ordinary=issuePolicy({...draft,maintenance:undefined});
  assert.deepEqual(ordinary,{
    ...policy,baseBranch:maintenanceScope.baseBranch,followUp:false,maxRevisions:2,
  });
  assert.equal(issuePolicy({...draft,autoPr:false}).maintenance,undefined);
  for (const validWinPath of ["C:\\Keyline", "D:/Projects/Handbook"]) {
    assert.equal(
      issuePolicy({...draft,maintenance:{...draft.maintenance,repositoryPath:validWinPath}},maintenanceScope).maintenance.repositoryPath,
      validWinPath,
    );
  }
  for (const repositoryPath of ["", "Keyline/Keyline", "~/Keyline", "C:Keyline", "C:", "\\\\server\\share", "//server/share", "/Keyline\n/Keyline", "/" + "a".repeat(1000)]) {
    assert.throws(()=>issuePolicy({...draft,maintenance:{...draft.maintenance,repositoryPath}},maintenanceScope));
  }
  for (const minimumIssueNumber of ["", " ", "-1", "1.5", "1e2", "0x12", "9007199254740992"]) {
    assert.throws(()=>issuePolicy({...draft,maintenance:{...draft.maintenance,minimumIssueNumber}},maintenanceScope));
  }
  assert.equal(issuePolicy({...draft,maintenance:{...draft.maintenance,minimumIssueNumber:"0"}},maintenanceScope).maintenance.minimumIssueNumber,0);
  assert.equal(prepareIssueMaintenanceSource({...flow.source,repo:" exampleteam/handbook "},maintenanceScope).repo,maintenanceScope.repository);
  assert.throws(() => prepareIssueMaintenanceSource(flow.source,maintenanceScope));
  assert.throws(() => prepareIssueMaintenanceSource({...flow.source,repo:maintenanceScope.repository},null));
});

test("issue rules force a single account, project and partner and preserve only ordinary task settings", () => {
  const result=prepareIssueFlow(flow);
  assert.deepEqual(result.source,{...flow.source,events:["issues_opened"],seedExisting:true,ignoreSelf:false});
  assert.deepEqual(result.governor,{...flow.governor,batchWindowSec:0,dedupMode:"once_per_entity"});
  assert.deepEqual(result.effectPolicy,{defaultWriteMode:"stage_for_review"});
  assert.deepEqual(result.filter,{textPattern:"ui"});
  assert.deepEqual(result.target,{kind:"wake_or_create_matter", ownerAgentId:"alice", projectId:"local",
    titleTemplate:"Issue", wakeInstructionTemplate:"Continue", promptTemplate:"Only bugs"});
  assert.equal(flow.source.seedExisting,false);
  const readonly=prepareIssueFlow({...flow,target:{...flow.target,kind:"create_matter",safetyMode:"readonly",autonomyLevel:"L1_readonly"}});
  assert.equal(readonly.target.safetyMode,"readonly");
  assert.equal(readonly.target.autonomyLevel,"L1_readonly");
  assert.ok(!("wakeInstructionTemplate" in readonly.target));
  for (const changes of [{source:{kind:"web_url"}},{source:{...flow.source,endpointId:""}},
    {source:{...flow.source,repo:""}},{target:{kind:"run_micro_tool"}},{target:{...flow.target,ownerAgentId:""}},
    {projectId:"other"},{projectId:""},{filter:{packBinding:{}}}]) {
    assert.throws(()=>prepareIssueFlow({...flow,...changes}));
  }
});

test("links are scoped to the saved account site, repository and pull request", () => {
  const site=issueSite(account);
  assert.equal(issueAccount(account),"Work (@alice)");
  assert.equal(jobPrUrl(job,site),job.prUrl);
  for (const prUrl of ["javascript:void(0)","https://example.com/team/code/pull/42","https://github.com/team/bad/pull/42",
    "https://github.com/team/code/issues/1","https://evil@github.com/team/code/pull/42"]) {
    assert.equal(jobPrUrl({...job,prUrl},site),undefined);
  }
  assert.equal(issueSite({config:{githubApiBaseUrl:"https://enterprise.test/api/v3"}}),"https://enterprise.test");
  assert.equal(issueSite({config:{githubWebBaseUrl:"https://fake.test"}}),undefined);
});

async function components() {
  const {outputFiles} = await build({
    stdin:{
      contents:'export * from "./IssueDelivery.tsx"; export {setLocaleForTest} from "../shared/i18n.ts"',
      resolveDir:fileURLToPath(new URL(".", import.meta.url)),
    },
    bundle:true, write:false, format:"cjs", platform:"node", jsx:"automatic", external:["react","react-dom"],
    loader:{".css":"empty"},logLevel:"silent",
  });
  const module={exports:{}};
  new Function("require","module","exports",outputFiles[0].text)(createRequire(import.meta.url),module,module.exports);
  return module.exports;
}
const render=(component,props)=>renderToStaticMarkup(React.createElement(component,props));

test("local UI shows scoped choices, explicit unchecked confirmation, revocation and actionable run states", async () => {
  const {IssueDeliveryFields,IssueDeliveryReview,IssueDeliveryStatus,setLocaleForTest}=await components();
  setLocaleForTest("zh-CN");
  const control={enabled:false,draft:issueDraft(policy)};
  const off=render(IssueDeliveryFields,{control});
  assert.match(off,/自动处理新 Issue/);
  assert.doesNotMatch(off,/checked|自动修复|修订次数|npm run/);
  const fields=render(IssueDeliveryFields,{control:{...control,enabled:true},children:"assignment",project:{defaultCwd:"/code"}});
  for (const value of ["assignment","/code","gh 登录","type: bug","area/ui","npm run test:unit","最多修订次数"]) assert.ok(fields.includes(value));
  const review={flow,policy,project:"本机项目",partner:"Alice",directory:"/code",account:"Work (@alice)"};
  const preview=render(IssueDeliveryReview,{review,checked:false,onChange:()=>{}});
  for (const value of ["team/code","Work (@alice)","本机项目","Alice","release/v2","npm run test:unit","3 次","不会自动合并","本人新建的 Issue","我已核对"]) assert.ok(preview.includes(value),value);
  assert.doesNotMatch(preview,/checked=/);
  const paused=render(IssueDeliveryReview,{review:{...review,flow:{...flow,enabled:false}},checked:false,onResume:()=>{},onChange:()=>{}});
  assert.match(paused,/保存后重新启用/);
  assert.doesNotMatch(paused,/checked=/);
  const revoke=render(IssueDeliveryReview,{review:{...review,policy:null}});
  assert.match(revoke,/撤销/);
  assert.doesNotMatch(revoke,/checkbox|npm run/);
  const jobs=["blocked","review","running","testing","queued","delivering","done"].map(status=>({...job,id:status,status}));
  const status=render(IssueDeliveryStatus,{control:{inspection:{policy,jobs}},site:issueSite(account),onOpenMatter:()=>{}});
  assert.equal(status.match(/重试/g)?.length,1);
  assert.equal(status.match(/立即检查/g)?.length,1);
  for (const value of ["test failed","查看任务","打开 Issue","打开 PR","fix-7"]) assert.ok(status.includes(value));
  setLocaleForTest("en-US");
  assert.match(render(IssueDeliveryFields,{control}),/Process new issues automatically/);
  assert.match(render(IssueDeliveryReview,{review,checked:true,onChange:()=>{}}),/No automatic merge/);
});

test("repository maintenance presents actionable bounds and requires explicit confirmation", async () => {
  const {IssueDeliveryFields,IssueDeliveryReview,IssueDeliveryStatus,setLocaleForTest}=await components();
  setLocaleForTest("zh-CN");
  const selectedFlow={...flow,source:{...flow.source,repo:maintenanceScope.repository}};
  const unconfigured=render(IssueDeliveryFields,{control:{enabled:true,draft:issueDraft(policy)},maintenanceScope:null});
  assert.doesNotMatch(unconfigured,/授权仓库维护/);
  const off=render(IssueDeliveryFields,{control:{enabled:true,draft:issueDraft(policy)},maintenanceScope});
  assert.match(off,/授权仓库维护/);
  const maintenanceSwitch=off.match(/<input[^>]+aria-label="授权仓库维护"[^>]*>/)?.[0] ?? "";
  assert.ok(maintenanceSwitch);
  assert.doesNotMatch(maintenanceSwitch,/disabled|checked/);
  assert.doesNotMatch(off,/Git 子仓绝对路径/);
  const control={enabled:true,draft:{...issueDraft(maintenancePolicy),baseBranch:"release/previous"}};
  const unavailable=render(IssueDeliveryFields,{control,maintenanceScope:null});
  assert.match(unavailable,/维护策略不可用/);
  const revokeSwitch=unavailable.match(/<input[^>]+aria-label="授权仓库维护"[^>]*>/)?.[0] ?? "";
  assert.match(revokeSwitch,/checked/);
  assert.doesNotMatch(revokeSwitch,/disabled/);
  const fields=render(IssueDeliveryFields,{control,maintenanceScope});
  for (const value of ["Git 子仓绝对路径", "启用前的最大 Issue 编号", "编号大于此值",
    maintenancePolicy.maintenance.repositoryPath, "KEYLINE_REGRESSION_FAILED", "以 1 退出", "以 0 退出",
    maintenanceScope.approvalSummary]) {
    assert.ok(fields.includes(value),value);
  }
  assert.match(fields,/<input[^>]+readOnly=""[^>]+value="stable\/docs"/);
  assert.doesNotMatch(fields,/release\/previous|自动跟进审核意见和 CI|最多修订次数/);
  const review={flow:selectedFlow,policy:maintenancePolicy,maintenanceScope,account:"Work (@alice)",project:"Handbook",partner:"Alice",directory:"/root"};
  const preview=render(IssueDeliveryReview,{review,checked:false,onChange:()=>{}});
  for (const value of [maintenanceScope.repository, "Work (@alice)", maintenancePolicy.maintenance.repositoryPath,
    "大于 #42", "本机 macOS 沙箱", "KEYLINE_REGRESSION_FAILED", maintenanceScope.approvalSummary,
    maintenanceScope.baseBranch, maintenanceScope.branchPrefix, "推送修复分支并提交 PR", "回复 Issue"]) {
    assert.ok(preview.includes(value),value);
  }
  assert.doesNotMatch(preview,/checked=|最多自动修订|合并 PR|关闭 Issue/);
  const revoked=render(IssueDeliveryReview,{review:{...review,policy,maintenanceRevoked:true},checked:false,onChange:()=>{}});
  assert.match(revoked,/撤销此仓库的维护授权/);
  assert.doesNotMatch(revoked,/修复前失败/);
  const merged={...job,status:"done",localSyncPending:true,mergeSha:"1234567890abcdef".repeat(2)+"12345678"};
  const status=render(IssueDeliveryStatus,{control:{inspection:{policy:maintenancePolicy,jobs:[merged]}},site:issueSite(account)});
  assert.match(status,/已登记本地回流，待联测/);
  assert.match(status,/合并提交 1234567/);
  setLocaleForTest("en-US");
  assert.match(render(IssueDeliveryReview,{review,checked:true,onChange:()=>{}}),/Fix broken links in the handbook/);
});
