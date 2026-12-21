import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import {
  buildApplyFormDraftScript, buildClickScript, buildProbeFormTargetScript, buildReadNavigationScript,
  buildSnapshotScript, buildTypeScript, buildVerifyTextScript,
} from "./browser/page-scripts.ts";
import { ControlledBrowserManager } from "./browser/browser-manager.ts";
import { EmbeddedWebViewDriver } from "./browser/webview-driver.ts";
import { LiveBrowserReferences } from "./browser/live-references.ts";

const url = "https://example.org/order";
const context = { agentId: "a", runId: "r", channelId: "chat", actor: "agent" };

function node(tag, innerText, attrs = {}) {
  return {
    tagName: tag.toUpperCase(), localName: tag, nodeType: 1, isConnected: true,
    innerText, getAttribute: key => attrs[key] ?? null, hasAttribute: key => key in attrs,
    getBoundingClientRect: () => ({ width: 100, height: 24 }),
    closest: () => null, matches: () => false, dispatchEvent: () => true,
  };
}

function page() {
  const input = node("input", "", { placeholder: "客户", type: "text" });
  const button = node("button", "提交订单");
  const alternate = node("button", "试听");
  const count = { clicks: 0 };
  button.click = () => { count.clicks++; };
  const table = node("table", "数量");
  table.rows = [["客户", "数量"], ["甲", "十"], ["乙", "二十"]].map(cols =>
    ({ ...node("tr", ""), cells: cols.map(cell => node("td", cell)) }));
  const article = node("article", "请核实 😀 报价明细");
  const anchors = ["https://example.org/p", "javascript:void(0)", "https://some:password@example.org/"].map(href =>
    ({ ...node("a", "详情"), href }));
  const form = node("form", "");
  const controls = [input, button, alternate];
  form.querySelectorAll = () => controls;
  const body = node("body", "导航栏\n你好  订单已完成");
  const document = {
    body, title: "报价", querySelectorAll: selector => {
      if (selector === "a[href]") return anchors;
      if (selector === "button") return [button, alternate];
      if (selector === "#count") return [table];
      if (selector === "#article") return [article];
      if (selector === "#order") return [form];
      if (selector === "#missing") return [];
      return controls;
    },
  };
  const location = { href: url };
  class Event { constructor(type) { this.type = type; } }
  const sandbox = vm.createContext({
    TextEncoder, URL, document, location, window: { location },
    MouseEvent: Event, KeyboardEvent: Event, Event,
  });
  const execute = script => JSON.parse(vm.runInContext(script, sandbox));
  const snapshot = (opts, readOnly = false) => execute(buildSnapshotScript(opts, readOnly));
  return { execute, snapshot, input, button, article, table, count };
}

test("focused text pagination preserves CJK and emoji, limits bytes, never falls back to whole page", () => {
  const { snapshot, article } = page();
  article.innerText = "甲😀\"乙".repeat(3000);
  const opts = { mode: "text", selector: "#article", maxTextChars: 20000 };
  let assembled = "", offset = 0;
  do {
    const result = snapshot({ ...opts, offset });
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 9000);
    assert.ok(result.nextOffset === undefined || result.nextOffset > offset);
    assert.ok(!/[\ud800-\udbff]$/.test(result.textExcerpt));
    assert.deepEqual(result.elements, []);
    assembled += result.textExcerpt;
    offset = result.nextOffset;
  } while (offset !== undefined);
  assert.equal(assembled, article.innerText);
  assert.match(snapshot({ mode: "text", selector: "button" }).error, /唯一/);
  assert.equal(snapshot({ mode: "text", selector: "#missing" }).textExcerpt, "");
});

test("table and link modes page by visible rows or safe links and flag clipped cells", () => {
  const { snapshot, table } = page();
  const opts = { mode: "table", selector: "#count", maxElements: 2 };
  const first = snapshot(opts);
  assert.deepEqual(first.rows, [["客户", "数量"], ["甲", "十"]]);
  assert.equal(first.nextOffset, 2);
  const next = snapshot({ ...opts, offset: first.nextOffset });
  assert.deepEqual(next.rows, [["乙", "二十"]]);
  assert.equal(next.nextOffset, undefined);
  table.rows[0].cells = Array.from({ length: 65 }, () => node("td", "超宽表".repeat(400)));
  const clipped = snapshot(opts);
  assert.equal(clipped.truncatedCells, true);
  assert.ok(Buffer.byteLength(JSON.stringify(clipped)) < 9000);
  const links = snapshot({ mode: "links" });
  assert.deepEqual(links.elements.map(e => e.href), ["https://example.org/p"]);
  assert.equal(links.textExcerpt, "");
});

