import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentStore } from "./store.ts";
import { AgentEngine } from "./engine.ts";
import { applyA2UIMessages } from "./a2ui.ts";
import { exportMicroToolPackage, importMicroToolArchive, importMicroToolPackage, validateMicroToolManifest } from "./micro-tool-runner.ts";

const materialInput = { extensions: ["csv", "tsv", "txt"], maxFiles: 10, acceptsText: true };
const recommendation = { intents: ["整理受访者反馈", "cluster feedback"], exclude: ["数据脱敏"] };
const manifest = { recommendation, schemaVersion: 2, ui: "a2ui", slug: "example-material", title: "材料测试", entry: "command.mjs", materialInput };

test("materialInput is an explicit opt-in for supported v2 A2UI manifests only", () => {
  const normalized = validateMicroToolManifest({ ...manifest, materialInput: { extensions: [".Csv", "csv"], maxFiles: 3 } });
  assert.deepEqual(normalized.materialInput, { extensions: ["csv"], maxFiles: 3, acceptsText: false });
  assert.equal(validateMicroToolManifest({ ...manifest, materialInput: undefined }).materialInput, undefined);
  for (const value of [null, {}, { extensions: ["*"] }, { extensions: ["../a"] }, { ...materialInput, maxFiles: 33 },
    { ...materialInput, maxFiles: 0 }, { ...materialInput, minFiles: 11 }, { ...materialInput, acceptsText: 1 }]) {
    assert.throws(() => validateMicroToolManifest({ ...manifest, materialInput: value }), /materialInput/);
  }
  assert.throws(() => validateMicroToolManifest({ ...manifest, schemaVersion: 1 }), /materialInput/);
  assert.throws(() => validateMicroToolManifest({ ...manifest, ui: "schema" }), /materialInput/);
});

test("recommendation metadata is bounded literal text, optional and deduplicated", () => {
  const parse = value => validateMicroToolManifest({ ...manifest, recommendation: value }).recommendation;
  assert.equal(parse(undefined), undefined);
  assert.deepEqual(parse({ intents: ["  条款审查 ", "条款审查"] }), { intents: ["条款审查"] });
  for (const invalid of [null, {}, { intents: [] }, { intents: [1] }, { intents: ["*"] }, { intents: ["a".repeat(81)] },
    { intents: Array(25).fill("text") }, { ...recommendation, exclude: "数据脱敏" }]) {
    assert.throws(() => parse(invalid), /recommendation.intents/);
  }
});

test("materials and recommendation hints survive .ktool export, install, database reopen and A2UI init, then upgrade removes the declaration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-materials-"));
  const source = join(dir, "sample");
  const target = join(dir, "installed");
  const db = join(dir, "agent-data");
  mkdirSync(source);
  writeFileSync(join(source, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(source, "command.mjs"), [
    "export function render(input) {",
    " return { rootId: 'r', components: [{id:'r', type:'Text', text: { path: '/value' }}],",
    " dataModel: {value: input.keylineMaterials.map(m => m.name + m.text).join('|')} };",
    "}",
    "export function onAction() {}",
  ].join("\n"));
  let store = new AgentStore(db);
  let engine;
  try {
    const saved = store.workspace.upsertTool(importMicroToolPackage(source, target));
    assert.deepEqual(saved.materialInput, materialInput);
    assert.deepEqual(saved.recommendation, recommendation);
    assert.equal(Object.hasOwn(saved.inputSchema, "x-keyline-recommendation"), false);
    assert.equal(Object.hasOwn(saved.inputSchema, "x-keyline-material-input"), false);
    const exported = exportMicroToolPackage(saved);
    const installed = store.workspace.upsertTool(importMicroToolArchive(exported.archiveBuffer, target));
    assert.deepEqual(installed.materialInput, materialInput);
    assert.deepEqual(installed.recommendation, recommendation);
    store.close();
    store = new AgentStore(db);
    const reopened = store.workspace.getTool(saved.id);
    assert.deepEqual(reopened.materialInput, materialInput);
    assert.deepEqual(store.workspace.upsertTool({ slug: saved.slug, title: "New", sourceKind: saved.sourceKind }).materialInput, materialInput);
    engine = new AgentEngine(store, async () => ({}), () => {});
    const listed = await engine.handle("tools_list", { enabledOnly: true });
    assert.deepEqual(listed.find(t => t.id === saved.id).recommendation, recommendation);
    assert.deepEqual(listed.find(t => t.id === saved.id).materialInput, materialInput);
    await assert.rejects(async () => engine.handle("tool_a2ui_init", {
      sourceOrgId: "different-workspace", toolId: saved.id, input: { keylineQuestion: "private" },
    }), /工作区已切换/);
    const init = await engine.handle("tool_a2ui_init", { toolId: saved.id, input: {
      keylineMaterials: [{name: "一.csv", text: "a,b"}, {name: "two.tsv", text: "a\tb"}],
    } });
    assert.equal(applyA2UIMessages(null, init.messages).dataModel.value, "一.csva,b|two.tsva\tb");
    await engine.handle("tool_a2ui_close", { sessionId: init.sessionId });
    writeFileSync(join(source, "manifest.json"), JSON.stringify({ ...manifest, materialInput: undefined, recommendation: undefined, version: "1.0.1" }));
    const upgraded = store.workspace.upsertTool(importMicroToolPackage(source, target));
    assert.equal(upgraded.materialInput, undefined);
    assert.equal(upgraded.recommendation, undefined);
  } finally {
    engine?.close();
    store.close();
    // Windows may hold the tool runner's working directory until child exit.
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
