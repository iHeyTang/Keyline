import assert from "node:assert/strict";
import test from "node:test";
import { ControlledBrowserManager } from "./browser/browser-manager.ts";

const sourceUrl = "https://project.example/form?private=initial";
const actionUrl = "https://project.example/save?token=template-secret";
const context = { runId: "run", agentId: "agent", taskId: "task", actor: "agent" };

function fixture({ method = "post" } = {}) {
  const tabs = new Map();
  const applied = [];
  const queries = [];
  const legacy = [];
  const driver = {
    async createTab(tabId, url) {
      const loc = { url, title: "Feedback form", documentId: `${tabId}:first` };
      tabs.set(tabId, loc);
      return loc;
    },
    async snapshot(tabId) {
      return { ...tabs.get(tabId), textExcerpt: "", elements: [] };
    },
    async navigate(tabId, action, url) {
      const loc = tabs.get(tabId);
      loc.url = url ?? loc.url;
      loc.documentId += ":next";
      return loc;
    },
    async probeFormTarget(tabId, target) {
      if (!["title", "notes", "save", "other"].includes(target.ref)) return null;
      if (target.kind === "field" && target.ref === "save") return null;
      if (target.kind === "submit" && target.ref !== "save" && target.ref !== "other") return null;
      if (target.kind === "implicit_submit" && target.ref === "save") return null;
      const loc = tabs.get(tabId);
      const isField = target.kind === "field";
      return {
        kind: isField ? "field" : "submit",
        documentId: loc.documentId,
        sourceUrl: loc.url,
        sourceTitle: loc.title,
        formId: target.ref === "other" ? "other-form" : "feedback-form",
        formVersion: "form:1",
        formEditVersion: loc.formEditVersion ?? 0,
        controlId: isField ? target.ref : "save",
        controlVersion: "control:1",
        editVersion: 0,
        actionUrl,
        method,
        label: isField ? (target.ref === "title" ? "Title" : "Notes") : "Save changes",
      };
    },
    async applyFormDraft(tabId, draft) {
      applied.push({ tabId, draft });
      return { ok: true, ...tabs.get(tabId) };
    },
    async readNavigation(tabId, target) {
      if (target.query) queries.push(target.query);
      if (target.ref === "link") return { sourceUrl: tabs.get(tabId).url, url: "https://project.example/content", label: "Read", kind: "link" };
      if (!target.query && target.ref !== "save") return null;
      return { sourceUrl: tabs.get(tabId).url, url: "https://project.example/results?q=example", label: "Search", kind: "query" };
    },
    async click(tabId) { legacy.push(tabId); return { ok: true, ...tabs.get(tabId) }; },
  };
  const manager = new ControlledBrowserManager({ driver });
  const owner = {};
  const checkAccess = () => {};
  const params = { context, owner, checkAccess };
  return { manager, driver, tabs, applied, queries, legacy, params };
}

test("verified edits are staged without touching the page and disclosed as one value-free form review", async () => {
  const { manager, applied, params } = fixture();
  const { tabId } = await manager.open({ url: sourceUrl, context });
  const scoped = { ...params, tabId };
  assert.equal((await manager.tryStageFormInput({ ...scoped, ref: "title", text: "private heading" })).staged, true);
  await manager.snapshot({ tabId, context });
  assert.equal((await manager.tryStageFormInput({ ...scoped, ref: "notes", text: "private body" })).fieldCount, 2);
  await manager.tryStageFormInput({ ...scoped, ref: "notes", text: " continued", clear: false });
  assert.equal(applied.length, 0);
  const result = await manager.trySubmitFormDraft({ ...scoped, ref: "save" }, async (review) => {
    assert.equal(applied.length, 0);
    assert.equal(review.tabId, tabId);
    assert.equal(review.pageTitle, "Feedback form");
    assert.equal(review.sourceUrl, "https://project.example/form");
    assert.equal(review.actionUrl, "https://project.example/save");
    assert.equal(review.actionLabel, "Save changes");
    assert.deepEqual(review.fields, [{ label: "Title", length: 15, clear: true }, { label: "Notes", length: 22, clear: true }]);
    assert.doesNotMatch(JSON.stringify(review), /private heading|private body|template-secret/);
    return "approved";
  });
  assert.equal(result.ok, true);
  assert.deepEqual(applied[0].draft.fields.map(({ text }) => text), ["private heading", "private body continued"]);
  assert.equal(await manager.trySubmitFormDraft({ ...scoped, ref: "save" }, async () => assert.fail("draft already cleared")), null);
  assert.equal(applied.length, 1);
});

