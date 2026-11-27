import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { readChart, readDiagram, visualKind, visualSourceLimit } from "../../src/panels/agent-visual-source.ts";

test("all built-in visual skill examples fit the desktop renderer", () => {
  for (const [id, kind, read] of [["data-charts", "vega-lite", readChart], ["mermaid-diagrams", "mermaid", readDiagram]]) {
    const document = readFileSync(new URL(`./skills/${id}/SKILL.md`, import.meta.url), "utf8");
    const examples = [...document.matchAll(/^```([^\n]+)\n([\s\S]*?)\n```/gm)];
    assert.ok(examples.length > 0);
    for (const [, syntax, source] of examples) {
      assert.equal(visualKind(syntax), kind);
      assert.doesNotThrow(() => read(source));
    }
  }
});

test("charts preserve the original labels and reject unsupported data sources or encodings", () => {
  const spec = { data: { values: [{ 月份: "一月", 金额: 24 }] }, mark: "bar",
    encoding: { x: { field: "月份", type: "ordinal", sort: ["一月", "二月"] }, y: { field: "金额", type: "quantitative" } } };
  assert.deepEqual(readChart(JSON.stringify(spec)).encoding, spec.encoding);
  for (const change of [{ data: { url: "https://example.com/" } }, { mark: "image" }, { params: [] },
    { encoding: {} }, { encoding: { y: { axis: {} } } }, { encoding: { x: { field: "金额", axis: { labelExpr: "datum.label" } } } }]) {
    assert.throws(() => readChart(JSON.stringify({ ...spec, ...change })));
  }
  assert.throws(() => readChart(" ".repeat(visualSourceLimit["vega-lite"] + 1)));
});

test("only bounded static flowcharts and sequence diagrams enter Mermaid", () => {
  assert.equal(readDiagram("graph TD\nA-->B"), "graph TD\nA-->B");
  for (const source of ["pie\n\"Work\": 5", "flowchart LR\n A-->B\n click A \"https://example.com\"",
    "flowchart LR\n A[<img src='x'/>]", "%%{init: {}}%%\nflowchart LR\nA-->B",
    "flowchart LR\n" + "A-->B\n".repeat(225), " ".repeat(visualSourceLimit.mermaid + 1)]) {
    assert.throws(() => readDiagram(source));
  }
});
