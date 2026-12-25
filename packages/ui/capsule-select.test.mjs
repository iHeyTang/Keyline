import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const selectJs = readFileSync(join(__dirname, "capsule-select.js"), "utf8");
const capsuleCss = readFileSync(join(__dirname, "capsule.css"), "utf8");
const indexJs = readFileSync(join(__dirname, "index.js"), "utf8");

test("CapsuleSelect renders a custom Keyline combobox + listbox popover without native <select>", () => {
  assert.match(indexJs, /export \{ CapsuleSelect \} from "\.\/capsule-select\.js";/);
  assert.match(selectJs, /role: "combobox"/);
  assert.match(selectJs, /"aria-haspopup": "listbox"/);
  assert.match(selectJs, /role: "listbox"/);
  assert.match(selectJs, /popover: "manual"/);
  assert.match(selectJs, /showPopover/);
  assert.match(selectJs, /hidePopover/);
  assert.match(selectJs, /data-description/);
  assert.match(selectJs, /child\.type === "optgroup"/);
  assert.match(selectJs, /event\.key !== "Escape"/);
  assert.doesNotMatch(selectJs, /createElement\("select"/);
});

test("capsule.css defines custom popover menu styles while preserving standalone select fallback rules", () => {
  assert.match(capsuleCss, /\.keyline-capsule-select-menu\s*\{/);
  assert.match(capsuleCss, /\.keyline-capsule-select-option\[aria-selected="true"\]/);
  assert.match(capsuleCss, /\.keyline-capsule-select-option-desc\s*\{/);
  assert.match(capsuleCss, /select\.keyline-select\s*:is\(option,\s*optgroup\)/);
});
