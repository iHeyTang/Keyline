import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  A2UI_COMPONENT_CATALOG,
  A2UI_COMPONENT_TYPES,
  A2UI_EFFECT_CATALOG,
  A2UI_EFFECT_TYPES,
  A2UI_HOST_EFFECT_REQUIRED_PERMISSION,
  A2UI_PANEL_COMPONENT_TYPES,
  formatA2UICatalogPrompt,
  formatA2UIComponentTypeList,
  renderA2UIComponentsMarkdown,
  validateA2UIResponse,
  validateA2UISurface,
} from "./a2ui-catalog.ts";
import { applyA2UIMessages, normalizeA2UIResponse } from "./a2ui.ts";
import { testMicroToolDraft } from "./micro-tool-runner.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");

test("Single Source of Truth drift guard: skill doc, renderer cases, host effects, and vibe-tool-builder stay in sync", () => {
  // 1. Built-in skill reference matches generated markdown byte-for-byte
  const docPath = path.join(REPO_ROOT, "packages/agent/skills/keyline-micro-tools/references/a2ui-components.md");
  const onDiskDoc = readFileSync(docPath, "utf8").replace(/\r\n/g, "\n");
  assert.equal(onDiskDoc, renderA2UIComponentsMarkdown());

  // CLI --check mode exits cleanly
  execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts/gen-a2ui-docs.mjs"), "--check"], {
    cwd: REPO_ROOT,
    stdio: "pipe",
  });

  // 2. Every catalog component type has a renderer switch case
  const rendererSrc = readFileSync(path.join(REPO_ROOT, "src/a2ui/KeylineA2UIRenderer.tsx"), "utf8");
  for (const type of A2UI_COMPONENT_TYPES) {
    assert.match(rendererSrc, new RegExp(`case\\s+"${type}":`), `KeylineA2UIRenderer missing case "${type}"`);
  }

  // 3. Every catalog effect type has a ToolPanelHost handler
  const hostSrc = readFileSync(path.join(REPO_ROOT, "src/a2ui/ToolPanelHost.tsx"), "utf8");
  for (const effType of A2UI_EFFECT_TYPES) {
    assert.match(hostSrc, new RegExp(`eff\\.type\\s*===\\s*"${effType}"`), `ToolPanelHost missing handler for "${effType}"`);
  }

  // 4. Runner-gated permission map derived accurately from catalog
  assert.deepEqual(A2UI_HOST_EFFECT_REQUIRED_PERMISSION, {
    pick_data_source: "keyline:sources:read",
    host_clipboard_read: "clipboard:read",
    host_sample_color: "system:color-sampler",
    host_decode_qr: "system:qr-decode",
    host_search_files: "system:files-search",
    host_open_path: "system:files-open",
  });

  // 5. vibe-tool-builder uses generated type list instead of hardcoded component string
  const builderSrc = readFileSync(path.join(REPO_ROOT, "packages/agent/vibe-tool-builder.ts"), "utf8");
  assert.match(builderSrc, /formatA2UIComponentTypeList/);
  assert.equal(A2UI_COMPONENT_TYPES.length, 35);
  assert.equal(A2UI_PANEL_COMPONENT_TYPES.length, 34);
  assert.equal(A2UI_EFFECT_TYPES.length, 18);
  assert.equal(Object.keys(A2UI_COMPONENT_CATALOG).length, 35);
  assert.equal(Object.keys(A2UI_EFFECT_CATALOG).length, 18);
});

test("formatA2UICatalogPrompt and formatA2UIComponentTypeList respect panel vs chat scopes", () => {
  const panelList = formatA2UIComponentTypeList({ scope: "panel" });
  const chatList = formatA2UIComponentTypeList({ scope: "chat" });

  assert.match(panelList, /\bGrid\b/);
  assert.match(panelList, /\bDrawer\b/);
  assert.match(panelList, /\bFileDrop\b/);
  assert.doesNotMatch(panelList, /\bToolEmbed\b/);

  assert.match(chatList, /\bToolEmbed\b/);
  assert.doesNotMatch(chatList, /\bDrawer\b/);
  assert.doesNotMatch(chatList, /\bFileDrop\b/);

  const panelPrompt = formatA2UICatalogPrompt({ scope: "panel", includeEffects: true });
  assert.match(panelPrompt, /可用 A2UI 组件（共 34 个）/);
  assert.match(panelPrompt, /可用宿主 Effects（共 18 种）/);
  assert.match(panelPrompt, /\bconfirm\b/);
});

