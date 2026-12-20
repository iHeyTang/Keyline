import assert from "node:assert/strict";
import test from "node:test";
import { providerExports } from "../../packages/agent/connectors/provider-test-fixture.mjs";
import { coerceFormValues } from "../shared/tool-schema-form.ts";
import {
  managedAccountPlugins, actionFields, declaredViews, viewKey, capabilityCitation, choiceAction, choiceValues, resourcePreview, safeCapabilityUrl, singleFieldUpdate,
} from "./capability-model.ts";

const { feishuBinding } = providerExports("feishu");
const actions = feishuBinding({ store: { listEndpoints: () => [] } }).plugin.actions
  .filter((action) => action.account === "bot");
const pick = (input) => ({ id: "row", title: "row", input });
const form = (name) => actionFields(actions.find((a) => a.id === name).inputSchema);

test("Feishu topic, table and row selections choose the most specific form without inserting content", () => {
  const thread = pick({ eventId: "message", text: "do not send", extra: "no" });
  assert.equal(choiceAction(actions, thread).id, "bot.thread");
  assert.deepEqual(choiceValues(form("bot.reply"), thread), { eventId: "message", text: "" });
  const table = { urlOrToken: "table-link", tableId: "tid" };
  assert.equal(choiceAction(actions, pick(table)).id, "bot.rows");
  const row = pick({ ...table, recordId: "row-id", fields: { value: "not approved" } });
  assert.equal(choiceAction(actions, row).id, "bot.update");
  const fields = form("bot.update");
  const filled = choiceValues(fields, row);
  assert.deepEqual(filled, { ...table, recordId: "row-id", fields: "" });
  assert.equal(coerceFormValues(fields, filled).ok, false);
  filled.fields = singleFieldUpdate("点数", 3, "4");
  assert.deepEqual(coerceFormValues(fields, filled).value.fields, { "点数": 4 });
  filled.fields = singleFieldUpdate("点数", 3, '4, "other": "injected"');
  assert.equal(coerceFormValues(fields, filled).ok, false);
  filled.fields = singleFieldUpdate("进度", "等待", "已完成");
  assert.deepEqual(coerceFormValues(fields, filled).value.fields, { "进度": "已完成" });
});

test("Notion suggests reading before updating, retaining the original version and no body", () => {
  const pageRead = { id: "read", risk: "read", inputSchema: { properties: { pageId: {} } } };
  const pageUpdate = {
    id: "update", risk: "write",
    inputSchema: { properties: { pageId: {}, version: {}, properties: { type: "object" } } },
  };
  const preview = resourcePreview({
    nextCursor: "continue", text: "body", items: [
      null, { title: "no id" }, { id: "p1", title: "Page", input: { pageId: "p1", version: "v1", properties: {} } },
    ],
  });
  assert.equal(preview.items.length, 1);
  assert.equal(preview.cursor, "continue");
  assert.equal(choiceAction([pageUpdate, pageRead], preview.items[0]), pageRead);
  assert.deepEqual(choiceValues(actionFields(pageUpdate.inputSchema), preview.items[0]),
    { pageId: "p1", version: "v1", properties: "" });
});

test("LibTV carries the scoped project identifier, never a selected row's generation request", () => {
  const schema = { properties: { projectId: {}, request: { type: "object" }, budget: { type: "number" } } };
  const selected = pick({ projectId: "p2", request: { model: "test" }, budget: 42 });
  assert.deepEqual(choiceValues(actionFields(schema), selected), { projectId: "p2", request: "", budget: "" });
});

test("a plugin-declared target needs no platform-specific suffix and cannot prefill the outgoing text", () => {
  const action = { id:"inspect", risk:"read", resourceKey:"ticket",
    inputSchema:{ properties:{ticket:{type:"string"},text:{type:"string"}} } };
  const selected = pick({ticket:"alpha",text:"must be typed by the user"});
  assert.equal(choiceAction([action],selected),action);
  assert.deepEqual(choiceValues(actionFields(action.inputSchema),selected,action.resourceKey),{ticket:"alpha",text:""});
});

test("Citations preserve line boundaries and refuse links with credentials or unsupported protocols", () => {
  for (const url of ["file:///tmp/x", "https://me:pw@host/secret", "javascript:alert(1)", "http://a.test/", "https://test/\n"]) {
    assert.equal(safeCapabilityUrl(url), undefined);
  }
  assert.equal(capabilityCitation("Docs", { title: "Page", text: "First\nSecond", url: "https://example.com/path" }),
    "> Docs · Page\n> https://example.com/path\n> First\n> Second");
});

test("only explicit resource views can appear in the sidebar, regardless of action or web app count", () => {
  const sample = {slug:"partner-x",actions:[{expose:["panel"]}],webApps:[{origins:["https://example.org"]}],resources:[]};
  assert.deepEqual(declaredViews(sample),[]);
  const resource = {view:{id:"board",section:"Inbox",title:"Tickets"}};
  const views = declaredViews({...sample,resources:[resource,{view:{...resource.view,section:"Assigned"}}]});
  assert.deepEqual(views,[{slug:sample.slug,id:"board",title:"Tickets"}]);
  assert.notEqual(viewKey(views[0]),viewKey({...views[0],slug:"another"}));
});

test("account settings isolate QR, subscriptions and standalone OAuth for mixed plugins", () => {
  const plugin = {
    slug: "test",
    accounts: [{id:"bot"}, {id:"personal"}, {id:"feed"}, {id:"studio", mcpUrl:"https://example.com/mcp"}],
    identities: [
      {account:"bot", endpointId:"one"},
      ...["one", "two"].flatMap(id => [
        {account:"personal", endpointId:id + "-personal", parentEndpointId:id, authorization:{kind:"qr", endpointId:id}},
        {account:"feed", endpointId:id},
      ]),
      {account:"studio", endpointId:"oauth"},
    ],
    resources:[{id:"updates", account:"feed"}],
    eventSources:[{resource:"updates", delivery:["webhook"]}],
  };
  const forOne = managedAccountPlugins([plugin], {endpointId:"one"});
  assert.deepEqual(forOne.map(p => p.identities.map(i => i.endpointId)), [["one-personal"], ["one"]]);
  assert.deepEqual(forOne.map(p => p.accounts.map(a => a.id)), [["personal"], ["feed"]]);
  const standalone = managedAccountPlugins([plugin], {slug:"test", accountId:"studio"});
  assert.deepEqual(standalone[0].identities.map(i => i.endpointId), ["oauth"]);
  assert.deepEqual(standalone[0].accounts.map(a => a.id), ["studio"]);
  assert.deepEqual(managedAccountPlugins([plugin], {slug:"other", accountId:"studio"}), []);
  assert.deepEqual(managedAccountPlugins([plugin], {endpointId:"oauth"}), []);
  assert.deepEqual(managedAccountPlugins([plugin], {endpointId:"two-personal"}), []);
});
