import assert from "node:assert/strict";
import test from "node:test";
import { docExportFileName, docExportMimeType } from "./doc-open-model.ts";

test("docExportFileName appends extension based on format when missing", () => {
  assert.equal(
    docExportFileName({ title: "superun 17 类问题根因与研发排期", docKey: "root-causes", format: "markdown" }),
    "superun 17 类问题根因与研发排期.md",
  );
  assert.equal(
    docExportFileName({ title: "config-snapshot", docKey: "cfg", format: "json" }),
    "config-snapshot.json",
  );
  assert.equal(
    docExportFileName({ title: "run-log", docKey: "log", format: "text" }),
    "run-log.txt",
  );
});

test("docExportFileName preserves existing matching extension and sanitizes path separators", () => {
  assert.equal(
    docExportFileName({ title: "评审报告.md", docKey: "review.md", format: "markdown" }),
    "评审报告.md",
  );
  assert.equal(
    docExportFileName({ title: "A/B:测试*报告", docKey: "ab", format: "markdown" }),
    "A_B_测试_报告.md",
  );
  assert.equal(
    docExportFileName({ title: ".md", docKey: "dot", format: "markdown" }),
    "md.md",
  );
  assert.equal(
    docExportFileName({ title: "   ", docKey: "fallback-spec", format: "markdown" }),
    "fallback-spec.md",
  );
});

test("docExportMimeType maps document formats accurately", () => {
  assert.equal(docExportMimeType("markdown"), "text/markdown");
  assert.equal(docExportMimeType("json"), "application/json");
  assert.equal(docExportMimeType("text"), "text/plain");
  assert.equal(docExportMimeType(undefined), "text/markdown");
});
