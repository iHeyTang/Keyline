import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const css = read("../../packages/ui/disclosure.css");

test("native and web shells load disclosure styles before lazy workspaces", () => {
  for (const entry of ["../app/main.tsx", "../web/main.tsx"]) {
    assert.match(read(entry), /import ["']\.\.\/\.\.\/packages\/ui\/disclosure\.css["']/, entry);
  }
});

test("native disclosure markers are replaced once, including WebKit and trailing chevrons", () => {
  assert.match(css, /details > summary[^{]*\{[^}]*list-style:\s*none/);
  assert.match(css, /summary::-webkit-details-marker\s*\{[^}]*display:\s*none/);
  assert.match(css, /summary:not\(:has\(> \.keyline-disclosure-chevron\)\)\)?::before\s*\{[^}]*content:\s*""/);
  assert.match(css, /details\[open\] > summary\)?::before[^{]*\{[^}]*rotate\(90deg\)/);
  assert.match(css, /\[aria-expanded="true"\] > \.keyline-disclosure-chevron\[data-direction="down"\]\s*\{[^}]*rotate\(-90deg\)/);
  assert.match(css, /prefers-reduced-motion:\s*no-preference[^{]*\{[^}]*transition:\s*transform/);
});
