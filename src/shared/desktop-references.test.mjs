import assert from "node:assert/strict";
import test from "node:test";
import { initialReferencePaths, referenceChoices, referenceStillCurrent, quoteReference } from "./desktop-references.ts";
import { prepareToolMaterials, matchesMaterials } from "./tool-materials.ts";
import { addAgentDraftInput, emptyAgentDraft } from "../panels/agent-draft.ts";

const source = {
  appId: "browser",
  appName: "浏览器/Dev",
  windowTitle: "采购进度 · 第三季度",
  pageUrl: "https://example.org/prices",
};
const snapshot = { source, selectedText: "甲 15.00\n乙 18.00" };

test("quotation is optional, preserves the request and stays separate from a web link", async () => {
  const [selection, link] = referenceChoices(snapshot);
  const file = quoteReference(selection, "选中文字", source);
  assert.equal(file.name, "选中文字 · 浏览器Dev.txt");
  assert.equal(file.type, "text/plain");
  assert.equal(await file.text(), snapshot.selectedText);
  const draft = { ...emptyAgentDraft(), text: "哪家便宜？" };
  const quoted = addAgentDraftInput(draft, "", [
    { id: "selected", name: file.name, file, size: file.size, selectedText: file.selectedText },
  ]);
  assert.equal(quoted.text, draft.text);
  assert.equal(draft.attachments.length, 0);
  const input = { acceptsText: true, extensions: [], maxFiles: 1 };
  assert.ok(matchesMaterials({ enabled: true, hasCustomView: true, materialInput: input }, quoted.attachments));
  const payload = await prepareToolMaterials(input, quoted.attachments, () => assert.fail("no path read"));
  assert.deepEqual(payload, [{ mime: "text/plain", name: file.name, text: snapshot.selectedText }]);
  const url = quoteReference(link, "网页链接", source);
  assert.equal(await url.text(), source.pageUrl);
});

test("recognizes only explicit web links and regular file candidates", () => {
  for (const pageUrl of ["file:///private/report", "about:blank", "http://a:b@example.org/", "incomplete"]) {
    assert.deepEqual(referenceChoices({ source: { ...source, pageUrl } }), []);
  }
  assert.deepEqual(referenceChoices({
    source: { appId: "com.apple.finder", appName: "Finder", documentPath: "/Users/demo" },
    selectedPaths: ["/Users/demo/供应商.xlsx", "/Users/demo/供应商.xlsx", "/Users/demo/folder/"],
  }), [{ kind: "file", value: "/Users/demo/供应商.xlsx" }]);
});

test("stale choices must be reselected and a refreshed selection cannot widen the subset", () => {
  const [text, url] = referenceChoices(snapshot);
  assert.equal(referenceStillCurrent(snapshot, null, [text]), false);
  assert.equal(referenceStillCurrent(snapshot, { ...snapshot, source: { ...source, appId: "other" } }, [text]), false);
  assert.equal(referenceStillCurrent(snapshot, { ...snapshot, selectedText: "new" }, [text]), false);
  assert.equal(referenceStillCurrent(snapshot, { ...snapshot, source: { ...source, pageUrl: "https://other.org/" } }, [url]), false);
  const previous = { source, selectedPaths: ["/a.xlsx", "/b.xlsx"] };
  const fresh = { source, selectedPaths: ["/b.xlsx", "/c.xlsx"] };
  const files = referenceChoices(previous).filter(x => x.kind === "file");
  assert.equal(referenceStillCurrent(previous, fresh, files), false);
  assert.equal(referenceStillCurrent(previous, fresh, [files[1]]), true);
  assert.equal(referenceStillCurrent(previous, fresh, []), false);
  assert.throws(() => quoteReference(files[0], "文件", source));
});

test("re-checking a stale list never widens a selection", () => {
  const choices = referenceChoices({ source, selectedPaths: ["/a", "/b", "/c"] });
  assert.deepEqual([...initialReferencePaths(choices, 3)], ["/a", "/b", "/c"]);
  assert.deepEqual([...initialReferencePaths(choices, 2)], []);
  assert.deepEqual([...initialReferencePaths(choices, 3, new Set(["/a", "/d"]))], ["/a"]);
  assert.deepEqual([...initialReferencePaths(choices, 3, new Set())], []);
});
