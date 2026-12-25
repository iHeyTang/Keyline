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
  DEFAULT_MARKDOWN_TABLE_LAYOUT_MODE,
  DEFAULT_MARKDOWN_TABLE_ZOOM,
  MARKDOWN_TABLE_LAYOUT_STORAGE_KEY,
  MAX_MARKDOWN_TABLE_COL_WIDTH,
  MAX_MARKDOWN_TABLE_ZOOM,
  MIN_MARKDOWN_TABLE_COL_WIDTH,
  MIN_MARKDOWN_TABLE_ZOOM,
  clampBleedOffsetForDrag,
  clampMarkdownTableZoom,
  computeBleedLayout,
  computeFitColumnPercentages,
  computeResizedColumnWidths,
  normalizeMarkdownTableLayoutMode,
  readMarkdownTableLayoutMode,
  stepMarkdownTableZoom,
  writeMarkdownTableLayoutMode,
} from "./markdown-table-layout.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const requireFromRepo = createRequire(path.join(REPO_ROOT, "package.json"));

function resolvePackageUrl(specifier) {
  return pathToFileURL(requireFromRepo.resolve(specifier)).href;
}

test("markdown table layout mode normalizes, defaults to scroll, and persists safely", () => {
  assert.equal(DEFAULT_MARKDOWN_TABLE_LAYOUT_MODE, "scroll");
  assert.equal(normalizeMarkdownTableLayoutMode(null), "scroll");
  assert.equal(normalizeMarkdownTableLayoutMode("invalid"), "scroll");
  assert.equal(normalizeMarkdownTableLayoutMode("scroll"), "scroll");
  assert.equal(normalizeMarkdownTableLayoutMode("fit"), "fit");
  assert.equal(normalizeMarkdownTableLayoutMode("bleed"), "bleed");

  const store = new Map();
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => { store.set(k, v); },
  };

  assert.equal(readMarkdownTableLayoutMode(storage), "scroll");
  writeMarkdownTableLayoutMode("bleed", storage);
  assert.equal(store.get(MARKDOWN_TABLE_LAYOUT_STORAGE_KEY), "bleed");
  assert.equal(readMarkdownTableLayoutMode(storage), "bleed");

  writeMarkdownTableLayoutMode("fit", storage);
  assert.equal(readMarkdownTableLayoutMode(storage), "fit");

  const broken = {
    getItem: () => { throw new Error("blocked"); },
    setItem: () => { throw new Error("quota"); },
  };
  assert.equal(readMarkdownTableLayoutMode(broken), "scroll");
  assert.doesNotThrow(() => writeMarkdownTableLayoutMode("bleed", broken));
});

test("computeResizedColumnWidths supports independent scroll/bleed drags and paired fit drags", () => {
  // 1. scroll mode: widening column 0 grows total width without shrinking sibling columns
  const widened = computeResizedColumnWidths({
    mode: "scroll",
    startWidths: [120, 180, 220, 200],
    columnIndex: 0,
    deltaX: 80,
    containerWidth: 720,
  });
  assert.deepEqual(widened, [200, 180, 220, 200]);

  // 2. scroll mode: shrinking when sum still exceeds container keeps siblings untouched
  const shrunkWide = computeResizedColumnWidths({
    mode: "scroll",
    startWidths: [240, 220, 220, 220],
    columnIndex: 1,
    deltaX: -60,
    containerWidth: 720,
  });
  assert.deepEqual(shrunkWide, [240, 160, 220, 220]);

  // 3. scroll mode: shrinking below container hands deficit to next column so frame stays filled
  const shrunkBelow = computeResizedColumnWidths({
    mode: "scroll",
    startWidths: [180, 180, 180, 180],
    columnIndex: 0,
    deltaX: -40,
    containerWidth: 720,
  });
  assert.deepEqual(shrunkBelow, [140, 220, 180, 180]);

  // 4. scroll/bleed clamps to min & max column bounds
  const clampedMin = computeResizedColumnWidths({
    mode: "bleed",
    startWidths: [200, 200, 200, 200],
    columnIndex: 0,
    deltaX: -500,
    containerWidth: 720,
  });
  assert.equal(clampedMin[0], MIN_MARKDOWN_TABLE_COL_WIDTH);

  const clampedMax = computeResizedColumnWidths({
    mode: "bleed",
    startWidths: [200, 200],
    columnIndex: 1,
    deltaX: 2000,
    containerWidth: 400,
  });
  assert.equal(clampedMax[1], MAX_MARKDOWN_TABLE_COL_WIDTH);

  // 5. fit mode: redistributes width between column i and i + 1 with invariant sum
  const fitDragged = computeResizedColumnWidths({
    mode: "fit",
    startWidths: [150, 200, 250, 200],
    columnIndex: 1,
    deltaX: 70,
    containerWidth: 800,
  });
  assert.deepEqual(fitDragged, [150, 270, 180, 200]);
  assert.equal(fitDragged.reduce((a, b) => a + b, 0), 800);

  // 6. fit mode: clamping respects minimum width on neighbor and ignores trailing edge
  const fitClamped = computeResizedColumnWidths({
    mode: "fit",
    startWidths: [150, 200, 100],
    columnIndex: 1,
    deltaX: 120,
    containerWidth: 450,
  });
  assert.deepEqual(fitClamped, [150, 300 - MIN_MARKDOWN_TABLE_COL_WIDTH, MIN_MARKDOWN_TABLE_COL_WIDTH]);
  assert.equal(fitClamped.reduce((a, b) => a + b, 0), 450);

  const fitLastCol = computeResizedColumnWidths({
    mode: "fit",
    startWidths: [150, 200, 100],
    columnIndex: 2,
    deltaX: 80,
    containerWidth: 450,
  });
  assert.deepEqual(fitLastCol, [150, 200, 100]);

  // 7. fit percentages always sum to 100
  const pcts = computeFitColumnPercentages([120, 240, 120]);
  assert.deepEqual(pcts, [25, 50, 25]);
});