test("validateA2UIResponse & validateA2UISurface report precise errors, warnings, and typo suggestions", () => {
  const normalized = normalizeA2UIResponse({
    rootId: "root",
    components: [
      { id: "root", type: "Column", children: ["cb", "btn", "tbl", "bad_comp", "embed", "missing_child"] },
      // Missing required `values`, typo `value` -> should suggest `values`
      { id: "cb", type: "CheckboxGroup", value: { path: "/picked" }, options: [{ value: "a", label: "A" }] },
      // Typo `text` -> suggests `label`, `onClick` -> suggests `action`, non-bindable `action`
      { id: "btn", type: "Button", label: "点我", text: "多余", action: { path: "/act" } },
      // Out-of-range `rowHeight`, invalid enum on `Badge`? Tested via Table `rowHeight: 0` + non-bindable `rowHeight`
      { id: "tbl", type: "Table", columns: [{ key: "k", label: "K" }], rows: [], rowHeight: 0 },
      // Unknown component type typo
      { id: "bad_comp", type: "Slidr", value: 10 },
      // Chat-only component inside panel scope
      { id: "embed", type: "ToolEmbed", toolId: "keyline.json-viewer" },
    ],
    effects: [
      { type: "confirm", title: "确认", message: "继续？" }, // missing required `afterAction`
      { type: "prompt_secret", key: "API_KEY", label: "密钥" }, // missing `secrets` permission
      { type: "tost", text: "typo" }, // unknown effect type -> suggests `toast`
    ],
  });

  assert.ok(normalized);
  const report = validateA2UIResponse(normalized, {
    scope: "panel",
    declaredPermissions: new Set(),
  });

  assert.equal(report.ok, false);
  // Missing `values` on CheckboxGroup
  assert.ok(report.errors.some((e) => e.code === "missing_required_prop" && e.path === "components[cb].values"));
  // Suggests `values` for unknown `value`
  assert.ok(report.warnings.some((w) => w.code === "unknown_prop" && w.path === "components[cb].value" && w.message.includes('"values"')));
  // Non-bindable `Button.action`
  assert.ok(report.errors.some((e) => e.code === "not_bindable" && e.path === "components[btn].action"));
  // Out-of-range `Table.rowHeight`
  assert.ok(report.errors.some((e) => e.code === "number_out_of_range" && e.path === "components[tbl].rowHeight"));
  // Unknown component typo suggests `Slider`
  assert.ok(report.errors.some((e) => e.code === "unknown_component_type" && e.message.includes('"Slider"')));
  // ToolEmbed scope warning in panel
  assert.ok(report.warnings.some((w) => w.code === "scope_mismatch" && w.path === "components[embed]"));
  // Dangling child reference
  assert.ok(report.warnings.some((w) => w.code === "dangling_ref" && w.message.includes('"missing_child"')));
  // Confirm missing afterAction
  assert.ok(report.errors.some((e) => e.code === "missing_effect_prop" && e.path === "effects[0].afterAction"));
  // Missing secrets permission warning
  assert.ok(report.warnings.some((w) => w.code === "missing_effect_permission" && w.message.includes('"secrets"')));
  // Unknown effect typo suggests `toast`
  assert.ok(report.errors.some((e) => e.code === "unknown_effect_type" && e.message.includes('"toast"')));

  // Also test validateA2UISurface detects missing rootId
  const surface = applyA2UIMessages(null, normalized.messages);
  assert.ok(surface);
  const badRootReport = validateA2UISurface({ ...surface, rootId: "nonexistent" });
  assert.ok(badRootReport.errors.some((e) => e.code === "missing_root"));
});

test("testMicroToolDraft returns structured A2UI schema diagnostics for valid and defective drafts", async () => {
  const validDraft = await testMicroToolDraft({
    slug: "valid-sot-tool",
    title: "合规工具",
    ui: "a2ui",
    permissions: [],
    input: {},
    code: `
export function init() {
  return {
    rootId: "root",
    dataModel: { q: 50 },
    components: [
      { id: "root", type: "Column", children: ["sl", "go"] },
      { id: "sl", type: "Slider", label: "阈值", value: { path: "/q" }, min: 0, max: 100, unit: "%" },
      { id: "go", type: "Button", label: "应用", variant: "filled", action: { name: "apply" } },
    ],
  };
}
export function onAction() {
  return {
    effects: [{ type: "toast", tone: "ok", text: "完成" }],
  };
}
`,
    testAction: { actionName: "apply" },
  });

  assert.equal(validDraft.output.ok, true);
  assert.equal(validDraft.validation?.ok, true);
  assert.equal(validDraft.validation?.errors.length, 0);
  assert.equal(validDraft.validation?.warnings.length, 0);

  const defectiveDraft = await testMicroToolDraft({
    slug: "defective-sot-tool",
    title: "有错草稿",
    ui: "a2ui",
    permissions: [],
    input: {},
    code: `
export function init() {
  return {
    rootId: "root",
    dataModel: { picked: [] },
    components: [
      { id: "root", type: "Column", children: ["cb"] },
      { id: "cb", type: "CheckboxGroup", value: { path: "/picked" }, options: [{ value: "a", label: "A" }] },
    ],
  };
}
export function onAction() {
  return {
    effects: [{ type: "prompt_secret", key: "API_TOKEN", label: "令牌" }],
  };
}
`,
    testAction: { actionName: "configure" },
  });

  // Non-breaking: sandbox test still succeeds while reporting exact diagnostics for Agent self-repair
  assert.equal(defectiveDraft.output.ok, true);
  assert.equal(defectiveDraft.validation?.ok, false);
  assert.ok(defectiveDraft.validation?.errors.some((e) => e.path === "init.components[cb].values"));
  assert.ok(defectiveDraft.validation?.warnings.some((w) => w.path === "init.components[cb].value" && w.message.includes('"values"')));
  assert.ok(defectiveDraft.validation?.warnings.some((w) => w.code === "missing_effect_permission" && w.path === "action.effects[0]"));
});
