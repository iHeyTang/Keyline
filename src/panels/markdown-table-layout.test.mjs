import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_MARKDOWN_TABLE_ZOOM,
  MAX_MARKDOWN_TABLE_COL_WIDTH,
  MAX_MARKDOWN_TABLE_ZOOM,
  MIN_MARKDOWN_TABLE_COL_WIDTH,
  MIN_MARKDOWN_TABLE_ZOOM,
  clampMarkdownTableZoom,
  computeResizedColumnWidths,
  stepMarkdownTableZoom,
} from "./markdown-table-layout.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const requireFromRepo = createRequire(path.join(REPO_ROOT, "package.json"));

function resolvePackageUrl(specifier) {
  return pathToFileURL(requireFromRepo.resolve(specifier)).href;
}

test("computeResizedColumnWidths resizes columns independently and keeps container filled", () => {
  // 1. Widening column 0 grows total width without shrinking sibling columns
  const widened = computeResizedColumnWidths({
    startWidths: [120, 180, 220, 200],
    columnIndex: 0,
    deltaX: 80,
    containerWidth: 720,
  });
  assert.deepEqual(widened, [200, 180, 220, 200]);

  // 2. Shrinking when sum still exceeds container keeps siblings untouched
  const shrunkWide = computeResizedColumnWidths({
    startWidths: [240, 220, 220, 220],
    columnIndex: 1,
    deltaX: -60,
    containerWidth: 720,
  });
  assert.deepEqual(shrunkWide, [240, 160, 220, 220]);

  // 3. Shrinking below container hands deficit to next column so frame stays filled
  const shrunkBelow = computeResizedColumnWidths({
    startWidths: [180, 180, 180, 180],
    columnIndex: 0,
    deltaX: -40,
    containerWidth: 720,
  });
  assert.deepEqual(shrunkBelow, [140, 220, 180, 180]);

  // 4. Shrinking last column when total exceeds container shrinks cleanly down to containerWidth
  const shrunkLast = computeResizedColumnWidths({
    startWidths: [200, 260, 280, 260],
    columnIndex: 3,
    deltaX: -80,
    containerWidth: 740,
  });
  assert.deepEqual(shrunkLast, [200, 260, 280, 180]);

  // 5. Clamps to min & max column bounds
  const clampedMin = computeResizedColumnWidths({
    startWidths: [200, 200, 200, 200],
    columnIndex: 0,
    deltaX: -500,
    containerWidth: 720,
  });
  assert.equal(clampedMin[0], MIN_MARKDOWN_TABLE_COL_WIDTH);

  const clampedMax = computeResizedColumnWidths({
    startWidths: [200, 200],
    columnIndex: 1,
    deltaX: 2000,
    containerWidth: 400,
  });
  assert.equal(clampedMax[1], MAX_MARKDOWN_TABLE_COL_WIDTH);

  // 6. Wide modal (1480px) & 80% zoomed-out modal (1850px): deficit absorption never clips below container
  const wideModalShrink = computeResizedColumnWidths({
    startWidths: [200, 1280],
    columnIndex: 0,
    deltaX: -10,
    containerWidth: 1480,
  });
  assert.deepEqual(wideModalShrink, [190, 1290]);

  const zoomedOutShrink = computeResizedColumnWidths({
    startWidths: [500, 1350],
    columnIndex: 0,
    deltaX: -40,
    containerWidth: 1850,
  });
  assert.deepEqual(zoomedOutShrink, [460, 1390]);

  // 7. Existing column wider than default maxColWidth is never abruptly snapped down on small nudge
  const preserveWideCol = computeResizedColumnWidths({
    startWidths: [1100, 300],
    columnIndex: 0,
    deltaX: -20,
    containerWidth: 1200,
  });
  assert.deepEqual(preserveWideCol, [1080, 300]);
});

