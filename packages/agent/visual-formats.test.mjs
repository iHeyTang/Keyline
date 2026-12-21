import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse, View } from "vega";
import { expressionInterpreter } from "vega-interpreter";
import { compile } from "vega-lite";
import { prepareXAxis } from "../../src/panels/agent-chart-axis.ts";
import { readChart, readDiagram, visualKind, visualSourceLimit } from "../../src/panels/agent-visual-source.ts";

test("all built-in visual skill examples fit the desktop renderer", () => {
  for (const [id, kind, read] of [["data-charts", "vega-lite", readChart], ["mermaid-diagrams", "mermaid", readDiagram]]) {
    const document = readFileSync(new URL(`./skills/${id}/SKILL.md`, import.meta.url), "utf8");
    const examples = [...document.matchAll(/^```([^\r\n]+)\r?\n([\s\S]*?)\r?\n```/gm)];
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

test("chart width controls evenly spaced month labels without dropping any observations", async (t) => {
  const months = ["2025-11", "2025-12", ...Array.from({ length: 10 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`)];
  const observations = months.map((month, i) => ({ month, price: 4000 + i }));
  const rows = [...observations.slice(5), ...observations.slice(0, 5)];
  const onScreen = [...months].reverse();
  const counts = [];
  for (const width of [260, 550, 1250]) {
    const { spec } = compile({ width, height: 200, data: { values: rows }, mark: "line", encoding: {
      x: { field: "month", type: "ordinal", sort: months, scale: { reverse: true }, axis: { labelAngle: 0 } },
      y: { field: "price", type: "quantitative" },
    } });
    const fit = prepareXAxis(spec);
    const view = new View(parse(spec, undefined, { ast: true }), { renderer: "none", expr: expressionInterpreter });
    t.after(() => view.finalize());
    await view.runAsync();
    await fit(view);

    const marks = view.data("root")[0].items;
    const axis = marks.filter(mark => mark.role === "axis").flatMap(mark => mark.items)
      .find(group => group.orient === "bottom");
    const visible = axis.items.find(mark => mark.role === "axis-label").items
      .filter(label => label.opacity > 0).sort((a, b) => a.x - b.x);
    const indices = visible.map(label => onScreen.indexOf(label.text));
    assert.equal(indices[0], 0);
    assert.equal(indices.at(-1), months.length - 1);
    const steps = indices.slice(1).map((index, i) => index - indices[i]);
    assert.ok(Math.min(...steps) > 0 && Math.max(...steps) - Math.min(...steps) <= 1);
    assert.ok(visible.slice(1).every((label, i) => label.bounds.x1 - visible[i].bounds.x2 >= 8));
    const points = marks.find(mark => mark.role === "mark").items.map(({ datum }) => [datum.month, datum.price]);
    assert.deepEqual(points.sort(), observations.map(({ month, price }) => [month, price]));
    counts.push(visible.length);
  }
  assert.ok(counts[0] < counts[1] && counts[1] < counts[2]);
  assert.equal(counts[2], months.length);
});

test("only bounded static flowcharts and sequence diagrams enter Mermaid", () => {
  assert.equal(readDiagram("graph TD\nA-->B"), "graph TD\nA-->B");
  for (const source of ["pie\n\"Work\": 5", "flowchart LR\n A-->B\n click A \"https://example.com\"",
    "flowchart LR\n A[<img src='x'/>]", "%%{init: {}}%%\nflowchart LR\nA-->B",
    "flowchart LR\n" + "A-->B\n".repeat(225), " ".repeat(visualSourceLimit.mermaid + 1)]) {
    assert.throws(() => readDiagram(source));
  }
});