test("only live targets are actionable and a changed field cannot trigger submission", () => {
  const { snapshot, execute, button, input, count } = page();
  const first = snapshot({ maxElements: 1 });
  assert.equal(first.nextElementOffset, 1);
  const { elements } = snapshot({ mode: "controls", selector: "#order", offset: first.nextElementOffset });
  assert.equal(elements[0].label, "提交订单");
  assert.equal(execute(buildTypeScript({ ref: first.elements[0].ref, text: "x" })).ok, false);
  const click = buildClickScript({ ref: elements[0].ref });
  assert.equal(execute(click).ok, true);
  button.innerText = "永久删除";
  assert.equal(execute(click).ok, false);
  button.innerText = "提交订单";
  button.disabled = true;
  assert.equal(execute(click).ok, false);
  button.disabled = false;
  button.isConnected = false;
  assert.equal(execute(click).ok, false);
  assert.equal(execute(buildClickScript({ selector: "button" })).ok, false);
  assert.equal(count.clicks, 1);
  const ref = snapshot({ mode: "controls" }).elements[0].ref;
  input.dispatchEvent = event => {
    assert.ok(!event.type.startsWith("key"));
    input.value = "changed";
    return true;
  };
  const res = execute(buildTypeScript({ ref, text: "confidential", submit: true }));
  assert.equal(res.valueMatched, false);
  assert.equal(res.ok, false);
  assert.doesNotMatch(JSON.stringify(res), /confidential/);
  assert.equal(execute(buildVerifyTextScript("你好 订单已完成")).found, true);
  assert.equal(execute(buildVerifyTextScript("其他")).found, false);
});

test("read-only page mentions do not acquire controls, lose live refs or widen selected text", async () => {
  const { snapshot, execute, input } = page();
  input.value = "private-value";
  const original = snapshot({ mode: "controls" });
  const mentioned = snapshot({ mode: "controls" }, true);
  assert.ok(mentioned.elements.every(e => !e.ref && e.value === undefined));
  assert.doesNotMatch(JSON.stringify(mentioned), /private-value/);
  assert.equal(execute(buildClickScript({ ref: original.elements[1].ref })).ok, true);
  const refs = new LiveBrowserReferences();
  const tab = { tabId: "one", url, title: "secret" };
  const ref = refs.create(tab, { scopeId: "channel:chat", url, selection: "引用这句话" });
  assert.equal((await refs.snapshot({}, ref.id, context, { mode: "text", offset: 2 })).textExcerpt, "这句话");
  await assert.rejects(refs.snapshot({}, ref.id, context, { mode: "table" }), /选文/);
  await assert.rejects(refs.snapshot({}, ref.id, context, { selector: "body" }), /范围/);
});

test("webview driver never reuses an old action ref after navigation", async () => {
  let fixture = page();
  const driver = new EmbeddedWebViewDriver(async (_, { script }) => ({ result: fixture.execute(script) }));
  const first = await driver.snapshot("one", { mode: "controls" });
  fixture = page();
  const second = await driver.snapshot("one", { mode: "controls" });
  assert.notEqual(first.elements[0].ref, second.elements[0].ref);
  assert.equal((await driver.type("one", { ref: first.elements[0].ref, text: "x" })).ok, false);
  assert.equal((await driver.type("one", { ref: second.elements[0].ref, text: "x" })).valueMatched, true);
  assert.equal(await driver.verifyText("one", "订单已完成"), true);
});

