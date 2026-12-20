import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { toolExportError } from "./tool-export.ts";

test("tool image actions refuse missing binary data before save or copy", () => {
  for (const base64 of [undefined, null, "", " \r\n", 0, false, "data:image/png;base64,  "]) {
    for (const action of ["copy_image", "save_file"]) {
      assert.ok(toolExportError(action, { filename: "test.PNG", base64 }));
    }
  }
  assert.ok(toolExportError("save_file", { filename: "test.PNG", text: "" }));
  assert.ok(toolExportError("save_file", { filename: "test.bin" }));
  assert.ok(toolExportError("save_file", { filename: "", base64: "AQ==" }));
  assert.ok(toolExportError("save_file", { filename: "file", text: "test", base64: "AQ==" }));
  assert.equal(toolExportError("copy_image", { base64: "AQ==" }), null);
  assert.equal(toolExportError("save_file", { filename: "test.png", base64: "AQ==" }), null);
});

test("tool exports keep explicit empty text, whitespace and text-based images", () => {
  for (const text of ["", " ", "你好\n"]) {
    assert.equal(toolExportError("save_file", { filename: "output.txt", text }), null);
  }
  assert.equal(toolExportError("save_file", { filename: "text.svg", text: "<svg/>" }), null);
});

test("both micro tool hosts show errors before native exports and browser downloads", () => {
  for (const path of ["../a2ui/ToolPanelHost.tsx", "../panels/PluginWebviewHost.tsx"]) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    const guard = source.indexOf("const problem = toolExportError(");
    const copy = source.indexOf('invoke("copy_image_base64"');
    const save = source.indexOf('invoke<boolean>("tool_save_file"');
    assert.ok(guard >= 0 && guard < copy && guard < save);
    assert.match(source.slice(guard, copy), /\(problem, "error"\);\s*return;/);
    if (path.includes("Webview")) assert.ok(guard < source.indexOf("new Blob([bytes])"));
  }
});