test("computeBleedLayout centers symmetrically across left/right gutters and compensates asymmetric indent", () => {
  // Symmetric chat stream (1200px viewport, 740px centered column)
  const symmetric = computeBleedLayout({
    shellLeft: 230,
    shellWidth: 740,
    boundsLeft: 0,
    boundsClientWidth: 1200,
    safeLeft: 24,
    safeRight: 24,
    desiredWidth: 1040,
  });
  assert.equal(symmetric.canBleed, true);
  assert.equal(symmetric.isBleeding, true);
  assert.equal(symmetric.maxBleedWidth, 1152);
  assert.equal(symmetric.frameWidth, 1040);
  assert.equal(symmetric.marginLeft, -150);

  // MatterXrayView indented assistant body (+20px left indent, +42px nav rail safeLeft)
  const indented = computeBleedLayout({
    shellLeft: 210,
    shellWidth: 800,
    boundsLeft: 0,
    boundsClientWidth: 1200,
    safeLeft: 42,
    safeRight: 24,
    desiredWidth: 1300,
  });
  assert.equal(indented.canBleed, true);
  assert.equal(indented.isBleeding, true);
  assert.equal(indented.maxBleedWidth, 1134);
  assert.equal(indented.frameWidth, 1134);
  // Frame left lands exactly at safeLeft (42), avoiding the nav rail on the left
  assert.equal(210 + indented.marginLeft, 42);
  // Frame right lands exactly at 1200 - 24 = 1176
  assert.equal(210 + indented.marginLeft + indented.frameWidth, 1176);

  // Narrow mobile viewport (390px) with <=8px extra gain does not pretend to bleed
  const mobile = computeBleedLayout({
    shellLeft: 16,
    shellWidth: 358,
    boundsLeft: 0,
    boundsClientWidth: 390,
    safeLeft: 12,
    safeRight: 12,
    desiredWidth: 760,
  });
  assert.equal(mobile.canBleed, false);
  assert.equal(mobile.isBleeding, false);
  assert.equal(mobile.frameWidth, 358);
  assert.equal(mobile.marginLeft, 0);

  // Bleed mode shrinking last column works down to un-bled shell width (not locked at bled width)
  const bleedShrunkLast = computeResizedColumnWidths({
    mode: "bleed",
    startWidths: [200, 260, 280, 260],
    columnIndex: 3,
    deltaX: -80,
    containerWidth: 740,
  });
  assert.deepEqual(bleedShrunkLast, [200, 260, 280, 180]);

  // Tight card / disclosure box with no extra gutter stays at shell width with 0 shift
  const disclosure = computeBleedLayout({
    shellLeft: 100,
    shellWidth: 600,
    boundsLeft: 87,
    boundsClientWidth: 626,
    safeLeft: 13,
    safeRight: 13,
    desiredWidth: 960,
  });
  assert.equal(disclosure.canBleed, false);
  assert.equal(disclosure.isBleeding, false);
  assert.equal(disclosure.frameWidth, 600);
  assert.equal(disclosure.marginLeft, 0);

  // Active drag anchors left edge until right edge reaches usableRight
  const dragAnchored = clampBleedOffsetForDrag({
    startMarginLeft: -100,
    shellLeft: 230,
    frameWidth: 960,
    boundsLeft: 0,
    boundsClientWidth: 1200,
    safeLeft: 24,
    safeRight: 24,
  });
  assert.equal(dragAnchored, -100);

  const dragHitRight = clampBleedOffsetForDrag({
    startMarginLeft: -100,
    shellLeft: 230,
    frameWidth: 1120,
    boundsLeft: 0,
    boundsClientWidth: 1200,
    safeLeft: 24,
    safeRight: 24,
  });
  // Frame right clamped at 1176 -> frame left = 56 -> marginLeft = 56 - 230 = -174
  assert.equal(dragHitRight, -174);
  assert.equal(230 + dragHitRight + 1120, 1176);

  // Zoom clamping and stepping for expanded lightbox view
  assert.equal(clampMarkdownTableZoom(NaN), DEFAULT_MARKDOWN_TABLE_ZOOM);
  assert.equal(clampMarkdownTableZoom(0.2), MIN_MARKDOWN_TABLE_ZOOM);
  assert.equal(clampMarkdownTableZoom(2.5), MAX_MARKDOWN_TABLE_ZOOM);
  assert.equal(stepMarkdownTableZoom(1, 1), 1.1);
  assert.equal(stepMarkdownTableZoom(1.1, 1), 1.2);
  assert.equal(stepMarkdownTableZoom(1, -1), 0.9);
  assert.equal(stepMarkdownTableZoom(MAX_MARKDOWN_TABLE_ZOOM, 1), MAX_MARKDOWN_TABLE_ZOOM);
  assert.equal(stepMarkdownTableZoom(MIN_MARKDOWN_TABLE_ZOOM, -1), MIN_MARKDOWN_TABLE_ZOOM);
});

