import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ACTIVE_RUNTIME_CATALOG } from "../../packages/agent/runtime-catalog.ts";

const { outputFiles } = await build({
  absWorkingDir: import.meta.dirname,
  entryPoints: ["RuntimeEngineIcon.tsx"],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  jsx: "automatic",
  external: ["react"],
  loader: { ".svg": "dataurl", ".png": "dataurl", ".css": "empty" },
});
const directory = new URL("./runtime-icons/", import.meta.url);
const artwork = readdirSync(directory).filter(name => /\.(svg|png)$/.test(name));
const component = { exports: {} };
new Function("require", "module", "exports", outputFiles[0].text)(createRequire(import.meta.url), component, component.exports);
const { RuntimeEngineIcon, resolveRuntimeEngineBrand, resolveRuntimeEngineIconDescriptor } = component.exports;
const render = (provider, props) => renderToStaticMarkup(React.createElement(RuntimeEngineIcon, { provider, ...props }));

test("every catalog tool renders distinct, locally bundled artwork at picker and setup sizes", () => {
  const images = new Set();
  for (const entry of ACTIVE_RUNTIME_CATALOG) {
    const html = render(entry, { size: 42 });
    assert.match(html, /width="42" height="42" aria-hidden="true"/);
    assert.ok(html.includes('data-runtime-brand="' + entry.preset + '"'), entry.preset);
    assert.doesNotMatch(html, /<text\b/);
    const href = html.match(/<image href="(data:image\/(?:svg\+xml|png)[^"]+)"/)?.[1];
    assert.ok(href, entry.preset);
    assert.ok(!images.has(href), entry.preset + " unexpectedly shares another product’s logo");
    images.add(href);

    const muted = render(entry, { size: 13, monochrome: true, className: "test-icon" });
    assert.match(muted, /class="test-icon" width="13" height="13"/);
    assert.ok(muted.includes(href));
    assert.match(muted, /grayscale\(1\)/);
  }
  assert.equal(images.size, artwork.length, "only ship images used by the active catalog");
});

test("Grok Build, Antigravity, Kimi Code and generic providers resolve by identity or command", () => {
  assert.equal(resolveRuntimeEngineBrand({ id: "rt:agy" }), "agy");
  assert.equal(resolveRuntimeEngineBrand({ command: "/usr/bin/kimi" }), "kimi");
  assert.equal(resolveRuntimeEngineBrand({ command: "grok.exe" }), "grok");
  assert.equal(resolveRuntimeEngineBrand({ kind: "acp_local", name: "Local agent" }), "acp");
  assert.equal(resolveRuntimeEngineBrand({ kind: "cli_process", name: "Unknown" }), "custom");
  for (const preset of ["keyline", "custom", "acp"]) {
    const html = render({ preset });
    assert.match(html, /<path /);
    assert.doesNotMatch(html, /<text\b|<image\b/);
  }
});

test("resolveRuntimeEngineIconDescriptor covers all catalog and inline icons with dark-surface metadata", () => {
  for (const entry of ACTIVE_RUNTIME_CATALOG) {
    const desc = resolveRuntimeEngineIconDescriptor(entry);
    assert.equal(desc.brand, entry.preset);
    assert.ok(desc.src.startsWith("data:image/"), `${entry.preset} should resolve to bundled asset`);
  }
  assert.equal(resolveRuntimeEngineIconDescriptor({ preset: "agy" }).viewBox, "2.5 2.5 19 19");
  assert.equal(resolveRuntimeEngineIconDescriptor({ preset: "dsh" }).ink, true);
  assert.equal(resolveRuntimeEngineIconDescriptor({ preset: "qwen" }).mutedInDark, true);
  for (const preset of ["keyline", "acp", "custom"]) {
    const desc = resolveRuntimeEngineIconDescriptor({ preset });
    assert.equal(desc.brand, preset);
    assert.match(desc.src, /^data:image\/svg\+xml;charset=utf-8,/);
  }
});

test("SVG artwork has explicit dimensions, viewBox, and no letter badges, active content or external dependencies", () => {
  for (const file of artwork.filter(name => name.endsWith(".svg"))) {
    const svg = readFileSync(new URL(file, directory), "utf8");
    assert.match(svg, /<svg\b[^>]*\bviewBox=/, file);
    assert.match(svg, /<svg\b[^>]*\bwidth=/, file);
    assert.match(svg, /<svg\b[^>]*\bheight=/, file);
    assert.doesNotMatch(svg, /<(?:text|script|foreignObject|iframe|object)\b|\son\w+=|@import/i, file);
    assert.doesNotMatch(svg, /\bhref=["'](?!#|data:image\/png;base64,)|url\((?!#)/i, file);
  }
});