test("the webview reports plain links and explicit GET search without firing page events", async () => {
  const namespaceURI = "http://www.w3.org/1999/xhtml";
  const attr = { href: "/orders/42" };
  const anchor = { ...node("a", "查看详情", attr), namespaceURI, href: "https://example.org/orders/42" };
  const input = { ...node("input", "", { type: "search" }), namespaceURI, type: "search", name: "q", value: "" };
  const button = { ...node("button", "查询"), namespaceURI, type: "submit" };
  const formAttr = { method: "get" };
  const form = {
    ...node("form", "", formAttr), namespaceURI, action: "https://example.org/search",
    elements: [input, button], contains: item => form.elements.includes(item),
  };
  input.form = button.form = form;
  const bySelector = { "#link": anchor, "#q": input, "#search": button };
  // The page's ordinary handlers remain available for the approved path.
  let events = 0;
  for (const el of [anchor, input, button, form]) {
    el.click = el.dispatchEvent = el.submit = () => { events++; };
  }
  const document = { querySelectorAll: selector => [bySelector[selector]].filter(Boolean), querySelector: () => null };
  const location = { href: url };
  const sandbox = vm.createContext({ document, location, window: { location }, URL, URLSearchParams });
  const execute = target => JSON.parse(vm.runInContext(buildReadNavigationScript(target), sandbox));
  const driver = new EmbeddedWebViewDriver(async (_, { script }) => ({ result: vm.runInContext(script, sandbox) }));

  assert.deepEqual(await driver.readNavigation("one", { selector: "#link" }), {
    kind: "link", sourceUrl: url, url: "https://example.org/orders/42", label: "查看详情",
  });
  const query = { selector: "#q", query: { text: "今日 订单&", append: false } };
  assert.equal(execute(query).url, "https://example.org/search?q=%E4%BB%8A%E6%97%A5+%E8%AE%A2%E5%8D%95%26");
  assert.equal(input.value, "");
  input.value = "pending";
  assert.equal(execute({ selector: "#search" }).kind, "query");
  assert.equal(execute({ selector: "#search" }).url, "https://example.org/search?q=pending");
  assert.equal(execute({ ...query, query: { text: " orders", append: true } }).url, "https://example.org/search?q=pending+orders");

  formAttr.method = "post";
  assert.equal(execute(query), null);
  formAttr.method = "get";
  form.elements.push({ ...node("input", "", { type: "hidden" }), namespaceURI, type: "hidden" });
  assert.equal(execute(query), null);
  form.elements.pop();
  form.action = "https://other.example/search";
  assert.equal(execute(query), null);
  anchor.href = "https://other.example/orders/42";
  assert.equal(execute({ selector: "#link" }), null);
  anchor.href = "https://example.org/orders/42";
  anchor.innerText = "合并";
  assert.equal(execute({ selector: "#link" }), null);
  anchor.innerText = "查看详情";
  attr.target = "_blank";
  assert.equal(execute({ selector: "#link" }), null);
  assert.equal(events, 0);
});

function draftPage() {
  const namespaceURI = "http://www.w3.org/1999/xhtml";
  const input = { ...node("input", "", { type: "text" }), namespaceURI, type: "text", name: "customer", value: "" };
  const note = { ...node("textarea", "private initial text"), namespaceURI, type: "textarea", name: "note", value: "existing " };
  const submit = { ...node("button", "保存"), namespaceURI, type: "submit" };
  const form = {
    ...node("form", "", { method: "post" }), namespaceURI, action: "https://example.org/orders",
    method: "post", elements: [input, note, submit],
  };
  const second = { ...node("input", "", { type: "text" }), namespaceURI, type: "text", name: "other", value: "" };
  const secondForm = { ...form, elements: [second] };
  input.form = note.form = submit.form = form;
  second.form = secondForm;
  const bySelector = { "#input": input, "#note": note, "#submit": submit, "#second": second };
  const events = [];
  submit.click = () => { events.push(["click", "submit"]); };
  for (const field of [input, note, second]) {
    field.dispatchEvent = event => { events.push([event.type, field.name]); return true; };
  }
  const listeners = new Map();
  const document = {
    forms: [form, secondForm], title: "订单",
    querySelectorAll: selector => [bySelector[selector]].filter(Boolean),
    querySelector: () => null,
    addEventListener(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(listener);
    },
    removeEventListener(name, listener) { listeners.get(name)?.delete(listener); },
  };
  const location = { href: url };
  class Event { constructor(type) { this.type = type; } }
  const sandbox = vm.createContext({
    document, location, window: { location }, URL, URLSearchParams, crypto, Event,
  });
  const execute = script => JSON.parse(vm.runInContext(script, sandbox));
  const probe = (selector, kind) => execute(buildProbeFormTargetScript({ selector, kind }));
  const apply = (target, fields) => execute(buildApplyFormDraftScript({ submit: target, fields }));
  return { input, note, submit, form, second, listeners, events, probe, apply };
}