test("AgentMarkdown renders interactive MarkdownTable with 3 layout mode switches and keeps stream bleed CSS safeguards", async () => {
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

    assert.match(html, /class="agent-markdown-table"[^>]*data-layout-mode="scroll"/);
    assert.match(html, /role="radiogroup"/);
    assert.match(html, /aria-checked="true"[^>]*data-mode-option="scroll"/);
    assert.match(html, /aria-checked="false"[^>]*data-mode-option="fit"/);
    assert.match(html, /aria-checked="false"[^>]*data-mode-option="bleed"/);
    assert.match(html, /data-table-expand="true"/);
    assert.match(html, /Qwen 3\.8 Flash/);
    assert.match(html, /Claude Haiku 5\.5/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Structural CSS & component regression guards across desktop chat, task stream, and share viewer
  const stripCssComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");
  const tableCss = stripCssComments(readFileSync(path.join(REPO_ROOT, "src/panels/agent-markdown-table.css"), "utf8"));
  const tableTsx = readFileSync(path.join(REPO_ROOT, "src/panels/AgentMarkdownTable.tsx"), "utf8");
  const agentCss = stripCssComments(readFileSync(path.join(REPO_ROOT, "src/panels/agent.css"), "utf8"));
  const threadCss = stripCssComments(readFileSync(path.join(REPO_ROOT, "src/panels/styles/desk-org-and-onboarding.css"), "utf8"));
  const shareCss = stripCssComments(readFileSync(path.join(REPO_ROOT, "src/share/share-viewer.css"), "utf8"));

  assert.match(tableCss, /\.agent-markdown-table\s+:is\(th,\s*td\)\s*\{[^}]*overflow-wrap:\s*break-word;/s);
  assert.match(tableCss, /\.agent-markdown-table\[data-layout-mode="bleed"\]\s*>\s*\.agent-md-table-frame\s*\{[^}]*margin-inline-start:\s*var\(--md-table-bleed-offset/s);
  assert.match(tableCss, /\.agent-md-table-resizer\s*\{[^}]*cursor:\s*col-resize;/s);
  assert.match(tableCss, /\.kl-share-sel-body\s+\.agent-md-table-resizer\s*\{\s*pointer-events:\s*none;\s*\}/);
  // Expanded lightbox uses native Top-Layer <dialog showModal()> so it layers above ShareViewModal
  assert.match(tableTsx, /<dialog[\s\S]*?className="agent-md-table-modal-dialog"/);
  assert.match(tableTsx, /dialog\.showModal\(\)/);
  // Imperative fitClamped measurement in modal (no oscillating React state)
  assert.match(tableTsx, /delete scrollerEl\.dataset\.fitClamped/);
  assert.doesNotMatch(tableTsx, /setFitClamped/);
  // Historical turns disable paint containment when hosting a bleeding table so it is never clipped
  assert.match(agentCss, /\.agent-turn\[data-historical="true"\]:has\(\.agent-markdown-table\[data-layout-mode="bleed"\]\)\s*\{\s*content-visibility:\s*visible;\s*\}/);
  // Task thread stream and share viewer clip horizontal page scroll without breaking sticky headers
  assert.match(threadCss, /\.pp-task-thread-stream\s*\{[^}]*overflow-x:\s*hidden;[^}]*overflow-y:\s*auto;/s);
  assert.match(shareCss, /\.kl-share-shell\s*\{[^}]*overflow-x:\s*clip;/s);
});