test("drafts cannot cross tabs, grants or forms and unknown actions cannot submit them", async () => {
  const { manager, applied, legacy, params } = fixture();
  const { tabId } = await manager.open({ url: sourceUrl, context });
  const second = await manager.open({ url: sourceUrl, context, newTab: true });
  const scoped = { ...params, tabId };
  await manager.tryStageFormInput({ ...scoped, ref: "title", text: "first tab only" });
  const forbidden = async () => assert.fail("unexpected approval");
  await assert.rejects(manager.tryStageFormInput({ ...scoped, owner: {}, ref: "notes", text: "wrong grant" }), /其他运行或授权/);
  await assert.rejects(manager.tryStageFormInput({ ...scoped, ref: "other", text: "wrong form" }), /未提交的表单草稿/);
  await assert.rejects(manager.trySubmitFormDraft({ ...scoped, ref: "other" }, forbidden), /未提交的表单草稿/);
  await assert.rejects(manager.trySubmitFormDraft({ ...scoped, ref: "unknown" }, forbidden), /未提交的表单草稿/);
  await assert.rejects(manager.click({ ...scoped, ref: "unknown" }), /未提交的表单草稿/);
  assert.equal(await manager.trySubmitFormDraft({ ...scoped, tabId: second.tabId, ref: "save" }, forbidden), null);
  assert.equal(await manager.tryStageFormInput({ ...scoped, tabId: second.tabId, ref: "unknown", text: "custom widget" }), null);
  assert.equal(applied.length + legacy.length, 0);
  await manager.trySubmitFormDraft({ ...scoped, ref: "save" }, async () => "approved");
  assert.equal(applied.length, 1);
  assert.equal(applied[0].tabId, tabId);
});

test("denial, revision changes and run cancellation leave no reusable draft or native submit", async () => {
  const { manager, applied, params } = fixture();
  const { tabId } = await manager.open({ url: sourceUrl, context });
  const scoped = { ...params, tabId };
  const stage = () => manager.tryStageFormInput({ ...scoped, ref: "title", text: "private value" });
  const submit = (approve) => manager.trySubmitFormDraft({ ...scoped, ref: "save" }, approve);
  const forbidden = async () => assert.fail("no approval should remain");
  await stage();
  await assert.rejects(submit(async () => "rejected"), /用户拒绝/);
  assert.equal(await submit(forbidden), null);
  await stage();
  await assert.rejects(submit(async () => {
    await manager.snapshot({ tabId, context });
    return "approved";
  }), /审批期间网页已变化/);
  assert.equal(await submit(forbidden), null);

  await stage();
  const approvalEntered = Promise.withResolvers();
  const approval = Promise.withResolvers();
  const inFlight = submit(async () => { approvalEntered.resolve(); return await approval.promise; });
  await approvalEntered.promise;
  manager.cancelRun(context.runId);
  await assert.rejects(inFlight, /授权已撤销/);
  approval.resolve("approved");
  assert.equal(applied.length, 0);
  assert.equal(await submit(forbidden), null);
});

test("verified link reads may leave a draft, while native GET form actions still review the draft", async () => {
  const { manager, applied, queries, params } = fixture({ method: "get" });
  const { tabId } = await manager.open({ url: sourceUrl, context });
  const scoped = { ...params, tabId };
  const query = { text: " second", append: true };
  assert.equal((await manager.tryReadNavigation({ ...scoped, ref: "title", query })).ok, true);
  assert.deepEqual(queries, [query]);
  assert.equal(applied.length, 0);

  await manager.navigate({ tabId, action: "url", url: sourceUrl, context });
  await manager.tryStageFormInput({ ...scoped, ref: "title", text: "first" });
  await manager.tryStageFormInput({ ...scoped, ref: "notes", text: "other field" });
  assert.equal(await manager.tryReadNavigation({ ...scoped, ref: "title", query }), null);
  assert.equal(await manager.tryReadNavigation({ ...scoped, ref: "save" }), null);
  await manager.trySubmitFormDraft({ ...scoped, ref: "title", finalInput: { text: " second", clear: false } }, async (review) => {
    assert.equal(review.fields.length, 2);
    return "approved";
  });
  assert.deepEqual(applied[0].draft.fields.map(({ text }) => text), ["first second", "other field"]);

  await manager.tryStageFormInput({ ...scoped, ref: "title", text: "leave this page" });
  assert.equal((await manager.tryReadNavigation({ ...scoped, ref: "link" })).ok, true);
  assert.equal(await manager.trySubmitFormDraft({ ...scoped, ref: "save" }, async () => assert.fail("draft left behind")), null);
});

test("a native edit elsewhere in the form invalidates old fields before approval", async () => {
  const { manager, tabs, applied, params } = fixture();
  const { tabId } = await manager.open({ url: sourceUrl, context });
  const scoped = { ...params, tabId };
  await manager.tryStageFormInput({ ...scoped, ref: "title", text: "private value" });
  tabs.get(tabId).formEditVersion = 1;
  await assert.rejects(manager.trySubmitFormDraft({ ...scoped, ref: "save" }, async () => assert.fail("stale form approved")), /未提交的表单草稿/);
  assert.equal(applied.length, 0);
});

test("a background lookup leaves a staged form intact", async () => {
  const { manager, applied, params } = fixture();
  const { tabId } = await manager.open({ url: sourceUrl, context });
  await manager.tryStageFormInput({ ...params, tabId, ref: "title", text: "draft" });
  const research = await manager.open({ url: "https://docs.example/", context });
  assert.notEqual(research.tabId, tabId);
  assert.equal((await manager.open({ url: sourceUrl, context })).tabId, tabId);
  await manager.trySubmitFormDraft({ ...params, tabId, ref: "save" }, async () => "approved");
  assert.equal(applied[0].draft.fields[0].text, "draft");
});