test("draft probes identify the same native form without writing and commit values once", () => {
  const { input, note, events, probe, apply } = draftPage();
  const first = probe("#input", "field");
  const comment = probe("#note", "field");
  const submit = probe("#submit", "submit");
  assert.equal(first.formId, comment.formId);
  assert.equal(first.formVersion, submit.formVersion);
  assert.equal(first.documentId, submit.documentId);
  assert.equal(submit.actionUrl, "https://example.org/orders");
  assert.equal(submit.method, "post");
  assert.deepEqual(probe("#input", "implicit_submit"), submit);
  assert.equal(probe("#input", "field").controlId, first.controlId);
  assert.doesNotMatch(JSON.stringify([first, comment, submit]), /private initial text|existing /);
  assert.equal(input.value, "");
  assert.equal(note.value, "existing ");
  assert.deepEqual(events, []);

  const fields = [{ target: first, text: "customer name" }, { target: comment, text: "note", clear: false }];
  const other = probe("#second", "field");
  assert.notEqual(other.formId, submit.formId);
  assert.equal(apply(submit, [...fields, { target: other, text: "different form" }]).ok, false);
  assert.deepEqual(events, []);

  const result = apply(submit, fields);
  assert.deepEqual(result, { ok: true, url, title: "订单", clickedLabel: "保存" });
  assert.equal(input.value, "customer name");
  assert.equal(note.value, "existing note");
  assert.deepEqual(events, [
    ["input", "customer"], ["change", "customer"], ["input", "note"], ["change", "note"], ["click", "submit"],
  ]);
  assert.equal(apply(submit, fields).ok, false);
  assert.equal(events.filter(([type]) => type === "click").length, 1);
});

test("a draft aborts before filling if the action or a staged field has changed", () => {
  const { input, note, form, listeners, events, probe, apply } = draftPage();
  const first = probe("#input", "field");
  const submit = probe("#submit", "submit");
  const fields = [{ target: first, text: "customer name" }];
  form.action = "https://example.org/orders/archive";
  assert.equal(apply(submit, fields).ok, false);
  form.action = submit.actionUrl;
  const current = probe("#input", "field");
  const currentSubmit = probe("#submit", "submit");
  for (const listen of listeners.get("input")) listen({ isTrusted: true, target: note });
  assert.equal(apply(currentSubmit, [{ ...fields[0], target: current }]).ok, false);
  assert.equal(input.value, "");
  assert.deepEqual(events, []);
});

test("a visible disabled submitter may be identified but only clicks if filling enables it", () => {
  const { input, submit, events, probe, apply } = draftPage();
  submit.disabled = true;
  const field = probe("#input", "field");
  const target = probe("#submit", "submit");
  assert.equal(target.formVersion, field.formVersion);
  assert.deepEqual(probe("#input", "implicit_submit"), target);
  assert.equal(apply(target, [{ target: field, text: "required text" }]).ok, false);
  assert.equal(events.filter(([type]) => type === "click").length, 0);
  const dispatch = input.dispatchEvent;
  input.dispatchEvent = event => {
    submit.disabled = false;
    return dispatch(event);
  };
  assert.equal(apply(target, [{ target: field, text: "required text" }]).ok, true);
  assert.equal(events.filter(([type]) => type === "click").length, 1);
});

test("a draft stops after an input handler replaces the approved submitter", () => {
  const { input, submit, form, events, probe, apply } = draftPage();
  const field = probe("#input", "field");
  const target = probe("#submit", "submit");
  input.dispatchEvent = event => {
    events.push([event.type, input.name]);
    submit.isConnected = false;
    form.elements[2] = { ...submit, isConnected: true };
    return true;
  };
  assert.equal(apply(target, [{ target: field, text: "customer name" }]).ok, false);
  assert.deepEqual(events, [["input", "customer"]]);
});

test("credential fields and ambiguous implicit submitters are ineligible for drafts", () => {
  const { input, submit, form, events, probe } = draftPage();
  input.autocomplete = "one-time-code";
  assert.equal(probe("#input", "field"), null);
  assert.equal(probe("#submit", "submit"), null);
  input.autocomplete = "";
  input.type = "file";
  assert.equal(probe("#input", "field"), null);
  input.type = "text";
  form.elements.push({ ...submit });
  assert.equal(probe("#input", "implicit_submit"), null);
  assert.equal(probe("#submit", "submit").kind, "submit");
  assert.deepEqual(events, []);
});

test("verification polls only the receipt, stops on user takeover and never repeats a click", async () => {
  let clicks = 0, polls = 0;
  const driver = {
    createTab: async () => ({ url, title: "报价" }),
    click: async () => { clicks++; return { ok: true, url, title: "报价" }; },
    verifyText: async () => ++polls === 2,
  };
  const manager = new ControlledBrowserManager({ driver });
  const { tabId } = await manager.open({ url, context });
  const args = { tabId, ref: "e1", verifyText: "操作完成", context };
  assert.equal((await manager.click(args)).verification.textFound, true);
  assert.equal(clicks, 1);
  assert.equal(polls, 2);
  driver.verifyText = async () => {
    polls++;
    manager.beginManualTakeover(tabId);
    return true;
  };
  assert.equal((await manager.click(args)).verification.textFound, null);
  assert.equal(clicks, 2);
  assert.equal(polls, 3);
});
