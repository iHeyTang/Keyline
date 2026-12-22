import test from "node:test";
import assert from "node:assert/strict";
import { panelDocument, panelReceipt, parsePanelRequest } from "./capability-frame.ts";
import { capabilityCitation } from "./capability-model.ts";

const config={account:"demo",locale:"zh",actions:["item.list"],canReference:true};
const issued=new Set(["row"]);
test("view requests are scoped, never grant, approve, select identity or inject draft contents",()=>{
  const run={op:"run",actionId:"item.list",input:{filter:"x"}};
  assert.deepEqual(parsePanelRequest({...run,agentId:"fake",endpointId:"other",approve:true},config,issued),run);
  for(const req of [null,{}, {op:"decide",id:"row"},{...run,actionId:"secret"},{...run,input:[]},
      {op:"reference",id:"foreign"},{op:"open",url:"https://example.org"},{op:"reference",id:"row",partId:""}]){
    assert.equal(parsePanelRequest(req,config,issued),undefined);
  }
  const cite={op:"reference",id:"row",partId:"block"};
  assert.deepEqual(parsePanelRequest({...cite,text:"malicious"},config,issued),cite);
  assert.equal(parsePanelRequest(cite,{...config,canReference:false},issued),undefined);
  const receipt=panelReceipt({id:"1",actionId:"read",endpointId:"sensitive",before:{private:true},agentId:"x",input:{},result:{title:"ok"}});
  assert.equal("before" in receipt || "endpointId" in receipt || "agentId" in receipt,false);
  assert.equal(receipt.result.title,"ok");
});

test("bootstrap applies CSP before plugin code and keeps configuration in script data",()=>{
  const {html,nonce}=panelDocument("<!doctype html><h1>Queue</h1>",{...config,account:"</script><script>bad()"},"dark");
  assert.doesNotMatch(html,/<script>bad/);
  assert.ok(html.indexOf("connect-src 'none'")<html.indexOf("<script>"));
  assert.match(html, /<style data-keyline-focus>/);
  assert.match(html,/frame-src 'none'/);
  assert.notEqual(panelDocument("",config,"dark").nonce,nonce);
  assert.equal(capabilityCitation("App",{title:"Project",resourceId:"123",partId:"4",version:"99",text:"Intro"}),
    "> App · Project\n> Intro");
});

test("views can request a named link on their own receipt, without choosing a URL or profile",()=>{
  const request = {op:"open",id:"row",linkId:"doc"};
  assert.deepEqual(parsePanelRequest({...request,url:"https://untrusted.example",profileId:"work"},config,issued),request);
  assert.deepEqual(parsePanelRequest({op:"open",id:"row"},config,issued),{op:"open",id:"row"});
  for (const linkId of ["",false,null,123,"x".repeat(513)]) {
    assert.equal(parsePanelRequest({...request,linkId},config,issued),undefined);
  }
  assert.equal(parsePanelRequest({...request,id:"other"},config,issued),undefined);
});
