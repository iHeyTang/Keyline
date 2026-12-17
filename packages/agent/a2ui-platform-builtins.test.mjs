import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyA2UIMessages, normalizeA2UIResponse } from "./a2ui.ts";
import { BUILTIN_A2UI_TOOLS } from "./builtin-tools.ts";
import { convertUnitBatch, evaluateSafeMathExpression, parseColorString } from "./local-utilities.ts";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";

test("A2UI protocol reducer handles Table, Chart, Markdown, Progress, and Timeline components cleanly", () => {
  const normalized = normalizeA2UIResponse({
    surfaceId: "rich-demo",
    rootId: "root",
    components: [
      { id: "root", type: "Column", children: ["tbl", "chart", "md", "prog", "tl"] },
      { id: "tbl", type: "Table", columns: [{ key: "name", label: "名称", sortable: true }], rows: { path: "/rows" }, searchable: true },
      { id: "chart", type: "Chart", kind: "vega-lite", spec: { mark: "bar", data: { values: [{ a: "A", b: 10 }] } } },
      { id: "md", type: "Markdown", content: "# Hello **Keyline**" },
      { id: "prog", type: "Progress", value: 75, max: 100, label: "压缩率", tone: "ok" },
      { id: "tl", type: "Timeline", items: [{ id: "1", title: "启动", status: "ok", time: "10:00" }] },
    ],
    dataModel: { rows: [{ id: "r1", name: "Item A" }] },
  });
  assert.ok(normalized);
  const surface = applyA2UIMessages(null, normalized.messages);
  assert.ok(surface);
  assert.equal(surface.components.tbl.type, "Table");
  assert.equal(surface.components.chart.type, "Chart");
  assert.equal(surface.components.md.type, "Markdown");
  assert.equal(surface.components.prog.type, "Progress");
  assert.equal(surface.components.tl.type, "Timeline");
});

test("Local 0-Token utilities and minimal core built-in tool boundary", () => {
  assert.deepEqual(BUILTIN_A2UI_TOOLS.map((t) => t.id), ["keyline.clipboard-history"]);

  const color = parseColorString("#2563eb");
  assert.ok(color);
  assert.equal(color.hex, "#2563EB");
  assert.equal(color.rgb, "rgb(37, 99, 235)");
  assert.equal(color.palette.length, 6);
  assert.ok(color.contrastWhite > 4.5);

  const mathOk = evaluateSafeMathExpression("(1280 * 0.5) + sqrt(144) - 2^3");
  assert.equal(mathOk.ok, true);
  assert.equal(mathOk.formatted, "644");

  const mathBad = evaluateSafeMathExpression("10 / 0");
  assert.equal(mathBad.ok, false);

  const units = convertUnitBatch(2, "gb");
  assert.ok(units);
  assert.equal(units.conversions.find((c) => c.unit === "MB")?.value, "2048");
});

test("Micro-tools support 0-Token tool chain piping and preserve stable list order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-builtins-chain-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  try {
    const stepADir = join(dir, "step-a");
    mkdirSync(stepADir, { recursive: true });
    writeFileSync(join(stepADir, "manifest.json"), JSON.stringify({
      slug: "chain-step-a",
      title: "步骤 A",
      description: "解析 JSON 键数",
      version: "1.0.0",
      entry: "tool.mjs",
      ui: "schema",
      permissions: [],
    }), "utf8");
    writeFileSync(join(stepADir, "tool.mjs"), `
export default async function run(input) {
  const parsed = JSON.parse(String(input.text || "{}"));
  return { output: { count: Object.keys(parsed).length } };
}
`, "utf8");

    const stepBDir = join(dir, "step-b");
    mkdirSync(stepBDir, { recursive: true });
    writeFileSync(join(stepBDir, "manifest.json"), JSON.stringify({
      slug: "chain-step-b",
      title: "步骤 B",
      description: "按倍数放大",
      version: "1.0.0",
      entry: "tool.mjs",
      ui: "schema",
      permissions: [],
    }), "utf8");
    writeFileSync(join(stepBDir, "tool.mjs"), `
export default async function run(input) {
  const factor = Number(input.factor || 21);
  const count = Number(input.count || 0);
  return { output: { formatted: String(count * factor) } };
}
`, "utf8");

    const toolA = store.workspace.upsertTool({
      slug: "chain-step-a",
      title: "步骤 A",
      sourceKind: "community_package",
      packageDir: stepADir,
    });
    const toolB = store.workspace.upsertTool({
      slug: "chain-step-b",
      title: "步骤 B",
      sourceKind: "community_package",
      packageDir: stepBDir,
    });

    const beforeOrder = store.workspace.listTools().map((t) => t.id);
    const chain = await engine.handle("tool_chain_run", {
      initialInput: { text: '{"a":1,"b":2}' },
      steps: [
        { toolId: toolA.id, input: {} },
        { toolId: toolB.id, input: { factor: 21 } },
      ],
    });
    assert.equal(chain.steps.length, 2);
    assert.equal(chain.finalOutput.formatted, "42");
    const afterOrder = store.workspace.listTools().map((t) => t.id);
    assert.deepEqual(afterOrder, beforeOrder);
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
