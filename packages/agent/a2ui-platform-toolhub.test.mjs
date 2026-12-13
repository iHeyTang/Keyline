import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyA2UIMessages, normalizeA2UIResponse } from "./a2ui.ts";
import { BUILTIN_A2UI_TOOLS, runBuiltinToolHeadless } from "./builtin-tools.ts";
import { convertUnitBatch, evaluateSafeMathExpression, parseColorString } from "./local-utilities.ts";
import { matchMicroToolTriggers, verifyArchiveSha256 } from "./tool-hub.ts";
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

test("Local 0-Token utilities and new built-in tools (color-picker, calc-converter, image-compressor, quick-files)", () => {
  assert.ok(BUILTIN_A2UI_TOOLS.some((t) => t.id === "keyline.color-picker"));
  assert.ok(BUILTIN_A2UI_TOOLS.some((t) => t.id === "keyline.calc-converter"));
  assert.ok(BUILTIN_A2UI_TOOLS.some((t) => t.id === "keyline.image-compressor"));
  assert.ok(BUILTIN_A2UI_TOOLS.some((t) => t.id === "keyline.quick-files"));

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

  const headlessColor = runBuiltinToolHeadless("keyline.color-picker", { color: "rgb(37, 99, 235)" });
  assert.equal(headlessColor.output.hex, "#2563EB");

  const headlessCalc = runBuiltinToolHeadless("keyline.calc-converter", { expression: "365 * 24" });
  assert.equal(headlessCalc.output.formatted, "8760");
});

test("Tool Hub installs official multi-file templates, verifies SHA-256, matches triggers, and pipes tool chains", async () => {
  const sampleBuf = Buffer.from("hello-kltool");
  const validHash = verifyArchiveSha256(sampleBuf);
  assert.equal(validHash.ok, true);
  assert.equal(verifyArchiveSha256(sampleBuf, validHash.actual).ok, true);
  assert.equal(verifyArchiveSha256(sampleBuf, "0000deadbeef").ok, false);

  const dir = mkdtempSync(join(tmpdir(), "keyline-toolhub-test-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({ output: null }), () => {});
  try {
    const catalogBefore = await engine.handle("tool_hub_catalog", {});
    assert.ok(catalogBefore.tools.length >= 4);
    assert.equal(catalogBefore.tools.find((t) => t.slug === "csv-chart-explorer").installed, false);

    // Install CSV explorer and JWT inspector official templates
    const csvInstalled = await engine.handle("tool_hub_install", { slug: "csv-chart-explorer" });
    assert.equal(csvInstalled.tool.slug, "csv-chart-explorer");
    const jwtInstalled = await engine.handle("tool_hub_install", { slug: "jwt-http-inspector" });
    assert.equal(jwtInstalled.tool.slug, "jwt-http-inspector");

    // Verify catalog now marks them installed
    const catalogAfter = await engine.handle("tool_hub_catalog", {});
    assert.equal(catalogAfter.tools.find((t) => t.slug === "csv-chart-explorer").installed, true);

    // Verify clipboard_change event trigger matching on JWT and CSV
    const jwtMatches = engine.handle("tool_triggers_evaluate", {
      kind: "clipboard_change",
      text: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IktleWxpbmUifQ.sig123",
    });
    assert.ok(jwtMatches.matches.some((m) => m.slug === "jwt-http-inspector"));

    const csvMatches = matchMicroToolTriggers(store.workspace.listTools(), {
      kind: "clipboard_change",
      text: "name,score\nalice,95\nbob,88",
    });
    assert.ok(csvMatches.some((m) => m.slug === "csv-chart-explorer"));

    // Verify 0-Token tool chain piping: JSON formatter -> CSV/JSON explorer (or built-in tools chain)
    const chain = await engine.handle("tool_chain_run", {
      initialInput: { text: '{"a":1,"b":2}' },
      steps: [
        { toolId: "keyline.json-viewer", input: { operation: "format" } },
        { toolId: "keyline.calc-converter", input: { expression: "21 * 2" } },
      ],
    });
    assert.equal(chain.steps.length, 2);
    assert.equal(chain.finalOutput.formatted, "42");
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