test("markdown table zoom clamps and steps cleanly across 80%-160%", () => {
  assert.equal(clampMarkdownTableZoom(NaN), DEFAULT_MARKDOWN_TABLE_ZOOM);
  assert.equal(clampMarkdownTableZoom(0.2), MIN_MARKDOWN_TABLE_ZOOM);
  assert.equal(clampMarkdownTableZoom(2.5), MAX_MARKDOWN_TABLE_ZOOM);
  assert.equal(stepMarkdownTableZoom(1, 1), 1.1);
  assert.equal(stepMarkdownTableZoom(1.1, 1), 1.2);
  assert.equal(stepMarkdownTableZoom(1, -1), 0.9);
  assert.equal(stepMarkdownTableZoom(MAX_MARKDOWN_TABLE_ZOOM, 1), MAX_MARKDOWN_TABLE_ZOOM);
  assert.equal(stepMarkdownTableZoom(MIN_MARKDOWN_TABLE_ZOOM, -1), MIN_MARKDOWN_TABLE_ZOOM);
});

test("AgentMarkdown renders minimal horizontal-scroll table with expand action and keeps CSS/modal safeguards", async () => {
  const externalUrlMap = new Map([
    ["react", resolvePackageUrl("react")],
    ["react/jsx-runtime", resolvePackageUrl("react/jsx-runtime")],
    ["react-dom", resolvePackageUrl("react-dom")],
    ["react-markdown", pathToFileURL(path.join(REPO_ROOT, "node_modules/react-markdown/index.js")).href],
    ["remark-gfm", pathToFileURL(path.join(REPO_ROOT, "node_modules/remark-gfm/index.js")).href],
    ["remend", pathToFileURL(path.join(REPO_ROOT, "node_modules/remend/dist/index.js")).href],
  ]);

  const result = await build({
    entryPoints: [path.join(REPO_ROOT, "src/panels/AgentMarkdown.tsx")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    plugins: [
      {
        name: "md-table-ssr-stubs",
        setup(buildCtx) {
          buildCtx.onResolve({ filter: /^(?:react|react\/jsx-runtime|react-dom|react-markdown|remark-gfm|remend)$/ }, (args) => ({
            path: externalUrlMap.get(args.path) ?? args.path,
            external: true,
          }));
          buildCtx.onResolve({ filter: /\.(?:css|svg|png|jpe?g|webp)$/ }, (args) => ({ path: args.path, namespace: "stub" }));
          buildCtx.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({ path: "tauri-core", namespace: "stub" }));
          buildCtx.onResolve({ filter: /agent-(?:diagram|chart)-renderer/ }, () => ({ path: "visual-stub", namespace: "stub" }));
          buildCtx.onLoad({ filter: /.*/, namespace: "stub" }, (args) => {
            if (args.path === "tauri-core") {
              return { contents: "export const invoke = async () => null; export const isTauri = () => false;", loader: "js" };
            }
            if (args.path === "visual-stub") {
              return { contents: "export const renderDiagram = async () => ({ svg: '<svg></svg>' }); export const renderChart = async () => ({ dispose: () => {} });", loader: "js" };
            }
            if (/\.(?:svg|png|jpe?g|webp)$/.test(args.path)) {
              return { contents: 'export default "";', loader: "js" };
            }
            return { contents: "", loader: "js" };
          });
        },
      },
    ],
  });

  const dir = mkdtempSync(path.join(tmpdir(), "keyline-md-table-ssr-"));
  try {
    const bundlePath = path.join(dir, "agent-md.mjs");
    writeFileSync(bundlePath, result.outputFiles[0].text, "utf8");
    const { AgentMarkdown } = await import(pathToFileURL(bundlePath).href);

    const sampleMd = [
      "| 模型 | Provider / 渠道 | 原生单价 |",
      "| --- | --- | --- |",
      "| **Qwen 3.8 Flash** | 阿里云百炼 | ¥0.80 / ¥2.70 |",
      "| **Claude Haiku 5.5** | Anthropic 官方 | $0.10 / $0.50 |",
    ].join("\n");

    const html = renderToStaticMarkup(
      React.createElement(AgentMarkdown, {
        text: sampleMd,
        incomplete: false,
        onOpenLink: () => {},
      }),
    );

    assert.match(html, /class="agent-markdown-table"/);
    assert.match(html, /class="agent-md-table-floating-actions"/);
    assert.match(html, /data-table-expand="true"/);
    assert.doesNotMatch(html, /class="agent-md-table-toolbar"/);
    assert.doesNotMatch(html, /role="radiogroup"/);
    assert.doesNotMatch(html, /data-mode-option=/);
    assert.doesNotMatch(html, /data-layout-mode=/);
    assert.match(html, /Qwen 3\.8 Flash/);
    assert.match(html, /Claude Haiku 5\.5/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Structural CSS & component regression guards
  const stripCssComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");
  const tableCss = stripCssComments(readFileSync(path.join(REPO_ROOT, "src/panels/agent-markdown-table.css"), "utf8"));
  const tableTsx = readFileSync(path.join(REPO_ROOT, "src/panels/AgentMarkdownTable.tsx"), "utf8");
  const agentCss = stripCssComments(readFileSync(path.join(REPO_ROOT, "src/panels/agent.css"), "utf8"));

  assert.match(tableCss, /\.agent-markdown-table\s+:is\(th,\s*td\)\s*\{[^}]*overflow-wrap:\s*break-word;/s);
  assert.match(tableCss, /\.agent-md-table-floating-actions\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;/s);
  assert.match(tableCss, /\.agent-md-table-frame:hover\s+\.agent-md-table-floating-actions,\s*\.agent-md-table-frame:has\(:focus-visible\)\s+\.agent-md-table-floating-actions/);
  assert.match(tableCss, /\.agent-md-table-modal-stage\s*\{[^}]*pointer-events:\s*none;/s);
  assert.match(tableCss, /\.agent-md-table-modal-hud\s*\{[^}]*pointer-events:\s*auto;/s);
  assert.match(tableCss, /\.agent-md-table-modal\s*\{[^}]*pointer-events:\s*auto;/s);
  assert.match(tableCss, /\.agent-md-table-modal-hud\s+\.agent-md-table-reset-btn:focus-visible\s*\{\s*color:\s*var\(--md-modal-ink\);/s);
  assert.match(tableCss, /\.agent-markdown-table\[data-resizing="true"\]\s*>\s*\.agent-md-table-frame\s*>\s*\.agent-md-table-floating-actions\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;/s);
  assert.match(tableCss, /@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)/);
  assert.match(tableCss, /\.kl-share-sel-body\s+\.agent-md-table-floating-actions\s*\{\s*display:\s*none;\s*\}/);
  assert.match(tableCss, /\.agent-md-table-resizers\s*\{[^}]*overflow:\s*hidden;/s);
  assert.match(tableCss, /\.agent-md-table-resizer\s*\{[^}]*cursor:\s*col-resize;/s);
  assert.match(tableCss, /\.kl-share-sel-body\s+\.agent-md-table-resizer\s*\{\s*pointer-events:\s*none;\s*\}/);
  assert.match(tableCss, /\.agent-md-table-modal-dialog\s+\.agent-md-table-modal-body\s+:not\(pre\)\s*>\s*code\s*\{/s);
  assert.doesNotMatch(tableCss, /\.agent-md-table-toolbar\b/);
  assert.doesNotMatch(tableCss, /\.agent-md-table-modal-head\b/);
  assert.doesNotMatch(tableCss, /\.agent-md-table-modal-title\b/);
  assert.doesNotMatch(tableCss, /\.agent-md-table-meta\b/);
  assert.doesNotMatch(tableCss, /data-layout-mode/);
  assert.doesNotMatch(tableCss, /--md-table-bleed-/);
  assert.doesNotMatch(tableCss, /--md-modal-control/);
  assert.doesNotMatch(agentCss, /data-layout-mode="bleed"/);
  // Expanded lightbox uses native Top-Layer <dialog showModal()>, frameless floating HUD, and isolates Escape from parent dialogs
  assert.match(tableTsx, /<dialog[\s\S]*?className="agent-md-table-modal-dialog"/);
  assert.match(tableTsx, /className="agent-md-table-modal-hud"/);
  assert.doesNotMatch(tableTsx, /agent-md-table-modal-head/);
  assert.match(tableTsx, /dialog\.showModal\(\)/);
  assert.match(tableTsx, /e\.key === "Escape" && !e\.repeat && !e\.nativeEvent\.isComposing && e\.keyCode !== 229/);
  assert.doesNotMatch(tableTsx, /role="radiogroup"/);
});
