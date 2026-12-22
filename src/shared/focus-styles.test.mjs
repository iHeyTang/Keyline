import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { panelFocusStyle } from "../../packages/agent/plugins/panel-focus.ts";

test("keyboard focus uses fills or text cues and leaves selection independent", () => {
  const tokens = readFileSync("packages/ui/tokens.css", "utf8");
  assert.match(tokens, /:where\(:focus\)\s*\{\s*outline:\s*none/);
  assert.match(tokens, /:focus-visible\s*\{\s*background-color:\s*var\(--keyline-state-focus\)/);
  assert.match(panelFocusStyle, /:focus-visible\s*\{[^}]*text-decoration:\s*underline/);
  const firstUse = readFileSync("src/panels/styles/first-use.css", "utf8");
  assert.match(firstUse, /\.kl-start-field:focus\s*\{[^}]*background-color:/);
  assert.match(firstUse, /\.kl-partner-looks button\[aria-pressed="true"\]\s*\{[^}]*box-shadow:\s*inset/);
});

test("focus rules do not add outlines or spread shadows on controls or their wrappers", () => {
  const violations = [];
  function check(file, css) {
    const rules = css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g);
    for (const [, selector, style] of rules) {
      if (!/:focus\b/.test(selector)) continue;
      if (/\boutline(?:-style)?\s*:\s*(?!\s*(?:none|0)\b)/.test(style) ||
          /box-shadow\s*:[^;]*\b0\s+0\s+0\s+[\d.]+(?:px|em|rem)/.test(style)) {
        violations.push([file, selector.trim()]);
      }
    }
  }
  for (const dir of ["packages/ui", "src", "installer/ui", "examples/text-count"]) {
    for (const name of readdirSync(dir, { recursive: true })) {
      if (!name.endsWith(".css")) continue;
      const file = join(dir, name);
      check(file, readFileSync(file, "utf8"));
    }
  }
  check("plugin frames", panelFocusStyle);
  assert.deepEqual(violations, []);
});
