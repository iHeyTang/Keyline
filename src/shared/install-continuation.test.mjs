import test from "node:test";
import assert from "node:assert/strict";
import {
  checkInstallRequest, checkContinuationSource, includeReturnTask, continuationChoices, defaultContinuationChoice, installedDestination,
  toolContinuationLaunch, partnerContinuationAttachments,
} from "./install-continuation.ts";
import { addAgentDraftInput, emptyAgentDraft } from "../panels/agent-draft.ts";

const workspace = { activeOrgId: "org-a", channels: [{id:"c1"}], matters: [{ task: { id: "m1" } }] };
const request = {
  returnOrgId: "org-a", returnScope: "task:m1", localKitId: "kit-1", question: "请算含税采购成本",
  materials: [
    { name: "甲.csv", mime: "text/csv", text: "甲,11", path:"private" },
    { name: "乙.xlsx", mime: "application/octet-stream", base64: "SGVsbG8=" },
    { name: "选区", mime: "text/plain", selectedText: true, text: "丙,8" },
  ],
};
const spec = { slug: "quote", title: "报价", version: "1.0", ui: "a2ui", permissions: ["storage"],
  materialInput:{ acceptsText: true, extensions: ["csv","xlsx"], maxFiles: 4, extractTables: true }};
const preview = {
  manifest: {
    start: {kind:"tool", key:"quote", example:true},
    contents: {tools:[{slug:"quote"}], partners:[{localKey:"purchase",name:"采购伙伴"}]},
  },
  toolPreviews: {quote:spec},
};
const installed = { ...spec, slug:"quote-remix", id:"id-new", hasCustomView:true, enabled:true, uiKind:"a2ui" };
const receipt = {
  start: {kind:"tool",key:"id-new",example:true},
  created: { tools: [{...installed,packageKey:"quote"}], partners: [{id:"p-new",slug:"purchase-2",packageKey:"purchase"}] },
};

test("continuation binds a local kit, explicit file or a pinned listing to the original workspace", () => {
  checkInstallRequest(request, workspace);
  checkInstallRequest({...request, localKitId:undefined, slug:"source", expectedTemplateId:"id", returnScope:"channel:c1"}, workspace);
  checkInstallRequest({...request, localKitId:undefined, archiveBase64:"a", returnScope:undefined}, workspace);
  for (const changes of [
    {returnOrgId:"org-b"}, {returnOrgId:""}, {returnScope:"task:missing"}, {returnScope:"channel:c2"},
    {slug:"source"}, {localKitId:undefined,slug:"source"}, {spaceId:"space"},
    {question:"",materials:[]}, {materials:[{...request.materials[0],base64:"a"}]},
    {materials:[{...request.materials[0],name:"/tmp/甲.csv"}]},
    {materials:[{...request.materials[0],text:"a".repeat(12 * 1024 * 1024 + 1)}]},
  ]) assert.throws(() => checkInstallRequest({...request,...changes}, workspace));
  assert.throws(() => checkContinuationSource(request,{...workspace,activeOrgId:"org-b"}));
  assert.throws(() => checkContinuationSource(request,{...workspace,matters:[]}));
});

test("launch uses the actual newly installed ID, never example data or private host paths", () => {
  const choice = defaultContinuationChoice(continuationChoices(request,preview),preview);
  assert.equal(choice.key,"quote");
  assert.equal(choice.error,"");
  const destination = installedDestination(choice,preview,receipt);
  const launch = toolContinuationLaunch(request, destination, [installed]);
  assert.equal(launch.toolId, "id-new");
  assert.equal(launch.returnOrgId, request.returnOrgId);
  assert.equal(launch.returnScope, request.returnScope);
  assert.deepEqual(launch.initialInput, {
    keylineQuestion: request.question, keylineExtractTables:true,
    keylineMaterials:request.materials.map(({selectedText,path,...rest})=>rest),
  });
  assert.deepEqual(toolContinuationLaunch({...request, materials:[]}, destination, [installed]).initialInput,
    {keylineQuestion:request.question});
  for (const change of [{ enabled:false }, {version:"2"}, {id:"id-old"}, {slug:"quote"},
    {permissions:["storage","fs:read"]}, {uiKind:"schema"}, {materialInput:undefined}, {materialInput:{...spec.materialInput,maxFiles:2}}]) {
    assert.throws(() => toolContinuationLaunch(request,destination,[{...installed,...change}]));
  }
  assert.throws(() => installedDestination(choice,preview,{...receipt,created:{tools:[]}}));
});

test("a failed preview, unsupported materials or ambiguous package never silently switches recipients", () => {
  const incompatible = {...request,materials:[{name:"test.pdf",mime:"application/pdf",base64:"aQ=="}]};
  assert.ok(defaultContinuationChoice(continuationChoices(incompatible,preview),preview).error);
  const noTool = {...preview,toolPreviews:{}};
  assert.equal(defaultContinuationChoice(continuationChoices(request,noTool),noTool),undefined);
  const multiple = {
    manifest:{contents:{tools:[{slug:"quote"},{slug:"second"}]}},
    toolPreviews:{quote:spec,second:{...spec,slug:"second"}},
  };
  assert.equal(defaultContinuationChoice(continuationChoices(request,multiple),multiple),undefined);
  const tooMany = {...request, materials:Array(7).fill(request.materials[0])};
  assert.ok(continuationChoices(tooMany,preview).every(c=>c.error));
});

test("explicit Partner choice uses the package key after copy and only appends a reviewable draft", async () => {
  const partner = continuationChoices(request,preview).find(c=>c.kind==="partner");
  const selected = installedDestination(partner,preview,receipt);
  assert.deepEqual(selected,{id:"p-new",slug:"purchase-2",kind:"partner"});
  const before = {...emptyAgentDraft(),text:"旧草稿"};
  const draft = addAgentDraftInput(before,request.question,partnerContinuationAttachments(request));
  assert.equal(before.attachments.length,0);
  assert.equal(draft.text,"旧草稿\n\n" + request.question);
  assert.deepEqual(await Promise.all(draft.attachments.map(a=>a.file.text())),["甲,11","Hello","丙,8"]);
});

test("older tasks outside the recent list require an exact, current same-organization record", async () => {
  const older = {...request,returnScope:"task:m0"};
  let reads = 0;
  const read = async id => { reads++; return {task:{id,orgId:"org-a"}}; };
  assert.equal(await includeReturnTask(request,workspace,read),workspace);
  assert.equal(await includeReturnTask({...older,returnOrgId:"org-b"},workspace,read),workspace);
  assert.equal(reads,0);
  checkContinuationSource(older,await includeReturnTask(older,workspace,read));
  assert.equal(reads,1);
  for (const task of [{id:"m0",orgId:"org-b"},{id:"m0"},{id:"m2",orgId:"org-a"}]) {
    const checked = await includeReturnTask(older,workspace,async () => ({task}));
    assert.throws(() => checkContinuationSource(older,checked));
  }
});
