import "../plugins/provider-ui-fixture.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { automationSource } from "../plugins/automation.ts";

test("built-in table editor preserves existing filters and columns when editing polling options", () => {
  const existing = {
    kind: "feishu_bitable", endpointId: "ep:one", urlOrToken: " base ", tableId: " tab ", viewId: " v ",
    fieldNames: ["name"], maxRecords: 10, filter: { status: "new" },
  };
  const editor = automationSource(existing.kind);
  assert.ok(editor.validate(undefined));
  assert.equal(editor.validate(existing), null);
  assert.equal(editor.hasAdvanced(existing), true);
  assert.deepEqual(editor.build(existing, 15, false), {
    ...existing, urlOrToken: "base", tableId: "tab", viewId: "v", pollIntervalSec: 30, seedExisting: false,
  });
  assert.equal(automationSource("connector_event"), undefined);
});

test("manual editor uses the same flow envelope for dry run and save and contains no provider-specific inspection RPC", () => {
  const source = readFileSync(new URL("./SignalFlowEditorModal.tsx", import.meta.url), "utf8");
  for (const method of ["signal_flow_dry_run", "signal_flow_upsert"]) {
    assert.match(source, new RegExp('"' + method + '",\\s*\\{\\s*flow:\\s*input\\b'));
  }
  assert.doesNotMatch(source, /feishu|飞书|github/i);
});

test("repository editor requires an unambiguous account and preserves a restricted event list", () => {
  const editor = automationSource("github_repo");
  const account = { id:"a", enabled:true, platform:"github" };
  const accounts = [account, {...account,id:"b"}];
  const input = {kind:"github_repo", repo:" team/code ", events:["pr_opened"]};
  assert.ok(editor.validate(input,accounts));
  assert.ok(editor.validate({...input,endpointId:"removed"},[account]));
  assert.equal(editor.build(input,30,true,accounts).endpointId,"");
  assert.deepEqual(editor.build({...input,endpointId:"b"},30,true,accounts),
    {...input,repo:"team/code",endpointId:"b",pollIntervalSec:60,seedExisting:true});
});
